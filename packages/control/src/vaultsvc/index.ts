/**
 * `starhive-vaultsvc` — control-side vault assembly (docs/21 §1.1, §4.5).
 *
 * M4 mounts the local B′ provider in-process. The provider still sits behind
 * the `@starhive/vault` interface, so P1 can swap in an independent broker
 * process without changing this plugin's public service.
 *
 * Runtime edges: store + policy (docs/21 §2) and a narrow tasks port for the
 * locked-wait resume (unlock → stalled sweep; terminal Task cleans waiting rows).
 *
 * @module @starhive/control/vaultsvc
 */
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { LocalVaultProvider } from '@starhive/vault'
import type { TaskId, TaskStatus } from '@starhive/contracts'
import { provide as POLICY_SERVICE } from '../core/policy/index.js'
import { SERVICE_NAME as STORE_SERVICE } from '../core/store/index.js'
import { VaultService } from './service.js'
import type { VaultLockPolicy, VaultTaskTerminal, VaultTasksPort } from './types.js'

/** Cordis plugin name used by loader diagnostics and profile rows. */
export const name = 'starhive-vaultsvc'

/** vaultsvc consumes the store, policy and the task-state resume port. */
export const inject = [STORE_SERVICE, POLICY_SERVICE, 'starhive.tasks']

/** Service exposed to sibling control plugins. */
export const provide = 'starhive.vault'

export interface Config {
  /** STARHIVE_HOME override for `vault/store.enc` (defaults to store.home). */
  home?: string
  /** Explicit encrypted store path (tests). */
  storePath?: string
  /** Read-probe interval after unlock; 0 disables the timer. */
  readProbeIntervalMs?: number
  /** Locked-vault behavior for credential-requiring Tasks. */
  lockPolicy?: VaultLockPolicy
}

export const Config: Schema<Config> = Schema.object({
  home: Schema.string().required(false).description('STARHIVE_HOME override'),
  storePath: Schema.string().required(false).description('encrypted vault store path'),
  readProbeIntervalMs: Schema.number()
    .default(5_000)
    .description('best-effort read-probe interval; 0 disables'),
  lockPolicy: Schema.union(['wait', 'fail'] as const)
    .default('wait')
    .description('queued Task behavior while the vault is locked'),
})

/** Structural tasks slice; vaultsvc never imports the tasks domain (D-5). */
interface TaskViewLike {
  readonly task: { readonly taskId: TaskId; readonly status: TaskStatus }
}

interface TasksServiceLike {
  sweepStalled(now?: Date): TaskId[]
  onTaskTerminal(listener: (view: TaskViewLike) => void): () => void
}

function tasksPort(tasks: TasksServiceLike): VaultTasksPort {
  return {
    sweepStalled: (now?: Date) => tasks.sweepStalled(now),
    onTaskTerminal: (listener: (task: VaultTaskTerminal) => void) =>
      tasks.onTaskTerminal((view) =>
        listener({ taskId: view.task.taskId, status: view.task.status }),
      ),
  }
}

/**
 * Plugin entry: mount the provider next to the service, subscribe to terminal
 * Tasks, and lock/zeroize when the plugin unloads.
 */
export function apply(ctx: Context, config: Config): void {
  const store = ctx.get(STORE_SERVICE)
  if (store === undefined) {
    throw new Error(`starhive-vaultsvc requires the "${STORE_SERVICE}" service`)
  }
  const policy = ctx.get(POLICY_SERVICE)
  if (policy === undefined) {
    throw new Error(`starhive-vaultsvc requires the "${POLICY_SERVICE}" service`)
  }
  const tasks = ctx.get('starhive.tasks') as TasksServiceLike | undefined
  if (tasks === undefined) {
    throw new Error('starhive-vaultsvc requires the "starhive.tasks" service')
  }

  const provider = new LocalVaultProvider({
    home: config.home ?? store.home,
    ...(config.storePath === undefined ? {} : { storePath: config.storePath }),
    ...(config.readProbeIntervalMs === undefined
      ? {}
      : { readProbeIntervalMs: config.readProbeIntervalMs }),
  })
  const service = new VaultService({
    store,
    policy,
    provider,
    lockPolicy: config.lockPolicy ?? 'wait',
    tasks: tasksPort(tasks),
  })
  service.open()

  try {
    ctx.provide(provide, service)
    ctx.effect(() => () => {
      service.close()
      provider.close()
    })
  } catch (error) {
    service.close()
    provider.close()
    throw error
  }
}

/** Object-plugin form for `ctx.plugin()` / tests. */
export const plugin = { name, inject, provide, Config, apply }

declare module '@deepseek-ai/cordis' {
  interface Context {
    'starhive.vault': VaultService
  }
}

export { VaultService } from './service.js'
export { VaultServiceError, VAULTSVC_ERROR_CODES, type VaultServiceErrorCode } from './errors.js'
export {
  VAULTSVC_MIGRATIONS,
  VAULTSVC_REPOSITORY,
  VAULTSVC_STATEMENTS,
  VAULT_CREDENTIALS_TABLE,
  VAULT_DEFERRED_TABLE,
  VAULT_GRANTS_TABLE,
  type VaultsvcStatementName,
} from './repository.js'
export {
  VAULT_LOCK_POLICIES,
  deliveryFormForKind,
  type IssueCapabilityInput,
  type ResumeDeferredReport,
  type VaultCredentialDto,
  type VaultGrantDto,
  type VaultIssueResult,
  type VaultLockPolicy,
  type VaultPolicyPort,
  type VaultProxyInput,
  type VaultProxyResult,
  type VaultPutInput,
  type VaultServiceOptions,
  type VaultServiceStatus,
  type VaultTaskTerminal,
  type VaultTasksPort,
} from './types.js'

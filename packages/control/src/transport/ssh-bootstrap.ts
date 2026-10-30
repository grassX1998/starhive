/**
 * SSH bootstrap port (oracle-plan §2.1/§2.4, WP05 integration point).
 *
 * `devices` orchestrates deployment state but must never open SSH itself: it
 * only sees this interface, implemented by the transport layer. WP05 supplies
 * the production adapter (verified alias, known_hosts, BatchMode, fixed remote
 * script). This module ships a **local loopback** implementation so the control
 * state machine and APIs can be exercised without a remote host: it performs
 * fake file actions under a caller-provided temporary directory and never
 * touches the user's tmux, shell profile or existing installations.
 *
 * @module @starhive/control/transport/ssh-bootstrap
 */
import { createHash } from 'node:crypto'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type {
  DeploymentKind,
  DeploymentState,
  DeploymentStep,
  EnvelopeError,
  ToolStatus,
} from '@starhive/contracts'

/** One deployment operation handed to the SSH adapter. */
export interface SshBootstrapRequest {
  readonly operationId: string
  readonly deviceId: string
  readonly enrollmentId?: string
  readonly kind: DeploymentKind
  readonly requestKey: string
  readonly sshTargetRef?: string
  readonly toolchainManifestId?: string
  /** Rollback target (also used to derive the release digest). */
  readonly releaseDigest?: string
  readonly previousReleaseDigest?: string
  readonly purge?: boolean
  /**
   * Phase the durable record was last committed at. Recovery passes it so the
   * adapter re-enters that phase instead of replaying earlier side effects.
   */
  readonly resumeFrom?: DeploymentState
}

/** Adapter callbacks: only the deployment state machine may advance phases. */
export interface SshBootstrapHooks {
  /** Request a phase transition; the orchestrator validates it. */
  phase(next: DeploymentState): void
}

/**
 * Terminal result of one bootstrap attempt.
 *
 * `awaiting_connection` means the install finished but no broker has presented
 * itself yet; it is deliberately distinct from `succeeded` (oracle-plan §2.4).
 */
export interface SshBootstrapResult {
  readonly state: 'succeeded' | 'awaiting_connection' | 'failed'
  readonly releaseDigest?: string
  readonly spkiSha256?: string
  readonly serial?: string
  readonly notAfter?: string
  readonly remoteHome?: string
  readonly allowedRoots?: readonly string[]
  readonly steps: readonly DeploymentStep[]
  readonly tools?: readonly ToolStatus[]
  /** True only when a user-level systemd unit owns the launcher. */
  readonly rebootPersistent?: boolean
  readonly error?: EnvelopeError
}

/** Recovery verdict for an operation left non-terminal by a control restart. */
export interface SshBootstrapRecovery {
  /** `unverified`: SSH could not confirm; leave the record untouched. */
  readonly status: 'resumable' | 'completed' | 'inconsistent' | 'unverified'
  readonly phase?: DeploymentState
  readonly releaseDigest?: string
  /** Public certificate identity, re-read from the remote cert when present. */
  readonly spkiSha256?: string
  readonly serial?: string
  readonly notAfter?: string
  readonly code?: string
  readonly message: string
}

/** The only SSH surface the devices domain may call. */
export interface SshBootstrapPort {
  run(request: SshBootstrapRequest, hooks: SshBootstrapHooks): Promise<SshBootstrapResult>
  /** Optional crash-recovery probe; absent means startup recovery fails closed. */
  recover?(request: SshBootstrapRequest): Promise<SshBootstrapRecovery>
}

export interface LocalLoopbackSshBootstrapOptions {
  /** Disposable root; every path stays inside it. */
  readonly root: string
  /** Milliseconds clock (deterministic step timestamps in tests). */
  readonly now?: () => number
  /** Pretend a broker connects right after install (default false). */
  readonly connectionAppears?: boolean
}

const PHASES: readonly DeploymentState[] = [
  'probing',
  'staging',
  'verifying',
  'installing',
  'activating',
]

/**
 * Local execution mode: fake install/uninstall/rotate under one temp root.
 *
 * No SSH, no shell, no user data. Produces bounded step results and a public
 * identity pin derived from the operation request, which is enough for the
 * approval/admission state machine to be exercised end to end.
 */
export class LocalLoopbackSshBootstrap implements SshBootstrapPort {
  readonly root: string

  readonly #now: () => number
  readonly #connectionAppears: boolean

  constructor(options: LocalLoopbackSshBootstrapOptions) {
    this.root = options.root
    this.#now = options.now ?? Date.now
    this.#connectionAppears = options.connectionAppears === true
  }

  async run(
    request: SshBootstrapRequest,
    hooks: SshBootstrapHooks,
  ): Promise<SshBootstrapResult> {
    const steps: DeploymentStep[] = []
    const base = join(this.root, request.deviceId)
    const digest = this.#digest(request)

    const record = (name: string, startedAt: string): void => {
      steps.push({
        name,
        state: 'succeeded',
        startedAt,
        finishedAt: new Date(this.#now()).toISOString(),
      })
    }

    try {
      mkdirSync(base, { recursive: true, mode: 0o700 })
      for (const phase of PHASES) {
        hooks.phase(phase)
        const startedAt = new Date(this.#now()).toISOString()
        if (phase === 'staging') {
          if (request.kind === 'uninstall') {
            if (request.purge === true) {
              rmSync(join(base, 'releases'), { recursive: true, force: true })
            }
          } else {
            const releaseDir = join(base, 'releases', digest)
            mkdirSync(releaseDir, { recursive: true, mode: 0o700 })
            writeFileSync(
              join(releaseDir, 'manifest.json'),
              JSON.stringify({
                kind: request.kind,
                deviceId: request.deviceId,
                operationId: request.operationId,
                releaseDigest: digest,
                toolchainManifestId: request.toolchainManifestId ?? null,
              }),
              { mode: 0o600 },
            )
          }
        }
        record(phase, startedAt)
      }
    } catch (error) {
      const startedAt = new Date(this.#now()).toISOString()
      steps.push({
        name: 'staging',
        state: 'failed',
        startedAt,
        finishedAt: new Date(this.#now()).toISOString(),
        code: 'LOCAL_BOOTSTRAP_IO',
      })
      return {
        state: 'failed',
        steps,
        error: {
          code: 'BOOTSTRAP_FAILED',
          message: 'local bootstrap could not prepare its temporary release directory',
          retryable: true,
        },
      }
    }

    const identity = this.#identity(request)
    const tools = this.#tools(request)
    return {
      state: this.#connectionAppears ? 'succeeded' : 'awaiting_connection',
      ...(request.kind === 'uninstall' ? {} : { releaseDigest: digest }),
      ...identity,
      remoteHome: join(base, 'home'),
      allowedRoots: [join(base, 'home')],
      steps,
      ...(tools === undefined ? {} : { tools }),
    }
  }

  #digest(request: SshBootstrapRequest): string {
    if (request.kind === 'rollback' && request.releaseDigest !== undefined) {
      return request.releaseDigest
    }
    return sha256(
      [
        'local-release',
        request.kind,
        request.deviceId,
        request.enrollmentId ?? '',
        request.requestKey,
        request.toolchainManifestId ?? '',
      ].join(':'),
    )
  }

  #identity(request: SshBootstrapRequest): Pick<
    SshBootstrapResult,
    'spkiSha256' | 'serial' | 'notAfter'
  > {
    if (request.kind === 'uninstall' || request.kind === 'rollback') return {}
    const spki = sha256(
      ['local-spki', request.deviceId, request.enrollmentId ?? '', request.requestKey].join(':'),
    )
    return {
      spkiSha256: spki,
      serial: sha256(`local-serial:${spki}`).slice(0, 16),
      notAfter: new Date(this.#now() + 90 * 24 * 60 * 60 * 1000).toISOString(),
    }
  }

  #tools(request: SshBootstrapRequest): ToolStatus[] | undefined {
    if (request.kind !== 'install' && request.kind !== 'upgrade') return undefined
    const checkedAt = new Date(this.#now()).toISOString()
    return [
      { kind: 'claude', installed: false, authState: 'unknown', modelConnectivity: 'untested', checkedAt },
      { kind: 'codex', installed: false, authState: 'unknown', modelConnectivity: 'untested', checkedAt },
    ]
  }
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

/** Structured failure used when no SSH adapter is configured (fail closed). */
export function unavailableBootstrap(error: EnvelopeError): SshBootstrapPort {
  return {
    async run(): Promise<SshBootstrapResult> {
      return { state: 'failed', steps: [], error }
    },
  }
}

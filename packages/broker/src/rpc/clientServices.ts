import {
  downgradeChatEventImages,
  hasChatLazyV1,
  hasEnginesV2,
  normalizePlatform,
  projectChatEventWithoutLazy,
  projectEnginesForNegotiated,
  type BrokerEvtBody,
  type BrokerEvtOp,
  type BrokerFeature,
  type BrokerReqBody,
  type BrokerReqOp,
  type BrokerResBody,
} from '@starhive/protocol'

import { createAgentConfigManager, type AgentConfigManager } from '../agentConfig/index.js'
import { createTmuxAgentHostLauncher } from '../chat/launcher.js'
import { listChatMetas } from '../chat/log.js'
import { createChatManager, type ChatManager } from '../chat/manager.js'
import {
  createEngineManager,
  probeAllLocalEngineAuth,
  type EngineManager,
} from '../engines/index.js'
import { createSystemEngineProbe, type SystemEngineProbe } from '../engines/system.js'
import type { Credentials } from '../enroll.js'
import { createExecManager, type ExecManager } from '../exec.js'
import { createFsManager, type FsManager } from '../fs.js'
import { createGitManager, type GitManager } from '../git/runner.js'
import type { Logger } from '../log.js'
import { createTerminalManager, type TerminalManager } from '../terminal.js'
import { createTmuxManager, type TmuxManager } from '../tmux.js'
import { createUpdater, type Updater } from '../updater.js'
import { createUsageReporter, type UsageReporter } from '../usage/reporter.js'
import {
  unavailableRuntimeProvider,
  type BrokerClientOptions,
  type ClientTimeouts,
} from './clientTypes.js'
import { projectChatEventBodyToV2 } from './router.js'

export interface EngineAuthProbeController {
  start(): void
  stop(): void
  probeNow(): Promise<void>
}

export interface BrokerServices {
  tmux: TmuxManager
  exec: ExecManager
  terminal: TerminalManager
  fs: FsManager
  git: GitManager
  updater: Updater | null
  engines: EngineManager | null
  systemEngines: SystemEngineProbe | null
  authProbe: EngineAuthProbeController | null
  usage: UsageReporter | null
  agentConfig: AgentConfigManager | null
  chat: ChatManager | null
}

export interface CreateBrokerServicesParams {
  options: BrokerClientOptions
  credentials: Credentials
  gatewayUrl: string
  timeouts: ClientTimeouts
  version: string
  os: string
  arch: string
  home: string
  root: string | null
  tmuxManaged: boolean
  ca: string | null
  toolsEnv: NodeJS.ProcessEnv
  maxWsBufferedBytes: number
  logger: Logger
  random: () => number
  onChatsChanged?: () => void
  scheduleTmuxProbe: () => void
  hasFeature: (feature: BrokerFeature) => boolean
  getNegotiated: () => readonly BrokerFeature[]
  getWsBufferedAmount: () => number
  sendBinary: (frame: Uint8Array) => void
  sendEvent: <T extends BrokerEvtOp>(op: T, body: BrokerEvtBody<T>) => boolean
  request: <T extends BrokerReqOp>(op: T, body: BrokerReqBody<T>) => Promise<BrokerResBody<T>>
}

export function createBrokerServices(params: CreateBrokerServicesParams): BrokerServices {
  const {
    options,
    credentials,
    gatewayUrl,
    timeouts,
    version,
    os,
    arch,
    home,
    root,
    tmuxManaged,
    ca,
    toolsEnv,
    maxWsBufferedBytes,
    logger,
    random,
  } = params

  const tmux = createTmuxManager({
    socket: options.tmuxSocket,
    ...(options.commands !== undefined ? { commands: options.commands } : {}),
    ...(tmuxManaged
      ? {
          managed: true,
          onServerUnavailable: params.scheduleTmuxProbe,
        }
      : {}),
    logger,
  })
  const exec = createExecManager({
    send: {
      output: body => params.sendEvent('exec.output', body),
      exit: body => params.sendEvent('exec.exit', body),
    },
    maxOutputBytes: timeouts.maxExecOutputBytes,
    killGraceMs: timeouts.execKillGraceMs,
    defaultTimeoutMs: timeouts.execDefaultTimeoutMs,
    logger,
  })
  const terminal = createTerminalManager({
    tmux,
    sink: {
      sendBinary: params.sendBinary,
      sendClosed: body => params.sendEvent('term.closed', body),
      bufferedAmount: params.getWsBufferedAmount,
    },
    maxBufferedBytes: maxWsBufferedBytes,
    pollIntervalMs: timeouts.ptyBackpressurePollMs,
    logger,
  })
  const fs = createFsManager({
    home,
    send: body => {
      params.sendEvent('fs.changed', body)
    },
    logger,
  })
  const git = createGitManager({
    env: toolsEnv,
    home,
    logger,
  })
  const platform = normalizePlatform(os, arch)
  const updater =
    root === null
      ? null
      : createUpdater({
          root,
          gatewayUrl,
          credentials,
          ...(platform !== undefined ? { platform } : {}),
          ...(ca !== null ? { ca } : {}),
          send: {
            progress: body => params.sendEvent('update.progress', body),
            failed: body => params.sendEvent('update.failed', body),
          },
          exec,
          terminal,
          ...(options.updaterTimeouts !== undefined ? { timeouts: options.updaterTimeouts } : {}),
          ...(options.updaterExit !== undefined ? { exit: options.updaterExit } : {}),
          logger,
        })

  const engines = options.engines ?? (root === null ? null : createEngineManager({ root, logger }))
  let triggerAuthProbe: (() => void) | undefined
  const systemEngines =
    engines === null
      ? null
      : options.systemEngines !== undefined
        ? options.systemEngines
        : options.toolsDetector !== undefined
          ? null
          : createSystemEngineProbe({
              env: toolsEnv,
              logger,
              onStatus: (engine, status) => engines.setSystemStatus(engine, status),
              onUpdated: () => triggerAuthProbe?.(),
            })
  const agentConfig =
    root === null || engines === null
      ? null
      : createAgentConfigManager({
          root,
          home,
          engines,
          ...(systemEngines !== null ? { system: systemEngines } : {}),
          pinnedRevs: async () => {
            const metas = await listChatMetas(root)
            const revs = new Set<number>()
            for (const meta of metas) {
              if (meta.closedAt === undefined && meta.configRev > 0) {
                revs.add(meta.configRev)
              }
            }
            return revs
          },
          requestBlob: (sha256, offset, length) =>
            params.request('agentConfig.blobGet', { sha256, offset, length }),
          logger,
        })
  engines?.onChange(map => {
    if (params.hasFeature('engines.v1')) {
      params.sendEvent('engines.status', {
        engines: projectEnginesForNegotiated(params.getNegotiated(), map),
      })
    }
  })

  let authProbeTimer: ReturnType<typeof setInterval> | null = null
  const authProbe: EngineAuthProbeController | null =
    engines === null
      ? null
      : {
          async probeNow(): Promise<void> {
            const auth = await probeAllLocalEngineAuth(home, toolsEnv)
            engines.setAuthStatuses(auth)
          },
          start(): void {
            if (authProbeTimer !== null) return
            void this.probeNow().catch(error => {
              logger.warn(`engine auth probe failed: ${String(error)}`)
            })
            authProbeTimer = setInterval(() => {
              void this.probeNow().catch(error => {
                logger.warn(`engine auth probe failed: ${String(error)}`)
              })
            }, 60_000)
            authProbeTimer.unref?.()
          },
          stop(): void {
            if (authProbeTimer === null) return
            clearInterval(authProbeTimer)
            authProbeTimer = null
          },
        }
  if (authProbe !== null) {
    triggerAuthProbe = () => {
      void authProbe.probeNow().catch(error => {
        logger.warn(`engine auth probe after system update failed: ${String(error)}`)
      })
    }
  }
  const usage: UsageReporter | null =
    root === null
      ? null
      : createUsageReporter({
          root,
          logger,
          canReport: () => params.hasFeature('usage.v1'),
          sendBatch: records => params.request('usage.report', { records }),
        })
  const chat =
    root === null
      ? null
      : createChatManager({
          root,
          home,
          runtimeProvider: options.chat?.runtimeProvider ?? agentConfig ?? unavailableRuntimeProvider,
          launcher:
            options.chat?.launcher ??
            createTmuxAgentHostLauncher({
              tmux,
              ...(options.chat?.agentHostEntry !== undefined
                ? { entryPath: options.chat.agentHostEntry }
                : {}),
              ...(options.chat?.nodePath !== undefined ? { nodePath: options.chat.nodePath } : {}),
              logger,
            }),
          sink: {
            sendEvent: body => {
              let projected = params.hasFeature('chat.v3')
                ? body
                : projectChatEventBodyToV2(body)
              if (params.hasFeature('chat.v3') && !hasChatLazyV1(params.getNegotiated())) {
                projected = {
                  ...projected,
                  event: projectChatEventWithoutLazy(projected.seq, projected.event),
                }
              }
              return params.sendEvent(
                'chat.event',
                params.hasFeature('chat.images.v1')
                  ? projected
                  : { ...projected, event: downgradeChatEventImages(projected.event) },
              )
            },
            ...(params.onChatsChanged !== undefined ? { onChatsChanged: params.onChatsChanged } : {}),
          },
          systemEnginesAllowed: () => hasEnginesV2(params.getNegotiated()),
          lazyEventsAllowed: () => hasChatLazyV1(params.getNegotiated()),
          ...(options.chat?.launcher === undefined && options.chat?.agentHostEntry === undefined
            ? { brokerVersion: version }
            : {}),
          ...(usage !== null ? { onUsage: record => usage.record(record) } : {}),
          logger,
          random,
        })

  return {
    tmux,
    exec,
    terminal,
    fs,
    git,
    updater,
    engines,
    systemEngines,
    authProbe,
    usage,
    agentConfig,
    chat,
  }
}

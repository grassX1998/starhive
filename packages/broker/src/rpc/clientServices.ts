import { join } from 'node:path'

import {
  hasChatLazyV1, hasEnginesV2, hasScmV1, hasSubtasksV1, hasTasksV1, hostBotIdForDevice,
  isEnginePlatform, normalizePlatform,
  type BrokerEvtBody, type BrokerEvtOp, type BrokerFeature, type BrokerReqBody, type BrokerReqOp, type BrokerResBody,
} from '@starhive/protocol'

import { createAgentConfigManager, type AgentConfigManager } from '../agentConfig/index.js'
import { createTmuxAgentHostLauncher } from '../chat/launcher.js'
import { listChatMetas } from '../chat/log.js'
import { createBrokerBotBundle, type BrokerBotBundle } from '../bot/wireBroker.js'
import type { BotManager } from '../bot/manager.js'
import { createChatManager, type ChatManager } from '../chat/manager.js'
import { createSubtaskIpcServer, type ClusterTransport, type SubtaskIpcServer } from '../chat/subtaskIpc.js'
import { cleanupChatTriggersOnClose, cleanupSelfWakeupsOnUserActivity } from '../chat/subtaskTriggers.js'
import { createEngineLoginManager, createEngineManager, type EngineLoginManager, type EngineManager } from '../engines/index.js'
import { createSystemEngineProbe, type SystemEngineProbe } from '../engines/system.js'
import type { Credentials } from '../enroll.js'
import { createExecManager, type ExecManager } from '../exec.js'
import { createFsManager, type FsManager } from '../fs.js'
import type { CronScheduler } from '../cron/scheduler.js'
import { createGitManager, GitError, type GitManager } from '../git/runner.js'
import { deviceWorkspacePathFor } from '../hostAgent/deviceWorkspace.js'
import type { HostAgentManager, HostRemoteBridgeOptions } from '../hostAgent/manager.js'
import { createGitHubTaskStagingDraftExecutor } from '../hostAgent/stagingDraftExecutor.js'
import { SharedStateBoardCache } from '../hostAgent/stateBoardCache.js'
import { createSubtaskTriggerBackendFromHost, resolveNodeVersionFromRemote } from '../hostAgent/triggerWiring.js'
import { createBrokerHostAgentAndCron } from '../hostAgent/wireBroker.js'
import type { Logger } from '../log.js'
import type { LocalProjectsStore } from '../mesh/localProjects.js'
import { verifyAuthorizedBotLateralCaller } from '../mesh/peerAuthz.js'
import { createTaskRuntimePatchResolver } from './taskRuntimePatch.js'
import {
  createMeshClusterTransport,
  type MeshSubtaskPeerPool,
} from '../mesh/subtaskTransport.js'
import { createCodeReviewService, type CodeReviewService } from '../scm/codeReview.js'
import { createScmManager, type ScmManager } from '../scm/manager.js'
import { createAutopilotClientMessageId, createDeliveryAutopilot, isChatDiskStateIdle, type DeliveryAutopilot } from '../scm/deliveryAutopilot.js'
import { createBrokerMissionRunner, createBrokerMissionService, type MissionRunner, type MissionService } from '../mission/index.js'
import { createTaskBridgeServer, type TaskBridgeServer } from '../scm/taskBridge.js'
import { createTaskMonitor, type TaskMonitor } from '../scm/taskMonitor.js'
import { captureChatSessionDigest } from '../telemetry/sessionDigest.js'
import { createBrokerSudoBundle, type BrokerSudoBundle } from '../sudo/wireBroker.js'
import { createTerminalManager, type TerminalManager } from '../terminal.js'
import { createTmuxManager, type TmuxManager } from '../tmux.js'
import { createUpdater, type Updater } from '../updater.js'
import { createUsageReporter, type UsageReporter } from '../usage/reporter.js'
import { WindowsConPtySessionManager } from '../win/conptySessionManager.js'
import { unavailableRuntimeProvider, type BrokerClientOptions, type ClientTimeouts } from './clientTypes.js'
import { createEngineAuthProbeController, type EngineAuthProbeController } from './helloAndHeartbeat.js'

export type { EngineAuthProbeController }

export interface BrokerServices {
  tmux: TmuxManager
  exec: ExecManager
  terminal: TerminalManager
  fs: FsManager
  git: GitManager
  updater: Updater | null
  engines: EngineManager | null
  systemEngines: SystemEngineProbe | null
  engineLogin: EngineLoginManager
  authProbe: EngineAuthProbeController | null
  usage: UsageReporter | null
  agentConfig: AgentConfigManager | null
  chat: ChatManager | null
  subtaskIpc: SubtaskIpcServer | null
  scm: ScmManager | null
  taskMonitor: TaskMonitor | null
  deliveryAutopilot: DeliveryAutopilot | null
  codeReview: CodeReviewService | null
  taskBridge: TaskBridgeServer | null
  hostAgent: HostAgentManager | null
  botManager: BotManager | null
  missionRunner: MissionRunner | null
  missionService: MissionService | null
  cron: CronScheduler | null
  sudo: BrokerSudoBundle | null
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
  hostname?: string
  root: string | null
  localProjects?: LocalProjectsStore | null
  getWorkspaceAgentConfig?: () => import('../agentConfig/workspaceSync.js').WorkspaceAgentConfigService | null
  onAgentConfigChanged?: (rev: number) => void
  getMeshPeerPool?: () => MeshSubtaskPeerPool | null
  getWorkspace?: () => import('../workspace/runtime.js').WorkspaceRuntime | null
  hostAgentRemote?: HostRemoteBridgeOptions
  /** Zero-Hub：优先从本机 WorkspaceBlobStore 读取内容寻址 blob，脱离 Hub blobGet。 */
  getWorkspaceBlob?: (sha256: string) => Buffer | undefined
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
  /** mesh.v1：将设备级事件扇出到所有活跃 PeerSession（不影响旧 Hub 通道）。 */
  onFanoutChatEvent?: (body: BrokerEvtBody<'chat.event'>) => boolean
  onFanoutTaskSetupProgress?: (body: BrokerEvtBody<'task.setupProgress'>) => boolean
  onFanoutTaskRemoteStatus?: (body: BrokerEvtBody<'task.remoteStatus'>) => boolean
  onFanoutHostAgentEvent?: (body: BrokerEvtBody<'hostAgent.event'>) => boolean
  onFanoutBotEvent?: (body: BrokerEvtBody<'bot.event'>) => boolean
  onFanoutEnginesStatus?: (engines: import('@starhive/protocol').EngineStatusMap) => void
  onFanoutUpdateProgress?: (body: BrokerEvtBody<'update.progress'>) => boolean
  onFanoutUpdateFailed?: (body: BrokerEvtBody<'update.failed'>) => boolean
  getDirectReleaseToken?: () => string | undefined
  getDirectReleaseApiBaseUrl?: () => string | undefined
  getDirectReleaseFallbackProxyUrls?: () => readonly string[] | undefined
  onLocalUsageRecord?: (record: import('@starhive/protocol').UsageLedgerRecord) => void
  /** mesh.v1：多会话聚合 exec/terminal 视图，供 Updater drain 协同使用。 */
  totalActiveExecs?: () => number
  killAllSessionExecs?: (reason: import('@starhive/protocol').ExecExitReason) => void
  closeAllSessionTerminals?: (
    reason: import('@starhive/protocol').TermClosedReason,
    options?: { notify?: boolean },
  ) => void
  /** exit(75) 前优雅关闭监听端口（PeerServer / LocalWeb / ControlServer）。 */
  beforeUpdaterExit?: () => Promise<void>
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

  let agentConfigRef: AgentConfigManager | null = null
  const tmux: TmuxManager =
    process.platform === 'win32' && root !== null
      ? new WindowsConPtySessionManager({
          root,
          ...(options.commands !== undefined ? { commands: options.commands } : {}),
          managedBinDir: join(root, 'engines', 'bin'),
        })
      : createTmuxManager({
          socket: options.tmuxSocket,
          ...(options.commands !== undefined ? { commands: options.commands } : {}),
          ...(root !== null ? { managedBinDir: join(root, 'engines', 'bin') } : {}),
          resolveAgyConfigDir: () => {
            if (agentConfigRef === null) return null
            const rev = agentConfigRef.currentRev()
            const cfg = agentConfigRef.currentConfig()
            if (rev === null || rev <= 0 || cfg === null) return null
            if (cfg.systemEngines?.agy?.enabled === false) return null
            return agentConfigRef.configDirFor(rev, 'agy')
          },
          resolveEngineEnv: kind => agentConfigRef?.resolveTuiEnv(kind) ?? null,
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
    ...(root !== null ? { deniedRoots: [join(root, 'state')] } : {}),
    send: body => {
      params.sendEvent('fs.changed', body)
    },
    logger,
  })
  let chatRef: ChatManager | null = null
  let scmRef: ScmManager | null = null
  let hostAgentRef: HostAgentManager | null = null, botManagerRef: BotManager | null = null, missionRunnerRef: MissionRunner | null = null, missionServiceRef: MissionService | null = null
  const sharedBoardCache = root !== null ? new SharedStateBoardCache() : undefined
  const git = createGitManager({
    env: toolsEnv,
    home,
    ...(root !== null ? { worktreesDir: join(root, 'worktrees'), deniedRoots: [join(root, 'state')], allowedRoots: [deviceWorkspacePathFor(root)] } : {}),
    beforeCheckout: async checkoutRoot => {
      if (chatRef !== null && (await chatRef.hasRunningChatInCheckout(checkoutRoot))) {
        throw new GitError('CONFLICT', '当前工作区存在运行中的对话，请先暂停或新建独立 Task')
      }
    },
    onBranchChanged: async (wtRoot, branch) => {
      await chatRef?.syncWorktreeBranch(wtRoot, branch).catch(() => undefined)
    },
    resolveGitAuth: async (repoRoot, remoteName) =>
      scmRef !== null ? scmRef.resolveGitAuth(repoRoot, remoteName) : null,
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
          ...(params.getDirectReleaseToken !== undefined
            ? { getDirectReleaseToken: params.getDirectReleaseToken }
            : {}),
          ...(params.getDirectReleaseApiBaseUrl !== undefined
            ? { getDirectReleaseApiBaseUrl: params.getDirectReleaseApiBaseUrl }
            : {}),
          ...(params.getDirectReleaseFallbackProxyUrls !== undefined
            ? { getDirectReleaseFallbackProxyUrls: params.getDirectReleaseFallbackProxyUrls }
            : {}),
          send: {
            progress: body => {
              params.sendEvent('update.progress', body)
              params.onFanoutUpdateProgress?.(body)
            },
            failed: body => {
              params.sendEvent('update.failed', body)
              params.onFanoutUpdateFailed?.(body)
            },
          },
          exec: {
            activeCount: () => exec.activeCount() + (params.totalActiveExecs?.() ?? 0),
            killAll: reason => {
              exec.killAll(reason)
              params.killAllSessionExecs?.(reason)
            },
          },
          terminal: {
            closeAll: (reason, opts) => {
              terminal.closeAll(reason, opts)
              params.closeAllSessionTerminals?.(reason, opts)
            },
          },
          hostAgent: {
            activeCount: () => (hostAgentRef?.activeTurnCount() ?? 0) + (botManagerRef?.activeTurnCount() ?? 0),
            isBusy: () => (hostAgentRef?.isBusy() ?? false) || (botManagerRef?.isBusy() ?? false),
            drainAndFreeze: async input => {
              await Promise.all([hostAgentRef?.drainAndStop(input) ?? Promise.resolve(), botManagerRef?.drainAndStop(input) ?? Promise.resolve()])
            },
          },
          ...(options.updaterTimeouts !== undefined ? { timeouts: options.updaterTimeouts } : {}),
          ...(params.beforeUpdaterExit !== undefined ? { beforeExit: params.beforeUpdaterExit } : {}),
          ...(options.updaterExit !== undefined ? { exit: options.updaterExit } : {}),
          logger,
        })

  let enginesRef: EngineManager | null = null
  let triggerAuthProbe: (() => void) | undefined
  const systemEngines =
    options.systemEngines !== undefined
      ? options.systemEngines
      : options.toolsDetector !== undefined
        ? null
        : createSystemEngineProbe({
            env: toolsEnv,
            logger,
            onStatus: (engine, status, binPath) => { enginesRef?.setSystemStatus(engine, status, binPath) },
            onUpdated: () => triggerAuthProbe?.(),
          })
  const engines =
    options.engines ??
    (root === null
      ? null
      : createEngineManager({
          root,
          ...(isEnginePlatform(platform) ? { platform } : {}),
          ...(systemEngines !== null ? { getProxyEnv: () => systemEngines.proxyEnv() } : {}),
          logger,
        }))
  enginesRef = engines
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
          requestBlob: async (sha256, offset, length) => {
            const localBuf = params.getWorkspaceBlob?.(sha256)
            if (localBuf !== undefined) {
              const slice = localBuf.subarray(offset, offset + length)
              return {
                data: slice.toString('base64'),
                eof: offset + slice.length >= localBuf.length,
                totalSize: localBuf.length,
              }
            }
            return params.request('agentConfig.blobGet', { sha256, offset, length })
          },
          onApplied: () => { hostAgentRef?.onAgentConfigApplied(); botManagerRef?.onAgentConfigApplied() },
          logger,
        })
  agentConfigRef = agentConfig
  engines?.onChange(map => {
    if (params.hasFeature('engines.v1')) {
      params.sendEvent('engines.status', { engines: map })
    }
    params.onFanoutEnginesStatus?.(map)
  })

  const engineLogin = createEngineLoginManager({
    home,
    toolsEnv,
    engines,
    systemEngines,
    logger,
  })

  const authProbe = createEngineAuthProbeController(engines, home, toolsEnv, logger)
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
  const publishTaskRemoteStatus = (body: BrokerEvtBody<'task.remoteStatus'>): boolean => {
    if (botManagerRef !== null) void botManagerRef.onTaskRemoteStatus(body.chatId, body.status).catch(() => undefined); else hostAgentRef?.onTaskRemoteStatus(body.chatId, body.status)
    void missionRunnerRef?.onTaskRemoteStatus(body.chatId, body.status).catch(() => undefined)
    const hubSent = hasScmV1(params.getNegotiated()) ? params.sendEvent('task.remoteStatus', body) : false
    const peerSent = params.onFanoutTaskRemoteStatus?.(body) ?? false
    return hubSent || peerSent
  }
  const scm: ScmManager | null =
    root === null
      ? null
      : createScmManager({
          brokerRoot: root,
          getGit: () => git,
          getProxyEnv: async () => {
            const probed = await systemEngines?.proxyEnv().catch(() => ({}))
            return { ...toolsEnv, ...probed }
          },
          onRemoteStatusUpdated: (chatId, remoteStatus) => {
            chatRef?.invalidateChatSummary?.(chatId)
            publishTaskRemoteStatus({ chatId, status: remoteStatus })
          },
        })
  scmRef = scm
  let taskMonitorRef: TaskMonitor | null = null
  const deliveryAutopilot: DeliveryAutopilot | null =
    root === null || scm === null
      ? null
      : createDeliveryAutopilot({
          brokerRoot: root,
          scm,
          getGit: () => git,
          getChatBridge: () =>
            chatRef === null
              ? null
              : {
                  isChatIdleAndReady: chatId => isChatDiskStateIdle(root, chatId),
                  sendAutopilotPrompt: async (chatId, prompt) => {
                    const clientMessageId = createAutopilotClientMessageId()
                    if (chatRef?.sendSystemPrompt !== undefined) {
                      await chatRef.sendSystemPrompt({ chatId, clientMessageId, text: prompt })
                      return
                    }
                    await chatRef?.dispatch('chat.send', { chatId, clientMessageId, input: { kind: 'prompt', text: prompt }, clientProto: 3 })
                  },
                  invalidateChatSummary: chatId => {
                    chatRef?.invalidateChatSummary?.(chatId)
                  },
                },
          sendTaskRemoteStatus: publishTaskRemoteStatus,
          scheduleRefresh: (chatId, delayMs) => {
            taskMonitorRef?.scheduleRefresh(chatId, delayMs)
          },
          logger,
        })
  const taskMonitor: TaskMonitor | null =
    root === null || scm === null
      ? null
      : createTaskMonitor({
          brokerRoot: root,
          scm,
          getGit: () => git,
          sendTaskRemoteStatus: publishTaskRemoteStatus,
          onStatusPolled:
            deliveryAutopilot !== null
              ? (chatId, status, commit) => deliveryAutopilot.onRemoteStatus(chatId, status, commit)
              : undefined,
          onRemoteStatusChanged: chatId => {
            chatRef?.invalidateChatSummary?.(chatId)
          },
          isConnected: () => params.getNegotiated().length > 0,
          logger,
        })
  taskMonitorRef = taskMonitor
  const sudo: BrokerSudoBundle | null = root === null ? null : createBrokerSudoBundle({ root, selfDeviceId: credentials.deviceId, selfHostname: params.hostname ?? credentials.deviceId, getWorkspaceView: () => { const ws = params.getWorkspace?.() ?? null; return ws === null ? { selfRole: 'root', isTrusted: true, members: [] } : { selfRole: ws.getRoleOf(credentials.deviceId), isTrusted: ws.isTrusted, members: ws.listMembers().map(m => ({ deviceId: m.deviceId, hostname: m.label || m.deviceId, role: m.role })) } }, getPeerPool: () => params.getMeshPeerPool?.() ?? null, logger })
  let subtaskIpcRef: SubtaskIpcServer | null = null
  let clusterTransportRef: ClusterTransport | null = null
  const mcpNodePath = options.chat?.nodePath ?? process.execPath
  const mcpEntryPath =
    options.chat?.agentHostEntry ?? (root !== null ? join(root, 'current', 'main.mjs') : '')
  const runtimeProvider = options.chat?.runtimeProvider ?? agentConfig ?? unavailableRuntimeProvider
  const codeReview: CodeReviewService | null = root === null ? null : createCodeReviewService({ brokerRoot: root, getGit: () => git, runtimeProvider, logger })
  const taskBridge: TaskBridgeServer | null =
    root === null || scm === null
      ? null
      : createTaskBridgeServer({
          brokerRoot: root,
          scm,
          getGit: () => git,
          getTaskMonitor: () => taskMonitor,
          getDeliveryAutopilot: () => deliveryAutopilot,
          getCodeReview: () => codeReview,
          ...(options.chat?.nodePath !== undefined ? { nodePath: options.chat.nodePath } : {}),
          logger,
        })
  const getSubtaskTriggers = () => createSubtaskTriggerBackendFromHost(() => hostAgentRef, nodeId => resolveNodeVersionFromRemote(params.hostAgentRemote, nodeId) ?? (nodeId === undefined || nodeId === credentials.deviceId ? version : null))
  const chat =
    root === null
      ? null
      : createChatManager({
          root,
          home,
          selfNodeId: credentials.deviceId,
          callClusterNode: (targetNodeId, op, body) => {
            if (clusterTransportRef === null) {
              return Promise.reject(new Error('cluster transport is not initialized'))
            }
            return clusterTransportRef.callNode(targetNodeId, op, body)
          },
          subtaskRuntimeFor: (chatId, meta) => {
            if (meta.cronScout === true) return { env: { STARHIVE_CRON_SCOUT: '1' } }
            const taskMetaEnv: Record<string, string> = meta.kind === 'task'
              ? {
                  STARHIVE_TASK_INTENT: meta.taskIntent ?? 'execute',
                  ...(meta.taskKind !== undefined ? { STARHIVE_TASK_KIND: meta.taskKind } : {}),
                  ...(meta.missionId !== undefined ? { STARHIVE_MISSION_ID: meta.missionId } : {}),
                }
              : {}
            if (meta.parentTask !== undefined) {
              return { env: { ...taskMetaEnv, STARHIVE_SUBTASK_PARENT: `${meta.parentTask.parent.projectPath}:${meta.parentTask.parent.chatId}` } }
            }
            if (subtaskIpcRef === null) return null
            const env: Record<string, string> = { STARHIVE_TASK_IPC: subtaskIpcRef.socketPath, STARHIVE_TASK_TOKEN: subtaskIpcRef.issueToken(chatId), ...taskMetaEnv }
            const acpMcpServer = mcpEntryPath.length > 0
              ? { name: 'starhive-tasks', command: mcpNodePath, args: [mcpEntryPath, 'task-mcp'], env: Object.entries(env).map(([name, value]) => ({ name, value })) }
              : undefined
            return { env, ...(acpMcpServer !== undefined ? { acpMcpServer } : {}) }
          },
          runtimeProvider,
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
          git,
          tmux,
          env: toolsEnv,
          sink: {
            sendEvent: body => {
              if (botManagerRef !== null) void botManagerRef.onChatEvent(body).catch(() => undefined); else hostAgentRef?.onChatEvent(body)
              void missionRunnerRef?.onChatEvent(body).catch(() => undefined)
              const hubSent = params.sendEvent('chat.event', body)
              const peerSent = params.onFanoutChatEvent?.(body) ?? false
              return hubSent || peerSent
            },
            sendTaskSetupProgress: body => {
              const hubSent = hasTasksV1(params.getNegotiated())
                ? params.sendEvent('task.setupProgress', body)
                : false
              const peerSent = params.onFanoutTaskSetupProgress?.(body) ?? false
              return hubSent || peerSent
            },
            onChatsChanged: () => { sharedBoardCache?.invalidateBoard(); params.onChatsChanged?.() },
          },
          systemEnginesAllowed: () => hasEnginesV2(params.getNegotiated()),
          lazyEventsAllowed: () => hasChatLazyV1(params.getNegotiated()),
          tasksAllowed: () => hasTasksV1(params.getNegotiated()),
          ...(taskMonitor !== null
            ? { checkRemoteMerged: meta => taskMonitor.checkRemoteMerged(meta) }
            : {}),
          ...(scm !== null
            ? {
                getProjectTaskDefaults: projectPath => scm.getProjectTaskDefaults(projectPath),
                getNodeDeliveryDefaults: () =>
                  scm
                    .nodeDeliveryGet()
                    .then(d => d.deliveryDefaults)
                    .catch(() => undefined),
                isProjectScmBound: projectPath => scm.isProjectScmBound(projectPath),
                executeStagingDraft: createGitHubTaskStagingDraftExecutor({ getScm: () => scm }),
              }
            : {}),
          worktreesDir: join(root, 'worktrees'),
          resolveTaskRuntimePatch: createTaskRuntimePatchResolver({ scm, taskBridge, sudoBridge: sudo?.sudoBridge ?? null, readProjectMemoryIndex: projectPath => hostAgentRef?.memoryStore.readIndex({ kind: 'project', projectPath }) }),
          onChatInterrupt: chatId => { const t = getSubtaskTriggers(); if (t !== null) cleanupSelfWakeupsOnUserActivity(t, chatId, '用户中断对话，自动取消自唤醒'); return deliveryAutopilot?.onUserInterrupt(chatId) },
          onUserChatSend: chatId => { const t = getSubtaskTriggers(); if (t !== null) cleanupSelfWakeupsOnUserActivity(t, chatId) },
          onChatClosed: chatId => { taskBridge?.revokeForChat(chatId); subtaskIpcRef?.revokeToken(chatId); sudo?.sudoBridge.revokeForChat(chatId); const t = getSubtaskTriggers(); if (t !== null) cleanupChatTriggersOnClose(t, chatId); queueMicrotask(() => { try { captureChatSessionDigest(root, chatId, { deviceId: credentials.deviceId }) } catch { /* best-effort */ } }) },
          onChatArchived: chatId => { if (botManagerRef !== null) void botManagerRef.onTaskArchived(chatId).catch(() => undefined); else hostAgentRef?.onTaskArchived(chatId); void missionRunnerRef?.onTaskArchived(chatId).catch(() => undefined); queueMicrotask(() => { try { captureChatSessionDigest(root, chatId, { deviceId: credentials.deviceId }) } catch { /* best-effort */ } }) },
          onTaskRecyclePolicyChanged: (chatId, policy) => { if (botManagerRef !== null) void botManagerRef.onTaskRecyclePolicyChanged(chatId, policy).catch(() => undefined); else hostAgentRef?.onTaskRecyclePolicyChanged(chatId, policy) },
          onTaskWorkspacePromoted: chatId => { taskMonitorRef?.triggerForChat(chatId) },
          onTaskCopyApplied: chatId => { if (botManagerRef !== null) void botManagerRef.onTaskCopyApplied(chatId).catch(() => undefined); else hostAgentRef?.onTaskCopyApplied(chatId); void missionRunnerRef?.onTaskCopyApplied(chatId).catch(() => undefined) },
          onTaskStalled: notice => { if (botManagerRef !== null) void botManagerRef.onTaskStalled(notice).catch(() => undefined); else hostAgentRef?.onTaskStalled(notice) },
          getTaskAutoRecycleAt: chatId => botManagerRef?.getTaskAutoRecycleAt(chatId) ?? hostAgentRef?.getTaskAutoRecycleAt(chatId),
          ...(options.chat?.launcher === undefined && options.chat?.agentHostEntry === undefined
            ? { brokerVersion: version }
            : {}),
          ...(usage !== null || params.onLocalUsageRecord !== undefined
            ? {
                onUsage: record => {
                  usage?.record(record)
                  params.onLocalUsageRecord?.(record)
                },
              }
            : {}),
          logger,
          random,
        })
  chatRef = chat

  const clusterTransport: ClusterTransport = createMeshClusterTransport({
    selfNodeId: credentials.deviceId,
    getSelfHostname: () => params.hostname ?? credentials.deviceId,
    listLocalProjects: () => params.localProjects?.list() ?? [],
    getPeerPool: () => params.getMeshPeerPool?.() ?? null,
    fallbackGateway: {
      hasSubtasks: () => hasSubtasksV1(params.getNegotiated()),
      async listProjects() {
        const res = await params.request('cluster.projects', {})
        return res.projects
      },
      async callNode(targetNodeId, op, body) {
        const res = await params.request('cluster.nodeCall', { targetNodeId, op, body })
        return res.result
      },
    },
    logger,
  })
  clusterTransportRef = clusterTransport

  const subtaskIpc: SubtaskIpcServer | null =
    root === null || chat === null
      ? null
      : createSubtaskIpcServer({
          root,
          local: {
            dispatch: (op, body) => chat.dispatch(op, body),
            attachSubtaskLink: (parentChatId, link) => { if (chat.attachSubtaskLink === undefined) throw new Error('chat manager does not support attachSubtaskLink'); return chat.attachSubtaskLink(parentChatId, link) },
            updateSubtaskLinkSnapshot: (parentChatId, linkId, patch) => chat.updateSubtaskLinkSnapshot === undefined ? Promise.resolve() : chat.updateSubtaskLinkSnapshot(parentChatId, linkId, patch),
            emitWorkspacePromotionRequest: (chatId, event) => { if (chat.appendAndEmitEvent === undefined) throw new Error('chat manager does not support appendAndEmitEvent'); return chat.appendAndEmitEvent(chatId, event) },
          },
          transport: clusterTransport,
          getTriggers: getSubtaskTriggers,
          getMissionService: () => missionServiceRef,
          logger,
        })
  subtaskIpcRef = subtaskIpc

  let botBundleRef: BrokerBotBundle | null = null
  const hostBundle = root === null ? null : createBrokerHostAgentAndCron({
    root, homeDir: params.home, brokerVersion: version, getChat: () => chatRef, git, getScm: () => scmRef, getDeliveryAutopilot: () => deliveryAutopilot, getMissionService: () => missionServiceRef,
    onTriggerTaskMonitorRepo: repo => taskMonitorRef?.triggerForRepo(repo), onTriggerTaskMonitorChat: chatId => taskMonitorRef?.triggerForChat(chatId), agentConfig, logger, getProxyEnv: () => systemEngines?.proxyEnv() ?? Promise.resolve({}),
    localProjects: params.localProjects ?? null, getNegotiated: params.getNegotiated, sendEvent: params.sendEvent,
    ...(sharedBoardCache !== undefined ? { sharedBoardCache } : {}),
    ...(params.getWorkspaceAgentConfig !== undefined ? { getWorkspaceAgentConfig: params.getWorkspaceAgentConfig } : {}),
    ...(params.onAgentConfigChanged !== undefined ? { onAgentConfigChanged: params.onAgentConfigChanged } : {}),
    ...(params.hostname !== undefined ? { hostname: params.hostname } : {}),
    ...(params.hostAgentRemote !== undefined ? { remote: { ...params.hostAgentRemote, isAuthorizedBotCaller: input => { const ws = params.getWorkspace?.() ?? null; return ws !== null && verifyAuthorizedBotLateralCaller({ workspace: ws, selfDeviceId: params.hostAgentRemote!.selfDeviceId, ...input }).allowed } } } : {}),
    ...(params.onFanoutHostAgentEvent !== undefined ? { onFanoutHostAgentEvent: params.onFanoutHostAgentEvent } : {}),
    getBotCollaboration: () => botManagerRef?.getCollaborationBridge() ?? null, getFlowCronBridge: () => botBundleRef?.deviceCronCompatBridge ?? null, getFlowToolsContext: () => botBundleRef !== null ? { botId: hostBotIdForDevice(credentials.deviceId), botKind: 'host', isTrustedNode: false, store: botBundleRef.flowStore, engine: botBundleRef.flowEngine } : null,
    hostBotId: hostBotIdForDevice(credentials.deviceId), listActiveScenarioBotIds: () => botManagerRef?.listActiveScenarioBotIds() ?? new Set<string>(),
    getIdeaStore: () => botBundleRef?.ideaStore ?? null, getTelemetryRoutingContext: () => botBundleRef?.telemetryRoutingContext ?? null,
    onFlowEventTrigger: (event, scope) => { void botBundleRef?.flowEngine.emitEvent(event, { deviceId: credentials.deviceId, ...(scope.kind === 'project' ? { projectPath: scope.projectPath } : {}) }) },
  })
  const hostAgent = hostBundle?.hostAgent ?? null, cron = hostBundle?.cron ?? null; hostAgentRef = hostAgent; const wsForBots = params.getWorkspace?.() ?? null
  botBundleRef = root !== null && wsForBots !== null ? createBrokerBotBundle({ root, selfDeviceId: credentials.deviceId, hostname: params.hostname ?? credentials.deviceId, homeDir: params.home, workspace: wsForBots, getChat: () => chatRef, git, getScm: () => scmRef, getDeliveryAutopilot: () => deliveryAutopilot, getMissionService: () => missionServiceRef, onTriggerTaskMonitorRepo: repo => taskMonitorRef?.triggerForRepo(repo), onTriggerTaskMonitorChat: chatId => taskMonitorRef?.triggerForChat(chatId), agentConfig, localProjects: params.localProjects ?? null, ...(sharedBoardCache !== undefined ? { sharedBoardCache } : {}), ...(params.getWorkspaceAgentConfig !== undefined ? { getWorkspaceAgentConfig: params.getWorkspaceAgentConfig } : {}), ...(params.onAgentConfigChanged !== undefined ? { onAgentConfigChanged: params.onAgentConfigChanged } : {}), getDeviceHostAgent: () => hostAgentRef, getPeerPool: () => params.getMeshPeerPool?.() ?? null, ...(params.hostAgentRemote !== undefined ? { remote: params.hostAgentRemote } : {}), getProxyEnv: () => systemEngines?.proxyEnv() ?? Promise.resolve({}), ...(params.onFanoutBotEvent !== undefined ? { onFanoutBotEvent: params.onFanoutBotEvent } : {}), logger }) : null
  const botManager = botBundleRef?.manager ?? null; botManagerRef = botManager
  const onPlanRecyclePolicyChanged = (chatId: string, policy: import('@starhive/protocol').TaskRecyclePolicy): void => { if (botManagerRef !== null) void botManagerRef.onTaskRecyclePolicyChanged(chatId, policy).catch(() => undefined); else hostAgentRef?.onTaskRecyclePolicyChanged(chatId, policy) }
  const missionCommon = { brokerRoot: root ?? '', selfDeviceId: credentials.deviceId, ...(params.hostname !== undefined ? { hostname: params.hostname } : {}), getChat: () => chatRef, getGit: () => git, getHostAgent: () => hostAgentRef, getBotManager: () => botManagerRef, getTaskMonitor: () => taskMonitorRef, ...(scmRef !== null ? { getProjectTaskDefaults: (projectPath: string) => scmRef!.getProjectTaskDefaults(projectPath) } : {}), listManagedProjects: () => params.localProjects?.list().map(p => p.path) ?? [], assertBotTargetAllowed: (botId: string, targetDeviceId: string, projectPath: string) => botManagerRef?.assertBotTargetAllowed(botId, targetDeviceId, projectPath), onPlanRecyclePolicyChanged, logger }
  const missionRunner = root !== null ? createBrokerMissionRunner(missionCommon) : null; missionRunnerRef = missionRunner
  const missionService = root !== null && missionRunner !== null ? createBrokerMissionService({ ...missionCommon, runner: missionRunner }) : null; missionServiceRef = missionService
  return { tmux, exec, terminal, fs, git, updater, engines, systemEngines, engineLogin, authProbe, usage, agentConfig, chat, subtaskIpc, scm, taskMonitor, deliveryAutopilot, codeReview, taskBridge, hostAgent, botManager, missionRunner, missionService, cron, sudo }
}

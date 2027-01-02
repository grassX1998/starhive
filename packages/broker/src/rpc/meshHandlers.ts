import {
  isHiddenSystemWorkspacePath,
  type BrokerFeature,
  type BrokerRequestFrame,
  type NodeWebConfig,
} from '@starhive/protocol'

import type { AccountService } from '../accounts/service.js'
import type { WorkspaceAgentConfigService } from '../agentConfig/workspaceSync.js'
import type { Logger } from '../log.js'
import type { LocalProjectsStore } from '../mesh/localProjects.js'
import type { LocalUsageStore } from '../mesh/localUsage.js'
import { issueDshBrowserCookie } from '../proxy/dshCookieIssuer.js'
import type { BrokerTailnetPolicyService } from '../tailnet/index.js'
import type { SudoService } from '../sudo/service.js'
import { handleTelemetryPullClusters } from '../telemetry/pullServer.js'
import { UpdateGuardError, UpdateInProgressError, UpdateInvalidError, type Updater } from '../updater.js'
import type { WorkspaceRuntime } from '../workspace/runtime.js'
import { BrokerRequestError } from './router.js'

export interface WebConfigController {
  getConfig(): { config: NodeWebConfig; urls: string[] }
  setConfig(patch: Partial<NodeWebConfig>): Promise<{ config: NodeWebConfig; urls: string[] }>
}

export interface MeshRpcContext {
  negotiated: readonly BrokerFeature[]
  projects: LocalProjectsStore | null
  localUsage: LocalUsageStore | null
  webController?: WebConfigController | null
  /** 仅 PeerSession（具备远端对等设备身份）启用 tailnet.policy.* 与 broker.directUpdate。 */
  peerDeviceId?: string
  peerRole?: string
  isRemote?: boolean
  tailnetPolicy?: BrokerTailnetPolicyService | null
  workspace?: WorkspaceRuntime | null
  workspaceAgentConfig?: WorkspaceAgentConfigService | null
  /** 可选：受控 Bot（enforceScope=true）调用时的项目可见性过滤谓词。 */
  isProjectAllowed?: (projectPath: string) => boolean
  updater?: Updater | null
  sudoService?: SudoService | null
  accountService?: AccountService | null
  brokerRoot?: string | null
  selfDeviceId?: string
  homeDir?: string
  logger?: Logger
}

const CORE_MESH_OPS = new Set<string>([
  'projects.list',
  'projects.add',
  'projects.remove',
  'usage.query',
  'node.webConfig.get',
  'node.webConfig.set',
])

const PEER_EXTENDED_MESH_OPS = new Set<string>([
  'tailnet.policy.get',
  'tailnet.policy.validate',
  'tailnet.policy.publish',
  'tailnet.policy.rollback',
  'tailnet.policy.simulate',
  'tailnet.issueClientPreAuthKey',
  'broker.directUpdate',
  'agentConfig.syncSkillSource',
  'agentConfig.fetchSkillSource',
  'agentConfig.fetchSkillBlob',
  'sudo.status',
  'sudo.exec',
  'sudo.audit',
  'telemetry.pullClusters',
  'proxy.issueUpstreamAuth',
  'account.lend',
  'account.status',
  'account.revoke',
  'account.adoptLocal',
])

/** 判断请求 op 是否属于 mesh.v1 RPC 族（含或不含 Peer 专属控制 op）。 */
export function isMeshRpcOp(op: string, includePeerOnly = false): boolean {
  if (CORE_MESH_OPS.has(op)) return true
  return includePeerOnly && PEER_EXTENDED_MESH_OPS.has(op)
}

/**
 * 统一分发 `mesh.v1` RPC（本地项目、本地用量查询、本地 Web 开关，以及 Peer 专属的
 * Tailnet 策略与节点直连更新）。
 */
export async function dispatchMeshRequest(
  frame: BrokerRequestFrame,
  ctx: MeshRpcContext,
): Promise<unknown> {
  switch (frame.op) {
    case 'projects.list': {
      const all = (ctx.projects?.list() ?? []).filter(p => !isHiddenSystemWorkspacePath(p.path))
      return {
        projects:
          ctx.isProjectAllowed !== undefined ? all.filter(p => ctx.isProjectAllowed!(p.path)) : all,
      }
    }
    case 'projects.add': {
      if (ctx.projects === null) {
        throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', 'local projects store unavailable')
      }
      if (isHiddenSystemWorkspacePath(frame.body.path)) {
        throw new BrokerRequestError('BAD_REQUEST', '内部隐藏系统工作区不允许注册为常规项目')
      }
      const { project } = ctx.projects.add(frame.body.path)
      return { project }
    }
    case 'projects.remove': {
      if (ctx.projects === null) {
        throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', 'local projects store unavailable')
      }
      ctx.projects.remove(frame.body.path)
      return {}
    }
    case 'usage.query': {
      const records =
        ctx.localUsage === null ? [] : await ctx.localUsage.query(frame.body.sinceMs)
      return { records }
    }
    case 'node.webConfig.get': {
      const ctrl = ctx.webController
      if (ctrl === null || ctrl === undefined) {
        throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', 'local web controller unavailable')
      }
      return ctrl.getConfig()
    }
    case 'node.webConfig.set': {
      assertMemberCaller(ctx, '修改节点 Web 服务配置')
      const ctrl = ctx.webController
      if (ctrl === null || ctrl === undefined) {
        throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', 'local web controller unavailable')
      }
      return ctrl.setConfig(frame.body)
    }
    case 'tailnet.policy.get':
      return requireTailnetPolicy(ctx).getState()
    case 'tailnet.policy.validate':
      return requireTailnetPolicy(ctx).validate(frame.body.model)
    case 'tailnet.policy.publish':
      assertMemberCaller(ctx, '发布域内网络策略')
      return requireTailnetPolicy(ctx).publish(frame.body, ctx.peerDeviceId ?? '')
    case 'tailnet.policy.rollback':
      assertMemberCaller(ctx, '回滚域内网络策略')
      return requireTailnetPolicy(ctx).rollback(frame.body, ctx.peerDeviceId ?? '')
    case 'tailnet.policy.simulate':
      return requireTailnetPolicy(ctx).simulate(frame.body)
    case 'tailnet.issueClientPreAuthKey':
      assertMemberCaller(ctx, '签发客户端 Tailnet 一次性入网凭证')
      return requireTailnetPolicy(ctx).issueClientPreAuthKey(
        frame.body,
        ctx.peerDeviceId ?? ctx.selfDeviceId ?? '',
      )
    case 'broker.directUpdate': {
      assertMemberCaller(ctx, '触发节点直连更新')
      if (ctx.updater === null || ctx.updater === undefined) {
        throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', 'broker updater is unavailable')
      }
      try {
        ctx.updater.startDirect(frame.body)
      } catch (error) {
        if (error instanceof UpdateGuardError) {
          ctx.logger?.warn(
            `rejected broker.directUpdate from ${ctx.peerDeviceId ?? 'local'} to ${frame.body.version}: [${error.code}] ${error.message}`,
          )
          throw new BrokerRequestError(error.code, error.message)
        }
        if (error instanceof UpdateInProgressError) {
          throw new BrokerRequestError('CONFLICT', error.message)
        }
        if (error instanceof UpdateInvalidError) {
          throw new BrokerRequestError('BAD_REQUEST', error.message)
        }
        throw error
      }
      return {}
    }
    case 'agentConfig.syncSkillSource': {
      const svc = requireMemberSkillSyncPeer(ctx, frame.op)
      return svc.syncSkillSource(frame.body.sourceId)
    }
    case 'agentConfig.fetchSkillSource': {
      const svc = requireMemberSkillSyncPeer(ctx, frame.op)
      return svc.fetchSkillSourceReadOnly(frame.body)
    }
    case 'agentConfig.fetchSkillBlob': {
      const svc = requireMemberSkillSyncPeer(ctx, frame.op)
      return svc.fetchSkillBlob(frame.body)
    }
    case 'sudo.status': {
      const svc = requireSudoService(ctx)
      return svc.getStatus()
    }
    case 'sudo.exec': {
      assertMemberCaller(ctx, '执行免密 sudo 命令')
      const svc = requireSudoService(ctx)
      return svc.exec(frame.body, {
        deviceId: ctx.peerDeviceId ?? 'local',
        role: ctx.peerRole ?? 'root',
        isRemote: ctx.isRemote !== false,
      })
    }
    case 'sudo.audit': {
      assertMemberCaller(ctx, '查询 sudo 审计日志')
      const svc = requireSudoService(ctx)
      return svc.listAudit(frame.body.limit)
    }
    case 'telemetry.pullClusters': {
      assertMemberCaller(ctx, '拉取节点遥测聚类摘要')
      const brokerRoot = ctx.brokerRoot ?? ctx.workspace?.root ?? null
      const selfDeviceId = ctx.selfDeviceId ?? ctx.workspace?.deviceId
      if (brokerRoot === null || selfDeviceId === undefined || selfDeviceId.length === 0) {
        throw new BrokerRequestError(
          'UNSUPPORTED_BY_DEVICE',
          'telemetry pull service unavailable on this node',
        )
      }
      return handleTelemetryPullClusters({
        brokerRoot,
        selfDeviceId,
        ...(ctx.homeDir !== undefined ? { homeDir: ctx.homeDir } : {}),
        body: frame.body,
      })
    }
    case 'proxy.issueUpstreamAuth': {
      assertMemberCaller(ctx, '签发上游反代短效鉴权凭据')
      const selfDeviceId = ctx.selfDeviceId ?? ctx.workspace?.deviceId ?? 'local'
      return issueDshBrowserCookie({
        authority: frame.body.authority,
        ...(frame.body.dshHome !== undefined ? { dshHome: frame.body.dshHome } : {}),
        ...(ctx.homeDir !== undefined ? { homeDir: ctx.homeDir } : {}),
        brokerRoot: ctx.brokerRoot ?? ctx.workspace?.root ?? null,
        selfDeviceId,
      })
    }
    case 'account.lend': {
      assertMemberCaller(ctx, '跨机借用订阅账号短期凭据')
      const svc = requireAccountService(ctx)
      return svc.handlePeerLend(ctx.peerDeviceId ?? '', frame.body)
    }
    case 'account.status': {
      assertMemberCaller(ctx, '查询订阅账号运行态')
      const svc = requireAccountService(ctx)
      return svc.handlePeerStatus(ctx.peerDeviceId ?? '', frame.body)
    }
    case 'account.revoke': {
      assertMemberCaller(ctx, '撤回本地账号租约')
      const svc = requireAccountService(ctx)
      return svc.handlePeerRevoke(ctx.peerDeviceId ?? '', frame.body)
    }
    case 'account.adoptLocal': {
      assertMemberCaller(ctx, '一键纳管本机订阅账号')
      const svc = requireAccountService(ctx)
      return svc.handlePeerAdoptLocal(frame.body)
    }
    default:
      throw new BrokerRequestError('BAD_REQUEST', `unsupported mesh op: ${frame.op}`)
  }
}

function assertMemberCaller(ctx: MeshRpcContext, actionLabel: string): void {
  const caller = ctx.peerDeviceId ?? ''
  if (ctx.isRemote !== false && (ctx.peerRole === 'revoked' || ctx.peerRole === 'unknown')) {
    throw new BrokerRequestError('UNAUTHORIZED', `设备 ${caller} 已吊销或未授权，无权${actionLabel}`)
  }
  const ws = ctx.workspace
  if (ws === null || ws === undefined) return
  if (!ws.isMember(caller)) {
    throw new BrokerRequestError('UNAUTHORIZED', `设备 ${caller} 已吊销或未授权，无权${actionLabel}`)
  }
}

function requireMemberSkillSyncPeer(
  ctx: MeshRpcContext,
  op: string,
): WorkspaceAgentConfigService {
  const ws = ctx.workspace
  const caller = ctx.peerDeviceId ?? ''
  if (ws === null || ws === undefined) {
    throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', 'workspace runtime unavailable')
  }
  if (!ws.isMember(caller)) {
    throw new BrokerRequestError(
      'UNAUTHORIZED',
      `设备 ${caller} 已吊销或未授权，无权调用 ${op}`,
    )
  }
  const svc = ctx.workspaceAgentConfig
  if (svc === null || svc === undefined) {
    throw new BrokerRequestError(
      'UNSUPPORTED_BY_DEVICE',
      'workspace agentConfig service unavailable on this node',
    )
  }
  return svc
}

function requireTailnetPolicy(ctx: MeshRpcContext): BrokerTailnetPolicyService {
  const svc = ctx.tailnetPolicy
  if (svc === null || svc === undefined) {
    throw new BrokerRequestError(
      'UNSUPPORTED_BY_DEVICE',
      'tailnet-admin capability unavailable on this node',
    )
  }
  return svc
}

function requireSudoService(ctx: MeshRpcContext): SudoService {
  const svc = ctx.sudoService
  if (svc === null || svc === undefined) {
    throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', 'sudo capability unavailable on this node')
  }
  return svc
}

function requireAccountService(ctx: MeshRpcContext): AccountService {
  const svc = ctx.accountService
  if (svc === null || svc === undefined) {
    throw new BrokerRequestError(
      'UNSUPPORTED_BY_DEVICE',
      'subscription account lending service unavailable on this node',
    )
  }
  return svc
}

import {
  hasMeshV1,
  type BrokerFeature,
  type BrokerRequestFrame,
  type NodeWebConfig,
} from '@starhive/protocol'

import type { LocalProjectsStore } from '../mesh/localProjects.js'
import type { LocalUsageStore } from '../mesh/localUsage.js'
import type { BrokerTailnetPolicyService } from '../tailnet/index.js'
import { UpdateInProgressError, UpdateInvalidError, type Updater } from '../updater.js'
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
  tailnetPolicy?: BrokerTailnetPolicyService | null
  workspace?: WorkspaceRuntime | null
  updater?: Updater | null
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
  'broker.directUpdate',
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
  if (!hasMeshV1(ctx.negotiated)) {
    throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', `${frame.op} requires mesh.v1`)
  }
  switch (frame.op) {
    case 'projects.list':
      return { projects: ctx.projects?.list() ?? [] }
    case 'projects.add': {
      assertTrustedCaller(ctx, '添加节点项目')
      if (ctx.projects === null) {
        throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', 'local projects store unavailable')
      }
      const { project } = ctx.projects.add(frame.body.path)
      return { project }
    }
    case 'projects.remove': {
      assertTrustedCaller(ctx, '移除节点项目')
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
      assertTrustedCaller(ctx, '修改节点 Web 服务配置')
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
      return requireTailnetPolicy(ctx).publish(frame.body, ctx.peerDeviceId ?? '')
    case 'tailnet.policy.rollback':
      return requireTailnetPolicy(ctx).rollback(frame.body, ctx.peerDeviceId ?? '')
    case 'tailnet.policy.simulate':
      return requireTailnetPolicy(ctx).simulate(frame.body)
    case 'broker.directUpdate': {
      assertTrustedCaller(ctx, '触发节点直连更新')
      if (ctx.updater === null || ctx.updater === undefined) {
        throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', 'broker updater is unavailable')
      }
      try {
        ctx.updater.startDirect(frame.body)
      } catch (error) {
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
    default:
      throw new BrokerRequestError('BAD_REQUEST', `unsupported mesh op: ${frame.op}`)
  }
}

function assertTrustedCaller(ctx: MeshRpcContext, actionLabel: string): void {
  const ws = ctx.workspace
  const caller = ctx.peerDeviceId ?? ''
  if (ws !== null && ws !== undefined && !ws.isTrustedRole(caller)) {
    throw new BrokerRequestError(
      'UNAUTHORIZED',
      `设备 ${caller} 非管理角色，无权${actionLabel}`,
    )
  }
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

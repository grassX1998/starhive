import {
  isHostAgentRemoteOp,
  type CronJob,
  type CronJobUpsertInput,
  type CronRunRecord,
  type HostAgentCronListResponse,
  type HostAgentCronRunNowResponse,
  type HostAgentCronToggleResponse,
  type HostAgentCronUpsertResponse,
  type HostAgentModelSelection,
  type HostAgentQuoteRef,
  type HostAgentScope,
  type HostAgentStreamEvent,
  type HostProposal,
} from '@starhive/protocol'

import { hostIdForScope } from './store.js'
import type { HostAgentRpcCallerContext } from './types.js'

export interface HostCronBridge {
  list(scope?: HostAgentScope): { jobs: CronJob[]; recentRuns: CronRunRecord[] }
  get?(jobId: string): CronJob | null
  upsert(input: CronJobUpsertInput, callerScope?: HostAgentScope): CronJob
  toggle(jobId: string, enabled: boolean, callerScope?: HostAgentScope): CronJob
  delete(jobId: string, callerScope?: HostAgentScope): HostAgentScope | null
  runNow(jobId: string, callerScope?: HostAgentScope): Promise<CronRunRecord>
  countEnabled(scope: HostAgentScope): number
}

export interface HostAgentDispatchTarget {
  listAgents(): Promise<unknown>
  getAgent(scope: HostAgentScope): Promise<unknown>
  configureAgent(input: {
    scope: HostAgentScope
    modelSelection?: HostAgentModelSelection
    memory?: string
  }): Promise<unknown>
  subscribeAgent(scope: HostAgentScope, fromSeq?: number): Promise<unknown>
  getHistory(scope: HostAgentScope, beforeSeq?: number, limit?: number): Promise<unknown>
  sendUserMessage(
    scope: HostAgentScope,
    text: string,
    quotes?: HostAgentQuoteRef[],
  ): Promise<unknown>
  abortTurn(scope: HostAgentScope): void
  compressNow(scope: HostAgentScope): Promise<unknown>
  listProposals(scope: HostAgentScope, status?: HostProposal['status']): unknown
  approveProposal(input: {
    scope: HostAgentScope
    proposalId: string
    userNote?: string
    engine?: HostProposal['suggestedEngine']
    model?: string
  }): Promise<unknown>
  rejectProposal(input: {
    scope: HostAgentScope
    proposalId: string
    reason?: string
    dismissPermanently?: boolean
  }): Promise<unknown>
  dispatchRemote?(
    op: string,
    body: Record<string, unknown>,
    caller?: HostAgentRpcCallerContext,
  ): Promise<unknown>
  getCronBridge(): HostCronBridge | null
  emitEvent(scope: HostAgentScope, event: HostAgentStreamEvent): void
}

export async function dispatchHostAgentRpc(
  target: HostAgentDispatchTarget,
  op: string,
  body: Record<string, unknown>,
  caller?: HostAgentRpcCallerContext,
): Promise<unknown> {
  if (isHostAgentRemoteOp(op)) {
    if (target.dispatchRemote === undefined) {
      throw new Error(`未启用跨设备 Host Agent RPC：${op}`)
    }
    return target.dispatchRemote(op, body, caller)
  }
  const requireCron = (): HostCronBridge => {
    const bridge = target.getCronBridge()
    if (bridge === null) throw new Error('Cron 调度器未启用')
    return bridge
  }

  switch (op) {
    case 'hostAgent.list':
      return target.listAgents()
    case 'hostAgent.get':
      return target.getAgent(body.scope as HostAgentScope)
    case 'hostAgent.configure':
      return target.configureAgent(
        body as {
          scope: HostAgentScope
          modelSelection?: HostAgentModelSelection
          memory?: string
        },
      )
    case 'hostAgent.subscribe':
      return target.subscribeAgent(body.scope as HostAgentScope, body.fromSeq as number | undefined)
    case 'hostAgent.unsubscribe':
      return {}
    case 'hostAgent.history':
      return target.getHistory(
        body.scope as HostAgentScope,
        body.beforeSeq as number | undefined,
        body.limit as number | undefined,
      )
    case 'hostAgent.send':
      return target.sendUserMessage(
        body.scope as HostAgentScope,
        body.text as string,
        body.quotes as HostAgentQuoteRef[] | undefined,
      )
    case 'hostAgent.abort':
      target.abortTurn(body.scope as HostAgentScope)
      return {}
    case 'hostAgent.compress':
      return target.compressNow(body.scope as HostAgentScope)
    case 'hostAgent.proposals.list':
      return target.listProposals(
        body.scope as HostAgentScope,
        body.status as HostProposal['status'] | undefined,
      )
    case 'hostAgent.proposals.approve':
      return target.approveProposal(
        body as {
          scope: HostAgentScope
          proposalId: string
          userNote?: string
          engine?: HostProposal['suggestedEngine']
          model?: string
        },
      )
    case 'hostAgent.proposals.reject':
      return target.rejectProposal(
        body as {
          scope: HostAgentScope
          proposalId: string
          reason?: string
          dismissPermanently?: boolean
        },
      )
    case 'hostAgent.cron.list': {
      const list: HostAgentCronListResponse = requireCron().list(
        body.scope as HostAgentScope | undefined,
      )
      return list
    }
    case 'hostAgent.cron.upsert': {
      const cron = requireCron()
      const job = cron.upsert(body.job as CronJobUpsertInput)
      const res: HostAgentCronUpsertResponse = { job }
      target.emitEvent(job.scope, { type: 'crons_changed', jobs: cron.list(job.scope).jobs })
      return res
    }
    case 'hostAgent.cron.toggle': {
      const cron = requireCron()
      const job = cron.toggle(body.jobId as string, body.enabled as boolean)
      const res: HostAgentCronToggleResponse = { job }
      target.emitEvent(job.scope, { type: 'crons_changed', jobs: cron.list(job.scope).jobs })
      return res
    }
    case 'hostAgent.cron.delete': {
      const cron = requireCron()
      const deletedScope = cron.delete(body.jobId as string)
      if (deletedScope !== null) {
        target.emitEvent(deletedScope, {
          type: 'crons_changed',
          jobs: cron.list(deletedScope).jobs,
        })
      }
      return {}
    }
    case 'hostAgent.cron.runNow': {
      const cron = requireCron()
      const run = await cron.runNow(body.jobId as string)
      const res: HostAgentCronRunNowResponse = { run }
      return res
    }
    default:
      throw new Error(`unsupported hostAgent op: ${op}`)
  }
}

export function assertCronOwnedByScope(
  jobScope: HostAgentScope,
  callerScope?: HostAgentScope,
): void {
  if (callerScope === undefined) return
  if (hostIdForScope(jobScope) !== hostIdForScope(callerScope)) {
    throw new Error('权限拒绝：不允许跨作用域操作其他项目或设备的定时任务')
  }
}

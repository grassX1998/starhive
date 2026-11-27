import {
  aggregateUsageReport,
  effectiveProvidersOf,
  findReferenceModelPricing,
  sinceMsForUsageRange,
  type UsageQueryFilter,
  type UsageQueryResponse,
  type UsageRange,
} from '@starhive/protocol'

import type { AgentConfigStore } from './agentConfigStore.js'
import { effectiveDeviceHostname, type Store } from './store.js'
import type { Clock } from './types.js'

export { findReferenceModelPricing, type UsageQueryFilter }

export interface UsageServiceDeps {
  store: Store
  agentConfigStore: AgentConfigStore
  clock: Clock
}

export class UsageService {
  private readonly deps: UsageServiceDeps

  constructor(deps: UsageServiceDeps) {
    this.deps = deps
  }

  query(filter: UsageQueryFilter = {}): UsageQueryResponse {
    const range: UsageRange = filter.range ?? '30d'
    const nowMs = this.deps.clock()
    const sinceMs = sinceMsForUsageRange(range, nowMs)
    const rows = this.deps.store.queryUsage({
      ...(sinceMs !== undefined ? { sinceMs } : {}),
      ...(filter.deviceId !== undefined ? { deviceId: filter.deviceId } : {}),
      ...(filter.engine !== undefined ? { engine: filter.engine } : {}),
      ...(filter.authMode !== undefined ? { authMode: filter.authMode } : {}),
    })

    const providers = effectiveProvidersOf(this.deps.agentConfigStore.getConfig())
    const devices = this.deps.store.listDevices().map(row => ({
      ...row,
      hostname: effectiveDeviceHostname(row),
    }))
    const projects = this.deps.store.listProjects()

    return aggregateUsageReport({
      filter: { ...filter, range },
      rows,
      devices,
      projects,
      providers,
      nowMs,
    })
  }
}

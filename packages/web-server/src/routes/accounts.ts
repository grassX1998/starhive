import { randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'

import {
  SUBSCRIPTION_ACCOUNT_ENGINES,
  accountAdoptLocalRequestSchema,
  accountAdoptLocalResponseSchema,
  accountDeleteResponseSchema,
  accountLoginCancelRequestSchema,
  accountLoginCancelResponseSchema,
  accountLoginPollRequestSchema,
  accountLoginPollResponseSchema,
  accountLoginStartRequestSchema,
  accountLoginStartResponseSchema,
  accountLoginSubmitRequestSchema,
  accountLoginSubmitResponseSchema,
  accountPatchRequestSchema,
  accountPatchResponseSchema,
  accountRefreshQuotaResponseSchema,
  accountsListResponseSchema,
  normalizeQuotaSnapshotAt,
  type AccountAuthState,
  type AccountClusterStatus,
  type AccountRuntimeSnapshot,
  type AccountShareScope,
  type AgentConfig,
  type AuthPrincipal,
  type DeviceSummary,
  type LocalAdoptableAccount,
  type SubscriptionAccountConfig,
  type SubscriptionAccountEngine,
} from '@starhive/protocol'

import { WebHttpError, parsePayload, readJsonBody, sendJson } from '../http/helpers.js'
import type { PeerRouter, WorkspaceRuntimeInfo, ZeroHubWebController } from '../types.js'
import type { MeshUiHub } from '../ui/hub.js'

export interface AccountRouteContext {
  req: IncomingMessage
  res: ServerResponse
  pathname: string
  method: string
  principal: AuthPrincipal
  controller: ZeroHubWebController
  router: PeerRouter
  uiHub: MeshUiHub
  workspaceInfo: WorkspaceRuntimeInfo | undefined
  assertCanWrite: (actionLabel: string) => void
}

interface PendingAccountLoginMeta {
  accountId: string
  hostDeviceId: string
  engine: SubscriptionAccountEngine
  label: string
  sharedTo: AccountShareScope
  maxConcurrent?: number
  egressHint?: string
  expiresAtMs: number
}

const PENDING_LOGIN_TTL_MS = 15 * 60 * 1000
const pendingLoginStore = new Map<string, PendingAccountLoginMeta>()

function generateAccountId(): string {
  return `acc_${randomBytes(8).toString('hex')}`
}

function prunePendingLogins(nowMs: number): void {
  for (const [key, entry] of pendingLoginStore) {
    if (entry.expiresAtMs <= nowMs) pendingLoginStore.delete(key)
  }
}

function defaultAccountLabel(
  engine: SubscriptionAccountEngine,
  hostname: string,
  accountEmail?: string,
): string {
  if (accountEmail !== undefined && accountEmail.trim().length > 0) {
    return accountEmail.trim().slice(0, 128)
  }
  const base = engine === 'agy' ? 'Antigravity' : 'Codex'
  return `${base} · ${hostname}`.slice(0, 128)
}

function requireAgentConfigSupport(
  controller: ZeroHubWebController,
): {
  getAgentConfig: NonNullable<ZeroHubWebController['getAgentConfig']>
  putAgentConfig: NonNullable<ZeroHubWebController['putAgentConfig']>
} {
  if (controller.getAgentConfig === undefined || controller.putAgentConfig === undefined) {
    throw new WebHttpError(
      501,
      'UNSUPPORTED_BY_DEVICE',
      'subscription account management requires Zero-Hub AgentConfig on this node',
    )
  }
  return {
    getAgentConfig: controller.getAgentConfig,
    putAgentConfig: controller.putAgentConfig,
  }
}

function requireOnlineHostDevice(router: PeerRouter, deviceId: string): DeviceSummary {
  const summary = router.getSummary(deviceId)
  if (summary === undefined) {
    throw new WebHttpError(404, 'NOT_FOUND', `未找到目标宿主机设备：${deviceId}`)
  }
  if (!router.isOnline(deviceId) || summary.status !== 'online') {
    throw new WebHttpError(
      409,
      'BROKER_DISCONNECTED',
      `宿主机 ${summary.hostname} 当前离线，请待其上线后重试`,
    )
  }
  return summary
}

/** 乐观锁自动重试 1 次写入 NS2 `agent.config.accounts[]`，并广播 `agentConfig.changed`。 */
async function mutateAccountsInConfig<T>(
  controller: ZeroHubWebController,
  uiHub: MeshUiHub,
  mutate: (
    accounts: SubscriptionAccountConfig[],
    config: AgentConfig,
  ) => { nextAccounts: SubscriptionAccountConfig[]; result: T; changed: boolean },
): Promise<{ rev: number; result: T }> {
  const { getAgentConfig, putAgentConfig } = requireAgentConfigSupport(controller)
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const current = getAgentConfig()
    const existing = [...(current.config.accounts ?? [])]
    const { nextAccounts, result, changed } = mutate(existing, current.config)
    if (!changed) {
      return { rev: current.config.rev, result }
    }
    const putRes = await putAgentConfig({
      rev: current.config.rev,
      config: { ...current.config, accounts: nextAccounts },
    })
    if (putRes.ok) {
      uiHub.agentConfigChanged(putRes.rev)
      return { rev: putRes.rev, result }
    }
  }
  throw new WebHttpError(409, 'CONFLICT', 'Agent 配置正在并发更新，请稍后重试')
}

/** 聚合 NS2 账号元数据与全集群在线节点心跳快照（内存无感归零过期窗口，零凭据）。 */
export function buildAccountsListResponse(
  config: AgentConfig,
  devices: readonly DeviceSummary[],
  nowMs = Date.now(),
): {
  rev: number
  accounts: AccountClusterStatus[]
  adoptable: LocalAdoptableAccount[]
} {
  const deviceById = new Map(devices.map(d => [d.deviceId, d]))
  const hostSnapshotByAccount = new Map<string, AccountRuntimeSnapshot>()
  const activeSessionsByAccount = new Map<string, number>()

  for (const device of devices) {
    if (device.status !== 'online') continue
    for (const snap of device.accounts ?? []) {
      activeSessionsByAccount.set(
        snap.accountId,
        (activeSessionsByAccount.get(snap.accountId) ?? 0) + snap.activeSessions,
      )
    }
  }

  const accountsConfig = config.accounts ?? []
  for (const account of accountsConfig) {
    const hostDevice = deviceById.get(account.hostDeviceId)
    const hostSnap = hostDevice?.accounts?.find(item => item.accountId === account.id)
    if (hostSnap !== undefined) {
      hostSnapshotByAccount.set(account.id, hostSnap)
    }
  }

  const accounts: AccountClusterStatus[] = accountsConfig.map(account => {
    const hostDevice = deviceById.get(account.hostDeviceId)
    const hostOnline = hostDevice?.status === 'online'
    const hostSnap = hostSnapshotByAccount.get(account.id)
    const quota =
      hostSnap?.quota !== undefined ? normalizeQuotaSnapshotAt(hostSnap.quota, nowMs) : undefined
    const authState: AccountAuthState = hostSnap?.authState ?? 'ok'
    const mergedAccount: SubscriptionAccountConfig = {
      ...account,
      ...(account.accountEmail === undefined && hostSnap?.accountEmail !== undefined
        ? { accountEmail: hostSnap.accountEmail }
        : {}),
      ...(account.identityFingerprint === undefined && hostSnap?.identityFingerprint !== undefined
        ? { identityFingerprint: hostSnap.identityFingerprint }
        : {}),
    }
    return {
      account: mergedAccount,
      hostHostname: hostDevice?.hostname ?? account.hostDeviceId,
      hostOnline,
      authState,
      ...(hostSnap?.authError !== undefined ? { authError: hostSnap.authError } : {}),
      ...(quota !== undefined ? { quota } : {}),
      activeSessions: activeSessionsByAccount.get(account.id) ?? 0,
      updatedAtMs: hostSnap?.updatedAtMs ?? 0,
    }
  })

  // D1：扫描所有在线节点，找出本机存在 ~/.gemini / ~/.codex 登录但尚未纳管为 host-home 账号的候选项。
  const adoptedHostHomeKeys = new Set(
    accountsConfig
      .filter(item => item.storageKind === 'host-home')
      .map(item => `${item.hostDeviceId}:${item.engine}`),
  )
  const adoptable: LocalAdoptableAccount[] = []
  for (const device of devices) {
    if (device.status !== 'online' || device.engines === undefined) continue
    for (const engine of SUBSCRIPTION_ACCOUNT_ENGINES) {
      const auth = device.engines[engine]?.auth
      if (auth?.loggedIn !== true) continue
      if (adoptedHostHomeKeys.has(`${device.deviceId}:${engine}`)) continue
      adoptable.push({
        deviceId: device.deviceId,
        hostname: device.hostname,
        engine,
        ...(auth.account !== undefined ? { account: auth.account } : {}),
      })
    }
  }

  return {
    rev: config.rev,
    accounts,
    adoptable,
  }
}

/** 处理 `/api/accounts*` 订阅账号池管理、隔离网页登录、一键纳管与 Quota 刷新路由。 */
export async function handleAccountRoutes(ctx: AccountRouteContext): Promise<boolean> {
  const { req, res, pathname, method, controller, router, uiHub, assertCanWrite } = ctx

  if (pathname === '/api/accounts') {
    if (method !== 'GET') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
    const { getAgentConfig } = requireAgentConfigSupport(controller)
    const payload = buildAccountsListResponse(getAgentConfig().config, router.listSummaries())
    sendJson(req, res, 200, accountsListResponseSchema.parse(payload))
    return true
  }

  if (pathname === '/api/accounts/login/start') {
    if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
    assertCanWrite('添加或重新登录订阅账号')
    const body = parsePayload(accountLoginStartRequestSchema, await readJsonBody(req))
    const hostSummary = requireOnlineHostDevice(router, body.hostDeviceId)
    const accountId = body.accountId ?? generateAccountId()
    const resBody = await router.request(body.hostDeviceId, 'engines.loginStart', {
      engine: body.engine,
      ...(body.method !== undefined ? { method: body.method } : {}),
      accountId,
    })
    const nowMs = Date.now()
    prunePendingLogins(nowMs)
    pendingLoginStore.set(resBody.session.sessionId, {
      accountId,
      hostDeviceId: body.hostDeviceId,
      engine: body.engine,
      label: body.label?.trim() || defaultAccountLabel(body.engine, hostSummary.hostname),
      sharedTo: body.sharedTo ?? 'all',
      ...(body.maxConcurrent !== undefined ? { maxConcurrent: body.maxConcurrent } : {}),
      ...(body.egressHint !== undefined && body.egressHint.trim().length > 0
        ? { egressHint: body.egressHint.trim() }
        : {}),
      expiresAtMs: nowMs + PENDING_LOGIN_TTL_MS,
    })
    sendJson(
      req,
      res,
      200,
      accountLoginStartResponseSchema.parse({
        accountId,
        hostDeviceId: body.hostDeviceId,
        session: resBody.session,
      }),
    )
    return true
  }

  if (pathname === '/api/accounts/login/poll') {
    if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
    assertCanWrite('查看或完成订阅账号登录')
    const body = parsePayload(accountLoginPollRequestSchema, await readJsonBody(req))
    requireOnlineHostDevice(router, body.hostDeviceId)
    const polled = await router.request(body.hostDeviceId, 'engines.loginPoll', {
      sessionId: body.sessionId,
    })

    let persistedAccount: SubscriptionAccountConfig | undefined
    let persistedRev: number | undefined
    if (polled.session.status === 'succeeded') {
      const pendingMeta = pendingLoginStore.get(body.sessionId)
      pendingLoginStore.delete(body.sessionId)
      const hostSummary = router.getSummary(body.hostDeviceId)
      const detectedEmail = polled.session.auth?.account
      const normalizedEmail =
        detectedEmail !== undefined && detectedEmail.includes('@') ? detectedEmail : undefined
      const effectiveLabel =
        body.label?.trim() ||
        pendingMeta?.label ||
        defaultAccountLabel(body.engine, hostSummary?.hostname ?? body.hostDeviceId, normalizedEmail)
      const effectiveSharedTo: AccountShareScope = body.sharedTo ?? pendingMeta?.sharedTo ?? 'all'
      const effectiveMaxConcurrent = body.maxConcurrent ?? pendingMeta?.maxConcurrent
      const effectiveEgressHint = body.egressHint?.trim() || pendingMeta?.egressHint

      const { rev, result } = await mutateAccountsInConfig(controller, uiHub, existing => {
        const idx = existing.findIndex(item => item.id === body.accountId)
        if (idx >= 0) {
          const prev = existing[idx]!
          const updated: SubscriptionAccountConfig = {
            ...prev,
            enabled: true,
            ...(body.label !== undefined ? { label: effectiveLabel } : {}),
            ...(body.sharedTo !== undefined ? { sharedTo: effectiveSharedTo } : {}),
            ...(normalizedEmail !== undefined ? { accountEmail: normalizedEmail } : {}),
          }
          existing[idx] = updated
          return { nextAccounts: existing, result: updated, changed: true }
        }
        const created: SubscriptionAccountConfig = {
          id: body.accountId,
          engine: body.engine,
          label: effectiveLabel,
          hostDeviceId: body.hostDeviceId,
          storageKind: 'managed',
          sharedTo: effectiveSharedTo,
          enabled: true,
          ...(effectiveMaxConcurrent !== undefined ? { maxConcurrent: effectiveMaxConcurrent } : {}),
          ...(effectiveEgressHint !== undefined && effectiveEgressHint.length > 0
            ? { egressHint: effectiveEgressHint }
            : {}),
          ...(normalizedEmail !== undefined ? { accountEmail: normalizedEmail } : {}),
          createdAt: new Date().toISOString(),
        }
        existing.push(created)
        return { nextAccounts: existing, result: created, changed: true }
      })
      persistedAccount = result
      persistedRev = rev

      // 最佳努力异步探测宿主机新账号健康与指纹，刷新设备快照。
      void router
        .request(body.hostDeviceId, 'account.status', { accountId: body.accountId }, 15_000)
        .catch(() => undefined)
    }

    sendJson(
      req,
      res,
      200,
      accountLoginPollResponseSchema.parse({
        session: polled.session,
        ...(persistedAccount !== undefined ? { account: persistedAccount } : {}),
        ...(persistedRev !== undefined ? { rev: persistedRev } : {}),
        ...(polled.engines !== undefined ? { engines: polled.engines } : {}),
      }),
    )
    return true
  }

  if (pathname === '/api/accounts/login/submit') {
    if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
    assertCanWrite('提交订阅账号授权凭证')
    const body = parsePayload(accountLoginSubmitRequestSchema, await readJsonBody(req))
    requireOnlineHostDevice(router, body.hostDeviceId)
    const submitted = await router.request(body.hostDeviceId, 'engines.loginSubmit', {
      sessionId: body.sessionId,
      input: body.input,
    })
    sendJson(req, res, 200, accountLoginSubmitResponseSchema.parse(submitted))
    return true
  }

  if (pathname === '/api/accounts/login/cancel') {
    if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
    assertCanWrite('取消订阅账号登录')
    const body = parsePayload(accountLoginCancelRequestSchema, await readJsonBody(req))
    pendingLoginStore.delete(body.sessionId)
    if (router.isOnline(body.hostDeviceId)) {
      await router
        .request(body.hostDeviceId, 'engines.loginCancel', { sessionId: body.sessionId })
        .catch(() => undefined)
    }
    sendJson(req, res, 200, accountLoginCancelResponseSchema.parse({ ok: true }))
    return true
  }

  if (pathname === '/api/accounts/adopt-local') {
    if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
    assertCanWrite('一键纳管本机订阅登录')
    const body = parsePayload(accountAdoptLocalRequestSchema, await readJsonBody(req))
    const hostSummary = requireOnlineHostDevice(router, body.hostDeviceId)
    const { getAgentConfig } = requireAgentConfigSupport(controller)
    const alreadyAdopted = (getAgentConfig().config.accounts ?? []).find(
      item =>
        item.hostDeviceId === body.hostDeviceId &&
        item.engine === body.engine &&
        item.storageKind === 'host-home',
    )
    if (alreadyAdopted !== undefined) {
      throw new WebHttpError(
        409,
        'CONFLICT',
        `${hostSummary.hostname} 上的本机 ${body.engine} 登录已纳管（${alreadyAdopted.label}）`,
      )
    }

    const adopted = await router.request(body.hostDeviceId, 'account.adoptLocal', {
      engine: body.engine,
      label: body.label?.trim() || defaultAccountLabel(body.engine, hostSummary.hostname),
      sharedTo: body.sharedTo ?? 'all',
      ...(body.maxConcurrent !== undefined ? { maxConcurrent: body.maxConcurrent } : {}),
      ...(body.egressHint !== undefined && body.egressHint.trim().length > 0
        ? { egressHint: body.egressHint.trim() }
        : {}),
    })

    const { rev, result } = await mutateAccountsInConfig(controller, uiHub, existing => {
      const dup = existing.find(
        item =>
          item.hostDeviceId === body.hostDeviceId &&
          item.engine === body.engine &&
          item.storageKind === 'host-home',
      )
      if (dup !== undefined) {
        return { nextAccounts: existing, result: dup, changed: false }
      }
      existing.push(adopted.account)
      return { nextAccounts: existing, result: adopted.account, changed: true }
    })

    void router
      .request(body.hostDeviceId, 'account.status', { accountId: result.id }, 15_000)
      .catch(() => undefined)

    sendJson(req, res, 200, accountAdoptLocalResponseSchema.parse({ rev, account: result }))
    return true
  }

  const refreshMatch = /^\/api\/accounts\/([^/]+)\/refresh-quota$/.exec(pathname)
  if (refreshMatch !== null) {
    if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
    assertCanWrite('手动刷新账号 Quota')
    const accountId = decodeURIComponent(refreshMatch[1] as string)
    const { getAgentConfig } = requireAgentConfigSupport(controller)
    const account = (getAgentConfig().config.accounts ?? []).find(item => item.id === accountId)
    if (account === undefined) {
      throw new WebHttpError(404, 'NOT_FOUND', `未找到订阅账号：${accountId}`)
    }
    requireOnlineHostDevice(router, account.hostDeviceId)
    const statusRes = await router.request(
      account.hostDeviceId,
      'account.status',
      { accountId, forceQuotaRefresh: true },
      35_000,
    )
    sendJson(req, res, 200, accountRefreshQuotaResponseSchema.parse(statusRes))
    return true
  }

  const accountItemMatch = /^\/api\/accounts\/([^/]+)$/.exec(pathname)
  if (accountItemMatch !== null) {
    const accountId = decodeURIComponent(accountItemMatch[1] as string)
    if (method === 'PATCH') {
      assertCanWrite('修改订阅账号配置')
      const body = parsePayload(accountPatchRequestSchema, await readJsonBody(req))
      const { rev, result } = await mutateAccountsInConfig(controller, uiHub, existing => {
        const idx = existing.findIndex(item => item.id === accountId)
        if (idx === -1) {
          throw new WebHttpError(404, 'NOT_FOUND', `未找到订阅账号：${accountId}`)
        }
        const prev = existing[idx]!
        const next: SubscriptionAccountConfig = {
          ...prev,
          ...(body.label !== undefined ? { label: body.label.trim() } : {}),
          ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
          ...(body.sharedTo !== undefined ? { sharedTo: body.sharedTo } : {}),
        }
        if (body.maxConcurrent === null) delete next.maxConcurrent
        else if (body.maxConcurrent !== undefined) next.maxConcurrent = body.maxConcurrent
        if (body.egressHint === null || body.egressHint === '') delete next.egressHint
        else if (body.egressHint !== undefined) next.egressHint = body.egressHint.trim()
        existing[idx] = next
        return { nextAccounts: existing, result: next, changed: true }
      })
      sendJson(req, res, 200, accountPatchResponseSchema.parse({ rev, account: result }))
      return true
    }

    if (method === 'DELETE') {
      assertCanWrite('删除订阅账号')
      const { rev } = await mutateAccountsInConfig(controller, uiHub, existing => {
        const idx = existing.findIndex(item => item.id === accountId)
        if (idx === -1) {
          throw new WebHttpError(404, 'NOT_FOUND', `未找到订阅账号：${accountId}`)
        }
        existing.splice(idx, 1)
        return { nextAccounts: existing, result: true, changed: true }
      })
      sendJson(req, res, 200, accountDeleteResponseSchema.parse({ rev, deleted: true }))
      return true
    }

    throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
  }

  return false
}

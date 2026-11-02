/**
 * Enrollment-ticket interaction state machine (WP13).
 *
 * The secret command lives only in this component state. The ticket metadata
 * may be listed/reloaded, but a revealed command is never re-displayed: closing
 * or an expired/consumed/revoked ticket clears it. Nothing here writes to
 * localStorage, the URL, logs or an error report.
 *
 * @module @starhive/web/views/device/enrollment-state
 */
import type {
  EnrollmentTicketCreatedView,
  EnrollmentTicketStateView,
  EnrollmentTicketView,
} from '../../api/types'
import type { GatewayHealth } from './gateway-state'

export type EnrollmentStage =
  | 'idle'
  | 'preflight-blocked'
  | 'issuing'
  | 'issued'
  | 'revealing'
  | 'revealed'
  | 'lost'
  | 'consumed'
  | 'expired'
  | 'revoked'
  | 'error'

export type EnrollmentFailureReason = 'route' | 'release'

export interface EnrollmentFlowState {
  readonly stage: EnrollmentStage
  readonly ticket?: EnrollmentTicketCreatedView
  /** The command is only present while `stage === 'revealed'`. */
  readonly command?: string
  readonly errorCode?: string
  readonly errorReason?: EnrollmentFailureReason
  readonly blocker?: string
  readonly copied?: 'copied' | 'manual'
  readonly now: number
}

export function initialEnrollmentState(now = Date.now()): EnrollmentFlowState {
  return { stage: 'idle', now }
}

export type EnrollmentAction =
  | { readonly type: 'issue-start'; readonly now: number }
  | { readonly type: 'issue-ok'; readonly ticket: EnrollmentTicketCreatedView; readonly now: number }
  | {
      readonly type: 'issue-error'
      readonly code: string
      readonly reason?: EnrollmentFailureReason
      readonly now: number
    }
  | { readonly type: 'issue-blocked'; readonly blocker: string; readonly now: number }
  | { readonly type: 'reveal-start'; readonly now: number }
  | { readonly type: 'reveal-ok'; readonly command: string; readonly now: number }
  | { readonly type: 'reveal-error'; readonly code: string; readonly now: number }
  | { readonly type: 'tick'; readonly now: number }
  | { readonly type: 'close'; readonly now: number }
  | { readonly type: 'revoke-start'; readonly now: number }
  | { readonly type: 'revoke-ok'; readonly now: number }
  | { readonly type: 'consumed'; readonly now: number }
  | { readonly type: 'copy-result'; readonly result: 'copied' | 'manual' }

function expiredAt(state: EnrollmentFlowState, now: number): boolean {
  if (state.ticket === undefined) return false
  const expiresAt = Date.parse(state.ticket.expiresAt)
  return Number.isFinite(expiresAt) && expiresAt <= now
}

export function enrollmentReducer(
  state: EnrollmentFlowState,
  action: EnrollmentAction,
): EnrollmentFlowState {
  switch (action.type) {
    case 'issue-start':
      return { stage: 'issuing', now: action.now }
    case 'issue-ok': {
      if (action.ticket.state !== 'issued') {
        return {
          stage: action.ticket.state,
          ticket: action.ticket,
          now: action.now,
        }
      }
      return { stage: 'issued', ticket: action.ticket, now: action.now }
    }
    case 'issue-error':
      if (action.code === 'ENROLLMENT_UNAVAILABLE') {
        return {
          stage: 'preflight-blocked',
          errorCode: action.code,
          ...(action.reason === undefined ? {} : { errorReason: action.reason }),
          now: action.now,
        }
      }
      return { stage: 'error', errorCode: action.code, now: action.now }
    case 'issue-blocked':
      return { stage: 'preflight-blocked', blocker: action.blocker, now: action.now }
    case 'reveal-start':
      return { ...state, stage: 'revealing', now: action.now, copied: undefined }
    case 'reveal-ok':
      return { ...state, stage: 'revealed', command: action.command, now: action.now }
    case 'reveal-error': {
      if (action.code === 'TICKET_ALREADY_REVEALED') {
        return { ...state, stage: 'lost', now: action.now, copied: undefined }
      }
      if (action.code === 'TICKET_INVALID') {
        return { ...state, stage: 'expired', now: action.now, copied: undefined }
      }
      return { ...state, stage: 'error', errorCode: action.code, now: action.now }
    }
    case 'tick':
      if (expiredAt(state, action.now)) {
        return {
          ...state,
          stage: 'expired',
          command: undefined,
          copied: undefined,
          now: action.now,
        }
      }
      return { ...state, now: action.now }
    case 'close':
      if (state.command !== undefined || state.stage === 'revealed') {
        return { ...state, stage: 'lost', command: undefined, copied: undefined, now: action.now }
      }
      return { ...state, command: undefined, copied: undefined, now: action.now }
    case 'revoke-start':
      return { ...state, stage: 'revealing', now: action.now }
    case 'revoke-ok':
      return { ...state, stage: 'revoked', command: undefined, copied: undefined, now: action.now }
    case 'consumed':
      return { ...state, stage: 'consumed', command: undefined, copied: undefined, now: action.now }
    case 'copy-result':
      return { ...state, copied: action.result }
  }
}

export interface JoinPreflight {
  readonly trusted: boolean
  readonly routeReady: boolean
  readonly releaseReady: boolean
  readonly gatewayHealth: GatewayHealth
  readonly releaseDigest?: string
  /** How the initial-release target was chosen; absent on non-manifest paths. */
  readonly releaseSource?: EnrollmentReleaseSource
}

/** The disabled reason shown next to "生成入域命令". */
export function joinBlocker(preflight: JoinPreflight): string | undefined {
  if (!preflight.routeReady) return '未配置有效 gateway route，不能生成入域命令'
  if (!preflight.releaseReady) return '暂无可安装的初始 release，不能生成入域命令'
  if (!preflight.trusted) {
    return '管理连接不可信：需 HTTPS 或管理员将该地址列入受信来源'
  }
  if (preflight.gatewayHealth !== 'healthy') {
    return 'Gateway / control 路由尚不可确认，请先检查连接路径'
  }
  return undefined
}

export type EnrollmentReleaseSource = 'initial' | 'fallback'

export interface EnrollmentReleaseTarget {
  readonly digest?: string
  readonly source?: EnrollmentReleaseSource
  readonly ready: boolean
}

/**
 * Choose the enrollment target: the configured bootstrap initial release wins;
 * only when it is absent do we fall back to the published default row. The
 * fallback is labelled so the UI never presents "latest published" as the
 * authoritative initial release.
 */
export function enrollmentReleaseTarget(inventory: {
  readonly manifests: readonly { readonly id: string; readonly releaseDigest: string }[]
  readonly defaultId: string
  readonly initialReleaseDigest?: string
}): EnrollmentReleaseTarget {
  if (inventory.initialReleaseDigest !== undefined) {
    return { digest: inventory.initialReleaseDigest, source: 'initial', ready: true }
  }
  const chosen =
    inventory.manifests.find((manifest) => manifest.id === inventory.defaultId) ??
    inventory.manifests[0]
  return chosen === undefined
    ? { ready: false }
    : { digest: chosen.releaseDigest, source: 'fallback', ready: true }
}

export function formatCountdown(expiresAt: string | undefined, now: number): string {
  if (expiresAt === undefined) return '—'
  const expires = Date.parse(expiresAt)
  if (!Number.isFinite(expires)) return '—'
  const seconds = Math.max(0, Math.ceil((expires - now) / 1000))
  const minutes = Math.floor(seconds / 60)
  return `${String(minutes).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`
}

/** Stable copy for reveal/issue failures; unknown codes use a safe fallback. */
export function enrollmentErrorCopy(
  code: string | undefined,
  reason?: EnrollmentFailureReason,
): { readonly title: string; readonly copy: string } {
  switch (code) {
    case 'ENROLLMENT_UNAVAILABLE':
      return reason === 'release'
        ? {
            title: '暂无初始 release',
            copy: '没有可安装的初始 release，不能生成入域命令；请先发布 release。',
          }
        : {
            title: '无有效 gateway route',
            copy: '未配置有效 gateway route，不能生成入域命令，也不会偷偷直连 control。',
          }
    case 'TICKET_ALREADY_REVEALED':
      return {
        title: '令牌仍有效，命令无法再次展示',
        copy: '关闭或响应丢失后只保留票据元数据。已复制命令仍可使用；需要新命令时先撤销旧令牌。',
      }
    case 'TICKET_INVALID':
      return {
        title: '令牌已失效',
        copy: '令牌已过期、已撤销或已被使用，不能再次生成命令。终态不可逆，请重新生成。',
      }
    case 'RATE_LIMITED':
      return {
        title: '请求过于频繁',
        copy: '入域命令生成已被限流，请稍后重试；不要连续重复提交。',
      }
    case 'NOT_FOUND':
      return { title: '票据记录不存在', copy: '请刷新票据列表后重新生成。' }
    case 'OPERATION_CONFLICT':
      return { title: '请求冲突', copy: '同一 requestKey 已用于不同内容，未执行本次操作。' }
    case 'REQUEST_TOO_LARGE':
      return { title: '请求内容过大', copy: '提交内容超过限制，未执行操作。' }
    default:
      return {
        title: '生成结果尚未确认',
        copy: '先刷新票据记录；若已签发但响应丢失，撤销旧令牌后重新生成，不盲目重复创建。',
      }
  }
}

export function terminalStageLabel(state: EnrollmentTicketStateView): string {
  switch (state) {
    case 'issued':
      return '未使用'
    case 'consumed':
      return '已使用'
    case 'expired':
      return '已过期'
    case 'revoked':
      return '已撤销'
  }
}

export function ticketListLabel(ticket: EnrollmentTicketView, now: number): string {
  const remaining = formatCountdown(ticket.expiresAt, now)
  return ticket.state === 'issued'
    ? `未使用 · 剩余 ${remaining}`
    : `${terminalStageLabel(ticket.state)} · 到期 ${ticket.expiresAt}`
}

export function ticketTerminalCopy(state: EnrollmentTicketStateView): {
  readonly title: string
  readonly copy: string
} | null {
  switch (state) {
    case 'consumed':
      return {
        title: '令牌已使用',
        copy: '已兑换为设备申请，不表示安装完成、审批或 active。要阻止设备，pending 用拒绝申请，approved 用撤销设备授权。',
      }
    case 'expired':
      return {
        title: '令牌已过期',
        copy: '未兑换命令已失效；不会中止此前已兑换的安装。',
      }
    case 'revoked':
      return { title: '令牌已撤销', copy: '尚未消费的旧命令已失效，终态不可逆。' }
    case 'issued':
      return null
  }
}

/**
 * A real token may only be shown on a trusted management origin. Local
 * secure-context/loopback is a fast path; the server's authoritative
 * `enrollmentOriginTrusted` marker covers HTTPS-fronted carrier entries and
 * is conservative when absent (`undefined` adds nothing).
 */
export function isTrustedManagementOrigin(
  scope?: {
    readonly isSecureContext?: boolean
    readonly protocol?: string
    readonly hostname?: string
  },
  serverTrusted?: boolean,
): boolean {
  if (serverTrusted === true) return true
  const current =
    scope ??
    (typeof globalThis.location === 'undefined'
      ? undefined
      : {
          isSecureContext: globalThis.isSecureContext,
          protocol: globalThis.location.protocol,
          hostname: globalThis.location.hostname,
        })
  if (current === undefined) return false
  if (current.isSecureContext === true) return true
  return (
    current.protocol === 'https:' ||
    current.hostname === 'localhost' ||
    current.hostname === '127.0.0.1' ||
    current.hostname === '::1'
  )
}

/**
 * Clipboard copy with an explicit manual fallback. `manual` means the browser
 * refused; the caller must select the full command text and must not claim
 * success.
 */
export async function copyCommandText(
  text: string,
  clipboard?: { writeText(value: string): Promise<void> },
): Promise<'copied' | 'manual'> {
  const target =
    clipboard ??
    (typeof navigator === 'undefined' ? undefined : navigator.clipboard)
  if (target === undefined) return 'manual'
  try {
    await target.writeText(text)
    return 'copied'
  } catch {
    return 'manual'
  }
}

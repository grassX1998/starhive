/**
 * Gateway health projection (WP13).
 *
 * Process state, entry reachability and the control route are read from the
 * gateway's real checks. None of them implies a device is online or that a
 * business broker is active; an observation failure keeps the last fact.
 *
 * @module @starhive/web/views/device/gateway-state
 */
import type {
  GatewayCheckView,
  GatewayStatusView,
  GatewayView,
} from '../../api/types'
import { formatAge } from './common'

export type GatewayHealth = 'healthy' | 'gateway-down' | 'route-down' | 'unknown'

export interface GatewayProjection {
  readonly health: GatewayHealth
  readonly title: string
  readonly copy: string
  readonly process: string
  readonly entry: string
  readonly route: string
  readonly observedAt?: string
  readonly entries: readonly string[]
  readonly lastCheckedAt?: string
  /**
   * Server-authoritative enrollment-origin trust for the current request.
   * Absent means the observation did not carry the marker; callers must not
   * infer trust from gateway health.
   */
  readonly enrollmentOriginTrusted?: boolean
}

function checkSet(checks: readonly GatewayCheckView[]): {
  readonly entry: readonly GatewayCheckView[]
  readonly route: readonly GatewayCheckView[]
} {
  return {
    entry: checks.filter((check) => check.name.startsWith('listener:')),
    route: checks.filter((check) => check.name.startsWith('backend:')),
  }
}

export function gatewayEntries(listeners: GatewayView['listeners']): readonly string[] {
  const labels = listeners
    .filter((listener) => listener.service === 'bootstrap' || listener.service === 'mtls')
    .map((listener) => `${listener.bind}:${listener.port}`)
  return [...new Set(labels)]
}

function ageOf(iso: string | undefined): string | undefined {
  if (iso === undefined) return undefined
  const at = new Date(iso).getTime()
  if (!Number.isFinite(at)) return undefined
  return formatAge(Date.now() - at)
}

/**
 * `status === null` means the last status call failed. `gateway` may still hold
 * the list projection; its `updatedAt/lastCheckedAt` is then the last fact.
 */
export function projectGateway(input: {
  readonly status: GatewayStatusView | null
  readonly gateway: GatewayView | null
  readonly observationError: boolean
  readonly enrollmentOriginTrusted?: boolean
}): GatewayProjection {
  const gateway = input.status?.gateway ?? input.gateway
  const lastCheckedAt = gateway?.lastCheckedAt ?? gateway?.updatedAt
  const entries = gateway === undefined || gateway === null ? [] : gatewayEntries(gateway.listeners)
  const base = {
    observedAt: ageOf(lastCheckedAt),
    lastCheckedAt,
    entries,
    ...(input.enrollmentOriginTrusted === undefined
      ? {}
      : { enrollmentOriginTrusted: input.enrollmentOriginTrusted }),
  }

  if (gateway === null) {
    return {
      ...base,
      health: 'unknown',
      title: input.observationError ? '无法读取 gateway 列表' : '尚未配置 gateway',
      copy: input.observationError
        ? '暂时无法取得 gateway 观测；设备连接待确认，不据此称设备在线。'
        : '没有有效 gateway route；设备不能入域，到 control 的路由也不可确认。',
      process: input.observationError ? '状态未知' : '未配置',
      entry: '—',
      route: '—',
    }
  }

  if (input.status === null) {
    return {
      ...base,
      health: 'unknown',
      title: '暂时无法更新观测',
      copy: '当前设备连接待确认；保留的是最后观察结果，不据此称版本正在运行或设备在线。',
      process: gateway === null ? '状态未知' : gateway.state,
      entry: input.observationError ? '观测失败' : '待确认',
      route: input.observationError ? '观测失败' : '待确认',
    }
  }

  const status = input.status
  const sets = checkSet(status.checks)
  const entryChecks = sets.entry
  const routeChecks = sets.route
  const entryOk = entryChecks.length === 0 ? status.state === 'ready' : entryChecks.every((check) => check.ok)
  const routeOk = routeChecks.length === 0 ? status.state === 'ready' : routeChecks.every((check) => check.ok)
  const processLabel =
    status.state === 'ready' ? '运行中' : status.state === 'failed' ? '进程异常' : '不可用'

  if (status.state !== 'ready' || !entryOk) {
    return {
      ...base,
      health: 'gateway-down',
      title: 'Gateway 进程或入口不可用',
      copy: '设备连接待确认；入口不可达或进程异常。保留最后观察，不据此称版本正在运行或设备在线。',
      process: processLabel,
      entry: entryOk ? '可达（最近探测）' : '不可达',
      route: routeOk ? '健康' : '异常',
    }
  }

  if (!routeOk) {
    return {
      ...base,
      health: 'route-down',
      title: '入口可达，但 control 路由异常',
      copy: '设备连接待确认；入口可达不代表到控制面的路由健康，也不代表设备在线。',
      process: processLabel,
      entry: '可达（最近探测）',
      route: '异常',
    }
  }

  return {
    ...base,
    health: 'healthy',
    title: '本机 gateway',
    copy: 'Gateway 可达不代表设备在线。身份、业务连接、维护连接与样本新鲜度分别取证。',
    process: processLabel,
    entry: '可达（最近探测）',
    route: '健康',
  }
}

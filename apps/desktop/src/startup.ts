import type { AttachedLocalBrokerHandle, LocalBrokerProbeResult } from './localBrokerProbe.js'
import type { DesktopPreferencesStore } from './preferences.js'

const ATTACH_RETRY_ATTEMPTS = 2
const ATTACH_RETRY_DELAY_MS = 800

export interface BootstrapDesktopBackendDeps {
  prefsStore: DesktopPreferencesStore
  probeLocalBroker: (options?: { brokerRoot?: string }) => Promise<LocalBrokerProbeResult>
  attachLocalBroker: (options?: { brokerRoot?: string }) => Promise<AttachedLocalBrokerHandle>
  hasPairedIdentity: () => boolean
  startEmbeddedHost: () => Promise<void>
  onAttached: (handle: AttachedLocalBrokerHandle) => Promise<void>
  onLocalBrokerProbed?: (available: boolean) => void
  /** 可选重试等待函数（单测可注入零延迟）。 */
  sleep?: (ms: number) => Promise<void>
}

export interface BootstrapDesktopBackendResult {
  mode: 'attached' | 'host'
  localBrokerAvailable: boolean
  brokerRoot?: string
  attachError?: string
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms)
    timer.unref()
  })
}

async function probeWithFallback(
  probeFn: BootstrapDesktopBackendDeps['probeLocalBroker'],
  preferredRoot: string | undefined,
): Promise<LocalBrokerProbeResult> {
  if (preferredRoot !== undefined && preferredRoot.length > 0) {
    const customProbe = await probeFn({ brokerRoot: preferredRoot }).catch(() => null)
    if (customProbe?.available === true) return customProbe
  }
  const defaultProbe = await probeFn().catch(
    (): LocalBrokerProbeResult => ({ available: false, brokerRoot: preferredRoot ?? '', endpoint: '' }),
  )
  return defaultProbe
}

/**
 * 桌面客户端启动后端引导决策：
 * - 当开启自动挂载本机节点（默认开启），且用户上次使用本机挂载或尚未存在已解锁的内置配对身份时，
 *   若本机常驻 broker 在线则直接免密挂载并跳过引导页；
 * - 若上次处于 `attached` 模式但开机瞬间 broker 尚未就绪，短暂重试两次再回退内置 host；
 * - 若自动挂载过程失败，自动平滑回退到内置 `desktop-host`，不阻断启动。
 */
export async function bootstrapDesktopBackend(
  deps: BootstrapDesktopBackendDeps,
): Promise<BootstrapDesktopBackendResult> {
  const prefs = deps.prefsStore.load()
  const sleepFn = deps.sleep ?? defaultSleep
  let probe = await probeWithFallback(deps.probeLocalBroker, prefs.localBrokerRoot)

  if (!probe.available && prefs.autoAttachLocalBroker && prefs.preferredMode === 'attached') {
    for (let i = 0; i < ATTACH_RETRY_ATTEMPTS; i += 1) {
      await sleepFn(ATTACH_RETRY_DELAY_MS)
      probe = await probeWithFallback(deps.probeLocalBroker, prefs.localBrokerRoot)
      if (probe.available) break
    }
  }

  deps.onLocalBrokerProbed?.(probe.available)

  const pairedIdentityPresent = (() => {
    try {
      return deps.hasPairedIdentity()
    } catch {
      return false
    }
  })()

  const shouldAutoAttach =
    probe.available &&
    prefs.autoAttachLocalBroker &&
    (prefs.preferredMode === 'attached' || !pairedIdentityPresent)

  if (shouldAutoAttach) {
    try {
      const handle = await deps.attachLocalBroker(
        probe.brokerRoot.length > 0 ? { brokerRoot: probe.brokerRoot } : undefined,
      )
      deps.prefsStore.update({
        autoAttachLocalBroker: true,
        preferredMode: 'attached',
        ...(probe.brokerRoot.length > 0 ? { localBrokerRoot: probe.brokerRoot } : {}),
      })
      await deps.onAttached(handle)
      return {
        mode: 'attached',
        localBrokerAvailable: true,
        ...(probe.brokerRoot.length > 0 ? { brokerRoot: probe.brokerRoot } : {}),
      }
    } catch (error) {
      const attachError = error instanceof Error ? error.message : String(error)
      await deps.startEmbeddedHost()
      return {
        mode: 'host',
        localBrokerAvailable: probe.available,
        attachError,
      }
    }
  }

  await deps.startEmbeddedHost()
  return {
    mode: 'host',
    localBrokerAvailable: probe.available,
  }
}

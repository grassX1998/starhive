import { DESKTOP_APP_ORIGIN, DESKTOP_SPLASH_PATH, isAllowedNavigationUrl } from './protocolHandler.js'

export const DEFAULT_HOT_BUNDLE_STABILITY_MS = 10_000

/**
 * 创建串行互斥队列：确保并发触发的后端切换（attach / host restart / applyHotBundle / shutdown）
 * 严格按提交顺序逐一执行，杜绝双后端并存或 WS 隧道泄漏。
 */
export function createSerialQueue(): <T>(task: () => Promise<T>) => Promise<T> {
  let tail: Promise<void> = Promise.resolve()
  return <T>(task: () => Promise<T>): Promise<T> => {
    const run = tail.then(task, task)
    tail = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }
}

export interface HotBundleStabilityMonitorOptions {
  stabilityWindowMs?: number
  onConfirm: (version: string) => void
  onRollback: (version: string, reason: string) => void
}

/**
 * 热更新包渲染健康观察窗口控制器：
 * - 热更新激活后不立即清除 `pendingVersion`；
 * - 等待主窗口加载真实应用页（`did-finish-load` 且非 splash 页）并稳定运行一个观察窗口后才调用 `onConfirm`；
 * - 观察期内若触发 `render-process-gone` / `did-fail-load` / `hostManager.onCrash`，立刻触发 `onRollback`。
 */
export class HotBundleStabilityMonitor {
  private readonly stabilityWindowMs: number
  private readonly onConfirm: (version: string) => void
  private readonly onRollback: (version: string, reason: string) => void
  private watchingVersion: string | null = null
  private confirmTimer: NodeJS.Timeout | null = null

  constructor(options: HotBundleStabilityMonitorOptions) {
    this.stabilityWindowMs = options.stabilityWindowMs ?? DEFAULT_HOT_BUNDLE_STABILITY_MS
    this.onConfirm = options.onConfirm
    this.onRollback = options.onRollback
  }

  getWatchingVersion(): string | null {
    return this.watchingVersion
  }

  arm(version: string): void {
    this.clearTimer()
    this.watchingVersion = version
  }

  disarm(): void {
    this.clearTimer()
    this.watchingVersion = null
  }

  /** 主窗口 `did-finish-load` 时调用：若已加载至应用主界面则启动稳定窗口倒计时。 */
  notifyDidFinishLoad(url: string): void {
    if (this.watchingVersion === null) return
    if (!this.isAppContentUrl(url)) return
    const version = this.watchingVersion
    this.clearTimer()
    this.confirmTimer = setTimeout(() => {
      this.confirmTimer = null
      if (this.watchingVersion !== version) return
      this.watchingVersion = null
      this.onConfirm(version)
    }, this.stabilityWindowMs)
    this.confirmTimer.unref()
  }

  /**
   * 在观察窗口期内收到渲染进程崩溃 / 主帧加载失败 / 内置 Host 崩溃时调用。
   * 返回 `true` 表示已由观察器接管并触发自动回滚。
   */
  notifyFailure(reason: string): boolean {
    if (this.watchingVersion === null) return false
    const version = this.watchingVersion
    this.disarm()
    this.onRollback(version, reason)
    return true
  }

  private isAppContentUrl(rawUrl: string): boolean {
    if (!isAllowedNavigationUrl(rawUrl)) return false
    try {
      const parsed = new URL(rawUrl)
      return parsed.pathname !== DESKTOP_SPLASH_PATH && rawUrl.startsWith(DESKTOP_APP_ORIGIN)
    } catch {
      return false
    }
  }

  private clearTimer(): void {
    if (this.confirmTimer !== null) {
      clearTimeout(this.confirmTimer)
      this.confirmTimer = null
    }
  }
}

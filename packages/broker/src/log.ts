/** 最小日志接口；测试可注入 silentLogger 保持输出干净。 */
export interface Logger {
  debug(message: string, ...args: unknown[]): void
  info(message: string, ...args: unknown[]): void
  warn(message: string, ...args: unknown[]): void
  error(message: string, ...args: unknown[]): void
}

export const silentLogger: Logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
}

const BENIGN_STDIO_ERROR_CODES = new Set(['EPIPE', 'EBADF', 'EOF', 'EINVAL', 'ENXIO'])

/**
 * 在 Windows 无控制台隐藏启动场景下忽略 stdout/stderr 无效句柄写入错误，
 * 避免 `console.info` / `process.stdout.write` 触发未捕获异常导致 broker 或 pty-host 退出。
 */
export function installStdioErrorGuards(
  stdout: NodeJS.WriteStream = process.stdout,
  stderr: NodeJS.WriteStream = process.stderr,
): void {
  const onError = (error: NodeJS.ErrnoException): void => {
    if (error.code !== undefined && BENIGN_STDIO_ERROR_CODES.has(error.code)) return
  }
  stdout.on('error', onError)
  stderr.on('error', onError)
}

export function createConsoleLogger(prefix = '[broker]'): Logger {
  return {
    debug: (message, ...args) => console.debug(prefix, message, ...args),
    info: (message, ...args) => console.info(prefix, message, ...args),
    warn: (message, ...args) => console.warn(prefix, message, ...args),
    error: (message, ...args) => console.error(prefix, message, ...args),
  }
}

export interface KeyedLogThrottlerOptions {
  /** 去重聚合时间窗（毫秒），默认 60_000。 */
  windowMs?: number
  /** 内存追踪的最大独立 key 数量（超限时淘汰最早条目），默认 256。 */
  maxKeys?: number
  /** 可注入时钟（毫秒），便于单测使用假时钟验证。 */
  now?: () => number
}

interface ThrottleEntry {
  windowStartMs: number
  suppressed: number
}

/** 抹平 Zod / 协议错误路径中的数组下标（如 `.members.1.` / `[0]`），防止仅下标差异绕过限流。 */
export function normalizeLogThrottleReason(reason: string): string {
  return reason.replace(/\[\d+\]/g, '[*]').replace(/\.\d+(?=\.|:|\s|$)/g, '.*')
}

/**
 * 按 key 限流的日志抑制器：
 * - 每个 key 首次命中立即原样输出；
 * - 时间窗内重复命中仅计数不输出；
 * - 时间窗到期后再次命中时先输出本次日志并附带 `(suppressed N identical messages in <sec>s)` 摘要。
 */
export class KeyedLogThrottler {
  private readonly windowMs: number
  private readonly maxKeys: number
  private readonly now: () => number
  private readonly entries = new Map<string, ThrottleEntry>()
  private readonly marks = new Map<string, number>()

  constructor(options: KeyedLogThrottlerOptions = {}) {
    this.windowMs = Math.max(1, options.windowMs ?? 60_000)
    this.maxKeys = Math.max(1, Math.floor(options.maxKeys ?? 256))
    this.now = options.now ?? Date.now
  }

  get size(): number {
    return this.entries.size
  }

  /** 判断某 key 当前是否应输出；返回 null 表示本次在窗口内被抑制。 */
  format(key: string, message: string): string | null {
    const nowMs = this.now()
    const existing = this.entries.get(key)
    if (existing === undefined) {
      this.setEntry(key, { windowStartMs: nowMs, suppressed: 0 })
      return message
    }
    if (nowMs - existing.windowStartMs < this.windowMs) {
      existing.suppressed += 1
      return null
    }
    const suppressed = existing.suppressed
    this.entries.delete(key)
    this.setEntry(key, { windowStartMs: nowMs, suppressed: 0 })
    if (suppressed === 0) return message
    const windowSec = Math.max(1, Math.round(this.windowMs / 1000))
    return `${message} (suppressed ${suppressed} identical messages in ${windowSec}s)`
  }

  warn(logger: Logger, key: string, message: string): boolean {
    const formatted = this.format(key, message)
    if (formatted === null) return false
    logger.warn(formatted)
    return true
  }

  info(logger: Logger, key: string, message: string): boolean {
    const formatted = this.format(key, message)
    if (formatted === null) return false
    logger.info(formatted)
    return true
  }

  /** 若 key 当前未处于活跃窗口，为其开启一个 0 抑制计数的起始窗口（不触发日志）。 */
  touch(key: string): void {
    const nowMs = this.now()
    const existing = this.entries.get(key)
    if (existing !== undefined && nowMs - existing.windowStartMs < this.windowMs) return
    this.entries.delete(key)
    this.setEntry(key, { windowStartMs: nowMs, suppressed: 0 })
  }

  /** 记录某守卫 key 在当前时刻发生事件（滑动窗口），返回此前是否处于非活跃态。 */
  mark(key: string): boolean {
    const nowMs = this.now()
    const prev = this.marks.get(key)
    const wasActive = prev !== undefined && nowMs - prev < this.windowMs
    this.marks.delete(key)
    if (this.marks.size >= this.maxKeys) {
      const oldest = this.marks.keys().next().value
      if (oldest !== undefined) this.marks.delete(oldest)
    }
    this.marks.set(key, nowMs)
    return !wasActive
  }

  /** 检查守卫 key 是否在最近 `windowMs` 内被 `mark()` 过。 */
  isActive(key: string): boolean {
    const markedAt = this.marks.get(key)
    if (markedAt === undefined) return false
    if (this.now() - markedAt < this.windowMs) return true
    this.marks.delete(key)
    return false
  }

  /** 仅当 `guardKey` 处于活跃窗口时对 info 日志按 `key` 节流，否则原样输出。 */
  infoWhenActive(logger: Logger, guardKey: string, key: string, message: string): void {
    if (this.isActive(guardKey)) this.info(logger, key, message)
    else logger.info(message)
  }

  clear(): void {
    this.entries.clear()
    this.marks.clear()
  }

  private setEntry(key: string, entry: ThrottleEntry): void {
    if (this.entries.size >= this.maxKeys) {
      const oldest = this.entries.keys().next().value
      if (oldest !== undefined) this.entries.delete(oldest)
    }
    this.entries.set(key, entry)
  }
}

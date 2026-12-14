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

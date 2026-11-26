import { chmodSync, lstatSync, mkdirSync, rmSync, statSync } from 'node:fs'
import { connect, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import { CHAT_SOCKET_FILE_CHARS } from '@starhive/protocol'

/**
 * broker ⇄ agent-host 私有 unix socket 路径。
 *
 * 首选 `<root>/state/c/<chatId>.sock`；当路径字节数超过 96（macOS unix socket
 * 上限 104 字节，给临时前缀留余量）时回退到 `os.tmpdir()/sh-<uid>/<chatId>.sock`。
 * chatId 固定 12 字符，因此两种路径的文件名都是 `<id>.sock`。
 */
export const MAX_SOCKET_PATH_BYTES = 96

export function currentUid(): number {
  return typeof process.getuid === 'function' ? process.getuid() : 0
}

export function chatSocketPath(root: string, chatId: string): string {
  if (chatId.length !== CHAT_SOCKET_FILE_CHARS - '.sock'.length) {
    throw new Error(`invalid chatId length for socket path: ${chatId}`)
  }
  const preferred = join(resolve(root), 'state', 'c', `${chatId}.sock`)
  if (Buffer.byteLength(preferred, 'utf8') <= MAX_SOCKET_PATH_BYTES) return preferred
  return join(tmpdir(), `sh-${currentUid()}`, `${chatId}.sock`)
}

export function chatStateDir(root: string, chatId: string): string {
  return join(resolve(root), 'state', 'chats', chatId)
}

function ensureOwnedDir(dir: string, uid: number): void {
  let stats
  try {
    stats = lstatSync(dir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    stats = lstatSync(dir)
  }
  if (!stats.isDirectory()) {
    throw new Error(`chat socket parent is not a directory: ${dir}`)
  }
  if (stats.uid !== uid) {
    throw new Error(`chat socket parent is owned by uid ${stats.uid}, expected ${uid}: ${dir}`)
  }
  // 目录可能因 umask/继承权限而偏宽，收紧到 0700（失败不致命，交由后续连接报错）。
  try {
    chmodSync(dir, 0o700)
  } catch {
    // 只读文件系统或非属主：保留可用性，安全校验仍以属主为准。
  }
}

/**
 * 确保 socket 父目录存在、属主正确且权限为 0700。
 * 回退目录（tmpdir）同样校验属主，避免共享 /tmp 下的目录被他人预建。
 */
export function ensureSocketDir(socketPath: string, uid = currentUid()): void {
  ensureOwnedDir(dirname(socketPath), uid)
}

/** broker 停止/对话关闭时清理自己的 socket 文件；存活 listener 由调用方先行关闭。 */
export function removeSocketFile(socketPath: string): void {
  try {
    rmSync(socketPath, { force: true })
  } catch {
    // 清理失败不影响主流程。
  }
}

/** 仅供测试/诊断：判断路径是否落在回退目录。 */
export function isFallbackSocketPath(socketPath: string, uid = currentUid()): boolean {
  return dirname(resolve(socketPath)) === join(tmpdir(), `sh-${uid}`)
}

/** 测试辅助：读取 socket 文件属主（不存在时返回 null）。 */
export function socketFileUid(socketPath: string): number | null {
  try {
    return statSync(socketPath).uid
  } catch {
    return null
  }
}

export function listenUnixServer(server: Server, path: string): Promise<void> {
  return new Promise<void>((resolvePromise, reject) => {
    const onError = (error: Error): void => {
      server.off('listening', onListening)
      reject(error)
    }
    const onListening = (): void => {
      server.off('error', onError)
      resolvePromise()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(path)
  })
}

export function probeLiveListener(path: string): Promise<boolean> {
  return new Promise<boolean>(resolvePromise => {
    const socket = connect(path)
    const finish = (alive: boolean): void => {
      socket.destroy()
      resolvePromise(alive)
    }
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}

export function closeUnixServer(
  server: Server,
  sockets?: Set<Socket>,
  timeoutMs = 1_000,
): Promise<void> {
  if (sockets !== undefined) {
    for (const sock of sockets) sock.destroy()
    sockets.clear()
  }
  return new Promise<void>(resolvePromise => {
    let done = false
    const finish = (): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolvePromise()
    }
    const timer = setTimeout(finish, timeoutMs)
    timer.unref?.()
    server.close(() => finish())
  })
}

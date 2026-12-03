import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { connect, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import { CHAT_SOCKET_FILE_CHARS } from '@starhive/protocol'

import { atomicWriteJsonSync } from '../shared/atomicFs.js'

export interface PipeEndpointDescriptor {
  endpoint: string
  token: string
}

export function isNamedPipePath(endpoint: string): boolean {
  return endpoint.startsWith('\\\\.\\pipe\\')
}

export function windowsNamedPipePath(prefix: string, root: string, suffix = ''): string {
  const hash = createHash('sha256').update(resolve(root).toLowerCase()).digest('hex').slice(0, 12)
  const tail = suffix.length > 0 ? `-${suffix}` : ''
  return `\\\\.\\pipe\\${prefix}-${hash}${tail}`
}

export function chatPipeEndpointFilePath(root: string, chatId: string): string {
  return join(resolve(root), 'state', 'c', `${chatId}.endpoint.json`)
}

export function createRandomChatPipeDescriptor(root: string, chatId: string): PipeEndpointDescriptor {
  const nonce = randomBytes(8).toString('hex')
  const endpoint = windowsNamedPipePath('starhive-chat', root, `${chatId}-${nonce}`)
  const token = randomBytes(32).toString('hex')
  return { endpoint, token }
}

export function writeChatPipeEndpointFile(
  root: string,
  chatId: string,
  descriptor: PipeEndpointDescriptor,
): string {
  const filePath = chatPipeEndpointFilePath(root, chatId)
  atomicWriteJsonSync(filePath, descriptor, 0o600)
  return filePath
}

export function readChatPipeEndpointFile(root: string, chatId: string): PipeEndpointDescriptor | null {
  const filePath = chatPipeEndpointFilePath(root, chatId)
  if (!existsSync(filePath)) return null
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<PipeEndpointDescriptor>
    if (
      typeof parsed.endpoint === 'string' &&
      parsed.endpoint.length > 0 &&
      typeof parsed.token === 'string' &&
      parsed.token.length > 0
    ) {
      return { endpoint: parsed.endpoint, token: parsed.token }
    }
  } catch {
    // 忽略损坏或尚未写完的描述符。
  }
  return null
}

export function removeChatPipeEndpointFile(root: string, chatId: string): void {
  try {
    rmSync(chatPipeEndpointFilePath(root, chatId), { force: true })
  } catch {
    // ignore
  }
}

export function verifyPipeAuthToken(provided: unknown, expected: string): boolean {
  if (typeof provided !== 'string' || provided.length === 0) return false
  const a = Buffer.from(provided, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.byteLength !== b.byteLength) return false
  return timingSafeEqual(a, b)
}

/**
 * broker ⇄ agent-host 私有 ipc 路径（POSIX Unix Socket / Windows Named Pipe）。
 *
 * POSIX 首选 `<root>/state/c/<chatId>.sock`；当路径字节数超过 96（macOS unix socket
 * 上限 104 字节，给临时前缀留余量）时回退到 `os.tmpdir()/sh-<uid>/<chatId>.sock`。
 * Windows 直接映射为 `\\.\pipe\starhive-chat-<rootHash>-<chatId>`。
 */
export const MAX_SOCKET_PATH_BYTES = 96

export function currentUid(): number {
  return typeof process.getuid === 'function' ? process.getuid() : 0
}

export function chatSocketPath(
  root: string,
  chatId: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (chatId.length !== CHAT_SOCKET_FILE_CHARS - '.sock'.length) {
    throw new Error(`invalid chatId length for socket path: ${chatId}`)
  }
  if (platform === 'win32') {
    return windowsNamedPipePath('starhive-chat', root, chatId)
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
  if (isNamedPipePath(socketPath)) return
  ensureOwnedDir(dirname(socketPath), uid)
}

/** broker 停止/对话关闭时清理自己的 socket 文件；存活 listener 由调用方先行关闭。 */
export function removeSocketFile(socketPath: string): void {
  if (isNamedPipePath(socketPath)) return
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
    if (isNamedPipePath(path)) {
      server.listen({ path, exclusive: true })
    } else {
      server.listen(path)
    }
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

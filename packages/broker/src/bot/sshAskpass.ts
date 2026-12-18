import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  sshTargetInputSchema,
  type SshCredentialSubmitInput,
  type SshTargetInput,
} from '@starhive/protocol'

export interface EphemeralSshCredential {
  authMode: 'password' | 'privateKey'
  password?: string
  privateKey?: string
  passphrase?: string
  createdAt: number
  expiresAt: number
}

const DEFAULT_CREDENTIAL_TTL_MS = 5 * 60_000
const MAX_CREDENTIAL_TTL_MS = 10 * 60_000

/**
 * 内存态一次性 SSH 凭据存储：
 * - 严禁落盘、严禁写入日志或 transcript.jsonl；
 * - 到期自动清理，支持显式吊销与消费后销毁。
 */
export class EphemeralSshCredentialStore {
  private readonly entries = new Map<string, EphemeralSshCredential>()
  private readonly now: () => number

  constructor(options?: { now?: () => number }) {
    this.now = options?.now ?? (() => Date.now())
  }

  private pruneExpired(): void {
    const nowMs = this.now()
    for (const [id, entry] of this.entries) {
      if (nowMs >= entry.expiresAt) {
        this.wipeEntry(id)
      }
    }
  }

  private wipeEntry(ticketId: string): void {
    const entry = this.entries.get(ticketId)
    if (entry !== undefined) {
      entry.password = undefined
      entry.privateKey = undefined
      entry.passphrase = undefined
      this.entries.delete(ticketId)
    }
  }

  issue(input: SshCredentialSubmitInput): { ticketId: string; expiresAt: number } {
    this.pruneExpired()
    const nowMs = this.now()
    const ttlMs = Math.min(
      MAX_CREDENTIAL_TTL_MS,
      Math.max(10_000, input.ttlMs ?? DEFAULT_CREDENTIAL_TTL_MS),
    )
    const ticketId = `ssh_cred_${randomBytes(12).toString('hex')}`
    const expiresAt = nowMs + ttlMs
    this.entries.set(ticketId, {
      authMode: input.authMode,
      ...(input.password !== undefined ? { password: input.password } : {}),
      ...(input.privateKey !== undefined ? { privateKey: input.privateKey } : {}),
      ...(input.passphrase !== undefined ? { passphrase: input.passphrase } : {}),
      createdAt: nowMs,
      expiresAt,
    })
    return { ticketId, expiresAt }
  }

  get(ticketId: string): EphemeralSshCredential | undefined {
    this.pruneExpired()
    return this.entries.get(ticketId)
  }

  revoke(ticketId: string): boolean {
    if (!this.entries.has(ticketId)) return false
    this.wipeEntry(ticketId)
    return true
  }

  clearAll(): void {
    for (const id of [...this.entries.keys()]) {
      this.wipeEntry(id)
    }
  }

  size(): number {
    this.pruneExpired()
    return this.entries.size
  }
}

export function redactSshSecrets(
  text: string,
  cred?: Pick<EphemeralSshCredential, 'password' | 'privateKey' | 'passphrase'>,
): string {
  if (cred === undefined || text.length === 0) return text
  let out = text
  for (const secret of [cred.password, cred.passphrase, cred.privateKey]) {
    if (secret !== undefined && secret.length > 0) {
      out = out.split(secret).join('[REDACTED]')
    }
  }
  return out
}

export interface SshExecResult {
  exitCode: number
  stdout: string
  stderr: string
  authFailed: boolean
}

const SSH_AUTH_FAIL_RE = /(permission denied|authentication failed|too many authentication failures|passphrase)/i

/**
 * 在内存中通过本地一次性 loopback 通道 + `SSH_ASKPASS` 传递密码/口令：
 * - 凭据正文绝不落盘、绝不出现在命令行参数、绝不出现在子进程环境变量中；
 * - 凭据被 `ssh` 读取一次后立即关闭内存通道并删除空壳 askpass 包装脚本。
 */
export async function execSshWithAskpass(options: {
  target: SshTargetInput
  remoteCommand: string
  stdinData?: string
  credential?: EphemeralSshCredential
  timeoutMs?: number
}): Promise<SshExecResult> {
  const target = sshTargetInputSchema.parse(options.target)
  const timeoutMs = Math.max(3_000, Math.min(options.timeoutMs ?? 30_000, 120_000))
  const cred = options.credential
  const secretForAskpass =
    cred?.authMode === 'password'
      ? cred.password
      : cred?.authMode === 'privateKey' && cred.passphrase
        ? cred.passphrase
        : undefined

  let tempDir: string | null = null
  let keyFilePath: string | null = null
  let server: ReturnType<typeof createServer> | null = null

  try {
    const sshArgs: string[] = [
      '-p',
      String(target.port),
      '-o',
      'StrictHostKeyChecking=accept-new',
      '-o',
      'ConnectTimeout=10',
      '-o',
      'NumberOfPasswordPrompts=1',
    ]

    const env: NodeJS.ProcessEnv = { ...process.env }

    if (cred?.authMode === 'privateKey' && cred.privateKey !== undefined) {
      tempDir = mkdtempSync(join(tmpdir(), 'starhive-ssh-'))
      keyFilePath = join(tempDir, 'id_ephemeral')
      writeFileSync(keyFilePath, cred.privateKey.endsWith('\n') ? cred.privateKey : `${cred.privateKey}\n`, {
        mode: 0o600,
      })
      sshArgs.push('-i', keyFilePath, '-o', 'IdentitiesOnly=yes')
    }

    if (secretForAskpass !== undefined) {
      // 启动内存态一次性本地 loopback 响应器，仅响应持有随机 nonce 的 askpass 辅助脚本
      const nonce = randomBytes(16).toString('hex')
      let served = false
      server = createServer(socket => {
        let buf = ''
        socket.on('data', chunk => {
          buf += chunk.toString('utf8')
          if (buf.includes('\n')) {
            if (!served && buf.trim() === nonce) {
              served = true
              socket.end(`${secretForAskpass}\n`)
            } else {
              socket.destroy()
            }
          }
        })
      })
      await new Promise<void>((resolve, reject) => {
        server!.once('error', reject)
        server!.listen(0, '127.0.0.1', () => resolve())
      })
      const port = (server.address() as AddressInfo).port
      if (tempDir === null) tempDir = mkdtempSync(join(tmpdir(), 'starhive-ssh-'))
      const askpassPath = join(tempDir, 'askpass.mjs')
      // 脚本中不含任何密码明文，仅向内存态 loopback 端口凭一次性 nonce 读取
      const script = [
        `#!${process.execPath}`,
        `import { connect } from 'node:net'`,
        `const s = connect(${port}, '127.0.0.1', () => s.write(${JSON.stringify(`${nonce}\n`)}))`,
        `s.pipe(process.stdout)`,
        `s.on('error', () => process.exit(1))`,
      ].join('\n')
      writeFileSync(askpassPath, script, { mode: 0o700 })
      chmodSync(askpassPath, 0o700)

      sshArgs.push('-o', 'BatchMode=no')
      env.SSH_ASKPASS = askpassPath
      env.SSH_ASKPASS_REQUIRE = 'force'
      env.DISPLAY = 'none'
    } else if (cred === undefined) {
      sshArgs.push('-o', 'BatchMode=yes')
    }

    sshArgs.push('--', `${target.username}@${target.host}`, options.remoteCommand)

    return await new Promise<SshExecResult>(resolve => {
      const child = spawn('ssh', sshArgs, {
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })

      let stdout = ''
      let stderr = ''
      const MAX_CAP = 64 * 1024
      child.stdout?.on('data', (chunk: Buffer) => {
        if (stdout.length < MAX_CAP) stdout += chunk.toString('utf8')
      })
      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderr.length < MAX_CAP) stderr += chunk.toString('utf8')
      })

      if (options.stdinData !== undefined) {
        child.stdin?.write(options.stdinData)
      }
      child.stdin?.end()

      let settled = false
      const finish = (exitCode: number): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        const cleanStdout = redactSshSecrets(stdout, cred)
        const cleanStderr = redactSshSecrets(stderr, cred)
        resolve({
          exitCode,
          stdout: cleanStdout,
          stderr: cleanStderr,
          authFailed: exitCode !== 0 && SSH_AUTH_FAIL_RE.test(cleanStderr),
        })
      }

      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        stderr += `\n[ssh timeout after ${timeoutMs}ms]`
        finish(124)
      }, timeoutMs)

      child.on('error', err => {
        stderr += err.message
        finish(1)
      })
      child.on('close', code => finish(code ?? 1))
    })
  } finally {
    if (server !== null) {
      try {
        server.close()
      } catch {
        // ignore
      }
    }
    if (keyFilePath !== null) {
      try {
        writeFileSync(keyFilePath, Buffer.alloc(64, 0), { mode: 0o600 })
        unlinkSync(keyFilePath)
      } catch {
        // ignore
      }
    }
    if (tempDir !== null) {
      try {
        rmSync(tempDir, { recursive: true, force: true })
      } catch {
        // ignore
      }
    }
  }
}

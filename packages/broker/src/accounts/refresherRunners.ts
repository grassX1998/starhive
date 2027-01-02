import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmod, mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import type { SubscriptionAccountConfig } from '@starhive/protocol'

import {
  AGY_DISABLE_AUTO_UPDATE_ENV,
  AGY_DISABLE_AUTO_UPDATE_VALUE,
  AGY_GEMINI_DIR_ENV,
  AGY_HEADLESS_SSH_CLIENT,
  readAgyLogTail,
  scrubAgyHostEnv,
} from '../chat/adapters/agy/diagnostics.js'
import { AGY_FORCE_FILE_STORAGE_ENV } from '../shared/agyAuth.js'
import {
  accountsRootDir,
  readPrivateFileNoFollow,
  resolveHostAccountCredentialLocation,
} from './store.js'
import {
  buildSanitizedAgyLendPayloadJson,
  parseAgyTokenJson,
  parseCodexAuthJson,
  redactAccountSecrets,
  sha256Hex,
} from './tokenCodec.js'

export interface ReadHostCredentialResult {
  rawText: string
  rawDigest: string
  expiresAtMs: number
  accessTokenHash?: string
  accountEmail?: string
  identityFingerprint?: string
  lendPayload:
    | { engine: 'agy'; tokenPayloadJson: string }
    | { engine: 'codex'; tokens: { access_token: string; id_token?: string; account_id?: string } }
  hasRefreshToken: boolean
}

export async function writeAtomicMode0600(filePath: string, data: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 })
  const tmp = join(dirname(filePath), `.tmp-${process.pid}-${randomBytes(6).toString('hex')}`)
  try {
    await writeFile(tmp, data, { mode: 0o600 })
    await rename(tmp, filePath)
    await chmod(filePath, 0o600).catch(() => undefined)
  } catch (error) {
    await unlink(tmp).catch(() => undefined)
    throw error
  }
}

export async function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout: () => Error,
): Promise<T> {
  let timer: NodeJS.Timeout | null = null
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(onTimeout()), timeoutMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
}

/** 读取宿主机账号正式凭据并构造已剥离 `refresh_token` 的借出载荷。 */
export async function readHostAccountCredential(
  root: string,
  home: string | undefined,
  account: SubscriptionAccountConfig,
): Promise<ReadHostCredentialResult | null> {
  const loc = resolveHostAccountCredentialLocation(root, home, account)
  if (loc === null) return null
  const rootAccounts = accountsRootDir(root)

  if (loc.engine === 'agy') {
    const tokenPath = join(loc.geminiDir, 'antigravity-cli', 'antigravity-oauth-token')
    const raw =
      loc.storageKind === 'managed'
        ? await readPrivateFileNoFollow(rootAccounts, tokenPath)
        : await readFile(tokenPath, 'utf8').catch(() => null)
    if (raw === null || raw.trim().length === 0) return null
    const parsed = parseAgyTokenJson(raw)
    if (parsed === null || parsed.expiresAtMs === null) return null
    const tokenPayloadJson = buildSanitizedAgyLendPayloadJson(parsed.rawObject)
    return {
      rawText: raw,
      rawDigest: sha256Hex(raw),
      expiresAtMs: parsed.expiresAtMs,
      ...(parsed.accessToken !== undefined
        ? { accessTokenHash: sha256Hex(parsed.accessToken) }
        : {}),
      ...(parsed.accountEmail !== undefined ? { accountEmail: parsed.accountEmail } : {}),
      ...(parsed.identityFingerprint !== undefined
        ? { identityFingerprint: parsed.identityFingerprint }
        : {}),
      lendPayload: { engine: 'agy', tokenPayloadJson },
      hasRefreshToken: parsed.hasRefreshToken,
    }
  }

  const raw =
    loc.storageKind === 'managed'
      ? await readPrivateFileNoFollow(rootAccounts, loc.authJsonPath)
      : await readFile(loc.authJsonPath, 'utf8').catch(() => null)
  if (raw === null || raw.trim().length === 0) return null
  const parsed = parseCodexAuthJson(raw)
  if (parsed === null || parsed.expiresAtMs === null) return null
  return {
    rawText: raw,
    rawDigest: sha256Hex(raw),
    expiresAtMs: parsed.expiresAtMs,
    accessTokenHash: sha256Hex(parsed.accessToken),
    ...(parsed.accountEmail !== undefined ? { accountEmail: parsed.accountEmail } : {}),
    ...(parsed.identityFingerprint !== undefined
      ? { identityFingerprint: parsed.identityFingerprint }
      : {}),
    lendPayload: {
      engine: 'codex',
      tokens: {
        access_token: parsed.accessToken,
        ...(parsed.idToken !== undefined ? { id_token: parsed.idToken } : {}),
        ...(parsed.accountId !== undefined ? { account_id: parsed.accountId } : {}),
      },
    },
    hasRefreshToken: parsed.refreshToken !== undefined,
  }
}

export const AGY_RENEW_CMD_TIMEOUT_MS = 22_000
export const CODEX_RENEW_TIMEOUT_MS = 22_000
const AGY_LOG_TAIL_BUDGET_BYTES = 64 * 1024

export interface AgyRefreshCommandInput {
  binPath: string
  renewingGeminiDir: string
  timeoutMs: number
  baseEnv?: Readonly<NodeJS.ProcessEnv>
  proxyEnv?: Readonly<Record<string, string>>
}

export interface AgyRefreshCommandOutput {
  exitCode: number | null
  timedOut: boolean
  stdoutTail: string
  stderrTail: string
  logTail: string
}

export interface CodexRefreshCommandInput {
  binPath: string
  codexHomeDir: string
  timeoutMs: number
  baseEnv?: Readonly<NodeJS.ProcessEnv>
  proxyEnv?: Readonly<Record<string, string>>
}

export interface CodexRefreshCommandOutput {
  ok: boolean
  timedOut: boolean
  errorMessage?: string
  stderrTail: string
}

function appendBoundedTail(prev: string, chunk: string, maxChars: number): string {
  const combined = prev + chunk
  return combined.length <= maxChars ? combined : combined.slice(combined.length - maxChars)
}

/** 读取 `.renewing/.gemini/antigravity-cli/log/*.log` 尾部合计最多 64 KiB。 */
export async function readAgyRenewingLogsTail(
  renewingGeminiDir: string,
  maxBytes = AGY_LOG_TAIL_BUDGET_BYTES,
): Promise<string> {
  const logDir = join(renewingGeminiDir, 'antigravity-cli', 'log')
  const entries = await readdir(logDir, { withFileTypes: true }).catch(() => [])
  const logFiles: Array<{ path: string; mtimeMs: number }> = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.log')) continue
    const full = join(logDir, entry.name)
    const info = await stat(full).catch(() => null)
    if (info !== null) logFiles.push({ path: full, mtimeMs: info.mtimeMs })
  }
  logFiles.sort((a, b) => b.mtimeMs - a.mtimeMs)
  let remaining = maxBytes
  const parts: string[] = []
  for (const file of logFiles) {
    if (remaining <= 0) break
    const tail = await readAgyLogTail(file.path, remaining)
    if (tail.length === 0) continue
    parts.push(tail)
    remaining -= Buffer.byteLength(tail, 'utf8')
  }
  return parts.join('\n')
}

/**
 * 默认 Agy 刷新执行器：
 * 注入 `scrubAgyHostEnv` + `ANTIGRAVITY_GEMINI_DIR` + `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`
 * + `AGY_CLI_DISABLE_AUTO_UPDATE=true` + `SSH_CLIENT=127.0.0.1 0 0` 执行 `agy models`。
 */
export async function defaultRunAgyRefreshCommand(
  input: AgyRefreshCommandInput,
): Promise<AgyRefreshCommandOutput> {
  const env: NodeJS.ProcessEnv = {
    ...scrubAgyHostEnv(input.baseEnv ?? process.env),
    ...(input.proxyEnv ?? {}),
    [AGY_GEMINI_DIR_ENV]: input.renewingGeminiDir,
    [AGY_FORCE_FILE_STORAGE_ENV]: '1',
    [AGY_DISABLE_AUTO_UPDATE_ENV]: AGY_DISABLE_AUTO_UPDATE_VALUE,
    SSH_CLIENT: AGY_HEADLESS_SSH_CLIENT,
  }
  const args = ['--gemini-dir', input.renewingGeminiDir, 'models']

  return await new Promise<AgyRefreshCommandOutput>((resolve, reject) => {
    const child = spawn(input.binPath, args, {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stdoutTail = ''
    let stderrTail = ''
    let timedOut = false
    let settled = false

    const finish = async (exitCode: number | null): Promise<void> => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const logTail = await readAgyRenewingLogsTail(input.renewingGeminiDir).catch(() => '')
      resolve({
        exitCode,
        timedOut,
        stdoutTail: redactAccountSecrets(stdoutTail),
        stderrTail: redactAccountSecrets(stderrTail),
        logTail: redactAccountSecrets(logTail),
      })
    }

    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill('SIGTERM')
      } catch {
        // ignore
      }
      const killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // ignore
        }
      }, 1_500)
      killTimer.unref?.()
    }, input.timeoutMs)
    timer.unref?.()

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutTail = appendBoundedTail(stdoutTail, chunk.toString('utf8'), 16 * 1024)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderrTail = appendBoundedTail(stderrTail, chunk.toString('utf8'), 16 * 1024)
    })
    child.on('error', err => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', code => {
      void finish(code)
    })
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 默认 Codex 刷新执行器：
 * 启动一次性轻量 `codex app-server`（独立 `CODEX_HOME`，剥离 API Key 变量），
 * 执行 `initialize` → `initialized` → `account/read { refreshToken: true }`（总超时 22s）。
 */
export async function defaultRunCodexRefreshCommand(
  input: CodexRefreshCommandInput,
): Promise<CodexRefreshCommandOutput> {
  const env: NodeJS.ProcessEnv = {
    ...(input.baseEnv ?? process.env),
    ...(input.proxyEnv ?? {}),
    CODEX_HOME: input.codexHomeDir,
  }
  delete env.OPENAI_API_KEY
  delete env.MAGPIE_API_KEY
  delete env.CODEX_API_KEY

  return await new Promise<CodexRefreshCommandOutput>((resolve, reject) => {
    const child = spawn(input.binPath, ['app-server'], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })

    let stderrTail = ''
    let stdoutBuf = ''
    let timedOut = false
    let settled = false
    let stage: 'init' | 'account_read' | 'done' = 'init'

    const shutdownChild = (): void => {
      try {
        child.stdin.end()
      } catch {
        // ignore
      }
      try {
        child.kill('SIGTERM')
      } catch {
        // ignore
      }
      const killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // ignore
        }
      }, 1_000)
      killTimer.unref?.()
    }

    const done = (result: CodexRefreshCommandOutput): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      shutdownChild()
      resolve({
        ...result,
        stderrTail: redactAccountSecrets(result.stderrTail),
        ...(result.errorMessage !== undefined
          ? { errorMessage: redactAccountSecrets(result.errorMessage) }
          : {}),
      })
    }

    const sendJson = (payload: Record<string, unknown>): void => {
      try {
        child.stdin.write(`${JSON.stringify(payload)}\n`)
      } catch (error) {
        done({
          ok: false,
          timedOut: false,
          errorMessage: `failed to write codex rpc: ${(error as Error).message}`,
          stderrTail,
        })
      }
    }

    const timer = setTimeout(() => {
      timedOut = true
      done({
        ok: false,
        timedOut: true,
        errorMessage: `codex app-server refresh timed out after ${input.timeoutMs}ms`,
        stderrTail,
      })
    }, input.timeoutMs)
    timer.unref?.()

    child.stderr.on('data', (chunk: Buffer) => {
      stderrTail = appendBoundedTail(stderrTail, chunk.toString('utf8'), 16 * 1024)
    })

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBuf += chunk.toString('utf8')
      let idx = stdoutBuf.indexOf('\n')
      while (idx !== -1) {
        const line = stdoutBuf.slice(0, idx).trim()
        stdoutBuf = stdoutBuf.slice(idx + 1)
        idx = stdoutBuf.indexOf('\n')
        if (line.length === 0) continue
        let msg: unknown
        try {
          msg = JSON.parse(line)
        } catch {
          continue
        }
        if (!isRecord(msg)) continue
        if (stage === 'init' && msg.id === 1) {
          if (msg.error !== undefined) {
            const errMsg =
              isRecord(msg.error) && typeof msg.error.message === 'string'
                ? msg.error.message
                : 'codex initialize failed'
            done({ ok: false, timedOut: false, errorMessage: errMsg, stderrTail })
            return
          }
          stage = 'account_read'
          sendJson({ jsonrpc: '2.0', method: 'initialized', params: {} })
          sendJson({
            jsonrpc: '2.0',
            id: 2,
            method: 'account/read',
            params: { refreshToken: true },
          })
          return
        }
        if (stage === 'account_read' && msg.id === 2) {
          stage = 'done'
          if (msg.error !== undefined) {
            const errObj = isRecord(msg.error) ? msg.error : {}
            const codePart = errObj.code !== undefined ? `[${String(errObj.code)}] ` : ''
            const msgPart =
              typeof errObj.message === 'string' ? errObj.message : 'codex account/read failed'
            done({
              ok: false,
              timedOut: false,
              errorMessage: `${codePart}${msgPart}`,
              stderrTail,
            })
            return
          }
          done({ ok: true, timedOut: false, stderrTail })
          return
        }
      }
    })

    child.on('error', err => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    })

    child.on('close', code => {
      if (settled) return
      done({
        ok: false,
        timedOut,
        errorMessage: `codex app-server exited unexpectedly (code=${String(code)})`,
        stderrTail,
      })
    })

    sendJson({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        clientInfo: { name: 'starhive-account-refresher', version: '1.0.0' },
        capabilities: {},
      },
    })
  })
}

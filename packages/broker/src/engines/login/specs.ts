import { stat } from 'node:fs/promises'
import { delimiter, join } from 'node:path'

import {
  isSubscriptionAccountEngine,
  type EngineLoginMethod,
  type EngineName,
  type SubscriptionAccountEngine,
} from '@starhive/protocol'

import {
  AccountStoreError,
  assertValidAccountId,
  prepareManagedAccountDirs,
  probeManagedAccountAuth,
  readAccountMeta,
  writeAccountMeta,
} from '../../accounts/store.js'
import { AGY_FORCE_FILE_STORAGE_ENV } from '../../shared/agyAuth.js'

export interface AccountLoginTarget {
  accountId: string
  engine: SubscriptionAccountEngine
  agyGeminiDir?: string
  codexHomeDir?: string
}

export interface EngineLoginStartOptions {
  /** 可选：将新登录隔离写入 `<root>/state/accounts/<accountId>/{agy/.gemini,codex}`。 */
  accountId?: string
}

export type ResolveAccountLoginTargetResult =
  | { ok: true; target: AccountLoginTarget | undefined }
  | { ok: false; code: 'BAD_REQUEST' | 'INTERNAL'; message: string }

export interface ResolvedLoginSpec {
  method: EngineLoginMethod
  args: string[]
  needsInput: boolean
  inputHint?: string
  initialMessage: string
  awaitingMessage: string
  /** 优先使用 shim URL（如 agy / codex browser）还是 PTY URL（如 device 验证码链接）。 */
  preferPtyUrl: boolean
  /** 成功后进程不会自动退出，需靠凭据探测主动结束（如 agy）。 */
  completeViaAuthProbe: boolean
}

export function resolveLoginSpec(
  engine: EngineName,
  requestedMethod?: EngineLoginMethod,
): ResolvedLoginSpec {
  switch (engine) {
    case 'codex': {
      const method: EngineLoginMethod = requestedMethod === 'browser' ? 'browser' : 'device'
      if (method === 'browser') {
        return {
          method,
          args: ['login'],
          needsInput: true,
          inputHint: '粘贴浏览器跳转后的 http://127.0.0.1:1455/auth/callback?... 地址',
          initialMessage: '正在启动 Codex 浏览器 OAuth 登录…',
          awaitingMessage:
            '请在网页完成 ChatGPT 授权；若页面提示无法连接 localhost，请复制地址栏回调链接粘贴到下方',
          preferPtyUrl: false,
          completeViaAuthProbe: false,
        }
      }
      return {
        method,
        args: ['login', '--device-auth'],
        needsInput: false,
        initialMessage: '正在向 OpenAI 申请 Codex 一次性设备登录码…',
        awaitingMessage: '请打开下方网页并输入一次性验证码，完成后此处会自动检测登录成功',
        preferPtyUrl: true,
        completeViaAuthProbe: false,
      }
    }
    case 'agy':
      return {
        method: 'google',
        args: [],
        needsInput: true,
        inputHint: '粘贴 Google 授权完成页面显示的授权码（Authorization Code）',
        initialMessage: '正在启动 Antigravity Google 网页登录…',
        awaitingMessage: '请在打开的 Google 页面完成授权，然后复制页面显示的授权码粘贴到下方提交',
        preferPtyUrl: false,
        completeViaAuthProbe: true,
      }
    case 'dsh':
      return {
        method: requestedMethod ?? 'browser',
        args: [],
        needsInput: false,
        initialMessage: '正在启动 DeepSeek Harness (dsh) 登录…',
        awaitingMessage: '请在打开的页面完成授权，完成后此处会自动检测登录成功',
        preferPtyUrl: false,
        completeViaAuthProbe: true,
      }
  }
}

export function shouldAutoSendEnter(
  engine: EngineName,
  _method: EngineLoginMethod,
  plainOutput: string,
): boolean {
  return engine === 'agy' && /Select login method|1\.\s*Google OAuth/i.test(plainOutput)
}

export function needsDeviceCodeBeforeReady(
  engine: EngineName,
  method: EngineLoginMethod,
): boolean {
  return engine === 'codex' && method === 'device'
}

export async function resolveAccountLoginTarget(
  root: string | undefined,
  engine: EngineName,
  accountId: string | undefined,
): Promise<ResolveAccountLoginTargetResult> {
  if (accountId === undefined) return { ok: true, target: undefined }
  if (!isSubscriptionAccountEngine(engine)) {
    return {
      ok: false,
      code: 'BAD_REQUEST',
      message: `引擎 ${engine} 不支持按账号隔离登录`,
    }
  }
  if (root === undefined || root.trim().length === 0) {
    return {
      ok: false,
      code: 'INTERNAL',
      message: '缺少 broker root，无法准备隔离账号凭据目录',
    }
  }
  try {
    const validId = assertValidAccountId(accountId)
    const prepared = await prepareManagedAccountDirs(root, validId, engine)
    return {
      ok: true,
      target: {
        accountId: validId,
        engine,
        ...(prepared.agyGeminiDir !== undefined ? { agyGeminiDir: prepared.agyGeminiDir } : {}),
        ...(prepared.codexDir !== undefined ? { codexHomeDir: prepared.codexDir } : {}),
      },
    }
  } catch (error) {
    const code = error instanceof AccountStoreError ? 'BAD_REQUEST' : 'INTERNAL'
    return { ok: false, code, message: (error as Error).message }
  }
}

export function applyAccountLoginOverrides(
  args: readonly string[],
  target: AccountLoginTarget | undefined,
  env: Record<string, string>,
): string[] {
  if (target === undefined) return [...args]
  if (target.engine === 'agy' && target.agyGeminiDir !== undefined) {
    env.ANTIGRAVITY_GEMINI_DIR = target.agyGeminiDir
    env[AGY_FORCE_FILE_STORAGE_ENV] = '1'
    return [...args, '--gemini-dir', target.agyGeminiDir]
  }
  if (target.engine === 'codex' && target.codexHomeDir !== undefined) {
    env.CODEX_HOME = target.codexHomeDir
  }
  return [...args]
}

export async function agyGeminiCredMtimeMs(geminiDir: string): Promise<number> {
  let latest = 0
  for (const path of [
    join(geminiDir, 'antigravity-cli', 'antigravity-oauth-token'),
    join(geminiDir, 'oauth_creds.json'),
    join(geminiDir, 'google_accounts.json'),
  ]) {
    try {
      const info = await stat(path)
      if (info.isFile() && info.size > 0 && info.mtimeMs > latest) latest = info.mtimeMs
    } catch {
      // ignore missing file
    }
  }
  return latest
}

export async function persistManagedAccountMeta(
  root: string | undefined,
  target: AccountLoginTarget | undefined,
): Promise<void> {
  if (root === undefined || target === undefined) return
  const existing = await readAccountMeta(root, target.accountId).catch(() => null)
  const { identity } = await probeManagedAccountAuth(root, target.accountId, target.engine).catch(
    () => ({ identity: {} as { accountEmail?: string; identityFingerprint?: string } }),
  )
  await writeAccountMeta(root, target.accountId, {
    engine: target.engine,
    storageKind: 'managed',
    createdAt: existing?.createdAt ?? new Date().toISOString(),
    ...(identity.accountEmail !== undefined ? { accountEmail: identity.accountEmail } : {}),
    ...(identity.identityFingerprint !== undefined
      ? { identityFingerprint: identity.identityFingerprint }
      : {}),
  })
}

export function buildEngineLoginEnv(input: {
  home: string
  platform: NodeJS.Platform
  shimDir: string
  browserBin: string
  engine: EngineName
  toolsEnv?: NodeJS.ProcessEnv
  proxyEnv?: Record<string, string>
  managedBinDir?: string
  systemExtraDirs?: readonly string[]
}): Record<string, string> {
  const base: Record<string, string> = {}
  for (const [k, v] of Object.entries({ ...process.env, ...input.toolsEnv, ...input.proxyEnv })) {
    if (typeof v === 'string') base[k] = v
  }
  const pathSep = input.platform === 'win32' ? ';' : delimiter
  const pathParts = [input.shimDir]
  if (input.managedBinDir !== undefined) pathParts.push(input.managedBinDir)
  if (input.systemExtraDirs !== undefined && input.systemExtraDirs.length > 0) {
    pathParts.push(...input.systemExtraDirs)
  }
  const toolsPath = input.toolsEnv?.PATH ?? input.toolsEnv?.Path
  const existingPath =
    input.platform === 'win32'
      ? (toolsPath ?? base.PATH ?? base.Path)
      : (base.PATH ?? base.Path)
  if (existingPath) pathParts.push(existingPath)
  base.PATH = pathParts.join(pathSep)
  if (input.platform === 'win32' && 'Path' in base) delete base.Path
  base.HOME = input.home
  if (input.platform === 'win32') base.USERPROFILE = input.home
  base.BROWSER = input.browserBin
  base.TERM = 'xterm-256color'
  if (input.engine === 'agy' && base[AGY_FORCE_FILE_STORAGE_ENV] === undefined) {
    base[AGY_FORCE_FILE_STORAGE_ENV] = '1'
  }
  return base
}

import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { GitRemoteTransport, ScmProvider, ScmProxyMode } from '@starhive/protocol'

import { isNoProxyMatch } from '../shared/httpProxy.js'
import { redactSecrets } from '../shared/redact.js'

export interface ResolvedGitAuth {
  provider?: ScmProvider
  host?: string
  transport: GitRemoteTransport
  token?: string
  preferHttpsWithToken?: boolean
  proxyMode: ScmProxyMode
  proxyEnv?: Readonly<Record<string, string | undefined>>
}

const PROXY_ENV_KEYS = [
  'http_proxy',
  'HTTP_PROXY',
  'https_proxy',
  'HTTPS_PROXY',
  'all_proxy',
  'ALL_PROXY',
  'no_proxy',
  'NO_PROXY',
] as const

export function buildGitProxyEnv(
  baseEnv: NodeJS.ProcessEnv,
  proxyEnv: Readonly<Record<string, string | undefined>> | undefined,
  proxyMode: ScmProxyMode,
  remoteHost: string | undefined,
): Record<string, string | undefined> {
  const patch: Record<string, string | undefined> = {}
  if (proxyMode === 'direct') {
    for (const key of PROXY_ENV_KEYS) {
      if (key === 'no_proxy' || key === 'NO_PROXY') continue
      patch[key] = undefined
    }
    return patch
  }
  const source = { ...baseEnv, ...(proxyEnv ?? {}) }
  if (proxyMode === 'auto' && remoteHost !== undefined) {
    const noProxy = source.no_proxy ?? source.NO_PROXY
    if (isNoProxyMatch(remoteHost, noProxy)) {
      return patch
    }
  }
  for (const key of PROXY_ENV_KEYS) {
    const val = source[key]
    if (val !== undefined && val.length > 0) patch[key] = val
  }
  return patch
}

export interface GitAuthExecution {
  extraArgs: string[]
  envOverrides: Record<string, string | undefined>
  secrets: string[]
}

const ASKPASS_SCRIPT = [
  '#!/bin/sh',
  'case "$1" in',
  '  *[Uu]sername*) printf "%s\\n" "$STARHIVE_GIT_USER" ;;',
  '  *) printf "%s\\n" "$STARHIVE_GIT_PASS" ;;',
  'esac',
  '',
].join('\n')

/**
 * 为单次 git fetch / push 构建临时认证上下文（不写入 .git/config，并在结束时销毁临时脚本与脱敏错误）。
 */
export async function withGitAuth<T>(
  auth: ResolvedGitAuth | null,
  baseEnv: NodeJS.ProcessEnv,
  fn: (ctx: GitAuthExecution) => Promise<T>,
): Promise<T> {
  if (auth === null) {
    return fn({ extraArgs: [], envOverrides: {}, secrets: [] })
  }

  const proxyPatch = buildGitProxyEnv(baseEnv, auth.proxyEnv, auth.proxyMode, auth.host)
  const useHttpsToken =
    auth.token !== undefined &&
    auth.token.length > 0 &&
    (auth.transport === 'https' || auth.preferHttpsWithToken === true)

  if (!useHttpsToken) {
    const envOverrides: Record<string, string | undefined> = { ...proxyPatch }
    if (auth.transport === 'ssh' && baseEnv.GIT_SSH_COMMAND === undefined) {
      envOverrides.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes'
    }
    return fn({ extraArgs: [], envOverrides, secrets: [] })
  }

  const token = auth.token!
  const askpassDir = await mkdtemp(join(tmpdir(), 'starhive-askpass-'))
  await chmod(askpassDir, 0o700)
  const askpassPath = join(askpassDir, 'askpass.sh')
  await writeFile(askpassPath, ASKPASS_SCRIPT, { encoding: 'utf8', mode: 0o700 })
  await chmod(askpassPath, 0o700)

  const extraArgs = ['-c', 'credential.helper=']
  if (auth.transport === 'ssh' && auth.preferHttpsWithToken === true && auth.host !== undefined) {
    const hostOnly = auth.host.split(':')[0] ?? auth.host
    extraArgs.push(
      '-c',
      `url.https://${auth.host}/.insteadOf=git@${hostOnly}:`,
      '-c',
      `url.https://${auth.host}/.insteadOf=ssh://git@${hostOnly}/`,
    )
  }

  const gitUser = auth.provider === 'gitlab' ? 'oauth2' : 'x-access-token'
  const envOverrides: Record<string, string | undefined> = {
    ...proxyPatch,
    GIT_ASKPASS: askpassPath,
    GIT_TERMINAL_PROMPT: '0',
    STARHIVE_GIT_USER: gitUser,
    STARHIVE_GIT_PASS: token,
  }

  try {
    return await fn({ extraArgs, envOverrides, secrets: [token] })
  } catch (error) {
    if (error instanceof Error) {
      const redacted = redactSecrets(error.message, [token])
      if (redacted !== error.message) {
        error.message = redacted
      }
    }
    throw error
  } finally {
    await rm(askpassDir, { recursive: true, force: true }).catch(() => undefined)
  }
}

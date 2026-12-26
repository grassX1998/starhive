import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { probeAgyAuth } from '../agentPlugins/agy.js'
import { shouldForceAgyFileStorage } from '../shared/agyAuth.js'
import { probeAllLocalEngineAuth, probeLocalEngineAuth } from './auth.js'

const temps: string[] = []

async function tempHome(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'starhive-auth-'))
  temps.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(temps.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

function makeJwtWithEmail(email: string): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')
  const payload = Buffer.from(JSON.stringify({ email, sub: 'user-123' })).toString('base64url')
  return `${header}.${payload}.sig`
}

describe('probeLocalEngineAuth', () => {
  it('空目录全部返回未登录（loggedIn: false）', async () => {
    const home = await tempHome()
    const all = await probeAllLocalEngineAuth(home, {})
    expect(all).toEqual({
      claude: { loggedIn: false },
      codex: { loggedIn: false },
      opencode: { loggedIn: false },
      agy: { loggedIn: false },
      dsh: { loggedIn: false },
      omo: { loggedIn: false },
    })
  })

  it('Claude 读取 .credentials.json + .claude.json email，绝不回传 token 原文', async () => {
    const home = await tempHome()
    await mkdir(join(home, '.claude'), { recursive: true })
    const secretToken = 'sk-ant-test-super-secret-claude-token'
    await writeFile(
      join(home, '.claude', '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: secretToken, refreshToken: 'rt-secret' } }),
    )
    await writeFile(
      join(home, '.claude.json'),
      JSON.stringify({ oauthAccount: { emailAddress: 'alice@example.com' } }),
    )

    const status = await probeLocalEngineAuth(home, 'claude')
    expect(status).toEqual({
      loggedIn: true,
      account: 'alice@example.com',
      source: 'host-credentials',
    })
    expect(JSON.stringify(status)).not.toContain(secretToken)
    expect(JSON.stringify(status)).not.toContain('rt-secret')
  })

  it('Codex 从 id_token JWT 解析邮箱且支持 OPENAI_API_KEY 回退，不泄露密钥', async () => {
    const home = await tempHome()
    await mkdir(join(home, '.codex'), { recursive: true })
    const jwt = makeJwtWithEmail('bob@openai.example')
    await writeFile(
      join(home, '.codex', 'auth.json'),
      JSON.stringify({
        tokens: {
          access_token: 'SECRET-CODEX-ACCESS',
          id_token: jwt,
        },
      }),
    )

    const status = await probeLocalEngineAuth(home, 'codex')
    expect(status).toEqual({
      loggedIn: true,
      account: 'bob@openai.example',
      source: 'host-auth-json',
    })
    expect(JSON.stringify(status)).not.toContain('SECRET-CODEX-ACCESS')

    await writeFile(
      join(home, '.codex', 'auth.json'),
      JSON.stringify({ OPENAI_API_KEY: 'sk-openai-secret' }),
    )
    const apiKeyStatus = await probeLocalEngineAuth(home, 'codex')
    expect(apiKeyStatus).toEqual({
      loggedIn: true,
      account: '本机 auth.json',
      source: 'host-auth-json',
    })
    expect(JSON.stringify(apiKeyStatus)).not.toContain('sk-openai-secret')
  })

  it('OpenCode 优先读取 XDG_DATA_HOME 再回退 ~/.local/share，仅返回 provider 名称', async () => {
    const home = await tempHome()
    const xdg = join(home, 'custom-xdg')
    await mkdir(join(xdg, 'opencode'), { recursive: true })
    await writeFile(
      join(xdg, 'opencode', 'auth.json'),
      JSON.stringify({
        anthropic: { type: 'oauth', access: 'SECRET-OPENCODE-ACCESS' },
        openai: { type: 'api', key: 'SECRET-OPENCODE-KEY' },
      }),
    )

    const status = await probeLocalEngineAuth(home, 'opencode', { XDG_DATA_HOME: xdg })
    expect(status).toEqual({
      loggedIn: true,
      account: 'anthropic, openai',
      source: 'host-auth-json',
    })
    expect(JSON.stringify(status)).not.toContain('SECRET-OPENCODE-ACCESS')
    expect(JSON.stringify(status)).not.toContain('SECRET-OPENCODE-KEY')
  })

  it('Antigravity 检测 ~/.gemini oauth 与活跃账号', async () => {
    const home = await tempHome()
    await mkdir(join(home, '.gemini'), { recursive: true })
    await writeFile(
      join(home, '.gemini', 'oauth_creds.json'),
      JSON.stringify({ access_token: 'SECRET-GOOGLE-OAUTH' }),
    )
    await writeFile(
      join(home, '.gemini', 'google_accounts.json'),
      JSON.stringify({ active: 'carol@gmail.com' }),
    )

    const status = await probeLocalEngineAuth(home, 'agy')
    expect(status).toEqual({
      loggedIn: true,
      account: 'carol@gmail.com',
      source: 'host-oauth',
    })
    expect(JSON.stringify(status)).not.toContain('SECRET-GOOGLE-OAUTH')
  })

  it('Antigravity 未登录目录不误判，存在非空 antigravity-oauth-token 才判已登录', async () => {
    const home = await tempHome()
    await mkdir(join(home, '.gemini', 'antigravity-cli'), { recursive: true })
    await writeFile(join(home, '.gemini', 'antigravity-cli', 'installation_id'), 'install-1')

    expect(await probeLocalEngineAuth(home, 'agy')).toEqual({ loggedIn: false })

    await writeFile(
      join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
      'opaque-oauth-token-bytes',
    )
    const logged = await probeLocalEngineAuth(home, 'agy')
    expect(logged).toEqual({
      loggedIn: true,
      account: 'Google 订阅',
      source: 'host-oauth',
    })
    expect(JSON.stringify(logged)).not.toContain('opaque-oauth-token-bytes')
  })

  it('macOS LaunchDaemon 下仅有 history.jsonl 不再误判 Antigravity 已登录，需文件凭据', async () => {
    const home = await tempHome()
    await mkdir(join(home, '.gemini', 'antigravity-cli'), { recursive: true })
    await writeFile(join(home, '.gemini', 'antigravity-cli', 'history.jsonl'), '{"q":"hi"}\n')
    const hasMacKeychain = vi.fn(async () => true)

    // LaunchDaemon（STARHIVE_SUPERVISOR=launchd）无法访问用户登录钥匙串，必须返回未登录且不误走钥匙串。
    const launchdStatus = await probeAgyAuth(
      home,
      { STARHIVE_SUPERVISOR: 'launchd' },
      { platform: 'darwin', hasMacKeychain },
    )
    expect(launchdStatus).toEqual({ loggedIn: false })
    expect(hasMacKeychain).not.toHaveBeenCalled()

    // 非 LaunchDaemon 会话下真实探测到钥匙串条目才判定已登录。
    const guiStatus = await probeAgyAuth(home, {}, { platform: 'darwin', hasMacKeychain })
    expect(guiStatus).toEqual({
      loggedIn: true,
      account: '本机钥匙串',
      source: 'keychain',
    })
    expect(hasMacKeychain).toHaveBeenCalledTimes(1)

    // 非 LaunchDaemon 下钥匙串不可读且无文件凭据时，即使存在 history.jsonl 也不误判。
    const missingKeychainStatus = await probeAgyAuth(
      home,
      {},
      { platform: 'darwin', hasMacKeychain: async () => false },
    )
    expect(missingKeychainStatus).toEqual({ loggedIn: false })

    // 写入文件凭据后，LaunchDaemon 立即识别为已登录。
    await writeFile(
      join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
      'token-bytes',
    )
    const fileLogged = await probeAgyAuth(
      home,
      { STARHIVE_SUPERVISOR: 'launchd' },
      { platform: 'darwin', hasMacKeychain },
    )
    expect(fileLogged).toEqual({
      loggedIn: true,
      account: 'Google 订阅',
      source: 'host-oauth',
    })
  })

  it('shouldForceAgyFileStorage 在 macOS launchd 或存在文件凭据时生效，保留显式覆盖与非 macOS 行为', async () => {
    const home = await tempHome()
    expect(await shouldForceAgyFileStorage(home, {}, 'linux')).toBe(false)
    expect(await shouldForceAgyFileStorage(home, { STARHIVE_SUPERVISOR: 'launchd' }, 'linux')).toBe(false)
    expect(await shouldForceAgyFileStorage(home, {}, 'darwin')).toBe(false)
    expect(await shouldForceAgyFileStorage(home, {}, 'win32')).toBe(false)
    expect(await shouldForceAgyFileStorage(home, { STARHIVE_SUPERVISOR: 'launchd' }, 'darwin')).toBe(true)
    expect(
      await shouldForceAgyFileStorage(
        home,
        { STARHIVE_SUPERVISOR: 'launchd', AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '0' },
        'darwin',
      ),
    ).toBe(false)

    await mkdir(join(home, '.gemini', 'antigravity-cli'), { recursive: true })
    await writeFile(join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'tok')
    expect(await shouldForceAgyFileStorage(home, {}, 'darwin')).toBe(true)
    expect(await shouldForceAgyFileStorage(home, {}, 'win32')).toBe(true)
  })
})

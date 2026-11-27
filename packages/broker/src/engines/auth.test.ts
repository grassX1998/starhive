import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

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
    })
  })

  it('Claude 读取 .credentials.json + .claude.json email，绝不回传 token 原文', async () => {
    const home = await tempHome()
    await mkdir(join(home, '.claude'), { recursive: true })
    const secretToken = 'sk-ant-oat01-SUPER-SECRET-CLAUDE-TOKEN'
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
})

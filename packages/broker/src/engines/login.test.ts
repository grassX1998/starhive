import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { EngineAuthStatus, EngineName } from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createBrowserShim, readLastShimUrl } from './login/browserShim.js'

import {
  createEngineLoginManager,
  extractDeviceCode,
  extractHttpsUrls,
  extractLocalCallbackPort,
  parseMatchingLoopbackCallback,
  type LoginPtyProcess,
} from './login.js'

const temps: string[] = []

async function tempHome(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'starhive-login-test-'))
  temps.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(temps.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

class FakePty implements LoginPtyProcess {
  readonly writes: string[] = []
  killed = false
  private dataListeners: Array<(data: string) => void> = []
  private exitListeners: Array<(ev: { exitCode: number; signal?: number }) => void> = []

  onData(listener: (data: string) => void): void {
    this.dataListeners.push(listener)
  }

  onExit(listener: (ev: { exitCode: number; signal?: number }) => void): void {
    this.exitListeners.push(listener)
  }

  write(data: string): void {
    this.writes.push(data)
  }

  kill(): void {
    this.killed = true
  }

  emitData(chunk: string): void {
    for (const listener of this.dataListeners) listener(chunk)
  }

  emitExit(exitCode: number): void {
    for (const listener of this.exitListeners) listener({ exitCode })
  }
}

describe('engine login parsers & security guards', () => {
  it('extractHttpsUrls 支持 OSC-8 超链接与 TUI 折行拼接', () => {
    const claudeRaw =
      'If the browser did not open, visit:\r\n\x1b]8;;https://claude.ai/oauth/authorize?z-abc123\x07\x1b[94mhttps://claude.ai/oauth/authorize?z-abc123\x1b[39m\x1b]8;;\x07\r\n'
    expect(extractHttpsUrls(claudeRaw)).toEqual(['https://claude.ai/oauth/authorize?z-abc123'])

    const agyWrapped = [
      ' https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=107100',
      ' 6060591-demo&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&st',
      ' ate=xyz123',
      '',
      ' If you are not automatically redirected, paste below:',
    ].join('\r\n')
    expect(extractHttpsUrls(agyWrapped)).toEqual([
      'https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=1071006060591-demo&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=xyz123',
    ])
  })

  it('extractDeviceCode 识别 Codex 与 OpenCode 一次性验证码', () => {
    expect(
      extractDeviceCode(
        '1. Open https://auth.openai.com/codex/device\r\n2. Enter this one-time code (expires in 15 minutes)\r\n   55RE-U8ULF\r\n',
      ),
    ).toBe('55RE-U8ULF')
    expect(extractDeviceCode('│\r\n●  Enter code: JWBP-HHJW\r\n│\r\n')).toBe('JWBP-HHJW')
  })

  it('loopback 回调解析严格校验端口与回环地址，防止 SSRF', () => {
    const port = extractLocalCallbackPort(
      'https://auth.openai.com/oauth/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback',
    )
    expect(port).toBe(1455)

    expect(
      parseMatchingLoopbackCallback('http://localhost:1455/auth/callback?code=abc&state=s1', 1455),
    ).toEqual({
      port: 1455,
      pathAndQuery: '/auth/callback?code=abc&state=s1',
    })
    // 错误端口或非回环主机一律拒绝
    expect(
      parseMatchingLoopbackCallback('http://127.0.0.1:9999/auth/callback?code=abc', 1455),
    ).toBeNull()
    expect(
      parseMatchingLoopbackCallback('http://169.254.169.254:1455/latest/meta-data', 1455),
    ).toBeNull()
    expect(parseMatchingLoopbackCallback('https://127.0.0.1:1455/auth/callback', 1455)).toBeNull()
  })
})

describe('EngineLoginManager', () => {
  it('Codex 设备码登录：提取链接与一次性码并在退出后自动完成', async () => {
    const home = await tempHome()
    let fakePty!: FakePty
    let loggedIn = false
    const spawned: Array<{ file: string; args: string[] }> = []

    const mgr = createEngineLoginManager({
      home,
      autoKeyDelayMs: 10,
      authPollIntervalMs: 50,
      spawnPty: (file, args) => {
        spawned.push({ file, args })
        fakePty = new FakePty()
        setTimeout(() => {
          fakePty.emitData(
            '1. Open this link\r\n   https://auth.openai.com/codex/device\r\n2. Enter this one-time code\r\n   55RE-U8ULF\r\n',
          )
        }, 10)
        return fakePty
      },
      probeAuth: async (): Promise<EngineAuthStatus> =>
        loggedIn
          ? { loggedIn: true, account: 'dev@openai.example', source: 'host-auth-json' }
          : { loggedIn: false },
      probeAllAuth: async () => ({
        claude: { loggedIn: false },
        codex: loggedIn
          ? { loggedIn: true, account: 'dev@openai.example', source: 'host-auth-json' }
          : { loggedIn: false },
        opencode: { loggedIn: false },
        agy: { loggedIn: false },
        dsh: { loggedIn: false },
        omo: { loggedIn: false },
      }),
    })

    try {
      const started = await mgr.start('codex')
      expect(spawned[0]?.args).toEqual(['login', '--device-auth'])
      expect(started.status).toBe('awaiting_browser')
      expect(started.authUrl).toBe('https://auth.openai.com/codex/device')
      expect(started.userCode).toBe('55RE-U8ULF')
      expect(started.needsInput).toBe(false)

      loggedIn = true
      fakePty.emitExit(0)
      await new Promise(resolve => setTimeout(resolve, 40))

      const polled = await mgr.poll(started.sessionId)
      expect(polled.session.status).toBe('succeeded')
      expect(polled.session.auth?.account).toBe('dev@openai.example')
    } finally {
      mgr.stopAll()
    }
  })

  it('Codex 浏览器回调模式：转发 127.0.0.1:1455 回调链接完成认证', async () => {
    const home = await tempHome()
    let fakePty!: FakePty
    let loggedIn = false
    const forwardLoopback = vi.fn(async () => {
      loggedIn = true
      fakePty.emitExit(0)
    })

    const mgr = createEngineLoginManager({
      home,
      autoKeyDelayMs: 10,
      authPollIntervalMs: 50,
      forwardLoopback,
      spawnPty: () => {
        fakePty = new FakePty()
        setTimeout(() => {
          fakePty.emitData(
            'Starting local login server on http://localhost:1455.\r\nhttps://auth.openai.com/oauth/authorize?client_id=app&redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback&state=st1\r\n',
          )
        }, 10)
        return fakePty
      },
      probeAuth: async (): Promise<EngineAuthStatus> =>
        loggedIn ? { loggedIn: true, account: 'ChatGPT 订阅', source: 'host-auth-json' } : { loggedIn: false },
      probeAllAuth: async () => ({
        claude: { loggedIn: false },
        codex: loggedIn ? { loggedIn: true, account: 'ChatGPT 订阅' } : { loggedIn: false },
        opencode: { loggedIn: false },
        agy: { loggedIn: false },
        dsh: { loggedIn: false },
        omo: { loggedIn: false },
      }),
    })

    try {
      const started = await mgr.start('codex', 'browser')
      expect(started.status).toBe('awaiting_browser')
      expect(started.needsInput).toBe(true)

      await mgr.submit(started.sessionId, 'http://localhost:1455/auth/callback?code=c1&state=st1')
      expect(forwardLoopback).toHaveBeenCalledWith(1455, '/auth/callback?code=c1&state=st1')

      await new Promise(resolve => setTimeout(resolve, 40))
      const polled = await mgr.poll(started.sessionId)
      expect(polled.session.status).toBe('succeeded')
    } finally {
      mgr.stopAll()
    }
  })

  it('Antigravity (agy)：自动选择 Google OAuth、提交授权码并靠凭据探测收尾', async () => {
    const home = await tempHome()
    let fakePty!: FakePty
    let capturedEnv: Record<string, string> | undefined
    let loggedIn = false

    const mgr = createEngineLoginManager({
      home,
      autoKeyDelayMs: 10,
      authPollIntervalMs: 40,
      spawnPty: (_file, _args, opts) => {
        capturedEnv = opts.env
        fakePty = new FakePty()
        setTimeout(() => {
          fakePty.emitData('Select login method:\r\n> 1. Google OAuth\r\n2. Use a Google Cloud project\r\n')
        }, 10)
        setTimeout(() => {
          fakePty.emitData(
            'https://accounts.google.com/o/oauth2/auth?client_id=107100&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=s9\r\nauthorization code...\r\n',
          )
        }, 30)
        return fakePty
      },
      probeAuth: async (engine: EngineName): Promise<EngineAuthStatus> =>
        engine === 'agy' && loggedIn
          ? { loggedIn: true, account: 'Google 订阅', source: 'host-oauth' }
          : { loggedIn: false },
      probeAllAuth: async () => ({
        claude: { loggedIn: false },
        codex: { loggedIn: false },
        opencode: { loggedIn: false },
        agy: loggedIn ? { loggedIn: true, account: 'Google 订阅', source: 'host-oauth' } : { loggedIn: false },
        dsh: { loggedIn: false },
        omo: { loggedIn: false },
      }),
    })

    try {
      const started = await mgr.start('agy')
      expect(capturedEnv?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1')
      expect(started.status).toBe('awaiting_browser')
      expect(started.authUrl).toContain('https://accounts.google.com/o/oauth2/auth')
      expect(started.needsInput).toBe(true)
      expect(fakePty.writes).toContain('\r')

      await mgr.submit(started.sessionId, '4/0A-AUTH-CODE')
      await new Promise(resolve => setTimeout(resolve, 110))
      expect(fakePty.writes).toContain('4/0A-AUTH-CODE')

      loggedIn = true
      const polled = await mgr.poll(started.sessionId)
      expect(polled.session.status).toBe('succeeded')
      expect(polled.session.auth?.account).toBe('Google 订阅')
      expect(fakePty.killed).toBe(true)
    } finally {
      mgr.stopAll()
    }
  })

  it('Claude 与 OpenCode：提取链接/设备码并支持取消清理', async () => {
    const home = await tempHome()
    let fakePty!: FakePty

    const mgr = createEngineLoginManager({
      home,
      autoKeyDelayMs: 10,
      authPollIntervalMs: 50,
      spawnPty: (_file, args) => {
        fakePty = new FakePty()
        if (args[0] === 'auth' && args[1] === 'login' && args[2] === 'opencode') {
          setTimeout(() => {
            fakePty.emitData('Select login method\r\n● OpenCode account\r\n')
          }, 10)
          setTimeout(() => {
            fakePty.emitData(
              '● Enter code: JWBP-HHJW\r\n● https://opencode.ai/console/device?user_code=JWBP-HHJW\r\n',
            )
          }, 30)
        } else {
          setTimeout(() => {
            fakePty.emitData(
              'Opening browser to sign in…\r\nhttps://claude.ai/oauth/authorize?z-abc\r\nPaste code here if prompted > ',
            )
          }, 10)
        }
        return fakePty
      },
      probeAuth: async () => ({ loggedIn: false }),
      probeAllAuth: async () => ({
        claude: { loggedIn: false },
        codex: { loggedIn: false },
        opencode: { loggedIn: false },
        agy: { loggedIn: false },
        dsh: { loggedIn: false },
        omo: { loggedIn: false },
      }),
    })

    try {
      const claudeSession = await mgr.start('claude')
      expect(claudeSession.authUrl).toBe('https://claude.ai/oauth/authorize?z-abc')
      expect(claudeSession.needsInput).toBe(true)
      await mgr.cancel(claudeSession.sessionId)
      expect(fakePty.killed).toBe(true)

      const opencodeSession = await mgr.start('opencode')
      expect(opencodeSession.authUrl).toContain('https://opencode.ai/console/device')
      expect(opencodeSession.userCode).toBe('JWBP-HHJW')
      expect(opencodeSession.needsInput).toBe(false)
    } finally {
      mgr.stopAll()
    }
  })

  it('并发调用 start(engine) 与期间 stopAll() 不会泄漏多余 PTY 或 browser shim 目录', async () => {
    const home = await tempHome()
    let probeCalls = 0
    let releaseFirstProbe!: () => void
    const spawnedPtys: FakePty[] = []

    const mgr = createEngineLoginManager({
      home,
      autoKeyDelayMs: 10,
      authPollIntervalMs: 50,
      spawnPty: () => {
        const pty = new FakePty()
        spawnedPtys.push(pty)
        return pty
      },
      probeAuth: async () => {
        probeCalls += 1
        if (probeCalls === 1) {
          await new Promise<void>(resolve => {
            releaseFirstProbe = resolve
          })
        }
        return { loggedIn: false }
      },
      probeAllAuth: async () => ({
        claude: { loggedIn: false },
        codex: { loggedIn: false },
        opencode: { loggedIn: false },
        agy: { loggedIn: false },
        dsh: { loggedIn: false },
        omo: { loggedIn: false },
      }),
    })

    try {
      const firstPromise = mgr.start('codex')
      const secondSession = await mgr.start('codex')
      expect(secondSession.engine).toBe('codex')
      expect(spawnedPtys).toHaveLength(1)

      // 放行先发起但已过期的 firstPromise：必须拒绝且绝不再 spawn 第二个 PTY
      releaseFirstProbe()
      await expect(firstPromise).rejects.toThrow(/已启动新的登录会话/)
      expect(spawnedPtys).toHaveLength(1)
      expect(spawnedPtys[0]?.killed).toBe(false)

      // 再验证 stopAll() 打断在途 start()：不会 spawn 新 PTY
      probeCalls = 0
      const thirdPromise = mgr.start('claude')
      mgr.stopAll()
      releaseFirstProbe()
      await expect(thirdPromise).rejects.toThrow(/登录服务已停止/)
      expect(spawnedPtys).toHaveLength(1)
      expect(spawnedPtys[0]?.killed).toBe(true)
    } finally {
      mgr.stopAll()
    }
  })

  it('win32 下 createBrowserShim 生成 .cmd + .cjs 包装并安全保留含 & 参数的 OAuth URL，登录 env 正确设置 BROWSER/PATH/USERPROFILE', async () => {
    const shim = await createBrowserShim({ platform: 'win32' })
    temps.push(shim.shimDir)
    expect(shim.browserBin).toBe(join(shim.shimDir, 'browser-shim.cmd'))
    const cmdContent = await readFile(shim.browserBin, 'utf8')
    expect(cmdContent).toContain('browser-shim.cjs')
    expect(await readFile(join(shim.shimDir, 'xdg-open.cmd'), 'utf8')).toContain('browser-shim.cjs')
    expect(await readFile(join(shim.shimDir, 'open.cmd'), 'utf8')).toContain('browser-shim.cjs')

    const oauthUrl =
      'https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=demo&state=a%26b'
    execFileSync(process.execPath, [join(shim.shimDir, 'browser-shim.cjs'), '--new-tab', oauthUrl])
    expect(await readLastShimUrl(shim.urlFile)).toBe(oauthUrl)

    const home = await tempHome()
    let capturedEnv: Record<string, string> | undefined
    const mgr = createEngineLoginManager({
      home,
      platform: 'win32',
      toolsEnv: { Path: 'C:\\Windows\\System32' },
      spawnPty: (_file, _args, options) => {
        capturedEnv = options.env
        return new FakePty()
      },
      probeAuth: async () => ({ loggedIn: false }),
      probeAllAuth: async () => ({
        claude: { loggedIn: false },
        codex: { loggedIn: false },
        opencode: { loggedIn: false },
        agy: { loggedIn: false },
        dsh: { loggedIn: false },
        omo: { loggedIn: false },
      }),
    })
    try {
      await mgr.start('agy')
      expect(capturedEnv?.BROWSER).toMatch(/browser-shim\.cmd$/)
      expect(capturedEnv?.USERPROFILE).toBe(home)
      expect(capturedEnv?.PATH).toContain(';')
      expect(capturedEnv?.PATH).toContain('C:\\Windows\\System32')
      expect(capturedEnv?.Path).toBeUndefined()
    } finally {
      mgr.stopAll()
    }
  })
})

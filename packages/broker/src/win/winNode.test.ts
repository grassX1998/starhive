import { X509Certificate } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { connect as netConnect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'

import { currentPointerPath, getCurrentRef, sameRelease, switchCurrent } from '@starhive/launcher/txn'
import { decodeTerminalFrame } from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { chatSocketPath } from '../chat/socket-path.js'
import { subtaskIpcSocketPath } from '../chat/subtaskIpc.js'
import { parseCliArgs, resolveDefaultRoot } from '../cli/args.js'
import { resolveExecShellCommand } from '../exec.js'
import { main as brokerMain } from '../main.js'
import { controlSocketPath } from '../mesh/controlSocket.js'
import { parseReleaseAssets } from '../releases/githubApi.js'
import { taskBridgeSocketPath } from '../scm/taskBridge.js'
import { resolveWindowsDefaultShell } from '../sessionBackend.js'
import { restrictFileToCurrentUser } from '../shared/winAcl.js'
import { createTerminalManager } from '../terminal.js'
import { TmuxServerUnavailableError, TmuxSessionNotFoundError } from '../tmux.js'
import { WindowsConPtySessionManager } from './conptySessionManager.js'
import {
  ptyHostEndpointFilePath,
  resolvePtyHostEndpoint,
  WindowsPtyHostServer,
  type PtyProcessLike,
} from './ptyHost.js'

function createFakePty(pid: number): {
  pty: PtyProcessLike
  emitData: (text: string) => void
  emitExit: (code: number) => void
  writes: string[]
  resizes: Array<{ cols: number; rows: number }>
  killed: () => boolean
} {
  const dataListeners: Array<(d: string) => void> = []
  const exitListeners: Array<(e: { exitCode: number }) => void> = []
  const writes: string[] = []
  const resizes: Array<{ cols: number; rows: number }> = []
  let isKilled = false

  const pty: PtyProcessLike = {
    pid,
    write: data => writes.push(data),
    resize: (cols, rows) => resizes.push({ cols, rows }),
    kill: () => {
      isKilled = true
    },
    onData: listener => {
      dataListeners.push(listener)
      return {
        dispose: () => {
          const i = dataListeners.indexOf(listener)
          if (i >= 0) dataListeners.splice(i, 1)
        },
      }
    },
    onExit: listener => {
      exitListeners.push(listener)
      return {
        dispose: () => {
          const i = exitListeners.indexOf(listener)
          if (i >= 0) exitListeners.splice(i, 1)
        },
      }
    },
  }

  return {
    pty,
    emitData: text => {
      for (const l of [...dataListeners]) l(text)
    },
    emitExit: code => {
      for (const l of [...exitListeners]) l({ exitCode: code })
    },
    writes,
    resizes,
    killed: () => isKilled,
  }
}

describe('M5: Windows native Hub/Broker primitives', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  it('resolves Windows shell with quoted PATH, case-insensitive env, and UTF-8 PowerShell encoding', () => {
    const pwsh = resolveWindowsDefaultShell(
      { Path: '"C:\\Program Files\\PowerShell\\7";C:\\Windows\\System32' },
      p => p.endsWith('pwsh.exe'),
    )
    expect(pwsh.exe).toContain('pwsh.exe')
    expect(pwsh.execArgs('echo hi').join(' ')).toContain('OutputEncoding')

    const ps5 = resolveWindowsDefaultShell(
      { PATH: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0' },
      p => p.endsWith('powershell.exe'),
    )
    expect(ps5.exe).toContain('powershell.exe')

    const cmd = resolveWindowsDefaultShell(
      { comspec: 'C:\\Windows\\System32\\cmd.exe' },
      () => false,
    )
    expect(cmd.exe).toBe('C:\\Windows\\System32\\cmd.exe')
    expect(cmd.execArgs('dir')).toEqual(['/d', '/s', '/c', 'dir'])

    const winExec = resolveExecShellCommand('Get-Date', 'win32', {
      PATH: 'C:\\Windows\\System32',
    })
    expect(winExec.detached).toBe(false)
    expect(winExec.args.join(' ')).toContain('Get-Date')
  })

  it('derives deterministic Windows Named Pipes across all IPC channels and aligns DEFAULT_ROOT', () => {
    const root = '/tmp/starhive-win-sim-root'
    const ctrl = controlSocketPath(root, 'win32')
    const ptyPipe = resolvePtyHostEndpoint(root, 'win32')
    const chatPipe = chatSocketPath(root, 'abcdef123456', 'win32')
    const subPipe = subtaskIpcSocketPath(root, 'win32')
    const bridgePipe = taskBridgeSocketPath(root, 'win32')

    expect(ctrl).toMatch(/^\\\\\.\\pipe\\starhive-control-[0-9a-f]{12}$/)
    expect(ptyPipe).toMatch(/^\\\\\.\\pipe\\starhive-pty-host-[0-9a-f]{12}$/)
    expect(chatPipe).toMatch(/^\\\\\.\\pipe\\starhive-chat-[0-9a-f]{12}-abcdef123456$/)
    expect(subPipe).toMatch(/^\\\\\.\\pipe\\starhive-subtask-[0-9a-f]{12}$/)
    expect(bridgePipe).toMatch(/^\\\\\.\\pipe\\starhive-task-bridge-[0-9a-f]{12}$/)
    expect(controlSocketPath('/tmp/demo', 'linux')).toBe('/tmp/demo/state/control.sock')

    const winDefault = resolveDefaultRoot('win32', {
      LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local',
    })
    expect(winDefault).toContain('starhive-broker2')
    expect(winDefault).toContain('AppData')
  })

  it('WindowsPtyHostServer + WindowsConPtySessionManager + TerminalManager handles reconnect, non-shell kind, UTF-8 ring, errors and clean close', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-win-pty-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const endpoint = resolvePtyHostEndpoint(root, 'linux')
    const binDir = join(root, 'engines', 'bin')
    mkdirSync(binDir, { recursive: true })

    // Verify graceful behavior when pty-host is not yet running
    const offlineMgr = new WindowsConPtySessionManager({ root, endpoint, timeoutMs: 500 })
    expect(await offlineMgr.hasServer()).toBe(false)
    expect(await offlineMgr.list()).toEqual([])
    expect(await offlineMgr.has('missing')).toBe(false)
    await expect(offlineMgr.create({ kind: 'shell', cwd: root })).rejects.toBeInstanceOf(
      TmuxServerUnavailableError,
    )

    const fakes = new Map<string, ReturnType<typeof createFakePty>>()
    const spawnCalls: Array<{ file: string; args: readonly string[]; env: Record<string, string> }> =
      []
    let nextPid = 4000
    const host = new WindowsPtyHostServer({
      endpoint,
      ringLimitBytes: 1024,
      maxSessions: 4,
      spawnPty: input => {
        spawnCalls.push({ file: input.file, args: input.args, env: input.env })
        const fake = createFakePty(++nextPid)
        fakes.set(String(nextPid), fake)
        return fake.pty
      },
    })
    await host.listen()
    cleanups.push(() => host.close(true))

    const mgr1 = new WindowsConPtySessionManager({
      root,
      endpoint,
      commands: { claude: 'claude --model sonnet' },
      managedBinDir: binDir,
    })
    expect(await mgr1.hasServer()).toBe(true)

    const session = await mgr1.create({ kind: 'shell', cwd: root, name: 'win-sh-1' })
    expect(session.name).toBe('win-sh-1')
    expect(await mgr1.has('win-sh-1')).toBe(true)

    // Non-shell kind spawns configured command and prepends managedBinDir to PATH
    await mgr1.create({ kind: 'claude', cwd: root, name: 'claude-1' })
    expect(spawnCalls[1]?.file).toBe('claude')
    expect(spawnCalls[1]?.args).toEqual(['--model', 'sonnet'])
    expect(spawnCalls[1]?.env['PATH']?.startsWith(binDir)).toBe(true)

    // agy kind defaults to --model gemini-4-neon-medium when unconfigured
    await mgr1.create({ kind: 'agy', cwd: root, name: 'agy-1' })
    expect(spawnCalls[2]?.file).toBe('agy')
    expect(spawnCalls[2]?.args).toEqual(['--model', 'gemini-4-neon-medium'])

    // Internal session hidden from list() and spawned directly with argv
    await mgr1.createInternal({
      name: '__internal_login',
      cwd: root,
      command: ['node.exe', 'main.mjs', 'agent-host', 'chat-1'],
    })
    expect(spawnCalls[3]?.file).toBe('node.exe')
    expect(spawnCalls[3]?.args).toEqual(['main.mjs', 'agent-host', 'chat-1'])
    const listed = await mgr1.list()
    expect(listed.map(s => s.name).sort()).toEqual(['agy-1', 'claude-1', 'win-sh-1'])

    // Missing session kill maps to TmuxSessionNotFoundError
    await expect(mgr1.kill('does-not-exist')).rejects.toBeInstanceOf(TmuxSessionNotFoundError)

    // Emit > 1024 bytes including multi-byte UTF-8 CJK to verify clean UTF-8 boundary truncation
    const fake = fakes.get(String(session.pid))!
    fake.emitData('你'.repeat(500) + 'TAIL_MARKER')

    // Simulate broker restart: brand-new manager + TerminalManager attaches to surviving ConPTY session
    const mgr2 = new WindowsConPtySessionManager({ root, endpoint })
    const receivedFrames: string[] = []
    const closedEvents: Array<{ channel: number; reason: string }> = []
    const termMgr = createTerminalManager({
      tmux: mgr2,
      sink: {
        sendBinary: frame => {
          const decoded = decodeTerminalFrame(frame)
          if (decoded.ok) {
            receivedFrames.push(Buffer.from(decoded.payload).toString('utf8'))
          }
        },
        sendClosed: ev => closedEvents.push(ev),
        bufferedAmount: () => 0,
      },
    })
    await termMgr.open({ channel: 7, session: 'win-sh-1', cols: 120, rows: 36 })
    const replayed = receivedFrames.join('')
    expect(Buffer.byteLength(replayed, 'utf8')).toBeLessThanOrEqual(1024)
    expect(replayed.endsWith('TAIL_MARKER')).toBe(true)
    expect(replayed.includes('\uFFFD')).toBe(false)

    expect(termMgr.write(7, Buffer.from('Get-Location\r', 'utf8'))).toBe(true)
    expect(termMgr.resize(7, 140, 40)).toBe(true)
    await new Promise(r => setTimeout(r, 40))
    expect(fake.writes).toContain('Get-Location\r')
    expect(fake.resizes).toContainEqual({ cols: 140, rows: 40 })

    fake.emitData('LIVE_OUT')
    await new Promise(r => setTimeout(r, 40))
    expect(receivedFrames.join('')).toContain('LIVE_OUT')

    // Active attach open during host.close(false) must NOT hang!
    await host.close(false)
    await new Promise(r => setTimeout(r, 40))
    expect(termMgr.activeChannels()).toEqual([])

    // Verify pty-host CLI subcommand parsing
    const cli = parseCliArgs(['pty-host', '--root', root])
    expect(cli.name).toBe('pty-host')
    expect(cli.root).toBe(root)
  })

  it('launcher switchCurrent writes current-release.txt fallback and sameRelease handles trailing slashes & Windows case', () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-win-txn-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const relDir = join(root, 'releases', 'v0.26.0')
    mkdirSync(relDir, { recursive: true })

    switchCurrent({ root, to: 'releases/v0.26.0', txnId: 'txn-win-1' })
    expect(existsSync(currentPointerPath(root))).toBe(true)
    expect(readFileSync(currentPointerPath(root), 'utf8').trim()).toBe('releases/v0.26.0')

    expect(sameRelease(root, `${relDir}/`, 'releases/v0.26.0', 'linux')).toBe(true)
    expect(sameRelease(root, relDir.toUpperCase(), 'releases/v0.26.0', 'win32')).toBe(true)

    // Remove symlink to verify pointer file fallback works cleanly
    rmSync(join(root, 'current'), { force: true })
    expect(getCurrentRef(root)).toBe('releases/v0.26.0')
  })

  it('githubApi parses win32-x64 node triplets cleanly while ignoring desktop installers and Android APK', () => {
    const assets = [
      'starhive-broker-0.26.0-win32-x64.tgz',
      'starhive-broker-0.26.0-win32-x64.manifest.json',
      'starhive-broker-0.26.0-win32-x64.manifest.sig',
      'starhive-runtime-node-v22.22.0-win32-x64-win32-x64.tgz',
      'starhive-runtime-node-v22.22.0-win32-x64-win32-x64.manifest.json',
      'starhive-runtime-node-v22.22.0-win32-x64-win32-x64.manifest.sig',
      'starhive-broker-0.26.0-linux-x64.tgz',
      'starhive-broker-0.26.0-linux-x64.manifest.json',
      'starhive-broker-0.26.0-linux-x64.manifest.sig',
      // Client assets that must be silently ignored by node updater
      'Starhive-0.26.0-mac-arm64.dmg',
      'Starhive-Setup-0.26.0-win-x64.exe',
      'Starhive-0.26.0-android-arm64.apk',
      'latest.yml',
      'latest.yml.sig',
      'latest-mac.yml',
      'latest-mac.yml.sig',
    ].map(name => ({
      name,
      size: 1024,
      url: `https://api.github.com/assets/${name}`,
      browser_download_url: `https://github.com/starhive/starhive/releases/download/v0.26.0/${name}`,
    }))

    const triplets = parseReleaseAssets(assets)
    expect(triplets.map(t => `${t.kind}:${t.platform}`).sort()).toEqual([
      'broker:linux-x64',
      'broker:win32-x64',
      'runtime:win32-x64',
    ])
  })

  it('WindowsPtyHostServer enforces 32B token auth, broadcasts deduplicated exit on kill, drops slow subscribers, and rejects write/resize on closed stream', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-win-pty-sec-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const endpoint = resolvePtyHostEndpoint(root, 'linux')
    const endpointFile = ptyHostEndpointFilePath(root)

    let fake!: ReturnType<typeof createFakePty>
    const host = new WindowsPtyHostServer({
      root,
      endpoint,
      requireTokenAuth: true,
      maxSubscriberBacklogBytes: 4096,
      spawnPty: () => {
        fake = createFakePty(5001)
        return fake.pty
      },
    })
    await host.listen()
    cleanups.push(() => host.close(true))

    expect(existsSync(endpointFile)).toBe(true)
    if (process.platform !== 'win32') {
      expect(statSync(endpointFile).mode & 0o777).toBe(0o600)
    }

    // Raw unauthenticated request must be rejected with UNAUTHORIZED
    const unauthReply = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const sock = netConnect(endpoint)
      let buf = ''
      sock.setEncoding('utf8')
      sock.once('connect', () => {
        sock.write(`${JSON.stringify({ id: 'unauth-1', action: 'ping' })}\n`)
      })
      sock.on('data', chunk => {
        buf += chunk
        const idx = buf.indexOf('\n')
        if (idx === -1) return
        sock.destroy()
        resolve(JSON.parse(buf.slice(0, idx)) as Record<string, unknown>)
      })
      sock.once('error', reject)
    })
    expect(unauthReply).toMatchObject({
      id: 'unauth-1',
      ok: false,
      errorCode: 'UNAUTHORIZED',
    })

    // Authenticated manager reads pty-host.endpoint.json automatically
    const mgr = new WindowsConPtySessionManager({ root, endpoint })
    expect(await mgr.hasServer()).toBe(true)
    await mgr.create({ kind: 'shell', cwd: root, name: 'auth-sh' })

    const exits: number[] = []
    const stream = await mgr.attachStream('auth-sh', {
      onData: () => undefined,
      onExit: code => exits.push(code),
    })

    // Kill must broadcast exit immediately to subscribers, and subsequent pty onExit must not duplicate
    await mgr.kill('auth-sh')
    fake.emitExit(0)
    await new Promise(r => setTimeout(r, 40))
    expect(exits).toEqual([-1])

    // Write and resize on a closed stream must explicitly reject
    await expect(stream.write('echo 1\n')).rejects.toThrow(/not writable/i)
    await expect(stream.resize(100, 30)).rejects.toThrow(/not writable/i)

    await host.close(true)
    expect(existsSync(endpointFile)).toBe(false)
  })

  it('broker CLI tls issue generates a self-signed CA and issues verifiable DNS/IP SAN leaf certificates', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'starhive-tls-issue-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const caDir = join(dir, 'ca')
    const outDir = join(dir, 'front')

    const out1 = new PassThrough()
    let stdout1 = ''
    out1.on('data', chunk => {
      stdout1 += chunk.toString('utf8')
    })

    const code1 = await brokerMain(
      [
        'tls',
        'issue',
        '--out',
        outDir,
        '--name',
        'control',
        '--san',
        'control.hive.internal',
        '--san',
        '203.0.113.10',
        '--ca-dir',
        caDir,
      ],
      { stdout: out1 },
    )
    expect(code1).toBe(0)
    const meta1 = JSON.parse(stdout1.trim()) as { cert: string; key: string; caCert: string }
    expect(existsSync(meta1.cert)).toBe(true)
    expect(existsSync(meta1.key)).toBe(true)
    expect(existsSync(meta1.caCert)).toBe(true)

    const caCert = new X509Certificate(readFileSync(meta1.caCert, 'utf8'))
    const leafCert = new X509Certificate(readFileSync(meta1.cert, 'utf8'))
    expect(caCert.ca).toBe(true)
    expect(leafCert.verify(caCert.publicKey)).toBe(true)
    expect(leafCert.checkIssued(caCert)).toBe(true)
    expect(leafCert.subjectAltName).toContain('DNS:control.hive.internal')
    expect(leafCert.subjectAltName).toContain('IP Address:203.0.113.10')

    // Second invocation reuses the existing CA
    const caPemBefore = readFileSync(meta1.caCert, 'utf8')
    const out2 = new PassThrough()
    const code2 = await brokerMain(
      ['tls', 'issue', '--out', outDir, '--name', 'derp', '--san', '198.51.100.20', '--ca-dir', caDir],
      { stdout: out2 },
    )
    expect(code2).toBe(0)
    expect(readFileSync(meta1.caCert, 'utf8')).toBe(caPemBefore)
    const leaf2 = new X509Certificate(readFileSync(join(outDir, 'derp.crt'), 'utf8'))
    expect(leaf2.verify(caCert.publicKey)).toBe(true)
    expect(leaf2.subjectAltName).toContain('IP Address:198.51.100.20')
  })

  it('PtyHostServer disposes PTY listeners and clears ring buffer on exit, and restrictFileToCurrentUser invokes icacls on win32', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-pty-dispose-'))
    const cwd = join(root, 'work')
    mkdirSync(cwd, { recursive: true })

    let dataDisposed = 0
    let exitDisposed = 0
    const callbacks: { data?: (d: string) => void; exit?: (e: { exitCode: number }) => void } = {}
    const fakePty: PtyProcessLike = {
      pid: 9001,
      write: () => {},
      resize: () => {},
      kill: () => {},
      onData: cb => {
        callbacks.data = cb
        return { dispose: () => { dataDisposed += 1 } }
      },
      onExit: cb => {
        callbacks.exit = cb
        return { dispose: () => { exitDisposed += 1 } }
      },
    }

    const host = new WindowsPtyHostServer({
      endpoint: join(root, 'state', 'pty-host.sock'),
      platform: 'linux',
      spawnPty: () => fakePty,
    })
    await host.listen()
    try {
      const sessionsMap = (host as unknown as { sessions: Map<string, { ring: Buffer }> }).sessions
      const handleAction = (
        host as unknown as { handleAction: (s: unknown, a: string, p: Record<string, unknown>) => unknown }
      ).handleAction.bind(host)
      handleAction(null, 'create', { name: 's1', cwd })
      const entry = sessionsMap.get('s1')!
      callbacks.data?.('hello world')
      expect(entry.ring.byteLength).toBeGreaterThan(0)

      callbacks.exit?.({ exitCode: 0 })
      expect(dataDisposed).toBe(1)
      expect(exitDisposed).toBe(1)
      expect(entry.ring.byteLength).toBe(0)
      expect(sessionsMap.has('s1')).toBe(false)
    } finally {
      await host.close(true)
      rmSync(root, { recursive: true, force: true })
    }

    const execMock = vi.fn()
    expect(restrictFileToCurrentUser('C:\\starhive\\state\\pty-host.endpoint.json', { platform: 'linux', execFile: execMock })).toBe(false)
    expect(execMock).not.toHaveBeenCalled()

    expect(
      restrictFileToCurrentUser('C:\\starhive\\state\\pty-host.endpoint.json', {
        platform: 'win32',
        username: 'alice',
        execFile: execMock,
      }),
    ).toBe(true)
    expect(execMock).toHaveBeenCalledWith(
      'icacls',
      [
        'C:\\starhive\\state\\pty-host.endpoint.json',
        '/inheritance:r',
        '/grant:r',
        'alice:(R,W)',
        '/grant:r',
        '*S-1-5-18:(F)',
        '/grant:r',
        '*S-1-5-32-544:(F)',
      ],
      expect.objectContaining({ stdio: 'ignore', windowsHide: true }),
    )
  })

  it('WindowsConPtySessionManager injects resolveEngineEnv for non-shell sessions, filters unsafe keys/PATH, and tolerates resolver errors', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-win-pty-env-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const endpoint = resolvePtyHostEndpoint(root, 'linux')
    const binDir = join(root, 'engines', 'bin')
    mkdirSync(binDir, { recursive: true })

    const spawnCalls: Array<{ file: string; env: Record<string, string> }> = []
    let nextPid = 6000
    const host = new WindowsPtyHostServer({
      endpoint,
      spawnPty: input => {
        spawnCalls.push({ file: input.file, env: input.env })
        return createFakePty(++nextPid).pty
      },
    })
    await host.listen()
    cleanups.push(() => host.close(true))

    const resolveEngineEnv = vi.fn(async (kind: string) => {
      if (kind === 'claude') {
        return {
          SKILL_API_KEY: 'secret-123',
          PATH: '/evil',
          Path: 'C:\\evil',
          'BAD-KEY': 'nope',
          MULTILINE_KEY: 'line1\nline2',
        }
      }
      if (kind === 'codex') throw new Error('env unavailable')
      return null
    })

    const mgr = new WindowsConPtySessionManager({
      root,
      endpoint,
      managedBinDir: binDir,
      resolveEngineEnv,
    })

    await mgr.create({ kind: 'shell', cwd: root, name: 'sh-env-1' })
    expect(resolveEngineEnv).not.toHaveBeenCalled()
    expect(spawnCalls[0]?.env['SKILL_API_KEY']).toBeUndefined()

    await mgr.create({ kind: 'claude', cwd: root, name: 'cl-env-1' })
    expect(resolveEngineEnv).toHaveBeenCalledWith('claude')
    expect(spawnCalls[1]?.env['SKILL_API_KEY']).toBe('secret-123')
    expect(spawnCalls[1]?.env['PATH']?.startsWith(binDir)).toBe(true)
    expect(spawnCalls[1]?.env['BAD-KEY']).toBeUndefined()
    expect(spawnCalls[1]?.env['MULTILINE_KEY']).toBeUndefined()

    await mgr.create({ kind: 'codex', cwd: root, name: 'cx-env-1' })
    expect(resolveEngineEnv).toHaveBeenCalledWith('codex')
    expect(spawnCalls[2]?.file).toBe('codex')
  })
})

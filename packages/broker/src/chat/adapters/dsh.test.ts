import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { DSH_PATCH_FILENAME } from '../../agentPlugins/dsh.js'
import type { AdapterEvent, EngineStartOptions } from '../contracts.js'
import {
  createDshAdapter,
  resolveDshSpawnSpec,
  stripSocksProxyEnv,
} from './dsh.js'

const temps: string[] = []

afterEach(async () => {
  while (temps.length > 0) {
    const dir = temps.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

async function writeFakeDshScript(dir: string): Promise<string> {
  const scriptPath = join(dir, 'fake-dsh.mjs')
  const code = `#!/usr/bin/env node
import { createInterface } from 'node:readline'

const rl = createInterface({ input: process.stdin })
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n')
let currentModel = 'group/ds'
let lastSessionId = 'dsh-sess-1'
let heldPromptId = null

rl.on('line', line => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } })
    return
  }
  if (msg.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: lastSessionId,
        models: {
          currentModelId: currentModel,
          availableModels: [
            { modelId: 'group/ds', name: 'DeepSeek' },
            { modelId: 'group/ds-r1', name: 'DeepSeek R1' },
          ],
        },
        modes: { currentModeId: 'default' },
      },
    })
    return
  }
  if (msg.method === 'session/set_model') {
    currentModel = msg.params.modelId
    send({ jsonrpc: '2.0', id: msg.id, result: {} })
    return
  }
  if (msg.method === 'session/prompt') {
    const promptText = (msg.params?.prompt || []).map(b => b.text || '').join('\\n')
    if (promptText.includes('hold')) {
      heldPromptId = msg.id
      return
    }
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: lastSessionId,
        update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking...' } },
      },
    })
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: lastSessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-1',
          name: 'read_file',
          kind: 'read',
          status: 'in_progress',
          rawInput: { Path: '/tmp/demo.txt' },
        },
      },
    })
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: lastSessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-1',
          status: 'completed',
          rawOutput: { output: 'file-contents' },
        },
      },
    })
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: lastSessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: JSON.stringify({
              argv: process.argv.slice(2),
              allProxy: process.env.all_proxy ?? null,
              ALL_PROXY: process.env.ALL_PROXY ?? null,
              httpsProxy: process.env.HTTPS_PROXY ?? null,
              noProxy: process.env.NO_PROXY ?? null,
            }),
          },
        },
      },
    })
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 20 } },
    })
    return
  }
  if (msg.method === 'session/cancel') {
    if (process.env.FAKE_DSH_IGNORE_CANCEL === '1') return
    if (heldPromptId !== null) {
      const id = heldPromptId
      heldPromptId = null
      send({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } })
    }
    return
  }
})
`
  await writeFile(scriptPath, code, 'utf8')
  await chmod(scriptPath, 0o755)
  return scriptPath
}

describe('DshEngineAdapter helpers', () => {
  it.each([
    {
      name: 'strips socks:// and socks5:// from proxy env while preserving HTTP(S) and NO_PROXY',
      input: {
        all_proxy: 'socks5://127.0.0.1:1080',
        ALL_PROXY: 'socks://127.0.0.1:1080',
        http_proxy: 'socks5h://127.0.0.1:1080',
        HTTPS_PROXY: 'http://proxy.example:8080',
        NO_PROXY: 'localhost,magpie.example',
      },
      expected: {
        HTTPS_PROXY: 'http://proxy.example:8080',
        NO_PROXY: 'localhost,magpie.example',
      },
    },
    {
      name: 'keeps http:// all_proxy untouched',
      input: {
        all_proxy: 'http://proxy.example:8080',
        ALL_PROXY: 'https://proxy.example:8443',
      },
      expected: {
        all_proxy: 'http://proxy.example:8080',
        ALL_PROXY: 'https://proxy.example:8443',
      },
    },
  ])('$name', ({ input, expected }) => {
    const env: NodeJS.ProcessEnv = { ...input }
    stripSocksProxyEnv(env)
    expect(env).toEqual(expected)
  })

  it('resolves Windows .cmd/.bat spawn spec safely via cmd.exe without shell injection', () => {
    const spec = resolveDshSpawnSpec(
      'C:\\Users\\dev\\AppData\\Roaming\\npm\\dsh.cmd',
      ['--profile', 'acp', '--patch', 'C:\\Program Files\\starhive\\starhive.patch.yml'],
      'win32',
      'C:\\Windows\\System32\\cmd.exe',
    )
    expect(spec.command).toBe('C:\\Windows\\System32\\cmd.exe')
    expect(spec.args.slice(0, 3)).toEqual(['/d', '/s', '/c'])
    expect(spec.windowsVerbatimArguments).toBe(true)
    expect(spec.detached).toBe(false)
    expect(spec.useWindowsTreeKill).toBe(true)
    expect(spec.args[3]).toContain('dsh.cmd')
    expect(spec.args[3]).toContain('starhive.patch.yml')

    expect(() =>
      resolveDshSpawnSpec('C:\\bin\\dsh.cmd', ['--patch', 'bad\nwhoami'], 'win32'),
    ).toThrow(/forbidden control characters/)

    const posixSpec = resolveDshSpawnSpec('/usr/local/bin/dsh', ['--profile', 'acp'], 'linux')
    expect(posixSpec).toEqual({
      command: '/usr/local/bin/dsh',
      args: ['--profile', 'acp'],
      detached: true,
      useWindowsTreeKill: false,
    })
  })
})

describe('DshEngineAdapter ACP flow', () => {
  it('passes --patch when starhive.patch.yml exists, filters socks proxy, and streams ACP events', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'starhive-dsh-adapter-'))
    temps.push(dir)
    const binPath = await writeFakeDshScript(dir)
    const patchPath = join(dir, DSH_PATCH_FILENAME)
    await writeFile(patchPath, '- id: llm-pi-ai\n', 'utf8')

    const adapter = createDshAdapter({ requestTimeoutMs: 5_000, sessionInitTimeoutMs: 5_000 })
    const collected: AdapterEvent[] = []
    const reader = (async () => {
      for await (const event of adapter.events()) {
        collected.push(event)
      }
    })()

    const ac = new AbortController()
    const startOpts: EngineStartOptions = {
      chatId: 'chat-dsh-1',
      cwd: dir,
      mode: 'bypassPermissions',
      signal: ac.signal,
      runtime: {
        engine: 'dsh',
        version: '0.1.0',
        binPath,
        configDir: dir,
        configRev: 1,
        env: {
          MAGPIE_API_KEY: 'sk-test-secret',
          all_proxy: 'socks5://127.0.0.1:1080',
          ALL_PROXY: 'socks://127.0.0.1:1080',
        },
        providerBaseUrl: 'https://magpie.example/v1',
        providerProxyMode: 'proxy',
        providerProxyUrl: 'http://proxy.example:8080',
        mcpServers: [{ type: 'http', name: 'demo', url: 'https://mcp.example/http', headers: [] }],
      },
    }

    await adapter.start(startOpts)
    await adapter.setModel!({ model: 'group/ds-r1' })
    await adapter.send({ text: 'hello dsh' })

    const waitUntil = async (pred: () => boolean): Promise<void> => {
      const deadline = Date.now() + 5_000
      while (!pred() && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 20))
      }
    }
    await waitUntil(() => collected.some(e => e.type === 'turn_finished'))
    await adapter.close()
    await reader

    expect(collected.some(e => e.type === 'engine_session' && e.resumeId === 'dsh-sess-1')).toBe(true)
    expect(collected.some(e => e.type === 'reasoning_delta')).toBe(true)
    expect(collected.some(e => e.type === 'reasoning_end')).toBe(true)
    expect(collected.some(e => e.type === 'tool_call' && e.status === 'running')).toBe(true)
    expect(collected.some(e => e.type === 'tool_call' && e.status === 'succeeded')).toBe(true)
    expect(collected.some(e => e.type === 'usage')).toBe(true)

    const msg = collected.find(e => e.type === 'assistant_message')
    expect(msg).toBeDefined()
    const payload = JSON.parse((msg as Extract<AdapterEvent, { type: 'assistant_message' }>).text) as {
      argv: string[]
      allProxy: string | null
      ALL_PROXY: string | null
      httpsProxy: string | null
    }
    expect(payload.argv).toEqual(['--profile', 'acp', '--patch', patchPath])
    expect(payload.allProxy).toBeNull()
    expect(payload.ALL_PROXY).toBeNull()
    expect(payload.httpsProxy).toBe('http://proxy.example:8080')
  })

  it('omits --patch when starhive.patch.yml is absent', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'starhive-dsh-nopatch-'))
    temps.push(dir)
    const binPath = await writeFakeDshScript(dir)

    const adapter = createDshAdapter({ requestTimeoutMs: 5_000, sessionInitTimeoutMs: 5_000 })
    const collected: AdapterEvent[] = []
    const reader = (async () => {
      for await (const event of adapter.events()) {
        collected.push(event)
      }
    })()

    const ac = new AbortController()
    await adapter.start({
      chatId: 'chat-dsh-2',
      cwd: dir,
      mode: 'bypassPermissions',
      signal: ac.signal,
      runtime: {
        engine: 'dsh',
        version: '0.1.0',
        binPath,
        configDir: dir,
        configRev: 1,
        env: {},
      },
    })
    await adapter.send({ text: 'ping' })

    const deadline = Date.now() + 5_000
    while (!collected.some(e => e.type === 'turn_finished') && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    await adapter.close()
    await reader

    const msg = collected.find(e => e.type === 'assistant_message') as
      | Extract<AdapterEvent, { type: 'assistant_message' }>
      | undefined
    expect(msg).toBeDefined()
    const payload = JSON.parse(msg!.text) as { argv: string[] }
    expect(payload.argv).toEqual(['--profile', 'acp'])
  })

  it('includes exit code and redacted stderrTail when dsh exits during startup', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'starhive-dsh-fail-'))
    temps.push(dir)
    const secretKey = 'sk-test-dsh-startup-secret'
    const binPath = join(dir, 'failing-dsh.mjs')
    await writeFile(
      binPath,
      `#!/usr/bin/env node\nprocess.stderr.write('Error: invalid overlay using key ${secretKey}\\n')\nprocess.exit(1)\n`,
      'utf8',
    )
    await chmod(binPath, 0o755)

    const adapter = createDshAdapter({ requestTimeoutMs: 5_000, sessionInitTimeoutMs: 5_000 })
    const ac = new AbortController()
    let caught: Error | undefined
    try {
      await adapter.start({
        chatId: 'chat-dsh-fail',
        cwd: dir,
        mode: 'bypassPermissions',
        signal: ac.signal,
        runtime: {
          engine: 'dsh',
          version: '0.1.0',
          binPath,
          configDir: dir,
          configRev: 1,
          env: { MAGPIE_API_KEY: secretKey },
        },
      })
    } catch (error) {
      caught = error as Error
    }
    expect(caught).toBeDefined()
    expect(caught!.message).toContain('dsh engine exited (code 1)')
    expect(caught!.message).toContain('Error: invalid overlay using key [REDACTED]')
    expect(caught!.message).not.toContain(secretKey)
  })

  it('interrupt 超时无响应时强制收尾并回收假死子进程；正常及时响应时不误杀后续轮次', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'starhive-dsh-int-'))
    temps.push(dir)
    const binPath = await writeFakeDshScript(dir)

    const runCase = async (ignoreCancel: boolean) => {
      const adapter = createDshAdapter({
        requestTimeoutMs: 5_000,
        sessionInitTimeoutMs: 5_000,
        interruptTimeoutMs: 80,
      })
      const collected: AdapterEvent[] = []
      const reader = (async () => {
        for await (const ev of adapter.events()) collected.push(ev)
      })()
      const ac = new AbortController()
      await adapter.start({
        chatId: ignoreCancel ? 'chat-dsh-hung' : 'chat-dsh-ok',
        cwd: dir,
        mode: 'bypassPermissions',
        signal: ac.signal,
        runtime: {
          engine: 'dsh',
          version: '0.1.0',
          binPath,
          configDir: dir,
          configRev: 1,
          env: ignoreCancel ? { FAKE_DSH_IGNORE_CANCEL: '1' } : {},
        },
      })
      const waitEvent = async (pred: (ev: AdapterEvent) => boolean) => {
        const deadline = Date.now() + 3_000
        while (!collected.some(pred) && Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 15))
        }
        return collected.find(pred)
      }
      return { adapter, collected, reader, waitEvent }
    }

    // 1. 忽略 session/cancel：超时后强制发出 turn_finished(interrupted, user_interrupt) 并关闭子进程
    const hung = await runCase(true)
    await hung.adapter.send({ text: 'hold' })
    expect(await hung.waitEvent(e => e.type === 'turn_started')).toBeDefined()
    await hung.adapter.interrupt()
    const hungFinished = await hung.waitEvent(e => e.type === 'turn_finished')
    expect(hungFinished).toMatchObject({
      type: 'turn_finished',
      state: 'interrupted',
      reason: 'user_interrupt',
    })
    expect(await hung.waitEvent(e => e.type === 'exited')).toBeDefined()
    await hung.reader
    expect(hung.collected.some(e => e.type === 'error')).toBe(false)

    // 2. 正常及时响应 session/cancel：不触发误杀，后续轮次正常完成
    const ok = await runCase(false)
    try {
      await ok.adapter.send({ text: 'hold' })
      expect(await ok.waitEvent(e => e.type === 'turn_started')).toBeDefined()
      await ok.adapter.interrupt()
      const firstFinish = await ok.waitEvent(e => e.type === 'turn_finished')
      expect(firstFinish).toMatchObject({
        type: 'turn_finished',
        state: 'interrupted',
        reason: 'user_interrupt',
      })
      await new Promise(resolve => setTimeout(resolve, 130))
      await ok.adapter.send({ text: 'ping' })
      const deadline = Date.now() + 3_000
      while (
        ok.collected.filter(e => e.type === 'turn_finished').length < 2 &&
        Date.now() < deadline
      ) {
        await new Promise(resolve => setTimeout(resolve, 15))
      }
      const finishes = ok.collected.filter(e => e.type === 'turn_finished')
      expect(finishes).toHaveLength(2)
      expect(finishes[1]).toMatchObject({ state: 'completed' })
    } finally {
      await ok.adapter.close()
      await ok.reader
    }
  })

  it('generates fallback title via isolated session/new + session/close and skips when initialTitle is set', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'starhive-dsh-title-'))
    temps.push(dir)
    const binPath = join(dir, 'fake-dsh-title.mjs')
    await writeFile(
      binPath,
      `#!/usr/bin/env node
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n')
let seq = 0
rl.on('line', line => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') return send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
  if (msg.method === 'session/new') {
    const sid = 'sess-' + (++seq)
    return send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: sid, modes: { currentModeId: 'default' } } })
  }
  if (msg.method === 'session/prompt') {
    const sid = msg.params.sessionId
    const text = sid === 'sess-1' ? 'main answer' : '自动生成标题'
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } })
    return send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
  }
  if (msg.method === 'session/close') return send({ jsonrpc: '2.0', id: msg.id, result: {} })
  send({ jsonrpc: '2.0', id: msg.id, result: {} })
})
`,
      'utf8',
    )
    await chmod(binPath, 0o755)

    // 1) 无 initialTitle：首轮后触发兜底标题生成
    const adapter = createDshAdapter({ requestTimeoutMs: 5_000, sessionInitTimeoutMs: 5_000, titleFallbackDelayMs: 10 })
    const collected: AdapterEvent[] = []
    const reader = (async () => { for await (const e of adapter.events()) collected.push(e) })()
    await adapter.start({
      chatId: 'chat-dsh-title-1', cwd: dir, mode: 'bypassPermissions', signal: new AbortController().signal,
      runtime: { engine: 'dsh', version: '0.1.0', binPath, configDir: dir, configRev: 1, env: {} },
    })
    await adapter.send({ text: '帮我排查标题缺失' })
    const deadline = Date.now() + 5_000
    while (!collected.some(e => e.type === 'title') && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 20))
    }
    await adapter.close()
    await reader
    expect(collected.find(e => e.type === 'title')).toEqual({ type: 'title', title: '自动生成标题' })
    expect(collected.filter(e => e.type === 'assistant_message')).toEqual([{ type: 'assistant_message', text: 'main answer' }])

    // 2) 有 initialTitle：跳过兜底标题生成
    const preNamed = createDshAdapter({ requestTimeoutMs: 5_000, sessionInitTimeoutMs: 5_000, titleFallbackDelayMs: 10 })
    const preEvents: AdapterEvent[] = []
    const preReader = (async () => { for await (const e of preNamed.events()) preEvents.push(e) })()
    await preNamed.start({
      chatId: 'chat-dsh-title-2', cwd: dir, mode: 'bypassPermissions', initialTitle: 'Bot 已命名任务',
      signal: new AbortController().signal,
      runtime: { engine: 'dsh', version: '0.1.0', binPath, configDir: dir, configRev: 1, env: {} },
    })
    await preNamed.send({ text: '# Bot 已命名任务\n\n执行检查' })
    const d2 = Date.now() + 5_000
    while (!preEvents.some(e => e.type === 'turn_finished') && Date.now() < d2) {
      await new Promise(r => setTimeout(r, 20))
    }
    await new Promise(r => setTimeout(r, 60))
    await preNamed.close()
    await preReader
    expect(preEvents.some(e => e.type === 'title')).toBe(false)
  })
})

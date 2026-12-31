import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { DSH_PATCH_FILENAME } from '../../agentPlugins/dsh.js'
import type { AdapterEvent, EngineAdapter, EngineStartOptions } from '../contracts.js'
import {
  createDshAdapter,
  resolveDshSpawnSpec,
  stripSocksProxyEnv,
} from './dsh.js'
import {
  buildDshPromptBlocks,
  buildDshSendText,
  formatDshSessionParams,
  parseDshConfigOptions,
  prepareDshTaskPromptPatch,
  renderDshTaskPromptPatchYaml,
} from './dsh/helpers.js'
import { failRunningDshTools, finishDshTurn, handleDshNotification, type DshSessionHost } from './dsh/sessionOps.js'

const adapters: EngineAdapter[] = []
const temps: string[] = []

function createTrackedDshAdapter(
  options?: Parameters<typeof createDshAdapter>[0],
): EngineAdapter {
  const adapter = createDshAdapter(options)
  adapters.push(adapter)
  return adapter
}

afterEach(async () => {
  await Promise.allSettled(adapters.splice(0).map(adapter => adapter.close()))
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
const modelVal = (provider, model) => JSON.stringify([provider, model])
const choices = new Map([
  [modelVal('magpie', 'group/ds'), { provider: 'magpie', model: 'group/ds' }],
  [modelVal('magpie', 'group/ds-r1'), { provider: 'magpie', model: 'group/ds-r1' }],
  [modelVal('alt', 'group/ds-v3'), { provider: 'alt', model: 'group/ds-v3' }],
])
let currentValue = process.env.FAKE_DSH_INIT_VALUE || modelVal('magpie', 'group/ds')
let lastSessionId = 'dsh-sess-1'
let heldPromptId = null
let pendingPerm = null
let permSeq = 0
const setConfigCalls = []
let setModelCalls = 0
let setModeCalls = 0
const permDecisions = []
let failTurnsLeft = Number(process.env.FAKE_DSH_FAIL_TURNS || '0')
const receivedPrompts = []

const buildConfigOptions = () => [{
  id: 'model', name: 'Model', category: 'model', type: 'select', currentValue,
  options: [
    { group: 'magpie', name: 'Magpie', options: [
      { value: modelVal('magpie', 'group/ds'), name: 'DeepSeek' },
      { value: modelVal('magpie', 'group/ds-r1'), name: 'DeepSeek R1' },
    ] },
    { group: 'alt', name: 'Alt', options: [
      { value: modelVal('alt', 'group/ds-v3'), name: 'DeepSeek V3' },
    ] },
  ],
}]

rl.on('line', line => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === undefined && pendingPerm !== null && msg.id === pendingPerm.reqId) {
    const optionId = msg.result?.outcome?.optionId ?? msg.result?.outcome?.outcome ?? null
    permDecisions.push(optionId)
    const { promptId } = pendingPerm
    pendingPerm = null
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: lastSessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: JSON.stringify({ setModeCalls, permDecisions }) },
        },
      },
    })
    return send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } })
  }
  if (msg.method === 'initialize') {
    return send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } })
  }
  if (msg.method === 'session/new') {
    return send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: lastSessionId, configOptions: buildConfigOptions() } })
  }
  if (msg.method === 'session/resume') {
    lastSessionId = msg.params.sessionId
    return send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: buildConfigOptions() } })
  }
  if (msg.method === 'session/set_config_option') {
    setConfigCalls.push({ configId: msg.params.configId, value: msg.params.value })
    if (msg.params.configId !== 'model' || !choices.has(msg.params.value)) {
      return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'unknown model option: ' + msg.params.value } })
    }
    currentValue = msg.params.value
    return send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: buildConfigOptions() } })
  }
  if (msg.method === 'session/set_model') {
    setModelCalls += 1
    return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: '"Method not found": session/set_model' } })
  }
  if (msg.method === 'session/set_mode') {
    setModeCalls += 1
    return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: '"Method not found": session/set_mode' } })
  }
  if (msg.method === 'session/prompt') {
    const promptText = (msg.params?.prompt || []).map(b => b.text || '').join('\\n')
    receivedPrompts.push(msg.params?.prompt || [])
    if (promptText.includes('hold')) { heldPromptId = msg.id; return }
    if (failTurnsLeft > 0) {
      failTurnsLeft -= 1
      if (process.env.FAKE_DSH_FAIL_WITH_TOOL === '1') {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: lastSessionId,
            update: { sessionUpdate: 'tool_call', toolCallId: 'tc-fail-1', name: 'read_file', kind: 'read', status: 'in_progress', rawInput: { Path: '/tmp/a.txt' } },
          },
        })
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: lastSessionId,
            update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-fail-1', status: 'completed', rawOutput: { output: 'ok' } },
          },
        })
      }
      return send({
        jsonrpc: '2.0',
        id: msg.id,
        error: {
          code: -32603,
          message: process.env.FAKE_DSH_FAIL_MSG || 'stream reading error: stream idle timeout (5m0s): context deadline exceeded',
        },
      })
    }
    if (promptText.includes('ask-perm')) {
      const reqId = 'perm-' + (++permSeq)
      pendingPerm = { reqId, promptId: msg.id }
      return send({
        jsonrpc: '2.0',
        id: reqId,
        method: 'session/request_permission',
        params: {
          sessionId: lastSessionId,
          toolCall: { toolCallId: 'tc-perm-' + permSeq, title: 'Run shell', kind: 'execute', rawInput: { command: 'rm -rf demo' } },
          options: [
            { optionId: 'allow-once', kind: 'allow_once', name: 'Allow once' },
            { optionId: 'reject-once', kind: 'reject_once', name: 'Reject' },
          ],
        },
      })
    }
    const notify = update => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: lastSessionId, update } })
    if (promptText.includes('notify-model')) {
      currentValue = modelVal('alt', 'group/ds-v3')
      notify({ sessionUpdate: 'config_option_update', configOptions: buildConfigOptions() })
    }
    notify({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking...' } })
    notify({ sessionUpdate: 'tool_call', toolCallId: 'tc-1', name: 'read_file', kind: 'read', status: 'in_progress', rawInput: { Path: '/tmp/demo.txt' } })
    notify({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed', rawOutput: { output: 'file-contents' } })
    notify({
      sessionUpdate: 'agent_message_chunk',
      content: {
        type: 'text',
        text: JSON.stringify({
          argv: process.argv.slice(2),
          allProxy: process.env.all_proxy ?? null,
          ALL_PROXY: process.env.ALL_PROXY ?? null,
          httpsProxy: process.env.HTTPS_PROXY ?? null,
          noProxy: process.env.NO_PROXY ?? null,
          currentValue,
          setConfigCalls,
          setModelCalls,
          setModeCalls,
          permDecisions,
          receivedPrompts,
        }),
      },
    })
    return send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 20 } } })
  }
  if (msg.method === 'session/cancel') {
    if (process.env.FAKE_DSH_IGNORE_CANCEL === '1') return
    if (heldPromptId !== null) {
      const id = heldPromptId
      heldPromptId = null
      send({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } })
    }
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

  it('parses grouped ACP configOptions and prefers currentValue provider on duplicate modelId', () => {
    const parsed = parseDshConfigOptions(
      [
        {
          id: 'model',
          category: 'model',
          type: 'select',
          currentValue: JSON.stringify(['prov-b', 'group/ds']),
          options: [
            {
              group: 'prov-a',
              options: [
                { value: JSON.stringify(['prov-a', 'group/ds']), name: 'DS A' },
                { value: JSON.stringify(['prov-a', 'group/ds-r1']), name: 'R1 A' },
                { value: JSON.stringify(['prov-a', 'shared-only-ac']), name: 'Shared A' },
              ],
            },
            {
              group: 'prov-b',
              options: [
                { value: JSON.stringify(['prov-b', 'group/ds']), name: 'DS B' },
                { value: JSON.stringify(['prov-b', 'group/ds-r1']), name: 'R1 B' },
              ],
            },
            {
              group: 'prov-c',
              options: [{ value: JSON.stringify(['prov-c', 'shared-only-ac']), name: 'Shared C' }],
            },
          ],
        },
      ],
      undefined,
      'group/ds',
    )
    expect(parsed.currentModel).toBe('group/ds')
    expect(parsed.modelValues.get('group/ds')).toBe(JSON.stringify(['prov-b', 'group/ds']))
    expect(parsed.modelValues.get('group/ds-r1')).toBe(JSON.stringify(['prov-b', 'group/ds-r1']))
    expect(parsed.modelValues.get('shared-only-ac')).toBe(
      JSON.stringify(['prov-a', 'shared-only-ac']),
    )
    expect(parsed.models.find(m => m.id === 'group/ds')?.default).toBe(true)
  })
})

describe('DshEngineAdapter ACP flow', () => {
  it('passes --patch when starhive.patch.yml exists, filters socks proxy, and streams ACP events', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'starhive-dsh-adapter-'))
    temps.push(dir)
    const binPath = await writeFakeDshScript(dir)
    const patchPath = join(dir, DSH_PATCH_FILENAME)
    await writeFile(patchPath, '- id: llm-pi-ai\n', 'utf8')

    const adapter = createTrackedDshAdapter({ requestTimeoutMs: 5_000, sessionInitTimeoutMs: 5_000 })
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
      setConfigCalls: Array<{ configId: string; value: string }>
      setModelCalls: number
      setModeCalls: number
    }
    expect(payload.argv).toEqual(['--profile', 'acp', '--patch', patchPath])
    expect(payload.allProxy).toBeNull()
    expect(payload.ALL_PROXY).toBeNull()
    expect(payload.httpsProxy).toBe('http://proxy.example:8080')
    expect(payload.setModelCalls).toBe(0)
    expect(payload.setModeCalls).toBe(0)
    expect(payload.setConfigCalls).toEqual([
      { configId: 'model', value: JSON.stringify(['magpie', 'group/ds-r1']) },
    ])
  })

  it('skips set_config_option when defaultModel matches, restores on mismatch, and handles config_option_update', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'starhive-dsh-model-'))
    temps.push(dir)
    const binPath = await writeFakeDshScript(dir)

    const waitFinish = async (events: AdapterEvent[], count = 1) => {
      const deadline = Date.now() + 5_000
      while (events.filter(e => e.type === 'turn_finished').length < count && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 15))
      }
    }

    // 1) 初始化 defaultModel === currentModel：免发切换 RPC，无告警，且 config_option_update 可刷新模型
    const matched = createTrackedDshAdapter({ requestTimeoutMs: 5_000, sessionInitTimeoutMs: 5_000 })
    const matchedEvents: AdapterEvent[] = []
    const r1 = (async () => { for await (const e of matched.events()) matchedEvents.push(e) })()
    await matched.start({
      chatId: 'chat-dsh-m1', cwd: dir, mode: 'bypassPermissions', signal: new AbortController().signal,
      runtime: { engine: 'dsh', version: '0.1.0', binPath, configDir: dir, configRev: 1, env: {}, model: 'group/ds' },
    })
    expect((await matched.catalog!()).current?.model).toBe('group/ds')
    expect(matchedEvents.some(e => e.type === 'notice' && e.code === 'dsh_model_restore_failed')).toBe(false)
    await matched.send({ text: 'notify-model' })
    await waitFinish(matchedEvents)
    expect((await matched.catalog!()).current?.model).toBe('group/ds-v3')
    await matched.close()
    await r1
    const m1Msg = matchedEvents.find(e => e.type === 'assistant_message') as Extract<AdapterEvent, { type: 'assistant_message' }>
    const m1Payload = JSON.parse(m1Msg.text) as { setConfigCalls: unknown[]; setModelCalls: number }
    expect(m1Payload.setConfigCalls).toEqual([])
    expect(m1Payload.setModelCalls).toBe(0)

    // 2) session/resume 返回模型与目标模型不一致：通过 session/set_config_option 恢复并刷新 catalog
    const restored = createTrackedDshAdapter({ requestTimeoutMs: 5_000, sessionInitTimeoutMs: 5_000 })
    const restoredEvents: AdapterEvent[] = []
    const r2 = (async () => { for await (const e of restored.events()) restoredEvents.push(e) })()
    await restored.start({
      chatId: 'chat-dsh-m2', cwd: dir, mode: 'bypassPermissions', resumeId: 'dsh-resumed-1', model: 'group/ds-r1',
      signal: new AbortController().signal,
      runtime: { engine: 'dsh', version: '0.1.0', binPath, configDir: dir, configRev: 1, env: {} },
    })
    expect((await restored.catalog!()).current?.model).toBe('group/ds-r1')
    expect(restoredEvents.some(e => e.type === 'notice' && e.code === 'dsh_model_restore_failed')).toBe(false)
    await restored.send({ text: 'check' })
    await waitFinish(restoredEvents)
    await restored.close()
    await r2
    const m2Msg = restoredEvents.find(e => e.type === 'assistant_message') as Extract<AdapterEvent, { type: 'assistant_message' }>
    const m2Payload = JSON.parse(m2Msg.text) as { setConfigCalls: Array<{ configId: string; value: string }>; setModelCalls: number }
    expect(m2Payload.setConfigCalls).toEqual([{ configId: 'model', value: JSON.stringify(['magpie', 'group/ds-r1']) }])
    expect(m2Payload.setModelCalls).toBe(0)
  })

  it('omits --patch when starhive.patch.yml is absent', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'starhive-dsh-nopatch-'))
    temps.push(dir)
    const binPath = await writeFakeDshScript(dir)

    const adapter = createTrackedDshAdapter({ requestTimeoutMs: 5_000, sessionInitTimeoutMs: 5_000 })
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

    const adapter = createTrackedDshAdapter({ requestTimeoutMs: 5_000, sessionInitTimeoutMs: 5_000 })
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
      const adapter = createTrackedDshAdapter({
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
    const adapter = createTrackedDshAdapter({ requestTimeoutMs: 5_000, sessionInitTimeoutMs: 5_000, titleFallbackDelayMs: 10 })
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
    const preNamed = createTrackedDshAdapter({ requestTimeoutMs: 5_000, sessionInitTimeoutMs: 5_000, titleFallbackDelayMs: 10 })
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

  it('never calls session/set_mode, switches default/bypassPermissions locally, and falls back legacy modes to default', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'starhive-dsh-mode-'))
    temps.push(dir)
    const binPath = await writeFakeDshScript(dir)

    const waitUntil = async (pred: () => boolean) => {
      const deadline = Date.now() + 5_000
      while (!pred() && Date.now() < deadline) await new Promise(r => setTimeout(r, 15))
    }

    // 1) 历史残留 accept-edits / plan 启动时静默保守回退为 default，0 次 session/set_mode
    for (const legacyMode of ['accept-edits', 'plan'] as const) {
      const adapter = createTrackedDshAdapter({ requestTimeoutMs: 5_000, sessionInitTimeoutMs: 5_000 })
      const events: AdapterEvent[] = []
      const reader = (async () => { for await (const e of adapter.events()) events.push(e) })()
      await adapter.start({
        chatId: `chat-dsh-${legacyMode}`, cwd: dir, mode: legacyMode, resumeId: 'dsh-legacy-1',
        signal: new AbortController().signal,
        runtime: { engine: 'dsh', version: '0.1.0', binPath, configDir: dir, configRev: 1, env: {} },
      })
      expect((await adapter.catalog!()).current?.mode).toBe('default')
      expect(events.some(e => e.type === 'notice' && e.code === 'dsh_mode_restore_failed')).toBe(false)
      await adapter.close()
      await reader
    }

    // 2) 运行时 default ↔ bypassPermissions 切换不发 session/set_mode，并直接控制审批放行/拦截
    const adapter = createTrackedDshAdapter({ requestTimeoutMs: 5_000, sessionInitTimeoutMs: 5_000 })
    const events: AdapterEvent[] = []
    const reader = (async () => { for await (const e of adapter.events()) events.push(e) })()
    await adapter.start({
      chatId: 'chat-dsh-mode-live', cwd: dir, mode: 'bypassPermissions',
      signal: new AbortController().signal,
      runtime: { engine: 'dsh', version: '0.1.0', binPath, configDir: dir, configRev: 1, env: {} },
    })

    await expect(adapter.setMode('accept-edits')).rejects.toThrow(/not supported by dsh/)
    await expect(adapter.setMode('plan')).rejects.toThrow(/not supported by dsh/)

    // bypassPermissions 下自动放行 allow-once，无 approval 事件
    await adapter.send({ text: 'ask-perm' })
    await waitUntil(() => events.filter(e => e.type === 'turn_finished').length >= 1)
    expect(events.some(e => e.type === 'approval')).toBe(false)

    // 切到 default：推送 catalog，触发 approval 等待人工决策
    await adapter.setMode('default')
    expect((await adapter.catalog!()).current?.mode).toBe('default')
    await adapter.send({ text: 'ask-perm' })
    await waitUntil(() => events.some(e => e.type === 'approval'))
    const approval = events.find(e => e.type === 'approval') as Extract<AdapterEvent, { type: 'approval' }>
    await adapter.answer(approval.nativeRef, 'reject')
    await waitUntil(() => events.filter(e => e.type === 'turn_finished').length >= 2)

    // 切回 bypassPermissions：再次自动放行
    await adapter.setMode('bypassPermissions')
    expect((await adapter.catalog!()).current?.mode).toBe('bypassPermissions')
    await adapter.send({ text: 'ask-perm' })
    await waitUntil(() => events.filter(e => e.type === 'turn_finished').length >= 3)

    await adapter.close()
    await reader

    const lastMsg = events
      .filter((e): e is Extract<AdapterEvent, { type: 'assistant_message' }> => e.type === 'assistant_message')
      .at(-1)!
    const payload = JSON.parse(lastMsg.text) as { setModeCalls: number; permDecisions: string[] }
    expect(payload.setModeCalls).toBe(0)
    expect(payload.permDecisions).toEqual(['allow-once', 'reject-once', 'allow-once'])
  })

  it.each([
    {
      name: 'detached readonly worktree guard',
      env: {
        STARHIVE_TASK_MODE: '1',
        STARHIVE_TASK_WORKSPACE_MODE: 'worktree',
        STARHIVE_TASK_DELIVERY_MODE: 'none',
        STARHIVE_TASK_DETACHED_READONLY: '1',
        STARHIVE_TASK_BASE_BRANCH: 'master',
        STARHIVE_TASK_BASE_COMMIT: '1234567890abcdef',
      } as Record<string, string>,
      expectedFragments: ['只读快照工作区', 'master@12345678', '请勿修改代码'],
    },
    {
      name: 'non-git copy workspace anti-commit guard',
      env: {
        STARHIVE_TASK_MODE: '1',
        STARHIVE_TASK_WORKSPACE_MODE: 'copy',
        STARHIVE_TASK_VCS: 'non-git',
        STARHIVE_TASK_DELIVERY_MODE: 'apply-copy',
      },
      expectedFragments: ['非 Git 隔离副本工作区', '严禁执行 `git commit`'],
    },
    {
      name: 'PR delivery brief + project memory index with {{}} escaping',
      env: {
        STARHIVE_TASK_MODE: '1',
        STARHIVE_TASK_WORKSPACE_MODE: 'worktree',
        STARHIVE_TASK_DELIVERY_MODE: 'pr',
        STARHIVE_TASK_SCM_BOUND: '1',
      },
      taskDeliveryBrief: '## Starhive Task 交付\n使用 starhive-task push',
      taskProjectMemoryIndex: '- 模板占位符 {{prev.step.summary}} 须防插值异常',
      expectedFragments: ['Starhive Task 交付', '项目长期记忆索引'],
    },
  ])(
    'injects runtime task append prompt for $name into session params and patch yaml',
    async ({ env, taskDeliveryBrief, taskProjectMemoryIndex, expectedFragments }) => {
      const runtime = {
        engine: 'dsh' as const,
        version: '0.1.0',
        binPath: '/usr/local/bin/dsh',
        configDir: '/tmp/dsh',
        configRev: 1,
        env,
        ...(taskDeliveryBrief !== undefined ? { taskDeliveryBrief } : {}),
        ...(taskProjectMemoryIndex !== undefined ? { taskProjectMemoryIndex } : {}),
      }
      const params = formatDshSessionParams({
        chatId: 'chat-task-1',
        cwd: '/repo',
        mode: 'bypassPermissions',
        signal: new AbortController().signal,
        runtime,
      })
      const metaAppend = (
        params._meta as { systemPrompt?: { append?: string } } | undefined
      )?.systemPrompt?.append
      expect(metaAppend).toBeDefined()
      for (const fragment of expectedFragments) {
        expect(metaAppend).toContain(fragment)
      }

      const yaml = renderDshTaskPromptPatchYaml(metaAppend!)
      expect(yaml).toContain('id: system-prompt')
      expect(yaml).toContain('personaPrefix: "You are a coding agent powered by the {{model}} model."')
      expect(yaml).not.toContain('{{prev.step.summary}}')

      const prepared = await prepareDshTaskPromptPatch(runtime)
      expect(prepared).toBeDefined()
      temps.push(prepared!.tempDir)
      const content = await readFile(prepared!.patchPath, 'utf8')
      for (const fragment of expectedFragments) {
        expect(content).toContain(fragment)
      }
    },
  )

  it('omits runtime task patch for plain sessions and cleans temp patch dir on close', async () => {
    const plainParams = formatDshSessionParams({
      chatId: 'chat-plain',
      cwd: '/repo',
      mode: 'bypassPermissions',
      signal: new AbortController().signal,
      runtime: { engine: 'dsh', version: '0.1.0', binPath: '/bin/dsh', configDir: '', configRev: 1, env: {} },
    })
    expect(plainParams._meta).toBeUndefined()
    expect(await prepareDshTaskPromptPatch({ env: {} })).toBeUndefined()

    const dir = await mkdtemp(join(tmpdir(), 'starhive-dsh-task-e2e-'))
    temps.push(dir)
    const binPath = await writeFakeDshScript(dir)
    const adapter = createTrackedDshAdapter({ requestTimeoutMs: 5_000, sessionInitTimeoutMs: 5_000 })
    const events: AdapterEvent[] = []
    const reader = (async () => { for await (const e of adapter.events()) events.push(e) })()

    await adapter.start({
      chatId: 'chat-dsh-task-e2e',
      cwd: dir,
      mode: 'bypassPermissions',
      signal: new AbortController().signal,
      runtime: {
        engine: 'dsh',
        version: '0.1.0',
        binPath,
        configDir: dir,
        configRev: 1,
        env: {
          STARHIVE_TASK_MODE: '1',
          STARHIVE_TASK_WORKSPACE_MODE: 'worktree',
          STARHIVE_TASK_DELIVERY_MODE: 'none',
          STARHIVE_TASK_DETACHED_READONLY: '1',
          STARHIVE_TASK_BASE_BRANCH: 'main',
        },
      },
    })
    await adapter.send({ text: 'inspect' })
    const deadline = Date.now() + 5_000
    while (!events.some(e => e.type === 'turn_finished') && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 15))
    }
    const msg = events.find(e => e.type === 'assistant_message') as Extract<
      AdapterEvent,
      { type: 'assistant_message' }
    >
    const payload = JSON.parse(msg.text) as { argv: string[] }
    const patchIdx = payload.argv.indexOf('--patch')
    expect(patchIdx).toBeGreaterThanOrEqual(0)
    const tempPatchPath = payload.argv[patchIdx + 1]!
    expect(await readFile(tempPatchPath, 'utf8')).toContain('只读快照工作区')

    await adapter.close()
    await reader
    await expect(stat(tempPatchPath)).rejects.toThrow()
  })

  it('瞬态流超时自动重试：零副作用原样重发、有工具活动改发幂等续跑词；污点/黑名单/滑窗上限与 interrupt 取消', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'starhive-dsh-retry-'))
    temps.push(dir)
    const binPath = await writeFakeDshScript(dir)

    const runCase = async (opts: {
      env: Record<string, string>
      tainted?: boolean
      turnRetryDelaysMs?: readonly number[]
      maxSessionRetries?: number
      prompt: string
      interruptOnNotice?: boolean
    }) => {
      const adapter = createTrackedDshAdapter({
        requestTimeoutMs: 5_000,
        sessionInitTimeoutMs: 5_000,
        turnRetryDelaysMs: opts.turnRetryDelaysMs ?? [10, 20],
        ...(opts.maxSessionRetries !== undefined ? { turnRetryBudget: { maxSessionRetries: opts.maxSessionRetries } } : {}),
      })
      const events: AdapterEvent[] = []
      const reader = (async () => { for await (const e of adapter.events()) events.push(e) })()
      await adapter.start({
        chatId: 'chat-dsh-retry',
        cwd: dir,
        mode: 'bypassPermissions',
        ...(opts.tainted === true ? { tainted: true } : {}),
        signal: new AbortController().signal,
        runtime: { engine: 'dsh', version: '0.1.0', binPath, configDir: dir, configRev: 1, env: opts.env },
      })
      const waitFor = async (predicate: () => boolean): Promise<void> => {
        const deadline = Date.now() + 5_000
        while (Date.now() < deadline) {
          if (predicate()) return
          await new Promise(r => setTimeout(r, 15))
        }
        throw new Error('timeout waiting for dsh retry events')
      }
      await adapter.send({ text: opts.prompt })
      if (opts.interruptOnNotice === true) {
        await waitFor(() => events.some(e => e.type === 'notice' && e.code === 'dsh_turn_retry'))
        await adapter.interrupt()
      }
      await waitFor(() => events.some(e => e.type === 'turn_finished'))
      await adapter.close()
      await reader
      return events
    }

    // 1) 零副作用阶段 stream idle timeout → 原样重发原始 promptBlocks，无 error，单条 warn notice
    const zeroEvents = await runCase({ env: { FAKE_DSH_FAIL_TURNS: '1' }, prompt: 'dsh-zero-side-effect' })
    expect(zeroEvents.find(e => e.type === 'turn_finished')).toMatchObject({ state: 'completed' })
    expect(zeroEvents.filter(e => e.type === 'error')).toEqual([])
    const zeroNotices = zeroEvents.filter(e => e.type === 'notice' && e.code === 'dsh_turn_retry')
    expect(zeroNotices).toHaveLength(1)
    const zeroPayload = JSON.parse(
      (zeroEvents.find(e => e.type === 'assistant_message') as Extract<AdapterEvent, { type: 'assistant_message' }>).text,
    ) as { receivedPrompts: unknown[][] }
    expect(zeroPayload.receivedPrompts).toHaveLength(2)
    expect(zeroPayload.receivedPrompts[1]).toEqual(zeroPayload.receivedPrompts[0])

    // 2) 已有工具活动 → 改发带幂等约束续跑提示词
    const toolEvents = await runCase({
      env: { FAKE_DSH_FAIL_TURNS: '1', FAKE_DSH_FAIL_WITH_TOOL: '1' },
      prompt: 'dsh-tool-task',
    })
    expect(toolEvents.find(e => e.type === 'turn_finished')).toMatchObject({ state: 'completed' })
    expect(toolEvents.filter(e => e.type === 'error')).toEqual([])
    const toolPayload = JSON.parse(
      (toolEvents.find(e => e.type === 'assistant_message') as Extract<AdapterEvent, { type: 'assistant_message' }>).text,
    ) as { receivedPrompts: unknown[][] }
    expect(toolPayload.receivedPrompts).toHaveLength(2)
    const retryPromptStr = JSON.stringify(toolPayload.receivedPrompts[1])
    expect(retryPromptStr).not.toContain('dsh-tool-task')
    expect(retryPromptStr).toContain('核查')
    expect(retryPromptStr).toContain('切勿重复')

    // 3) 污点任务 Fail-Closed：0 次重试直接 failed
    const taintedEvents = await runCase({ env: { FAKE_DSH_FAIL_TURNS: '1' }, tainted: true, prompt: 'tainted-dsh' })
    expect(taintedEvents.find(e => e.type === 'turn_finished')).toMatchObject({ state: 'failed' })
    expect(taintedEvents.filter(e => e.type === 'notice' && e.code === 'dsh_turn_retry')).toEqual([])

    // 4) 黑名单错误（401）不重试
    const authEvents = await runCase({
      env: { FAKE_DSH_FAIL_TURNS: '1', FAKE_DSH_FAIL_MSG: 'HTTP 401 Unauthorized' },
      prompt: 'auth-dsh',
    })
    expect(authEvents.find(e => e.type === 'turn_finished')).toMatchObject({ state: 'failed' })
    expect(authEvents.filter(e => e.type === 'notice' && e.code === 'dsh_turn_retry')).toEqual([])

    // 5) 会话级预算上限（maxSessionRetries: 1）拦截第 2 次重试
    const cappedEvents = await runCase({
      env: { FAKE_DSH_FAIL_TURNS: '5' },
      maxSessionRetries: 1,
      prompt: 'capped-dsh',
    })
    expect(cappedEvents.find(e => e.type === 'turn_finished')).toMatchObject({ state: 'failed' })
    expect(cappedEvents.filter(e => e.type === 'notice' && e.code === 'dsh_turn_retry')).toHaveLength(1)

    // 6) 退避期间 interrupt 立即取消重试并标记 interrupted
    const abortedEvents = await runCase({
      env: { FAKE_DSH_FAIL_TURNS: '1' },
      turnRetryDelaysMs: [5_000, 5_000],
      prompt: 'abort-during-backoff',
      interruptOnNotice: true,
    })
    expect(abortedEvents.find(e => e.type === 'turn_finished')).toMatchObject({
      state: 'interrupted',
      reason: 'user_interrupt',
    })
  })

  it('steerActiveTurn 写入失败时回滚 promptGen 并重放窗口期旧世代结果，且冲刷正文后置位 hasEmittedAssistantMessage', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'starhive-dsh-steer-window-'))
    temps.push(dir)
    const binPath = join(dir, 'fake-dsh-steer.mjs')
    await writeFile(
      binPath,
      `#!/usr/bin/env node
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n')
let promptCount = 0
rl.on('line', line => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') return send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
  if (msg.method === 'session/new') return send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-steer' } })
  if (msg.method === 'session/prompt') {
    promptCount += 1
    if (promptCount === 1) {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-steer', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial-before-steer' } } } })
      return
    }
    if (promptCount === 2) {
      // steer 成功后触发一次瞬态错误，验证后续自动重试走 continue 模式（而非 resend）
      return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'stream idle timeout' } })
    }
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-steer', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(msg.params.prompt) } } } })
    return send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
  }
  send({ jsonrpc: '2.0', id: msg.id, result: {} })
})
`,
      'utf8',
    )
    await chmod(binPath, 0o755)

    // 1) steer 成功提前冲刷正文后置位 hasEmittedAssistantMessage，后续瞬态重试改发 continue 提示词
    const adapter = createTrackedDshAdapter({ requestTimeoutMs: 5_000, sessionInitTimeoutMs: 5_000, turnRetryDelaysMs: [10] })
    const events: AdapterEvent[] = []
    const reader = (async () => { for await (const e of adapter.events()) events.push(e) })()
    await adapter.start({
      chatId: 'chat-dsh-steer-1', cwd: dir, mode: 'bypassPermissions', signal: new AbortController().signal,
      runtime: { engine: 'dsh', version: '0.1.0', binPath, configDir: dir, configRev: 1, env: {} },
    })
    await adapter.send({ text: 'first-turn' })
    const deadline1 = Date.now() + 5_000
    while (!events.some(e => e.type === 'text_delta') && Date.now() < deadline1) {
      await new Promise(r => setTimeout(r, 15))
    }
    await adapter.send({ text: 'steer-msg', delivery: 'steer', clientMessageId: 'cm-steer-1' })
    const deadline2 = Date.now() + 5_000
    while (!events.some(e => e.type === 'turn_finished') && Date.now() < deadline2) {
      await new Promise(r => setTimeout(r, 15))
    }
    await adapter.close()
    await reader

    const messages = events.filter((e): e is Extract<AdapterEvent, { type: 'assistant_message' }> => e.type === 'assistant_message')
    expect(messages[0]?.text).toBe('partial-before-steer')
    expect(messages[1]?.text).toContain('切勿重复')

    // 2) steerWindow 窗口期内旧世代抢先完成且 steer 写入失败回滚时，重放旧世代结果完成本轮
    const replayEvents: AdapterEvent[] = []
    let activeTurn: import('./dsh/helpers.js').DshActiveTurn | null = {
      turnId: 'turn-replay',
      text: 'old-gen-text',
      promptBlocks: [{ type: 'text', text: 'old' }],
      hasToolActivity: false,
      promptGen: 2,
      autoRetryCount: 0,
      steerWindow: { prevGen: 1 },
    }
    const stubHost = {
      tools: new Map(),
      interactions: { cancelPermissions: () => undefined, registerQuestion: () => undefined },
      pendingQueue: { isEmpty: () => true },
      titleGenerator: { scheduleFallbackIfNeeded: () => undefined, handleSessionUpdate: () => false },
      modelState: { currentModel: 'group/ds', models: [], modelValues: new Map(), modelConfigId: 'model', runtimeModels: [], defaultModel: undefined },
      getSessionId: () => 'sess-1',
      getFirstUserPrompt: () => 'old',
      isClosed: () => false,
      isExitEmitted: () => false,
      isTainted: () => false,
      consumeTurnRetryBudget: () => true,
      getActiveTurn: () => activeTurn,
      setActiveTurn: (t: typeof activeTurn) => { activeTurn = t },
      getAutoDrainPaused: () => false,
      setAutoDrainPaused: () => undefined,
      getInterruptingForSend: () => false,
      setInterruptingForSend: () => undefined,
      flushReasoning: () => undefined,
      emitEvent: (ev: AdapterEvent) => replayEvents.push(ev),
      redact: (t: string) => t,
      redactDetail: (d: unknown) => d,
    } as unknown as DshSessionHost

    // 旧世代在 steerWindow 期间到达：被暂存而不提前结束轮次
    finishDshTurn(stubHost, activeTurn!, 1, { stopReason: 'end_turn' }, undefined)
    expect(activeTurn).not.toBeNull()
    expect(activeTurn!.steerWindow?.outcome).toEqual({ result: { stopReason: 'end_turn' }, error: undefined })

    // 模拟 steerActiveTurn 失败回滚 promptGen 并重放 outcome
    const deferred = activeTurn!.steerWindow!.outcome!
    activeTurn!.promptGen = 1
    delete activeTurn!.steerWindow
    finishDshTurn(stubHost, activeTurn!, 1, deferred.result, deferred.error)
    expect(activeTurn).toBeNull()
    expect(replayEvents.some(e => e.type === 'turn_finished' && e.state === 'completed')).toBe(true)
  })

  it('handleDshToolUpdate 终态自动 delete 清理 tools Map，failRunningDshTools 在退出后清空残留', () => {
    const tools = new Map<string, import('./agy/helpers.js').ToolState>()
    const emitted: AdapterEvent[] = []
    const host = {
      tools,
      interactions: { registerQuestion: () => undefined },
      titleGenerator: { handleSessionUpdate: () => false },
      getSessionId: () => 'sess-tools',
      getActiveTurn: () => null,
      flushReasoning: () => undefined,
      emitEvent: (ev: AdapterEvent) => emitted.push(ev),
      redact: (t: string) => t,
      redactDetail: (d: unknown) => d,
    } as unknown as DshSessionHost

    handleDshNotification(host, 'session/update', {
      sessionId: 'sess-tools',
      update: { sessionUpdate: 'tool_call', toolCallId: 't-ok', title: 'read', status: 'in_progress' },
    })
    expect(tools.has('t-ok')).toBe(true)

    handleDshNotification(host, 'session/update', {
      sessionId: 'sess-tools',
      update: { sessionUpdate: 'tool_call_update', toolCallId: 't-ok', status: 'completed' },
    })
    expect(tools.has('t-ok')).toBe(false)

    handleDshNotification(host, 'session/update', {
      sessionId: 'sess-tools',
      update: { sessionUpdate: 'tool_call', toolCallId: 't-fail', title: 'bash', status: 'failed' },
    })
    expect(tools.has('t-fail')).toBe(false)

    handleDshNotification(host, 'session/update', {
      sessionId: 'sess-tools',
      update: { sessionUpdate: 'tool_call', toolCallId: 't-linger', title: 'bash', status: 'in_progress' },
    })
    expect(tools.has('t-linger')).toBe(true)

    failRunningDshTools(host)
    expect(tools.size).toBe(0)
    expect(emitted.some(e => e.type === 'tool_call' && e.id === 't-linger' && e.status === 'failed')).toBe(true)
  })

  it('finishDshTurn 收口丢终态包的普通工具，同时保护显式后台原语不被误杀（T7）', () => {
    const tools = new Map<string, import('./agy/helpers.js').ToolState>()
    const emitted: AdapterEvent[] = []
    let activeTurn: import('./dsh/helpers.js').DshActiveTurn | null = {
      turnId: 'turn-1',
      text: 'done',
      promptBlocks: [],
      hasToolActivity: true,
      promptGen: 1,
      autoRetryCount: 0,
    }
    const host = {
      tools,
      interactions: { registerQuestion: () => undefined, cancelPermissions: () => undefined },
      pendingQueue: { isEmpty: () => true },
      titleGenerator: { handleSessionUpdate: () => false, scheduleFallbackIfNeeded: () => undefined },
      modelState: { currentModel: undefined },
      getSessionId: () => 'sess-turn-reconcile',
      getFirstUserPrompt: () => 'hi',
      getActiveTurn: () => activeTurn,
      setActiveTurn: (t: typeof activeTurn) => { activeTurn = t },
      isClosed: () => false,
      isExitEmitted: () => false,
      isTainted: () => false,
      getInterruptingForSend: () => false,
      setInterruptingForSend: () => undefined,
      flushReasoning: () => undefined,
      emitEvent: (ev: AdapterEvent) => emitted.push(ev),
      redact: (t: string) => t,
      redactDetail: (d: unknown) => d,
    } as unknown as DshSessionHost

    handleDshNotification(host, 'session/update', {
      sessionId: 'sess-turn-reconcile',
      update: { sessionUpdate: 'tool_call', toolCallId: 't-sync-lost', name: 'read_file', kind: 'read', status: 'in_progress' },
    })
    handleDshNotification(host, 'session/update', {
      sessionId: 'sess-turn-reconcile',
      update: { sessionUpdate: 'tool_call', toolCallId: 't-daemon-bg', name: 'run_command', kind: 'execute', status: 'in_progress', rawInput: { IsDaemon: true } },
    })

    finishDshTurn(host, activeTurn!, 1, { stopReason: 'end_turn' }, undefined)

    expect(tools.has('t-sync-lost')).toBe(false)
    expect(tools.has('t-daemon-bg')).toBe(true)
    expect(emitted).toContainEqual(expect.objectContaining({
      type: 'tool_call',
      id: 't-sync-lost',
      status: 'failed',
      output: '本轮已结束，未收到工具完成回执',
    }))
    expect(emitted.some(e => e.type === 'tool_call' && e.id === 't-daemon-bg' && e.status !== 'running')).toBe(false)
  })

  it('buildDshPromptBlocks：图片仅走 ACP base64 不重复拼进正文，通用附件注入文本不转 base64', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'starhive-dsh-attach-'))
    temps.push(dir)
    const imgPath = join(dir, 'pic.png')
    const raw = Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 8])
    await writeFile(imgPath, raw)

    const payload = {
      text: '看看这个',
      attachments: [
        { kind: 'image' as const, path: imgPath, mimeType: 'image/png' as const },
        { kind: 'file' as const, path: '/w/a.ts', text: 'const k = 1' },
        {
          kind: 'attachment' as const,
          path: join(dir, 'missing-report.pdf'),
          name: 'report.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 1024,
        },
      ],
    }

    const sendText = buildDshSendText(payload)
    expect(sendText).not.toContain(imgPath)
    expect(sendText).toContain('- /w/a.ts')
    expect(sendText).toContain(`- report.pdf | application/pdf | 1 KiB | ${join(dir, 'missing-report.pdf')}`)

    const blocks = await buildDshPromptBlocks(payload)
    expect(blocks).toEqual([
      { type: 'text', text: sendText },
      { type: 'image', mimeType: 'image/png', data: raw.toString('base64') },
    ])
  })
})

import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { EffectiveAgentConfig } from '@starhive/protocol'
import { afterEach, describe, expect, it } from 'vitest'

import { omoBrokerPlugin, probeOmoAuth } from '../../agentPlugins/omo.js'
import { AdapterConfirmError, type AdapterEvent, type EngineRuntime } from '../contracts.js'
import { createOmoAdapter } from './omo.js'
import { answerOmoApproval, answerOmoQuestion } from './omo/events.js'
import {
  OmoRpcClient,
  buildOmoImages,
  buildOmoSendText,
} from './omo/protocol.js'

const temps: string[] = []

async function makeTempDir(prefix = 'starhive-omo-test-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

afterEach(async () => {
  while (temps.length > 0) {
    const dir = temps.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

async function createFakeOmoBin(dir: string): Promise<string> {
  const scriptPath = join(dir, 'fake-omo.mjs')
  const script = `#!/usr/bin/env node
import { writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const args = process.argv.slice(2)
const sessionIdx = args.indexOf('--session')
const sessionDirIdx = args.indexOf('--session-dir')
const sessionFile =
  sessionIdx >= 0
    ? args[sessionIdx + 1]
    : (sessionDirIdx >= 0 ? args[sessionDirIdx + 1] : process.cwd()) + '/sess-1.jsonl'
writeFileSync(sessionFile, '{"type":"session"}\\n', 'utf8')

let currentMode = 'full-access'
let currentModel = 'demo-model'
let aborted = false
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n')

const rl = createInterface({ input: process.stdin })
rl.on('line', line => {
  const trimmed = line.trim()
  if (!trimmed) return
  const req = JSON.parse(trimmed)
  if (req.type === 'get_state') {
    send({
      id: req.id,
      type: 'response',
      command: 'get_state',
      success: true,
      data: {
        sessionId: 'omo-sess-1',
        sessionFile,
        permissionPreset: currentMode,
        model: { id: currentModel, provider: 'demo' },
      },
    })
    return
  }
  if (req.type === 'get_available_models') {
    send({
      id: req.id,
      type: 'response',
      command: 'get_available_models',
      success: true,
      data: {
        models: [
          { id: 'demo-model', name: 'Demo Model', provider: 'demo', contextWindow: 128000 },
          { id: 'demo-pro', name: 'Demo Pro', provider: 'demo', contextWindow: 200000 },
        ],
      },
    })
    return
  }
  if (req.type === 'get_commands') {
    send({
      id: req.id,
      type: 'response',
      command: 'get_commands',
      success: true,
      data: { commands: [{ name: 'help', description: 'Show help' }] },
    })
    return
  }
  if (req.type === 'set_permission_preset') {
    currentMode = req.permissionPreset
    send({ id: req.id, type: 'response', command: 'set_permission_preset', success: true })
    return
  }
  if (req.type === 'set_model') {
    currentModel = req.modelId
    send({ id: req.id, type: 'response', command: 'set_model', success: true })
    return
  }
  if (req.type === 'abort') {
    aborted = true
    send({ id: req.id, type: 'response', command: 'abort', success: true })
    send({
      type: 'message_end',
      message: { role: 'assistant', stopReason: 'aborted' },
    })
    send({ type: 'agent_end' })
    return
  }
  if (req.type === 'prompt') {
    aborted = false
    send({ id: req.id, type: 'response', command: 'prompt', success: true })
    const secret = process.env.STARHIVE_PROVIDER_KEY_DEMO || ''
    if (String(req.message).includes('HOLD')) {
      send({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', delta: 'Working...' },
      })
      return
    }
    send({
      type: 'tool_execution_start',
      toolCallId: 'tc-1',
      toolName: 'bash',
      args: { command: 'echo hi' },
    })
    send({
      type: 'tool_execution_end',
      toolCallId: 'tc-1',
      toolName: 'bash',
      result: 'hi',
      isError: false,
    })
    send({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', delta: 'Hello ' + secret },
    })
    send({
      type: 'message_end',
      message: {
        role: 'assistant',
        stopReason: 'stop',
        usage: { input: 10, output: 5, cacheRead: 2, cacheWrite: 0 },
      },
    })
    send({ type: 'agent_end' })
  }
})
`
  await writeFile(scriptPath, script, 'utf8')
  await chmod(scriptPath, 0o755)
  return scriptPath
}

describe('omo adapter & plugin', () => {
  it('supports streaming, secret redaction, mode/model switch, interrupt, and resume', async () => {
    const dir = await makeTempDir()
    const binPath = await createFakeOmoBin(dir)
    const configDir = join(dir, 'cfg')
    const planDir = join(dir, 'chat', 'plan')
    await mkdir(configDir, { recursive: true })
    await mkdir(planDir, { recursive: true })

    const secret = 'sk-test-omo-mock-secret-987654'
    const runtime: EngineRuntime = {
      engine: 'omo',
      version: '5.1.193',
      binPath,
      configDir,
      configRev: 1,
      env: { STARHIVE_PROVIDER_KEY_DEMO: secret },
      model: 'demo-model',
    }

    const adapter = createOmoAdapter({ requestTimeoutMs: 5_000 })
    const collected: AdapterEvent[] = []
    const reader = (async () => {
      for await (const ev of adapter.events()) collected.push(ev)
    })()

    const ac = new AbortController()
    await adapter.start({
      chatId: 'aaaaaaaaaaaa',
      cwd: dir,
      mode: 'full-access',
      runtime,
      signal: ac.signal,
      planDir,
    })

    const resumeEvent = collected.find(e => e.type === 'engine_session')
    expect(resumeEvent?.type === 'engine_session' && resumeEvent.resumeId.endsWith('.jsonl')).toBe(
      true,
    )

    await adapter.setMode('read-only')
    await adapter.setModel?.({ model: 'demo-pro' })
    const cat = await adapter.catalog?.()
    expect(cat?.current).toEqual({ model: 'demo-pro', mode: 'read-only' })

    await adapter.send({ text: 'Say hi' })
    await new Promise(resolve => setTimeout(resolve, 150))

    const msg = collected.find(e => e.type === 'assistant_message')
    expect(msg?.type === 'assistant_message').toBe(true)
    if (msg?.type === 'assistant_message') {
      expect(msg.text).not.toContain(secret)
      expect(msg.text).toContain('Hello')
    }
    expect(collected.some(e => e.type === 'tool_call' && e.status === 'succeeded')).toBe(true)
    expect(collected.some(e => e.type === 'turn_finished' && e.state === 'completed')).toBe(true)

    await adapter.send({ text: 'HOLD' })
    await new Promise(resolve => setTimeout(resolve, 80))
    await adapter.interrupt()
    await new Promise(resolve => setTimeout(resolve, 120))
    expect(collected.some(e => e.type === 'turn_finished' && e.state === 'interrupted')).toBe(true)

    await adapter.close()
    await reader

    // Resume using persisted sessionFile
    const resumed = createOmoAdapter({ requestTimeoutMs: 5_000 })
    const resumedEvents: AdapterEvent[] = []
    const resumedReader = (async () => {
      for await (const ev of resumed.events()) resumedEvents.push(ev)
    })()
    await resumed.start({
      chatId: 'aaaaaaaaaaaa',
      cwd: dir,
      mode: 'full-access',
      resumeId: resumeEvent?.type === 'engine_session' ? resumeEvent.resumeId : undefined,
      runtime,
      signal: new AbortController().signal,
      planDir,
    })
    expect(resumedEvents.some(e => e.type === 'notice' && e.code === 'omo_resume_missing')).toBe(
      false,
    )
    await resumed.close()
    await resumedReader
  })

  it('renders models.json, omo.jsonc, instructions, skills, subagents and probes local auth', async () => {
    const config: EffectiveAgentConfig = {
      deviceId: 'dev-1',
      rev: 3,
      updatedAt: '2026-12-26T00:00:00.000Z',
      model: {
        name: 'Default',
        baseUrl: 'https://api.example.com',
        keySecret: { secretId: 'provider.demo.key' },
        defaultModels: { omo: 'demo-model' },
      },
      providers: [
        {
          id: 'demo',
          name: 'Demo Provider',
          baseUrl: 'https://api.example.com',
          keySecret: { secretId: 'provider.demo.key' },
          protocols: ['openai-chat'],
          models: { omo: [{ id: 'demo-model', label: 'Demo Model', contextWindow: 128000 }] },
        },
      ],
      engineAuth: {
        omo: { mode: 'provider', providerId: 'demo', defaultModel: 'demo-model' },
      },
      instructions: { text: 'Global rule', byEngine: { omo: { append: 'OmO rule' } } },
      engines: {
        omo: { enabled: true },
      } as EffectiveAgentConfig['engines'],
      skills: [],
      mcp: [
        {
          id: 'mcp-1',
          name: 'local-tool',
          transport: { type: 'stdio', command: 'node', args: ['server.js'] },
          engines: { omo: { enabled: true } } as EffectiveAgentConfig['mcp'][number]['engines'],
        },
        {
          id: 'mcp-sse',
          name: 'legacy-sse',
          transport: { type: 'sse', url: 'https://sse.example.com' },
          engines: { omo: { enabled: true } } as EffectiveAgentConfig['mcp'][number]['engines'],
        },
      ],
      agents: [
        {
          id: 'sub-1',
          name: 'reviewer',
          description: 'Code reviewer',
          prompt: 'Review carefully',
          tools: ['read', 'search'],
          engines: { omo: { enabled: true } } as EffectiveAgentConfig['agents'][number]['engines'],
        },
      ],
    }

    const rendered = omoBrokerPlugin.renderConfig!({
      config,
      configDir: '/tmp/omo-render',
      blobs: new Map(),
      secrets: id => (id === 'provider.demo.key' ? 'sk-demo-key' : undefined),
    })

    expect(rendered.env.STARHIVE_PROVIDER_KEY_DEMO).toBe('sk-demo-key')
    const fileMap = new Map(rendered.files.map(f => [f.path, f.data.toString('utf8')]))
    expect(fileMap.get('models.json')).toContain('https://api.example.com/v1')
    expect(fileMap.get('models.json')).toContain('STARHIVE_PROVIDER_KEY_DEMO')
    expect(fileMap.get('omo.jsonc')).toContain('local-tool')
    expect(fileMap.get('omo.jsonc')).not.toContain('legacy-sse')
    expect(fileMap.get('instructions.md')).toContain('OmO rule')
    expect(fileMap.get('agents/reviewer.md')).toContain('tools: read, search')

    const home = await makeTempDir('starhive-omo-auth-')
    expect((await probeOmoAuth(home)).loggedIn).toBe(false)
    await mkdir(join(home, '.omo', 'agent'), { recursive: true })
    await writeFile(join(home, '.omo', 'agent', 'auth.json'), '{}', 'utf8')
    expect((await probeOmoAuth(home)).loggedIn).toBe(false)
    await writeFile(join(home, '.omo', 'agent', 'auth.json'), '{"token":"x"}', 'utf8')
    expect((await probeOmoAuth(home)).loggedIn).toBe(true)
  })

  it('OmoRpcClient.onStdout 使用 StringDecoder 正确拼接跨分片多字节 UTF-8 与 flushStdout 尾块', () => {
    const events: Array<Record<string, unknown>> = []
    const client = new OmoRpcClient(ev => events.push(ev))
    const line1 = Buffer.from(JSON.stringify({ type: 'message_update', text: '你好世界🚀' }) + '\n', 'utf8')
    const line2 = Buffer.from(JSON.stringify({ type: 'agent_end', note: '中文尾行🎉' }), 'utf8')

    // 按每 2 字节切分，刻意从 3/4 字节 UTF-8 字符中间截断
    for (let i = 0; i < line1.length; i += 2) {
      client.onStdout(line1.subarray(i, i + 2))
    }
    for (let i = 0; i < line2.length; i += 2) {
      client.onStdout(line2.subarray(i, i + 2))
    }
    client.flushStdout()

    expect(events).toEqual([
      { type: 'message_update', text: '你好世界🚀' },
      { type: 'agent_end', note: '中文尾行🎉' },
    ])
  })

  it('startTurn 在流式事件与 agent_end 先于 prompt 响应到达时保持 turn_started 顺序且不重复发射；steer 在无活跃轮次时回退 startTurn', async () => {
    const dir = await makeTempDir('starhive-omo-order-')
    const configDir = join(dir, 'cfg')
    const planDir = join(dir, 'chat', 'plan')
    await mkdir(configDir, { recursive: true })
    await mkdir(planDir, { recursive: true })
    const scriptPath = join(dir, 'fake-omo-order.mjs')
    await writeFile(
      scriptPath,
      `#!/usr/bin/env node
import { createInterface } from 'node:readline'
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n')
const rl = createInterface({ input: process.stdin })
rl.on('line', line => {
  if (!line.trim()) return
  const req = JSON.parse(line)
  if (req.type === 'get_state') {
    return send({ id: req.id, type: 'response', command: 'get_state', success: true, data: { sessionId: 's1', permissionPreset: 'full-access' } })
  }
  if (req.type === 'get_available_models') {
    return send({ id: req.id, type: 'response', command: 'get_available_models', success: true, data: { models: [] } })
  }
  if (req.type === 'get_commands') {
    return send({ id: req.id, type: 'response', command: 'get_commands', success: true, data: { commands: [] } })
  }
  if (req.type === 'prompt') {
    // 刻意先发 text_delta 和 agent_end，延迟 30ms 再回 prompt response
    send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'early-chunk' } })
    send({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } })
    send({ type: 'agent_end' })
    setTimeout(() => send({ id: req.id, type: 'response', command: 'prompt', success: true }), 30)
  }
})
`,
      'utf8',
    )
    await chmod(scriptPath, 0o755)

    const adapter = createOmoAdapter({ requestTimeoutMs: 5_000 })
    const collected: AdapterEvent[] = []
    const reader = (async () => { for await (const ev of adapter.events()) collected.push(ev) })()
    await adapter.start({
      chatId: 'bbbbbbbbbbbb', cwd: dir, mode: 'full-access', planDir, signal: new AbortController().signal,
      runtime: { engine: 'omo', version: '5.1.193', binPath: scriptPath, configDir, configRev: 1, env: {} },
    })

    await adapter.send({ text: 'fast-stream' })
    await new Promise(resolve => setTimeout(resolve, 80))
    await adapter.close()
    await reader

    const types = collected.filter(e =>
      e.type === 'turn_started' || e.type === 'text_delta' || e.type === 'assistant_message' || e.type === 'turn_finished',
    ).map(e => e.type)
    expect(types).toEqual(['turn_started', 'text_delta', 'assistant_message', 'turn_finished'])
  })

  it('answer / answerQuestion 在引用缺失或 writeRaw 失败时恢复 pending 并抛出 AdapterConfirmError(not-sent)', () => {
    const pendingUiRequests = new Map<string, { method: string; options?: string[] }>()
    let allowWrite = false
    const written: Array<Record<string, unknown>> = []
    const host = {
      pendingUiRequests,
      isActive: () => true,
      writeRaw: (payload: Record<string, unknown>) => {
        if (!allowWrite) return false
        written.push(payload)
        return true
      },
    }

    // 1) 引用缺失抛出 AdapterConfirmError('not-sent')
    expect(() => answerOmoApproval(host, 'missing-1', 'once')).toThrowError(AdapterConfirmError)
    try {
      answerOmoApproval(host, 'missing-1', 'once')
    } catch (err) {
      expect((err as AdapterConfirmError).delivery).toBe('not-sent')
    }
    expect(() => answerOmoQuestion(host, 'missing-2', { status: 'answered', answers: {} })).toThrowError(
      AdapterConfirmError,
    )

    // 2) writeRaw 返回 false 时恢复 pending，后续重试可成功
    pendingUiRequests.set('req-a', { method: 'confirm' })
    pendingUiRequests.set('req-q', { method: 'input' })
    expect(() => answerOmoApproval(host, 'req-a', 'once')).toThrowError(AdapterConfirmError)
    expect(pendingUiRequests.has('req-a')).toBe(true)
    expect(() => answerOmoQuestion(host, 'req-q', { status: 'answered', answers: { q1: ['yes'] } })).toThrowError(
      AdapterConfirmError,
    )
    expect(pendingUiRequests.has('req-q')).toBe(true)

    allowWrite = true
    answerOmoApproval(host, 'req-a', 'once')
    answerOmoQuestion(host, 'req-q', { status: 'answered', answers: { q1: ['yes'] } })
    expect(pendingUiRequests.size).toBe(0)
    expect(written).toHaveLength(2)
  })

  it('buildOmoSendText/buildOmoImages：图片仅走 images[] 不重复拼进正文，通用附件注入文本不进 images[]', async () => {
    const dir = await makeTempDir('starhive-omo-attach-')
    const imgPath = join(dir, 'img.png')
    const raw = Buffer.from([0x89, 0x50, 0x4e, 0x47, 7, 6])
    await writeFile(imgPath, raw)

    const payload = {
      text: '总结一下',
      attachments: [
        { kind: 'image' as const, path: imgPath, mimeType: 'image/png' as const },
        { kind: 'file' as const, path: '/w/b.ts', text: 'const b = 2' },
        {
          kind: 'attachment' as const,
          path: join(dir, 'missing-doc.docx'),
          name: 'doc.docx',
          mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          sizeBytes: 2560,
        },
      ],
    }

    const text = buildOmoSendText(payload)
    expect(text).not.toContain(imgPath)
    expect(text).toContain('- /w/b.ts')
    expect(text).toContain(
      `- doc.docx | application/vnd.openxmlformats-officedocument.wordprocessingml.document | 2.5 KiB | ${join(dir, 'missing-doc.docx')}`,
    )

    const images = await buildOmoImages(payload)
    expect(images).toEqual([{ type: 'image', mimeType: 'image/png', data: raw.toString('base64') }])
  })

  it.runIf(Boolean(process.env.STARHIVE_OMO_SMOKE_BIN))(
    'real omo binary E2E: new session, streaming, interrupt and resume',
    async () => {
      const binPath = process.env.STARHIVE_OMO_SMOKE_BIN!
      const dir = await makeTempDir('starhive-omo-real-e2e-')
      const configDir = join(dir, 'cfg')
      const planDir = join(dir, 'chat', 'plan')
      const cwd = join(dir, 'work')
      await mkdir(configDir, { recursive: true })
      await mkdir(planDir, { recursive: true })
      await mkdir(cwd, { recursive: true })

      let reqCount = 0
      const server = createServer((req, res) => {
        let body = ''
        req.on('data', chunk => {
          body += String(chunk)
        })
        req.on('end', () => {
          reqCount += 1
          const parsed = JSON.parse(body || '{}') as {
            messages?: Array<{ role?: string; content?: unknown }>
          }
          const userMsgs = (parsed.messages ?? []).filter(m => m.role === 'user')
          const lastText = JSON.stringify(userMsgs.at(-1)?.content ?? '')
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
          })
          const sendChunk = (delta: Record<string, unknown>, finish: string | null = null) => {
            res.write(
              `data: ${JSON.stringify({
                id: `cmpl-${reqCount}`,
                object: 'chat.completion.chunk',
                created: Math.floor(Date.now() / 1000),
                model: 'test-model',
                choices: [{ index: 0, delta, finish_reason: finish }],
              })}\n\n`,
            )
          }
          if (lastText.includes('RESUMED_CHECK')) {
            sendChunk({ role: 'assistant', content: 'RESUM' })
            setTimeout(() => {
              sendChunk({ content: 'ED_OK' })
              sendChunk({}, 'stop')
              res.write('data: [DONE]\n\n')
              res.end()
            }, 40)
            return
          }
          if (lastText.includes('INTERRUPT_ME')) {
            sendChunk({ role: 'assistant', content: 'Streaming slow' })
            const timer = setInterval(() => sendChunk({ content: '.' }), 200)
            req.on('close', () => clearInterval(timer))
            return
          }
          const reply = 'HELLO_REAL_OMO'
          sendChunk({ role: 'assistant', content: reply.slice(0, 5) })
          setTimeout(() => {
            sendChunk({ content: reply.slice(5) })
            sendChunk({}, 'stop')
            res.write('data: [DONE]\n\n')
            res.end()
          }, 40)
        })
      })

      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
      const { port } = server.address() as AddressInfo

      const waitFor = <T extends AdapterEvent>(
        arr: AdapterEvent[],
        pred: (ev: AdapterEvent) => ev is T,
        ms = 12_000,
      ): Promise<T> =>
        new Promise((resolve, reject) => {
          const started = Date.now()
          const tick = () => {
            const hit = arr.find(pred)
            if (hit !== undefined) return resolve(hit)
            if (Date.now() - started > ms) {
              const summary = arr.map(e =>
                e.type === 'catalog'
                  ? { type: 'catalog', current: e.catalog.current, models: e.catalog.models?.length }
                  : e,
              )
              return reject(new Error(`waitFor timeout; events=${JSON.stringify(summary)}`))
            }
            setTimeout(tick, 30)
          }
          tick()
        })

      try {
        await writeFile(
          join(configDir, 'models.json'),
          JSON.stringify(
            {
              providers: {
                demo: {
                  baseUrl: `http://127.0.0.1:${port}/v1`,
                  api: 'openai-completions',
                  apiKey: 'STARHIVE_PROVIDER_KEY_DEMO',
                  models: [
                    { id: 'test-model', name: 'Test Model', contextWindow: 128000, maxTokens: 4096 },
                  ],
                },
              },
            },
            null,
            2,
          ),
          'utf8',
        )

        const runtime: EngineRuntime = {
          engine: 'omo',
          version: '5.1.193',
          binPath,
          configDir,
          configRev: 1,
          env: {
            STARHIVE_PROVIDER_KEY_DEMO: 'sk-test-real-secret-999',
            NO_PROXY: '127.0.0.1,localhost',
            no_proxy: '127.0.0.1,localhost',
          },
          model: 'test-model',
        }

        const a1 = createOmoAdapter()
        const ev1: AdapterEvent[] = []
        const r1 = (async () => {
          for await (const e of a1.events()) ev1.push(e)
        })()
        await a1.start({
          chatId: '111111111111',
          cwd,
          mode: 'full-access',
          runtime,
          signal: new AbortController().signal,
          planDir,
        })
        const sessEv = await waitFor(
          ev1,
          (e): e is Extract<AdapterEvent, { type: 'engine_session' }> =>
            e.type === 'engine_session',
        )
        expect(sessEv.resumeId.endsWith('.jsonl')).toBe(true)

        await a1.send({ text: 'Say hello' })
        const t1 = await waitFor(
          ev1,
          (e): e is Extract<AdapterEvent, { type: 'turn_finished' }> => e.type === 'turn_finished',
        )
        expect(t1.state).toBe('completed')
        expect(ev1.find(e => e.type === 'assistant_message')).toEqual({
          type: 'assistant_message',
          text: 'HELLO_REAL_OMO',
        })

        await a1.send({ text: 'INTERRUPT_ME' })
        await waitFor(
          ev1,
          (e): e is Extract<AdapterEvent, { type: 'text_delta' }> =>
            e.type === 'text_delta' && e.text.includes('Streaming'),
        )
        await a1.interrupt()
        const t2 = await waitFor(
          ev1,
          (e): e is Extract<AdapterEvent, { type: 'turn_finished' }> =>
            e.type === 'turn_finished' && e.turnId === 'turn-2',
        )
        expect(t2.state).toBe('interrupted')
        await a1.close()
        await r1

        const a2 = createOmoAdapter()
        const ev2: AdapterEvent[] = []
        const r2 = (async () => {
          for await (const e of a2.events()) ev2.push(e)
        })()
        await a2.start({
          chatId: '111111111111',
          cwd,
          mode: 'full-access',
          resumeId: sessEv.resumeId,
          runtime,
          signal: new AbortController().signal,
          planDir,
        })
        await a2.send({ text: 'RESUMED_CHECK' })
        const t3 = await waitFor(
          ev2,
          (e): e is Extract<AdapterEvent, { type: 'turn_finished' }> => e.type === 'turn_finished',
        )
        expect(t3.state).toBe('completed')
        expect(ev2.find(e => e.type === 'assistant_message')).toEqual({
          type: 'assistant_message',
          text: 'RESUMED_OK',
        })
        expect(ev2.some(e => e.type === 'notice' && e.code === 'omo_resume_missing')).toBe(false)
        await a2.close()
        await r2
      } finally {
        server.close()
      }
    },
    30_000,
  )
})

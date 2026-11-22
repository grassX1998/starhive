import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

/**
 * 本地假模型服务：回放 Anthropic Messages API（Claude Code 与 OpenCode 共用）。
 *
 * - Claude Code 请求 `POST /v1/messages`；OpenCode 的 anthropic-compatible provider
 *   请求 `POST /messages`（无 `/v1` 前缀）。两者都按同一 SSE 协议回放。
 * - 脚本由最后一条 user 消息里的关键字选择，覆盖三引擎实际会用的工具名。
 * - 收到 tool_result 后回一条纯文本，让引擎继续下一步。
 * - 记录请求摘要供断言；请求头里的 canary 密钥不落盘、不导出。
 */

export interface FakeAnthropicRequest {
  method: string
  url: string
  model: string | undefined
  stream: boolean
  messagesRoles: string[]
  lastUserText: string
  sawToolResult: boolean
  authorizationPresent: boolean
}

type JsonRecord = Record<string, unknown>

export type FakeScenario =
  | { kind: 'text'; text: string }
  | { kind: 'thinking'; thinking: string; text: string }
  | { kind: 'tool_use'; name: string; input: JsonRecord }
  /** 分段慢速输出的文本，用于在“流式输出期间”发控制请求的探针。 */
  | { kind: 'stream_text'; chunks: readonly string[]; delayMs: number }

export type ScenarioResolver = (body: unknown, requestIndex: number) => FakeScenario

export interface FakeToolUseRecord {
  name: string
  id: string
  input: JsonRecord
}

export interface FakeAnthropicServer {
  readonly baseUrl: string
  readonly canary: string
  readonly requests: FakeAnthropicRequest[]
  readonly toolUses: FakeToolUseRecord[]
  /** 原始请求体（仅测试断言用；不含请求头，因而不含 canary）。 */
  readonly requestBodies: unknown[]
  setScenario(resolver: ScenarioResolver | null): void
  close(): Promise<void>
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringField(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

export function lastUserBlocks(body: unknown): unknown {
  if (!isRecord(body) || !Array.isArray(body['messages'])) return undefined
  const messages = body['messages']
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (isRecord(message) && message['role'] === 'user') return message['content']
  }
  return undefined
}

export function textOf(blocks: unknown): string {
  if (!Array.isArray(blocks)) return ''
  const parts: string[] = []
  for (const block of blocks) {
    if (isRecord(block) && block['type'] === 'text') {
      const text = stringField(block['text'])
      if (text !== undefined) parts.push(text)
    }
  }
  return parts.join('\n')
}

export function hasToolResult(blocks: unknown): boolean {
  return Array.isArray(blocks) && blocks.some(block => isRecord(block) && block['type'] === 'tool_result')
}

/** 请求体里出现过的 tool_result 总数，用来驱动多步场景。 */
export function toolResultCount(body: unknown): number {
  if (!isRecord(body) || !Array.isArray(body['messages'])) return 0
  let count = 0
  for (const message of body['messages']) {
    if (!isRecord(message) || !Array.isArray(message['content'])) continue
    for (const block of message['content']) {
      if (isRecord(block) && block['type'] === 'tool_result') count += 1
    }
  }
  return count
}

/** 把 system 与 messages 里所有文本拼起来，供关键字场景与请求体取证使用。 */
export function allMessageText(body: unknown): string {
  const parts: string[] = []
  if (isRecord(body)) {
    const system = body['system']
    if (typeof system === 'string') parts.push(system)
    else if (Array.isArray(system)) {
      for (const block of system) {
        if (isRecord(block) && typeof block['text'] === 'string') parts.push(block['text'])
      }
    }
    const messages = body['messages']
    if (Array.isArray(messages)) {
      for (const message of messages) {
        if (!isRecord(message)) continue
        const content = message['content']
        if (typeof content === 'string') {
          parts.push(content)
          continue
        }
        if (!Array.isArray(content)) continue
        for (const block of content) {
          if (typeof block === 'string') parts.push(block)
          else if (isRecord(block) && typeof block['text'] === 'string') parts.push(block['text'])
        }
      }
    }
  }
  return parts.join('\n')
}

/**
 * 关键字 → 场景。注意顺序：长关键字必须排在短关键字前（BASH_LONG 先于 BASH），
 * 且关键字之间不能互为子串。
 */
const DEFAULT_SCENARIOS: ReadonlyArray<readonly [string, FakeScenario]> = [
  [
    'PROBE_THINK',
    { kind: 'thinking', thinking: 'pondering hard', text: 'after thinking' },
  ],
  [
    'PROBE_ASK',
    {
      kind: 'tool_use',
      name: 'AskUserQuestion',
      input: {
        questions: [
          {
            question: 'Pick one?',
            header: 'Pick',
            options: [
              { label: 'A', description: 'first' },
              { label: 'B', description: 'second' },
            ],
            multiSelect: false,
          },
        ],
      },
    },
  ],
  ['PROBE_EXITPLAN', { kind: 'tool_use', name: 'ExitPlanMode', input: { plan: 'Do the thing' } }],
  [
    'PROBE_EDIT',
    {
      kind: 'tool_use',
      name: 'Edit',
      input: { file_path: 'note.txt', old_string: 'OLD', new_string: 'NEW', replace_all: false },
    },
  ],
  [
    'PROBE_WRITE',
    {
      kind: 'tool_use',
      name: 'Write',
      input: { file_path: 'write.txt', content: 'written by fake' },
    },
  ],
  [
    'PROBE_BASH_LONG',
    {
      kind: 'tool_use',
      name: 'Bash',
      input: {
        command: 'for i in 1 2 3 4; do echo line$i; sleep 0.8; done',
        description: 'slow echo',
      },
    },
  ],
  ['PROBE_BASH_TOUCH', { kind: 'tool_use', name: 'Bash', input: { command: 'touch flag.txt', description: 'make flag' } }],
  ['PROBE_BASH', { kind: 'tool_use', name: 'Bash', input: { command: 'echo bash-output-123', description: 'echo test' } }],
  [
    'PROBE_TODO',
    {
      kind: 'tool_use',
      name: 'TodoWrite',
      input: { todos: [{ content: 'step one', status: 'in_progress', activeForm: 'doing step one' }] },
    },
  ],
  [
    'PROBE_TASK',
    {
      kind: 'tool_use',
      name: 'Task',
      input: { description: 'subtask', prompt: 'do subtask', subagent_type: 'general-purpose' },
    },
  ],
  [
    'PROBE_OC_READ_ENV',
    { kind: 'tool_use', name: 'read', input: { path: '.env' } },
  ],
  [
    'PROBE_OC_QUESTION',
    {
      kind: 'tool_use',
      name: 'question',
      input: {
        questions: [
          {
            question: 'Pick one?',
            header: 'Pick',
            options: [
              { label: 'A', description: 'first' },
              { label: 'B', description: 'second' },
            ],
            multiple: false,
          },
        ],
      },
    },
  ],
  [
    'PROBE_OC_EDIT',
    { kind: 'tool_use', name: 'edit', input: { path: 'note.txt', oldString: 'OLD', newString: 'NEW', replaceAll: false } },
  ],
  [
    'PROBE_OC_WRITE',
    { kind: 'tool_use', name: 'write', input: { path: 'oc-new.txt', content: 'opencode wrote this' } },
  ],
  [
    'PROBE_OC_SHELL_LONG',
    {
      kind: 'tool_use',
      name: 'shell',
      input: { command: 'for i in 1 2 3; do echo ocline$i; sleep 0.7; done' },
    },
  ],
  ['PROBE_OC_SHELL', { kind: 'tool_use', name: 'shell', input: { command: 'echo oc-shell-123' } }],
]

function defaultResolver(body: unknown): FakeScenario {
  const blocks = lastUserBlocks(body)
  if (hasToolResult(blocks)) return { kind: 'text', text: 'done after tool' }
  const text = textOf(blocks)
  for (const [needle, scenario] of DEFAULT_SCENARIOS) {
    if (text.includes(needle)) return scenario
  }
  return { kind: 'text', text: 'plain reply' }
}

interface StreamContext {
  send: (event: string, data: JsonRecord) => void
  nextId: (prefix: string) => string
  recordToolUse: (name: string, id: string, input: JsonRecord) => void
}

function writeTextBlock(context: StreamContext, index: number, text: string): void {
  context.send('content_block_start', {
    type: 'content_block_start',
    index,
    content_block: { type: 'text', text: '' },
  })
  context.send('content_block_delta', {
    type: 'content_block_delta',
    index,
    delta: { type: 'text_delta', text },
  })
  context.send('content_block_stop', { type: 'content_block_stop', index })
}

function writeThinkingBlock(context: StreamContext, index: number, thinking: string): void {
  context.send('content_block_start', {
    type: 'content_block_start',
    index,
    content_block: { type: 'thinking', thinking: '', signature: '' },
  })
  context.send('content_block_delta', {
    type: 'content_block_delta',
    index,
    delta: { type: 'thinking_delta', thinking },
  })
  context.send('content_block_delta', {
    type: 'content_block_delta',
    index,
    delta: { type: 'signature_delta', signature: 'sig-fake' },
  })
  context.send('content_block_stop', { type: 'content_block_stop', index })
}

function writeToolUseBlock(
  context: StreamContext,
  index: number,
  scenario: Extract<FakeScenario, { kind: 'tool_use' }>,
): void {
  const id = context.nextId(`toolu_${scenario.name}`)
  context.recordToolUse(scenario.name, id, scenario.input)
  context.send('content_block_start', {
    type: 'content_block_start',
    index,
    content_block: { type: 'tool_use', id, name: scenario.name, input: {} },
  })
  const json = JSON.stringify(scenario.input)
  const midpoint = Math.max(1, Math.floor(json.length / 2))
  context.send('content_block_delta', {
    type: 'content_block_delta',
    index,
    delta: { type: 'input_json_delta', partial_json: json.slice(0, midpoint) },
  })
  context.send('content_block_delta', {
    type: 'content_block_delta',
    index,
    delta: { type: 'input_json_delta', partial_json: json.slice(midpoint) },
  })
  context.send('content_block_stop', { type: 'content_block_stop', index })
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function streamScenario(
  response: ServerResponse,
  body: unknown,
  scenario: FakeScenario,
  context: Pick<StreamContext, 'nextId' | 'recordToolUse'>,
): Promise<void> {
  response.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  })
  const send = (event: string, data: JsonRecord): void => {
    response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  }
  const model = isRecord(body) ? stringField(body['model']) ?? 'group/main' : 'group/main'
  const streamContext: StreamContext = { send, ...context }
  const messageId = context.nextId('msg')
  send('message_start', {
    type: 'message_start',
    message: {
      id: messageId,
      type: 'message',
      role: 'assistant',
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 0 },
    },
  })
  let index = 0
  if (scenario.kind === 'thinking') {
    writeThinkingBlock(streamContext, index, scenario.thinking)
    index += 1
    writeTextBlock(streamContext, index, scenario.text)
    send('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: 8 },
    })
    send('message_stop', { type: 'message_stop' })
    response.end()
    return
  }
  if (scenario.kind === 'stream_text') {
    streamContext.send('content_block_start', {
      type: 'content_block_start',
      index,
      content_block: { type: 'text', text: '' },
    })
    for (const chunk of scenario.chunks) {
      await delay(scenario.delayMs)
      streamContext.send('content_block_delta', {
        type: 'content_block_delta',
        index,
        delta: { type: 'text_delta', text: chunk },
      })
    }
    streamContext.send('content_block_stop', { type: 'content_block_stop', index })
    send('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: 5 },
    })
    send('message_stop', { type: 'message_stop' })
    response.end()
    return
  }
  if (scenario.kind === 'text') {
    writeTextBlock(streamContext, index, scenario.text)
    send('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: 5 },
    })
    send('message_stop', { type: 'message_stop' })
    response.end()
    return
  }
  writeToolUseBlock(streamContext, index, scenario)
  send('message_delta', {
    type: 'message_delta',
    delta: { stop_reason: 'tool_use', stop_sequence: null },
    usage: { output_tokens: 12 },
  })
  send('message_stop', { type: 'message_stop' })
  response.end()
}

function jsonScenario(
  response: ServerResponse,
  body: unknown,
  scenario: FakeScenario,
  context: Pick<StreamContext, 'nextId' | 'recordToolUse'>,
): void {
  const model = isRecord(body) ? stringField(body['model']) ?? 'group/main' : 'group/main'
  let content: unknown[]
  let stopReason: string
  if (scenario.kind === 'thinking') {
    content = [
      { type: 'thinking', thinking: scenario.thinking, signature: 'sig-fake' },
      { type: 'text', text: scenario.text },
    ]
    stopReason = 'end_turn'
  } else if (scenario.kind === 'text') {
    content = [{ type: 'text', text: scenario.text }]
    stopReason = 'end_turn'
  } else if (scenario.kind === 'stream_text') {
    content = [{ type: 'text', text: scenario.chunks.join('') }]
    stopReason = 'end_turn'
  } else {
    const id = context.nextId(`toolu_${scenario.name}`)
    context.recordToolUse(scenario.name, id, scenario.input)
    content = [{ type: 'tool_use', id, name: scenario.name, input: scenario.input }]
    stopReason = 'tool_use'
  }
  response.writeHead(200, { 'content-type': 'application/json' })
  response.end(
    JSON.stringify({
      id: context.nextId('msg'),
      type: 'message',
      role: 'assistant',
      model,
      content,
      stop_reason: stopReason,
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 5 },
    }),
  )
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    request.on('error', reject)
  })
}

/** 启动假模型服务，监听 127.0.0.1 随机端口。 */
export async function startFakeAnthropicServer(options: { canary?: string } = {}): Promise<FakeAnthropicServer> {
  const canary = options.canary ?? `sk-canary-${randomBytes(8).toString('hex')}`
  const requests: FakeAnthropicRequest[] = []
  const toolUses: FakeToolUseRecord[] = []
  const requestBodies: unknown[] = []
  let resolver: ScenarioResolver = defaultResolver
  let counter = 0

  const nextId = (prefix: string): string => {
    counter += 1
    return `${prefix}_${Date.now().toString(36)}_${counter}`
  }
  const recordToolUse = (name: string, id: string, input: JsonRecord): void => {
    toolUses.push({ name, id, input })
  }

  const server: Server = createServer((request, response) => {
    void (async () => {
      const raw = await readBody(request)
      let body: unknown = null
      try {
        body = raw.length > 0 ? JSON.parse(raw) : null
      } catch {
        body = raw
      }
      const url = request.url ?? ''
      const authorization = request.headers.authorization
      const stream = isRecord(body) && body['stream'] === true
      const blocks = lastUserBlocks(body)
      const summary: FakeAnthropicRequest = {
        method: request.method ?? 'GET',
        url,
        model: isRecord(body) ? stringField(body['model']) : undefined,
        stream,
        messagesRoles:
          isRecord(body) && Array.isArray(body['messages'])
            ? body['messages'].flatMap(message =>
                isRecord(message) && typeof message['role'] === 'string' ? [message['role']] : [],
              )
            : [],
        lastUserText: textOf(blocks),
        sawToolResult: hasToolResult(blocks),
        authorizationPresent: typeof authorization === 'string' && authorization.length > 0,
      }
      requests.push(summary)
      requestBodies.push(body)

      if (url.includes('count_tokens')) {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ input_tokens: 12 }))
        return
      }
      if (url.includes('models')) {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(
          JSON.stringify({
            data: [{ id: 'group/main', type: 'model', display_name: 'main' }],
            has_more: false,
          }),
        )
        return
      }
      if (url.includes('messages')) {
        const scenario = resolver(body, requests.length - 1)
        const context = { nextId, recordToolUse }
        if (stream) await streamScenario(response, body, scenario, context)
        else jsonScenario(response, body, scenario, context)
        return
      }
      response.writeHead(404, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'fake server: unknown route' } }),
      )
    })().catch(error => {
      response.writeHead(500, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ type: 'error', error: { type: 'fake_error', message: String(error) } }))
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  if (address === null || typeof address === 'string') {
    server.close()
    throw new Error('fake anthropic server failed to bind')
  }
  const baseUrl = `http://127.0.0.1:${(address as AddressInfo).port}`

  return {
    baseUrl,
    canary,
    requests,
    toolUses,
    requestBodies,
    setScenario(next: ScenarioResolver | null): void {
      resolver = next ?? defaultResolver
    },
    async close(): Promise<void> {
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}

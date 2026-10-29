#!/usr/bin/env node
/**
 * RV-3 acceptance: magpie three-route models + tool flow + structured 5xx +
 * cancellation, executed against the real DSH composition (profile `default`).
 *
 * Why a script instead of a unit test: the point is to exercise the *DSH
 * provider stack* (llm-pi-ai adapter, model-id passthrough, tool executor, retry
 * policy, abort path), not starhive code. It boots the same profile the app
 * boots via `@deepseek-ai/dsh/profile-boot`.
 *
 * Phase A (real gateway, profile config):
 *   - group/main, group/flash, group/debugger each get one prompt that must
 *     call the script-registered tool `starhive_ping`; the tool's execute()
 *     increments a per-model marker, proving DSH executed it.
 * Phase B (local mock upstream, --patch overlay):
 *   - group/error500 -> HTTP 500, provider retryPolicy maxRetries=2, expect a
 *     structured LlmError after exactly 3 attempts.
 *   - group/slow -> request held open 25s; abort after 1s, expect termination
 *     well under 30s and no new child processes (no orphan).
 *
 * Run: node scripts/rv3-magpie.mjs
 * Requires: MAGPIE_KEY in the environment; DSH installed at $DSH_INSTALL or
 * ~/.local/lib/node_modules/@deepseek-ai/dsh.
 */
import { spawn } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'

const INSTALL =
  process.env.DSH_INSTALL ?? join(homedir(), '.local/lib/node_modules/@deepseek-ai/dsh')
const REPO = process.cwd()
const ARTIFACTS = join(REPO, '.artifacts')

const requireFromInstall = createRequire(join(INSTALL, 'package.json'))
const importFromInstall = async (specifier) => {
  const resolved = requireFromInstall.resolve(specifier)
  return import(pathToFileURL(resolved).href)
}

const { runProfile } = await import(pathToFileURL(join(INSTALL, 'lib/profile-boot.js')).href)
const { createLaunchEnvironmentSnapshot } = await import(
  pathToFileURL(join(INSTALL, 'node_modules/@deepseek-ai/dsh-launch-environment/lib/index.js')).href
)
const { defineTool } = await importFromInstall('@deepseek-ai/dsh-tools')
const { createUserMessage } = await importFromInstall('@deepseek-ai/dsh-llm')

const results = []
const record = (id, pass, detail) => {
  results.push({ id, pass, detail })
  console.log(`${pass ? 'PASS' : 'FAIL'} ${id}: ${detail}`)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function withTimeout(promise, ms, label) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} exceeded ${ms}ms`)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

function childPids() {
  // /proc rather than `ps`: spawning ps would itself appear as a new child and
  // make the orphan check always fail.
  return readdirSync('/proc')
    .filter((name) => /^\d+$/.test(name))
    .filter((pid) => {
      try {
        const status = readFileSync(`/proc/${pid}/status`, 'utf8')
        return Number(status.match(/^PPid:\s+(\d+)/m)?.[1]) === process.pid
      } catch {
        return false
      }
    })
    .map(Number)
}

async function boot({ patchFiles = [] } = {}) {
  const environment = createLaunchEnvironmentSnapshot([
    {
      source: 'process',
      values: Object.fromEntries(
        Object.entries(process.env).filter(([, value]) => typeof value === 'string'),
      ),
    },
  ])
  return runProfile({
    environment,
    profile: 'default',
    patchFiles,
    args: ['--port', '0', '--host', '127.0.0.1', '--no-open'],
  })
}

const marker = new Map()

const pingTool = defineTool({
  name: 'starhive_ping',
  description: 'Echo the provided number. RV-3 tool-execution probe.',
  parameters: {
    value: { type: 'number', required: true, description: 'Number to echo back.' },
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', required: true, description: 'Always true.' },
        value: { type: 'number', required: true, description: 'Echoed value.' },
      },
    },
    render: (_args, value) => [{ type: 'text', text: `pong ${value.value}` }],
  },
  async execute(args) {
    marker.set(currentModel, (marker.get(currentModel) ?? 0) + 1)
    return { ok: true, value: args.value }
  },
})

let currentModel = ''

async function runToolGroup(ctx, model) {
  currentModel = model
  marker.set(model, 0)
  const sessionId = randomUUID()
  const events = []
  const off = ctx.on('session/event', (session, event) => {
    if (session?.id === undefined || session.id === sessionId) events.push(event)
  })
  const handle = await ctx.agents.create({
    sessionId,
    meta: { cwd: REPO },
    agentOptions: { provider: 'magpie', model },
  })
  const started = Date.now()
  try {
    handle.agent.followup(
      createUserMessage({
        content: [
          {
            type: 'text',
            text: 'Call the tool `starhive_ping` exactly once with value 42. After the tool returns, reply with DONE.',
          },
        ],
        source: { kind: 'user' },
      }),
    )
    await withTimeout(handle.agent.whenIdle(), 120_000, `${model} turn`)
    const calls = marker.get(model) ?? 0
    const eventText = JSON.stringify(events)
    const sawToolCall = eventText.includes('starhive_ping')
    const ok = calls >= 1
    record(
      `rv3.tool.${model}`,
      ok,
      `tool executes=${calls}, session saw tool name=${sawToolCall}, events=${events.length}, elapsed=${Date.now() - started}ms, provider/model passed as separate fields`,
    )
    return { model, toolCalls: calls, sawToolCall, elapsedMs: Date.now() - started }
  } finally {
    off()
    await handle.dispose()
  }
}

async function collectStream(iterable) {
  const chunks = []
  for await (const chunk of iterable) chunks.push(chunk)
  const finish = chunks.findLast?.((chunk) => chunk.type === 'finish')
  return { chunks, finish }
}

async function startMock() {
  const child = spawn(process.execPath, [join(REPO, 'scripts/mock-llm.mjs')], {
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  const port = await new Promise((resolve, reject) => {
    let buffer = ''
    const timer = setTimeout(() => reject(new Error('mock-llm did not report a port')), 10_000)
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString()
      const line = buffer.split('\n')[0]
      if (!line) return
      try {
        const parsed = JSON.parse(line)
        clearTimeout(timer)
        resolve(parsed.port)
      } catch {
        /* keep buffering */
      }
    })
    child.on('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`mock-llm exited early: ${code}`))
    })
  })
  return { child, port }
}

async function main() {
  await mkdir(ARTIFACTS, { recursive: true })
  if (!process.env.MAGPIE_KEY) throw new Error('MAGPIE_KEY is not set')

  // ---------------- Phase A: real magpie gateway, three routes ----------------
  {
    const { ctx, shutdown } = await boot()
    try {
      ctx.tools.register(pingTool)
      for (const model of ['group/main', 'group/flash', 'group/debugger']) {
        await runToolGroup(ctx, model)
      }
    } finally {
      await shutdown.shutdown(0)
    }
  }

  // ---------------- Phase B: mock upstream, 5xx + cancel ----------------
  const mock = await startMock()
  try {
    const overlay = join(ARTIFACTS, 'rv3-mock.patch.yml')
    await writeFile(
      overlay,
      `# generated by scripts/rv3-magpie.mjs — points the magpie route at the local mock
- id: llm-pi-ai
  config:
    providers:
      magpie:
        displayName: Magpie (RV-3 mock)
        api: anthropic-messages
        baseURL: http://127.0.0.1:${mock.port}
        apiKeyEnv: MAGPIE_KEY
        retryPolicy:
          mode: normal
          maxRetries: 2
        models:
          - id: group/error500
          - id: group/slow
`,
      'utf8',
    )

    const { ctx, shutdown } = await boot({ patchFiles: [overlay] })
    try {
      // 5xx -> structured error after provider retries.
      // dsh-llm-retry only acts on the agent loop's failed-step extension
      // point, so retries are exercised through a real turn, not a raw stream.
      {
        const sessionId = randomUUID()
        const events = []
        const off = ctx.on('session/event', (session, event) => {
          if (session?.id === undefined || session.id === sessionId) events.push(event)
        })
        const handle = await ctx.agents.create({
          sessionId,
          meta: { cwd: REPO },
          agentOptions: { provider: 'magpie', model: 'group/error500' },
        })
        try {
          handle.agent.followup(
            createUserMessage({
              content: [{ type: 'text', text: 'trigger the upstream 500' }],
              source: { kind: 'user' },
            }),
          )
          await withTimeout(handle.agent.whenIdle(), 90_000, '5xx turn')
          await sleep(300)
          await writeFile(join(ARTIFACTS, 'rv3-error-events.json'), JSON.stringify(events, null, 2))
        } finally {
          off()
          await handle.dispose()
        }
        const stats = await (await fetch(`http://127.0.0.1:${mock.port}/stats`)).json()
        const attempts = stats.attempts['group/error500'] ?? 0
        const turnEnd = events.filter((event) => event.type === 'turn/end').at(-1)
        const reason = turnEnd?.data?.reason
        const failure = reason?.kind === 'error' ? reason.error : undefined
        const dshRetries = events.filter((event) => event.type === 'llm/retry').length
        record(
          'rv3.error.5xx',
          Boolean(failure) && dshRetries === 2,
          `turnReason=${reason?.kind}, code=${failure?.code}, dshRetries=${dshRetries}/2 (maxRetries=2), upstreamAttempts=${attempts} (含 Anthropic SDK 内部重试), message=${String(failure?.message).slice(0, 120)}`,
        )
      }

      // cancellation: user abort while the upstream is still holding the request
      {
        const before = childPids()
        const sessionId = randomUUID()
        const events = []
        const off = ctx.on('session/event', (session, event) => {
          if (session?.id === undefined || session.id === sessionId) events.push(event)
        })
        const handle = await ctx.agents.create({
          sessionId,
          meta: { cwd: REPO },
          agentOptions: { provider: 'magpie', model: 'group/slow' },
        })
        const started = Date.now()
        try {
          handle.agent.followup(
            createUserMessage({
              content: [{ type: 'text', text: 'wait for the slow upstream' }],
              source: { kind: 'user' },
            }),
          )
          await sleep(1_000)
          handle.agent.cancel({ kind: 'user' })
          await withTimeout(handle.agent.whenIdle(), 30_000, 'cancel')
          await sleep(1_000)
          await writeFile(join(ARTIFACTS, 'rv3-cancel-events.json'), JSON.stringify(events, null, 2))
        } finally {
          off()
          await handle.dispose()
        }
        const elapsed = Date.now() - started
        await sleep(300)
        const after = childPids()
        const newChildren = after.filter((pid) => !before.includes(pid))
        const turnEnd = events.filter((event) => event.type === 'turn/end').at(-1)
        const reason = turnEnd?.data?.reason
        record(
          'rv3.cancel',
          reason?.kind === 'aborted' && elapsed < 30_000 && newChildren.length === 0,
          `turnReason=${reason?.kind}/${reason?.reason?.kind ?? ''}, elapsed=${elapsed}ms (<30000), newChildProcesses=${newChildren.length}`,
        )
      }
    } finally {
      await shutdown.shutdown(0)
    }
  } finally {
    mock.child.kill('SIGTERM')
  }

  const pass = results.every((result) => result.pass)
  await writeFile(join(ARTIFACTS, 'rv3-report.json'), JSON.stringify({ pass, results }, null, 2))
  console.log(JSON.stringify({ pass, results }, null, 2))
  process.exit(pass ? 0 : 1)
}

main().catch((error) => {
  console.error('rv3-magpie failed:', error)
  process.exit(1)
})

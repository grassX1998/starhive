import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  ClaudeProcess,
  ENGINE_CONTRACT_ENABLED,
  claudeBinaryAvailable,
  containsCanary,
  createTempLayout,
  delay,
  digestFrames,
  framesOfType,
  isRecord,
  removeTempLayout,
  stringField,
  waitFor,
  writeProbeJson,
  type TempLayout,
} from './engine-fixtures.js'
import { startFakeAnthropicServer, type FakeAnthropicServer } from './fake-anthropic.js'

/**
 * Claude Code 2.1.330 第一层真实引擎契约测试（探针 a–h）。
 *
 * 直接用锁定二进制驱动双向 stream-json，不经过 broker 适配器；断言真实线字段，
 * 并把逐帧摘要写进 `.tmp/engine-probes/*.json`。默认由 `STARHIVE_ENGINE_CONTRACT=1` 开启。
 */

const suiteEnabled = ENGINE_CONTRACT_ENABLED && claudeBinaryAvailable()
const suite = describe.skipIf(!suiteEnabled)

type JsonRecord = Record<string, unknown>

const cleanups: Array<() => Promise<void> | void> = []

function track<T>(value: T, cleanup: (value: T) => Promise<void> | void): T {
  cleanups.push(() => cleanup(value))
  return value
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop()
    if (cleanup === undefined) continue
    try {
      await cleanup()
    } catch {
      // 清理失败不掩盖测试结论。
    }
  }
})

interface Setup {
  fake: FakeAnthropicServer
  layout: TempLayout
  proc: ClaudeProcess
  initRequestId: string
}

async function createFake(): Promise<FakeAnthropicServer> {
  return track(await startFakeAnthropicServer(), server => server.close())
}

async function createLayout(prefix = 'sh-contract-claude-'): Promise<TempLayout> {
  return track(await createTempLayout(prefix), layout => removeTempLayout(layout))
}

async function startClaudeIn(
  fake: FakeAnthropicServer,
  layout: TempLayout,
  options: {
    mode?: string
    checkpoint?: boolean
    replayUserMessages?: boolean
    extraArgs?: readonly string[]
    autoAnswer?: Parameters<ClaudeProcess['setAutoAnswer']>[0]
  } = {},
): Promise<{ proc: ClaudeProcess; initRequestId: string }> {
  const proc = track(
    await ClaudeProcess.start({
      layout,
      baseUrl: fake.baseUrl,
      canary: fake.canary,
      ...(options.mode !== undefined ? { mode: options.mode } : {}),
      ...(options.checkpoint !== undefined ? { checkpoint: options.checkpoint } : {}),
      ...(options.replayUserMessages !== undefined ? { replayUserMessages: options.replayUserMessages } : {}),
      ...(options.extraArgs !== undefined ? { extraArgs: options.extraArgs } : {}),
      ...(options.autoAnswer !== undefined ? { autoAnswer: options.autoAnswer } : {}),
    }),
    instance => instance.close(),
  )
  const initRequestId = proc.initialize()
  await proc.waitForControlResponse(initRequestId)
  return { proc, initRequestId }
}

async function setup(options: Parameters<typeof startClaudeIn>[2] = {}): Promise<Setup> {
  const fake = await createFake()
  const layout = await createLayout()
  const { proc, initRequestId } = await startClaudeIn(fake, layout, options)
  return { fake, layout, proc, initRequestId }
}

function frameRecord(value: unknown): JsonRecord | undefined {
  return isRecord(value) ? value : undefined
}

function controlRequests(proc: ClaudeProcess): JsonRecord[] {
  return framesOfType(proc.frames, 'control_request').filter(
    frame => isRecord(frame['request']) && frame['request']['subtype'] === 'can_use_tool',
  )
}

function toolResultContent(frame: unknown): string | undefined {
  const record = frameRecord(frame)
  if (record === undefined || record['type'] !== 'user') return undefined
  const message = record['message']
  if (!isRecord(message) || !Array.isArray(message['content'])) return undefined
  for (const block of message['content']) {
    if (isRecord(block) && block['type'] === 'tool_result') {
      const content = block['content']
      return typeof content === 'string' ? content : JSON.stringify(content)
    }
  }
  return undefined
}

function assertNoCanary(proc: ClaudeProcess, fake: FakeAnthropicServer): void {
  expect(containsCanary(proc.frames, fake.canary)).toBe(false)
  expect(containsCanary(proc.stderrText, fake.canary)).toBe(false)
}

function lifecycle(frames: readonly unknown[]): Array<{ uuid: string; state: string }> {
  return framesOfType(frames, 'command_lifecycle').flatMap(frame => {
    const uuid = stringField(frame['command_uuid'])
    const state = stringField(frame['state'])
    return uuid !== undefined && state !== undefined ? [{ uuid, state }] : []
  })
}

function statesOf(sequence: Array<{ uuid: string; state: string }>, uuid: string): string[] {
  return sequence.filter(entry => entry.uuid === uuid).map(entry => entry.state)
}

function indexOfState(sequence: Array<{ uuid: string; state: string }>, uuid: string, state: string): number {
  return sequence.findIndex(entry => entry.uuid === uuid && entry.state === state)
}

suite('Claude Code 2.1.330 引擎契约', () => {
  it(
    'a. thinking 增量字段是 delta.thinking（不是 delta.text）',
    async () => {
      const { fake, proc } = await setup({ mode: 'bypassPermissions' })
      proc.sendUser('PROBE_THINK')
      await proc.waitForResult()
      const deltas = framesOfType(proc.frames, 'stream_event')
        .map(frame => frame['event'])
        .flatMap(event => {
          if (!isRecord(event) || event['type'] !== 'content_block_delta') return []
          return isRecord(event['delta']) ? [event['delta']] : []
        })
      const thinkingDelta = deltas.find(delta => delta['type'] === 'thinking_delta')
      expect(thinkingDelta).toBeDefined()
      expect(thinkingDelta?.['thinking']).toBe('pondering hard')
      expect(thinkingDelta?.['text']).toBeUndefined()
      expect(deltas.some(delta => delta['type'] === 'signature_delta')).toBe(true)
      const assistantThinking = framesOfType(proc.frames, 'assistant').some(frame => {
        const message = frame['message']
        return (
          isRecord(message) &&
          Array.isArray(message['content']) &&
          message['content'].some(block => isRecord(block) && block['type'] === 'thinking')
        )
      })
      expect(assistantThinking).toBe(true)
      assertNoCanary(proc, fake)
      await writeProbeJson(
        'claude-thinking',
        { summary: { thinkingDelta, deltas }, frames: digestFrames(proc.frames) },
        fake.canary,
      )
    },
    60_000,
  )

  it(
    'b/c. AskUserQuestion 在 default 与 bypassPermissions 都发 can_use_tool，allow 后 tool_result 带答案',
    async () => {
      for (const mode of ['default', 'bypassPermissions']) {
        const { fake, proc } = await setup({ mode, autoAnswer: null })
        proc.sendUser('PROBE_ASK')
        const frame = await proc.waitForFrame(value => {
          const record = frameRecord(value)
          return (
            record !== undefined &&
            record['type'] === 'control_request' &&
            isRecord(record['request']) &&
            record['request']['subtype'] === 'can_use_tool'
          )
        })
        const requestFrame = frameRecord(frame)
        const request = isRecord(requestFrame?.['request']) ? requestFrame['request'] : {}
        const requestId = stringField(requestFrame?.['request_id'])
        expect(requestId).toBeDefined()
        expect(request['tool_name']).toBe('AskUserQuestion')
        expect(request['requires_user_interaction']).toBe(true)
        expect(request['permission_suggestions']).toBeUndefined()
        expect(request['default_to_no']).toBeUndefined()
        expect(request['suppress_always_allow_rule']).toBeUndefined()
        const toolUseId = stringField(request['tool_use_id'])
        expect(toolUseId).toMatch(/^toolu_/)
        const input = isRecord(request['input']) ? request['input'] : {}
        proc.answerControl(requestId as string, {
          behavior: 'allow',
          updatedInput: { questions: input['questions'], answers: { 'Pick one?': 'A' } },
          ...(toolUseId !== undefined ? { toolUseID: toolUseId } : {}),
        })
        await proc.waitForResult()
        const userFrame = proc.frames.find(frame => toolResultContent(frame) !== undefined)
        const content = toolResultContent(userFrame)
        expect(content).toContain('Your questions have been answered')
        expect(content).toContain('"Pick one?"="A"')
        const record = frameRecord(userFrame)
        const toolUseResult = record !== undefined && isRecord(record['tool_use_result']) ? record['tool_use_result'] : {}
        expect(toolUseResult['answers']).toEqual({ 'Pick one?': 'A' })
        const meta = record?.['tool_result_meta']
        expect(JSON.stringify(meta)).toContain('"decision":"accept"')
        assertNoCanary(proc, fake)
        await writeProbeJson(
          `claude-ask-${mode}`,
          {
            mode,
            request,
            requestId,
            toolUseId,
            toolResultContent: content,
            toolUseResult,
            toolResultMeta: meta,
            frames: digestFrames(proc.frames),
          },
          fake.canary,
        )
      }
    },
    90_000,
  )

  it(
    'b. ExitPlanMode 在 plan 模式发 can_use_tool（requires_user_interaction）',
    async () => {
      const { fake, proc } = await setup({ mode: 'plan', autoAnswer: null })
      proc.sendUser('PROBE_EXITPLAN')
      const frame = await proc.waitForFrame(value => {
        const record = frameRecord(value)
        return (
          record !== undefined &&
          record['type'] === 'control_request' &&
          isRecord(record['request']) &&
          record['request']['subtype'] === 'can_use_tool'
        )
      })
      const requestFrame = frameRecord(frame)
      const request = isRecord(requestFrame?.['request']) ? requestFrame['request'] : {}
      const requestId = stringField(requestFrame?.['request_id'])
      expect(request['tool_name']).toBe('ExitPlanMode')
      expect(request['requires_user_interaction']).toBe(true)
      expect(request['input']).toEqual({})
      expect(request['permission_suggestions']).toBeUndefined()
      const toolUseId = stringField(request['tool_use_id'])
      proc.answerControl(requestId as string, {
        behavior: 'allow',
        updatedInput: {},
        ...(toolUseId !== undefined ? { toolUseID: toolUseId } : {}),
      })
      await proc.waitForResult()
      const content = toolResultContent(proc.frames.find(frame => toolResultContent(frame) !== undefined))
      expect(content).toContain('approved exiting plan mode')
      assertNoCanary(proc, fake)
      await writeProbeJson(
        'claude-exitplanmode',
        { request, requestId, toolUseId, toolResultContent: content, frames: digestFrames(proc.frames) },
        fake.canary,
      )
    },
    60_000,
  )

  it(
    'b. Edit：default 发带 setMode 建议的 can_use_tool，bypassPermissions 直接执行',
    async () => {
      // default：应发 can_use_tool，permission_suggestions 里有 setMode/acceptEdits/session。
      {
        const { fake, layout, proc } = await setup({ mode: 'default' })
        await writeFile(join(layout.work, 'note.txt'), 'OLD\n', 'utf8')
        proc.sendUser('PROBE_EDIT')
        const frame = await proc.waitForFrame(value => {
          const record = frameRecord(value)
          return (
            record !== undefined &&
            record['type'] === 'control_request' &&
            isRecord(record['request']) &&
            record['request']['subtype'] === 'can_use_tool'
          )
        })
        const requestFrame = frameRecord(frame)
        const request = isRecord(requestFrame?.['request']) ? requestFrame['request'] : {}
        expect(request['tool_name']).toBe('Edit')
        const suggestions = Array.isArray(request['permission_suggestions']) ? request['permission_suggestions'] : []
        expect(
          suggestions.some(
            suggestion =>
              isRecord(suggestion) &&
              suggestion['type'] === 'setMode' &&
              suggestion['mode'] === 'acceptEdits' &&
              suggestion['destination'] === 'session',
          ),
        ).toBe(true)
        expect(stringField(request['tool_use_id'])).toMatch(/^toolu_/)
        const input = isRecord(request['input']) ? request['input'] : {}
        expect(stringField(input['file_path'])).toContain(layout.work)
        await proc.waitForResult()
        expect(toolResultContent(proc.frames.find(frame => toolResultContent(frame) !== undefined))).toContain(
          'updated successfully',
        )
        assertNoCanary(proc, fake)
        await writeProbeJson(
          'claude-edit-default',
          { request, frames: digestFrames(proc.frames) },
          fake.canary,
        )
      }
      // bypassPermissions：不应发 can_use_tool，文件直接被改。
      {
        const { fake, layout, proc } = await setup({ mode: 'bypassPermissions' })
        await writeFile(join(layout.work, 'note.txt'), 'OLD\n', 'utf8')
        proc.sendUser('PROBE_EDIT')
        await proc.waitForResult()
        expect(controlRequests(proc)).toHaveLength(0)
        expect(await readFile(join(layout.work, 'note.txt'), 'utf8')).toBe('NEW\n')
        assertNoCanary(proc, fake)
        await writeProbeJson('claude-edit-bypass', { frames: digestFrames(proc.frames) }, fake.canary)
      }
    },
    90_000,
  )

  it(
    'b. Bash 写操作在 default 下给出 addRules/addDirectories/setMode 建议、destination 与 blocked_path',
    async () => {
      const { fake, layout, proc } = await setup({ mode: 'default' })
      proc.sendUser('PROBE_BASH_TOUCH')
      const frame = await proc.waitForFrame(value => {
        const record = frameRecord(value)
        return (
          record !== undefined &&
          record['type'] === 'control_request' &&
          isRecord(record['request']) &&
          record['request']['subtype'] === 'can_use_tool'
        )
      })
      const requestFrame = frameRecord(frame)
      const request = isRecord(requestFrame?.['request']) ? requestFrame['request'] : {}
      expect(request['tool_name']).toBe('Bash')
      const suggestions = Array.isArray(request['permission_suggestions']) ? request['permission_suggestions'] : []
      const addRules = suggestions.find(
        suggestion => isRecord(suggestion) && suggestion['type'] === 'addRules',
      )
      expect(addRules).toBeDefined()
      expect(isRecord(addRules) ? addRules['destination'] : undefined).toBe('localSettings')
      const rules = isRecord(addRules) && Array.isArray(addRules['rules']) ? addRules['rules'] : []
      expect(rules.some(rule => isRecord(rule) && rule['toolName'] === 'Bash')).toBe(true)
      expect(
        suggestions.some(
          suggestion =>
            isRecord(suggestion) &&
            suggestion['type'] === 'addDirectories' &&
            suggestion['destination'] === 'session',
        ),
      ).toBe(true)
      expect(
        suggestions.some(
          suggestion =>
            isRecord(suggestion) &&
            suggestion['type'] === 'setMode' &&
            suggestion['mode'] === 'acceptEdits' &&
            suggestion['destination'] === 'session',
        ),
      ).toBe(true)
      expect(stringField(request['blocked_path'])).toContain(layout.work)
      expect(stringField(request['tool_use_id'])).toMatch(/^toolu_/)
      expect(request['default_to_no']).toBeUndefined()
      expect(request['suppress_always_allow_rule']).toBeUndefined()
      await proc.waitForResult()
      assertNoCanary(proc, fake)
      await writeProbeJson(
        'claude-bash-permission',
        { request, frames: digestFrames(proc.frames) },
        fake.canary,
      )
    },
    60_000,
  )

  it(
    'd. 控制请求 mcp_status / get_context_usage / set_model / rewind_files；replay uuid；checkpoint 真还原文件',
    async () => {
      const { fake, layout, proc } = await setup({
        mode: 'default',
        checkpoint: true,
        replayUserMessages: true,
      })
      await writeFile(join(layout.work, 'note.txt'), 'OLD\n', 'utf8')
      const userUuid = proc.sendUser('PROBE_EDIT')
      await proc.waitForResult()
      const replay = proc.frames.find(frame => {
        const record = frameRecord(frame)
        return record !== undefined && record['type'] === 'user' && record['uuid'] === userUuid && record['isReplay'] === true
      })
      expect(replay).toBeDefined()
      await delay(300)

      const mcpId = proc.sendControl('mcp_status')
      const usageId = proc.sendControl('get_context_usage', { detail: 'summary' })
      const modelId = proc.sendControl('set_model', { model: 'group/flash' })
      const dryId = proc.sendControl('rewind_files', { user_message_id: userUuid, dry_run: true })
      const [mcp, usage, model, dry] = await Promise.all([
        proc.waitForControlResponse(mcpId),
        proc.waitForControlResponse(usageId),
        proc.waitForControlResponse(modelId),
        proc.waitForControlResponse(dryId),
      ])
      expect(mcp['subtype']).toBe('success')
      const mcpResponse = isRecord(mcp['response']) ? mcp['response'] : {}
      expect(Array.isArray(mcpResponse['mcpServers'])).toBe(true)
      const usageResponse = isRecord(usage['response']) ? usage['response'] : {}
      expect(Array.isArray(usageResponse['categories'])).toBe(true)
      expect((usageResponse['categories'] as unknown[]).length).toBeGreaterThan(0)
      const modelResponse = isRecord(model['response']) ? model['response'] : {}
      expect(modelResponse['model']).toBe('group/flash')
      const dryResponse = isRecord(dry['response']) ? dry['response'] : {}
      const contextUsageSummary: Record<string, unknown> = { ...usageResponse }
      // gridRows 是 UI 用的可视化网格（约 24KB），探针只保留结构字段。
      delete contextUsageSummary['gridRows']
      expect(dryResponse['canRewind']).toBe(true)
      const changed = Array.isArray(dryResponse['filesChanged']) ? dryResponse['filesChanged'] : []
      expect(changed.some(file => String(file).endsWith('note.txt'))).toBe(true)
      expect(await readFile(join(layout.work, 'note.txt'), 'utf8')).toBe('NEW\n')

      const rewindId = proc.sendControl('rewind_files', { user_message_id: userUuid, dry_run: false })
      const rewind = await proc.waitForControlResponse(rewindId)
      expect(rewind['subtype']).toBe('success')
      const rewindResponse = isRecord(rewind['response']) ? rewind['response'] : {}
      expect(rewindResponse['canRewind']).toBe(true)
      expect(await readFile(join(layout.work, 'note.txt'), 'utf8')).toBe('OLD\n')
      assertNoCanary(proc, fake)
      await writeProbeJson(
        'claude-control',
        {
          replay,
          mcp: mcpResponse,
          contextUsage: contextUsageSummary,
          setModel: modelResponse,
          rewindDryRun: dryResponse,
          rewind: rewindResponse,
        },
        fake.canary,
      )
    },
    90_000,
  )

  it(
    'd. 未开启 checkpoint 时 rewind_files 返回 canRewind:false / 错误',
    async () => {
      const { fake, layout, proc } = await setup({ mode: 'default', replayUserMessages: true })
      await writeFile(join(layout.work, 'note.txt'), 'OLD\n', 'utf8')
      const userUuid = proc.sendUser('PROBE_EDIT')
      await proc.waitForResult()
      await delay(300)
      const dryId = proc.sendControl('rewind_files', { user_message_id: userUuid, dry_run: true })
      const dry = await proc.waitForControlResponse(dryId)
      const dryResponse = isRecord(dry['response']) ? dry['response'] : {}
      expect(dry['subtype']).toBe('success')
      expect(dryResponse['canRewind']).toBe(false)
      expect(String(dryResponse['error'])).toContain('File rewinding is not enabled')
      const rewindId = proc.sendControl('rewind_files', { user_message_id: userUuid, dry_run: false })
      const rewind = await proc.waitForControlResponse(rewindId)
      expect(rewind['subtype']).toBe('error')
      expect(String(rewind['error'])).toContain('File rewinding is not enabled')
      assertNoCanary(proc, fake)
      await writeProbeJson(
        'claude-rewind-disabled',
        { dry, rewind, frames: digestFrames(proc.frames) },
        fake.canary,
      )
    },
    60_000,
  )

  it(
    'e. 运行中写 user 帧（priority now/next/later）的 command_lifecycle 序列',
    async () => {
      const results: Record<string, unknown> = {}
      for (const priority of ['now', 'next', 'later']) {
        const { fake, proc } = await setup({ mode: 'default', replayUserMessages: true })
        const firstUuid = proc.sendUser('PROBE_BASH_LONG')
        await proc.waitForFrame(value => {
          const record = frameRecord(value)
          if (record === undefined || record['type'] !== 'assistant') return false
          const message = record['message']
          return (
            isRecord(message) &&
            Array.isArray(message['content']) &&
            message['content'].some(
              block => isRecord(block) && block['type'] === 'tool_use' && block['name'] === 'Bash',
            )
          )
        })
        await delay(500)
        const secondUuid = proc.sendUser('follow up question', { priority })
        await waitFor(
          () =>
            proc.frames.some(frame => {
              const record = frameRecord(frame)
              return (
                record !== undefined &&
                record['type'] === 'command_lifecycle' &&
                record['command_uuid'] === secondUuid &&
                record['state'] === 'completed'
              )
            }),
          30_000,
          `command_lifecycle completed for ${priority}`,
        )
        const sequence = lifecycle(proc.frames)
        const firstStates = statesOf(sequence, firstUuid)
        const secondStates = statesOf(sequence, secondUuid)
        expect(firstStates).toContain('queued')
        expect(firstStates).toContain('started')
        expect(secondStates).toContain('queued')
        expect(secondStates).toContain('started')
        expect(secondStates).toContain('completed')
        if (priority === 'now') {
          expect(firstStates).toContain('cancelled')
          expect(indexOfState(sequence, secondUuid, 'started')).toBeGreaterThan(
            indexOfState(sequence, firstUuid, 'cancelled'),
          )
        } else if (priority === 'next') {
          expect(firstStates).toContain('completed')
        } else {
          expect(firstStates).toContain('completed')
          expect(indexOfState(sequence, firstUuid, 'completed')).toBeLessThan(
            indexOfState(sequence, secondUuid, 'started'),
          )
        }
        results[priority] = {
          firstUuid,
          secondUuid,
          firstStates,
          secondStates,
          sequence,
        }
        assertNoCanary(proc, fake)
        await writeProbeJson(
          `claude-lifecycle-${priority}`,
          { priority, sequence, frames: digestFrames(proc.frames) },
          fake.canary,
        )
      }
    },
    150_000,
  )

  it(
    'f. --resume --fork-session --resume-session-at 生成新 session 且包含该消息',
    async () => {
      const fake = await createFake()
      const layout = await createLayout()
      const first = await startClaudeIn(fake, layout, { mode: 'default', replayUserMessages: true })
      const firstUuid = first.proc.sendUser('PROBE_THINK first message')
      await first.proc.waitForResult()
      // 再追加一条，用来证明 fork 点之后的消息不会进入子运行。
      first.proc.sendUser('PROBE_THINK pre-fork second message')
      await waitFor(
        () => framesOfType(first.proc.frames, 'result').length >= 2,
        30_000,
        'second result before fork',
      )
      const initFrame = first.proc.frames.find(frame => {
        const record = frameRecord(frame)
        return record !== undefined && record['type'] === 'system' && record['subtype'] === 'init'
      })
      const sessionId = stringField(frameRecord(initFrame)?.['session_id'])
      expect(sessionId).toBeDefined()
      await first.proc.close()
      const secondRunBodyStart = fake.requestBodies.length

      const second = await startClaudeIn(fake, layout, {
        mode: 'default',
        replayUserMessages: true,
        extraArgs: ['--resume', sessionId as string, '--fork-session', '--resume-session-at', firstUuid],
      })
      second.proc.sendUser('second message after resume')
      await second.proc.waitForResult()
      const secondInit = second.proc.frames.find(frame => {
        const record = frameRecord(frame)
        return record !== undefined && record['type'] === 'system' && record['subtype'] === 'init'
      })
      const forkedSessionId = stringField(frameRecord(secondInit)?.['session_id'])
      expect(forkedSessionId).toBeDefined()
      expect(forkedSessionId).not.toBe(sessionId)
      // 只看子运行自己发出的请求：应含 fork 点及之前的原消息，不含 fork 点之后的消息。
      const secondRunBodies = JSON.stringify(fake.requestBodies.slice(secondRunBodyStart))
      expect(secondRunBodies).toContain('first message')
      expect(secondRunBodies).not.toContain('pre-fork second message')
      expect(secondRunBodies).toContain('second message after resume')
      assertNoCanary(first.proc, fake)
      assertNoCanary(second.proc, fake)
      await writeProbeJson(
        'claude-resume-fork',
        {
          sessionId,
          forkedSessionId,
          firstUuid,
          forkInit: digestFrames([secondInit]),
          secondFrames: digestFrames(second.proc.frames),
        },
        fake.canary,
      )
    },
    90_000,
  )

  it(
    'g. initialize 响应的 commands 形状与 system/init.slash_commands',
    async () => {
      const { fake, proc, initRequestId } = await setup({ mode: 'bypassPermissions' })
      const response = await proc.waitForControlResponse(initRequestId)
      expect(response['subtype']).toBe('success')
      // system/init 在首个 turn 开始后才发出。
      proc.sendUser('hello')
      await proc.waitForResult()
      const payload = isRecord(response['response']) ? response['response'] : {}
      const commands = Array.isArray(payload['commands']) ? payload['commands'] : []
      expect(commands.length).toBeGreaterThan(0)
      const first = isRecord(commands[0]) ? commands[0] : {}
      expect(typeof first['name']).toBe('string')
      expect(typeof first['description']).toBe('string')
      expect(typeof first['argumentHint']).toBe('string')
      const initFrame = proc.frames.find(frame => {
        const record = frameRecord(frame)
        return record !== undefined && record['type'] === 'system' && record['subtype'] === 'init'
      })
      const initRecord = frameRecord(initFrame) ?? {}
      const slashCommands = Array.isArray(initRecord['slash_commands']) ? initRecord['slash_commands'] : []
      expect(slashCommands.length).toBeGreaterThan(0)
      expect(slashCommands.every(value => typeof value === 'string')).toBe(true)
      const terminalCommands = Array.isArray(initRecord['terminal_slash_commands'])
        ? initRecord['terminal_slash_commands']
        : []
      expect(terminalCommands.every(value => typeof value === 'string')).toBe(true)
      const tools = Array.isArray(initRecord['tools']) ? initRecord['tools'] : []
      expect(tools).toContain('Bash')
      expect(initRecord['permissionMode']).toBe('bypassPermissions')
      assertNoCanary(proc, fake)
      await writeProbeJson(
        'claude-init',
        {
          commandsCount: commands.length,
          firstCommand: first,
          slashCommands,
          terminalCommands,
          tools,
          permissionMode: initRecord['permissionMode'],
          initFrame: digestFrames([initFrame]),
        },
        fake.canary,
      )
    },
    60_000,
  )

  it(
    'h. Bash 执行期间没有带输出正文的帧；输出只出现在 tool_result',
    async () => {
      const { fake, proc } = await setup({ mode: 'default' })
      proc.sendUser('PROBE_BASH_LONG')
      await proc.waitForResult()
      expect(proc.frames.some(frame => isRecord(frame) && frame['type'] === 'tool_progress')).toBe(false)
      const toolResultFrames = proc.frames.filter(frame => toolResultContent(frame) !== undefined)
      expect(toolResultFrames).toHaveLength(1)
      const content = toolResultContent(toolResultFrames[0])
      expect(content).toBe('line1\nline2\nline3\nline4')
      const framesWithOutput = proc.frames.filter(frame => {
        if (toolResultContent(frame) !== undefined) return false
        return JSON.stringify(frame).includes('line1')
      })
      expect(framesWithOutput).toHaveLength(0)
      assertNoCanary(proc, fake)
      await writeProbeJson(
        'claude-bash-progress',
        {
          toolProgressFrames: framesOfType(proc.frames, 'tool_progress'),
          toolResultContent: content,
          frames: digestFrames(proc.frames),
        },
        fake.canary,
      )
    },
    60_000,
  )
})

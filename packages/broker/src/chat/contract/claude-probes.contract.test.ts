import { readFile, writeFile } from 'node:fs/promises'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  ClaudeProcess,
  ENGINE_CONTRACT_ENABLED,
  claudeBinaryAvailable,
  containsCanary,
  createTempLayout,
  delay,
  extractPlanFilePath,
  extractPlanInstruction,
  framesOfType,
  isRecord,
  removeTempLayout,
  requestTextOf,
  stringField,
  systemTextOf,
  waitFor,
  writeProbeJson,
  type TempLayout,
} from './engine-fixtures.js'
import {
  lastUserBlocks,
  startFakeAnthropicServer,
  textOf,
  toolResultCount,
  type FakeAnthropicServer,
} from './fake-anthropic.js'

/**
 * Claude Code 2.1.330 补充探针（协议 chat.v3 修订稿 r2 V11「现在」缺证据项）：
 * 计划正文来源、Edit 陈旧写窗口、运行中 set_permission_mode、@path 展开、队列取消。
 * 默认由 `STARHIVE_ENGINE_CONTRACT=1` 开启；结论写入 `.tmp/engine-probes/*.json`。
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
      // 清理失败不掩盖探针结论。
    }
  }
})

async function createFake(): Promise<FakeAnthropicServer> {
  return track(await startFakeAnthropicServer(), server => server.close())
}

async function createLayout(prefix = 'sh-probe-claude-'): Promise<TempLayout> {
  return track(await createTempLayout(prefix), layout => removeTempLayout(layout))
}

async function startClaude(
  fake: FakeAnthropicServer,
  layout: TempLayout,
  options: {
    mode?: string
    replayUserMessages?: boolean
    extraArgs?: readonly string[]
    autoAnswer?: Parameters<ClaudeProcess['setAutoAnswer']>[0]
  } = {},
): Promise<ClaudeProcess> {
  const proc = track(
    await ClaudeProcess.start({
      layout,
      baseUrl: fake.baseUrl,
      canary: fake.canary,
      ...(options.mode !== undefined ? { mode: options.mode } : {}),
      ...(options.replayUserMessages !== undefined ? { replayUserMessages: options.replayUserMessages } : {}),
      ...(options.extraArgs !== undefined ? { extraArgs: options.extraArgs } : {}),
      ...(options.autoAnswer !== undefined ? { autoAnswer: options.autoAnswer } : {}),
    }),
    instance => instance.close(),
  )
  const initRequestId = proc.initialize()
  await proc.waitForControlResponse(initRequestId)
  return proc
}

function controlRequests(proc: ClaudeProcess, toolName?: string): JsonRecord[] {
  return framesOfType(proc.frames, 'control_request').filter(frame => {
    if (!isRecord(frame['request']) || frame['request']['subtype'] !== 'can_use_tool') return false
    return toolName === undefined || frame['request']['tool_name'] === toolName
  })
}

interface ToolResultObservation {
  toolUseId: string | undefined
  isError: boolean
  text: string
  toolUseResult: unknown
  toolResultMeta: unknown
}

function toolResults(proc: ClaudeProcess): ToolResultObservation[] {
  const observations: ToolResultObservation[] = []
  for (const frame of proc.frames) {
    if (!isRecord(frame) || frame['type'] !== 'user') continue
    const message = frame['message']
    if (!isRecord(message) || !Array.isArray(message['content'])) continue
    for (const block of message['content']) {
      if (!isRecord(block) || block['type'] !== 'tool_result') continue
      const raw = block['content']
      observations.push({
        toolUseId: stringField(block['tool_use_id']),
        isError: block['is_error'] === true,
        text: typeof raw === 'string' ? raw : JSON.stringify(raw),
        toolUseResult: frame['tool_use_result'],
        toolResultMeta: frame['tool_result_meta'],
      })
    }
  }
  return observations
}

function allowResponse(request: JsonRecord, options: { updatedInput?: JsonRecord } = {}): JsonRecord {
  const toolUseId = stringField(request['tool_use_id'])
  return {
    behavior: 'allow',
    ...(options.updatedInput !== undefined ? { updatedInput: options.updatedInput } : {}),
    ...(toolUseId !== undefined ? { toolUseID: toolUseId } : {}),
  }
}

function initCapabilities(proc: ClaudeProcess): string[] {
  const init = proc.frames.find(
    frame => isRecord(frame) && frame['type'] === 'system' && frame['subtype'] === 'init',
  )
  if (!isRecord(init) || !Array.isArray(init['capabilities'])) return []
  return init['capabilities'].flatMap(value => (typeof value === 'string' ? [value] : []))
}

interface StatusMode {
  permissionMode: string | undefined
}

function statusModes(proc: ClaudeProcess): StatusMode[] {
  return framesOfType(proc.frames, 'system').flatMap(frame => {
    if (frame['subtype'] !== 'status') return []
    return [{ permissionMode: stringField(frame['permissionMode']) }]
  })
}

function assertNoCanary(proc: ClaudeProcess, fake: FakeAnthropicServer): void {
  expect(containsCanary(proc.frames, fake.canary)).toBe(false)
  expect(containsCanary(proc.stderrText, fake.canary)).toBe(false)
}

suite('Claude Code 2.1.330 补充探针', () => {
  it(
    'p1. plan 模式计划正文来源：路径、Write 放行、ExitPlanMode 输入与 updatedInput 差异',
    async () => {
      interface RunResult {
        approveWithUpdatedInput: boolean
        planPath: string | undefined
        planPathUnderConfig: boolean
        planFileExistsAfter: boolean
        planFileBytes: string | undefined
        planInstruction: string | undefined
        planInstructionInSystemField: boolean
        writeControl: JsonRecord | null
        exitControl: JsonRecord | null
        exitControlInput: unknown
        writeResult: ToolResultObservation | undefined
        exitResult: ToolResultObservation | undefined
        finalPath: string | undefined
        frames: unknown[]
      }

      let canary = ''

      async function run(approveWithUpdatedInput: boolean): Promise<RunResult> {
        const fake = await createFake()
        canary = fake.canary
        const layout = await createLayout()
        const planBody = '# 探针计划\n\n1. 写计划文件\n2. 退出计划模式\n'
        let planPath: string | undefined
        fake.setScenario(body => {
          if (planPath === undefined) planPath = extractPlanFilePath([body])
          const results = toolResultCount(body)
          if (results === 0) {
            return {
              kind: 'tool_use',
              name: 'Write',
              input: { file_path: planPath ?? join(layout.work, 'plan.md'), content: planBody },
            }
          }
          if (results === 1) {
            return { kind: 'tool_use', name: 'ExitPlanMode', input: { plan: planBody } }
          }
          return { kind: 'text', text: 'plan flow done' }
        })
        const proc = await startClaude(fake, layout, {
          mode: 'plan',
          autoAnswer: (request): JsonRecord => {
            if (request['tool_name'] === 'ExitPlanMode') {
              if (approveWithUpdatedInput) {
                const updatedPlan = '# 探针计划（经 updatedInput 修改）\n'
                return { ...allowResponse(request), updatedInput: { plan: updatedPlan } }
              }
              return allowResponse(request)
            }
            const input = isRecord(request['input']) ? request['input'] : {}
            return { ...allowResponse(request), updatedInput: input }
          },
        })
        proc.sendUser('PROBE_PLAN_SOURCE 请先写计划文件再退出计划模式')
        await proc.waitForResult(45_000)
        const systemText = fake.requestBodies
          .map(body => (isRecord(body) ? systemTextOf(body) : ''))
          .join('\n')
        const planInstruction = extractPlanInstruction(fake.requestBodies)
        const planFileBytes = planPath !== undefined && existsSync(planPath) ? await readFile(planPath, 'utf8') : undefined
        const results = toolResults(proc)
        const writeControl = controlRequests(proc, 'Write')[0]
        const exitControl = controlRequests(proc, 'ExitPlanMode')[0]
        const exitInput = isRecord(exitControl?.['request']) ? exitControl['request']['input'] : undefined
        const toolUseResult = results.find(result => isRecord(result.toolUseResult))
        const finalPath =
          toolUseResult !== undefined && isRecord(toolUseResult.toolUseResult)
            ? stringField(toolUseResult.toolUseResult['filePath'])
            : undefined
        const observation: RunResult = {
          approveWithUpdatedInput,
          planPath,
          planPathUnderConfig: planPath !== undefined ? planPath.startsWith(`${layout.config}/`) : false,
          planFileExistsAfter: planPath !== undefined && existsSync(planPath),
          planFileBytes,
          planInstruction,
          planInstructionInSystemField: /Plan File Info|create your plan at/.test(systemText),
          writeControl: writeControl ?? null,
          exitControl: exitControl ?? null,
          exitControlInput: exitInput,
          writeResult: results[0],
          exitResult: results[1],
          finalPath,
          frames: proc.frames,
        }
        assertNoCanary(proc, fake)
        return observation
      }

      const withoutUpdatedInput = await run(false)
      const withUpdatedInput = await run(true)
      const verified =
        withoutUpdatedInput.planPath !== undefined &&
        withoutUpdatedInput.planPathUnderConfig &&
        withoutUpdatedInput.planInstruction !== undefined
      await writeProbeJson(
        'claude-plan-source',
        {
          conclusion: verified ? '已验证' : '未能验证',
          reason: verified
            ? '计划文件路径由 plan 模式注入的消息给出，位于 CLAUDE_CONFIG_DIR/plans/ 下'
            : '未在模型请求里找到 plan 文件路径说明',
          withoutUpdatedInput: { ...withoutUpdatedInput, frames: undefined },
          withUpdatedInput: { ...withUpdatedInput, frames: undefined },
          framesByRun: {
            withoutUpdatedInput: withoutUpdatedInput.frames,
            withUpdatedInput: withUpdatedInput.frames,
          },
        },
        canary,
      )
      if (!verified) return
      expect(withoutUpdatedInput.planPath).toBeDefined()
      expect(withoutUpdatedInput.planPathUnderConfig).toBe(true)
      expect(withoutUpdatedInput.planInstruction).toContain('## Plan File Info:')
      expect(withoutUpdatedInput.planInstructionInSystemField).toBe(false)
      // plan 模式下写计划文件被配置规则直接放行，不经过 can_use_tool。
      expect(withoutUpdatedInput.writeControl).toBeNull()
      expect(withoutUpdatedInput.exitControl).not.toBeNull()
    },
    150_000,
  )

  it(
    'p2. Edit/Write 审批等待期间的陈旧写与 updatedInput 生效情况',
    async () => {
      interface CaseResult {
        case: string
        finalBytes: string | undefined
        toolResult: ToolResultObservation | undefined
        frames: unknown[]
      }
      const cases: CaseResult[] = []
      let canaryForProbe = ''

      async function runCase(
        name: string,
        drive: {
          tool: 'Edit' | 'Write'
          initialBytes?: string
          onApproval: (targetPath: string) => void
          updatedInput?: JsonRecord
        },
      ): Promise<CaseResult> {
        const fake = await createFake()
        canaryForProbe = fake.canary
        const layout = await createLayout()
        const target = name.startsWith('write') ? join(layout.work, 'write.txt') : join(layout.work, 'note.txt')
        if (drive.initialBytes !== undefined) await writeFile(target, drive.initialBytes, 'utf8')
        fake.setScenario(body => {
          const results = toolResultCount(body)
          if (results === 0) {
            return drive.tool === 'Edit'
              ? { kind: 'tool_use', name: 'Edit', input: { file_path: target, old_string: 'OLD', new_string: 'NEW', replace_all: false } }
              : { kind: 'tool_use', name: 'Write', input: { file_path: target, content: 'model-original' } }
          }
          return { kind: 'text', text: 'case done' }
        })
        const proc = await startClaude(fake, layout, {
          mode: 'default',
          autoAnswer: (request): JsonRecord => {
            const input = isRecord(request['input']) ? request['input'] : {}
            drive.onApproval(target)
            if (drive.updatedInput !== undefined) {
              return { ...allowResponse(request), updatedInput: { ...input, ...drive.updatedInput } }
            }
            return { ...allowResponse(request), updatedInput: input }
          },
        })
        proc.sendUser('PROBE_EDIT_WINDOW')
        await proc.waitForResult(45_000)
        const finalBytes = existsSync(target) ? await readFile(target, 'utf8') : undefined
        const result: CaseResult = { case: name, finalBytes, toolResult: toolResults(proc)[0], frames: proc.frames }
        assertNoCanary(proc, fake)
        return result
      }

      cases.push(
        await runCase('edit-stale-old-string', {
          tool: 'Edit',
          initialBytes: 'OLD\n',
          onApproval: target => {
            writeFileSync(target, 'CHANGED-EXTERNALLY\n')
          },
        }),
      )
      cases.push(
        await runCase('edit-updated-new-string', {
          tool: 'Edit',
          initialBytes: 'OLD\n',
          onApproval: () => undefined,
          updatedInput: { new_string: 'REPLACED' },
        }),
      )
      cases.push(
        await runCase('write-updated-content', {
          tool: 'Write',
          onApproval: () => undefined,
          updatedInput: { content: 'model-updated' },
        }),
      )
      cases.push(
        await runCase('write-external-create', {
          tool: 'Write',
          onApproval: target => {
            writeFileSync(target, 'external-created')
          },
        }),
      )

      await writeProbeJson(
        'claude-edit-stale-window',
        {
          conclusion: '已验证',
          reason: '四种窗口都已驱动：陈旧 Edit、updatedInput 改 new_string、updatedInput 改 Write content、Write 目标被外部创建',
          cases: cases.map(entry => ({ ...entry, frames: undefined })),
          framesByCase: Object.fromEntries(cases.map(entry => [entry.case, entry.frames])),
        },
        canaryForProbe,
      )
      expect(cases).toHaveLength(4)
      expect(cases.every(entry => entry.finalBytes !== undefined)).toBe(true)
      expect(cases.every(entry => entry.toolResult !== undefined)).toBe(true)
    },
    240_000,
  )

  it(
    'p3. 轮次进行中 set_permission_mode：等待审批时与流式输出时',
    async () => {
      // 场景一：模型发 Edit tool_use 等待审批时切到 acceptEdits，后续 Edit 应自动放行。
      const approvalFake = await createFake()
      const approvalLayout = await createLayout()
      const notePath = join(approvalLayout.work, 'note.txt')
      await writeFile(notePath, 'OLD\n', 'utf8')
      approvalFake.setScenario(body => {
        const results = toolResultCount(body)
        if (results === 0) {
          return { kind: 'tool_use', name: 'Edit', input: { file_path: notePath, old_string: 'OLD', new_string: 'NEW' } }
        }
        if (results === 1) {
          return { kind: 'tool_use', name: 'Edit', input: { file_path: notePath, old_string: 'NEW', new_string: 'DONE' } }
        }
        return { kind: 'text', text: 'approval mode done' }
      })
      const approvalProc = await startClaude(approvalFake, approvalLayout, { mode: 'default', autoAnswer: null })
      approvalProc.sendUser('PROBE_SETMODE_APPROVAL')
      const firstRequest = await approvalProc.waitForFrame(
        frame => isRecord(frame) && frame['type'] === 'control_request' && isRecord(frame['request']) && frame['request']['subtype'] === 'can_use_tool',
        20_000,
        'first Edit approval request',
      )
      const firstRequestRecord = isRecord(firstRequest) ? firstRequest : {}
      const firstRequestId = stringField(firstRequestRecord['request_id'])
      const modeRequestId = approvalProc.sendControl('set_permission_mode', { mode: 'acceptEdits' })
      const modeResponse = await approvalProc.waitForControlResponse(modeRequestId, 20_000)
      approvalProc.setAutoAnswer((request): JsonRecord => {
        const input = isRecord(request['input']) ? request['input'] : {}
        return { ...allowResponse(request), updatedInput: input }
      })
      approvalProc.answerControl(
        firstRequestId as string,
        allowResponse(isRecord(firstRequestRecord['request']) ? firstRequestRecord['request'] : {}),
      )
      await approvalProc.waitForResult(45_000)
      const approvalControlCount = controlRequests(approvalProc).length
      const approvalFinalBytes = await readFile(notePath, 'utf8')

      // 场景二：模型流式输出期间切到 acceptEdits，随后的 Edit 应自动放行。
      const streamFake = await createFake()
      const streamLayout = await createLayout()
      const streamNote = join(streamLayout.work, 'note.txt')
      await writeFile(streamNote, 'OLD\n', 'utf8')
      streamFake.setScenario(body => {
        const lastUser = textOf(lastUserBlocks(body))
        if (lastUser.includes('PROBE_STREAM_SLOW') && toolResultCount(body) === 0) {
          return { kind: 'stream_text', chunks: ['slow-1 ', 'slow-2 ', 'slow-3 ', 'slow-4 ', 'slow-5 ', 'slow-6'], delayMs: 150 }
        }
        if (toolResultCount(body) === 0) {
          return { kind: 'tool_use', name: 'Edit', input: { file_path: streamNote, old_string: 'OLD', new_string: 'NEW' } }
        }
        return { kind: 'text', text: 'stream mode done' }
      })
      const streamProc = await startClaude(streamFake, streamLayout, {
        mode: 'default',
        autoAnswer: (request): JsonRecord => {
          const input = isRecord(request['input']) ? request['input'] : {}
          return { ...allowResponse(request), updatedInput: input }
        },
      })
      streamProc.sendUser('PROBE_STREAM_SLOW')
      await streamProc.waitForFrame(
        frame => {
          if (!isRecord(frame) || frame['type'] !== 'stream_event') return false
          const event = frame['event']
          if (!isRecord(event) || event['type'] !== 'content_block_delta') return false
          return isRecord(event['delta']) && event['delta']['type'] === 'text_delta'
        },
        20_000,
        'first streamed text delta',
      )
      const streamModeRequestId = streamProc.sendControl('set_permission_mode', { mode: 'acceptEdits' })
      const streamModeResponse = await streamProc.waitForControlResponse(streamModeRequestId, 20_000)
      await streamProc.waitForResult(45_000)
      streamProc.sendUser('PROBE_EDIT_AFTER_STREAM')
      await waitFor(
        () => framesOfType(streamProc.frames, 'result').length >= 2,
        45_000,
        'second stream turn result',
      )
      const streamControlCount = controlRequests(streamProc).length
      const streamFinalBytes = await readFile(streamNote, 'utf8')

      const verified = approvalControlCount === 1 && streamControlCount === 0
      await writeProbeJson(
        'claude-set-permission-mode',
        {
          conclusion: verified ? '已验证' : '否定',
          reason:
            approvalControlCount === 1
              ? '审批等待期间切 acceptEdits 后，后续 Edit 不再发 can_use_tool'
              : '审批等待期间切模式后，后续 Edit 仍发 can_use_tool',
          capabilityInterruptCancelQueued: initCapabilities(approvalProc).includes('interrupt_cancel_queued_v1'),
          approval: {
            modeResponse,
            controlCount: approvalControlCount,
            finalBytes: approvalFinalBytes,
            statusModes: statusModes(approvalProc),
            frames: approvalProc.frames,
          },
          streaming: {
            modeResponse: streamModeResponse,
            controlCount: streamControlCount,
            finalBytes: streamFinalBytes,
            statusModes: statusModes(streamProc),
            frames: streamProc.frames,
          },
        },
        streamFake.canary,
      )
      assertNoCanary(approvalProc, approvalFake)
      assertNoCanary(streamProc, streamFake)
      expect(modeResponse['subtype']).toBe('success')
      expect(streamModeResponse['subtype']).toBe('success')
    },
    180_000,
  )

  it(
    'p4. stream-json user 帧里的 @path 与 @path#L2-3 是否把文件内容带给模型',
    async () => {
      async function run(text: string): Promise<{ text: string; bodies: unknown[]; requestText: string; frames: unknown[]; canary: string }> {
        const fake = await createFake()
        const layout = await createLayout()
        const target = join(layout.work, 'some', 'file.ts')
        const { mkdir } = await import('node:fs/promises')
        await mkdir(join(layout.work, 'some'), { recursive: true })
        await writeFile(target, 'line1 MARKER_L1\nline2 MARKER_L2\nline3 MARKER_L3\nline4 MARKER_L4\n', 'utf8')
        const proc = await startClaude(fake, layout, { mode: 'default' })
        proc.sendUser(text)
        await proc.waitForResult(45_000)
        const requestText = requestTextOf(fake.requestBodies)
        assertNoCanary(proc, fake)
        return { text, bodies: fake.requestBodies, requestText, frames: proc.frames, canary: fake.canary }
      }

      const plain = await run('请查看 @some/file.ts 这个文件')
      const ranged = await run('请查看 @some/file.ts#L2-3 这几行')
      const contains = (result: { requestText: string }, marker: string): boolean => result.requestText.includes(marker)
      const plainExpanded = contains(plain, 'MARKER_L1') && contains(plain, 'MARKER_L4')
      const rangeHasL1 = contains(ranged, 'MARKER_L1')
      const rangeHasL2 = contains(ranged, 'MARKER_L2')
      const rangeHasL3 = contains(ranged, 'MARKER_L3')
      const rangeHasL4 = contains(ranged, 'MARKER_L4')
      const conclusion = plainExpanded ? '已验证' : '否定'
      await writeProbeJson(
        'claude-at-path',
        {
          conclusion,
          reason: plainExpanded
            ? '@path 会把文件正文注入请求体；#L2-3 的裁剪行为见字段'
            : '@path 未在请求体里展开出文件正文',
          plain: {
            markers: { L1: contains(plain, 'MARKER_L1'), L2: contains(plain, 'MARKER_L2'), L4: contains(plain, 'MARKER_L4') },
            snippet: snippetAround(plain.requestText, 'MARKER_L1'),
            frames: plain.frames,
          },
          ranged: {
            markers: { L1: rangeHasL1, L2: rangeHasL2, L3: rangeHasL3, L4: rangeHasL4 },
            snippet: snippetAround(ranged.requestText, 'MARKER_L2'),
            frames: ranged.frames,
          },
        },
        plain.canary,
      )
      expect(plainExpanded).toBe(true)
    },
    150_000,
  )

  it(
    'p5. 队列取消：interrupt {cancel_queued:true} 与 cancel_async_message {message_uuid}',
    async () => {
      interface RunResult {
        capability: boolean
        queuedUuid: string | undefined
        lifecycle: Array<{ uuid: string; state: string }>
        response: JsonRecord | undefined
        queuedStarted: boolean
        queuedCancelled: boolean
        frames: unknown[]
      }

      async function lifecycleOf(frames: readonly unknown[]): Promise<Array<{ uuid: string; state: string }>> {
        return framesOfType(frames, 'command_lifecycle').flatMap(frame => {
          const uuid = stringField(frame['command_uuid'])
          const state = stringField(frame['state'])
          return uuid !== undefined && state !== undefined ? [{ uuid, state }] : []
        })
      }

      let canary = ''

      async function run(kind: 'interrupt' | 'cancel_async_message'): Promise<RunResult> {
        const fake = await createFake()
        canary = fake.canary
        const layout = await createLayout()
        const proc = await startClaude(fake, layout, { mode: 'default', replayUserMessages: true })
        proc.sendUser('PROBE_BASH_LONG')
        await waitFor(
          () =>
            proc.frames.some(frame => {
              if (!isRecord(frame) || frame['type'] !== 'assistant') return false
              const message = frame['message']
              if (!isRecord(message) || !Array.isArray(message['content'])) return false
              return message['content'].some(
                block => isRecord(block) && block['type'] === 'tool_use' && block['name'] === 'Bash',
              )
            }),
          20_000,
          'running Bash tool_use',
        )
        await delay(300)
        const queuedUuid = proc.sendUser('排队后应被取消的消息', { priority: 'later' })
        await waitFor(
          () =>
            proc.frames.some(
              frame =>
                isRecord(frame) &&
                frame['type'] === 'command_lifecycle' &&
                frame['command_uuid'] === queuedUuid &&
                frame['state'] === 'queued',
            ),
          20_000,
          'queued lifecycle',
        )
        const requestId =
          kind === 'interrupt'
            ? proc.sendControl('interrupt', { cancel_queued: true })
            : proc.sendControl('cancel_async_message', { message_uuid: queuedUuid })
        const response = await proc.waitForControlResponse(requestId, 20_000)
        let sequence = await lifecycleOf(proc.frames)
        try {
          await waitFor(
            () =>
              sequence.some(
                entry => entry.uuid === queuedUuid && (entry.state === 'cancelled' || entry.state === 'completed'),
              ),
            20_000,
            'queued terminal lifecycle',
          )
        } catch {
          // 记录当时的序列。
        }
        await delay(300)
        sequence = await lifecycleOf(proc.frames)
        const states = sequence.filter(entry => entry.uuid === queuedUuid).map(entry => entry.state)
        const result: RunResult = {
          capability: initCapabilities(proc).includes('interrupt_cancel_queued_v1'),
          queuedUuid,
          lifecycle: sequence,
          response,
          queuedStarted: states.includes('started'),
          queuedCancelled: states.includes('cancelled'),
          frames: proc.frames,
        }
        assertNoCanary(proc, fake)
        return result
      }

      const interrupt = await run('interrupt')
      const cancelAsync = await run('cancel_async_message')
      const verified = interrupt.queuedCancelled && !interrupt.queuedStarted && cancelAsync.queuedCancelled
      await writeProbeJson(
        'claude-queue-cancel',
        {
          conclusion: verified ? '已验证' : '否定',
          reason: verified
            ? 'interrupt {cancel_queued:true} 与 cancel_async_message 都能取消排队中的 user 帧'
            : '未能通过两种控制请求取消排队 user 帧，见生命周期序列',
          interrupt: { ...interrupt, frames: undefined },
          cancelAsync: { ...cancelAsync, frames: undefined },
          interruptFrames: interrupt.frames,
          cancelAsyncFrames: cancelAsync.frames,
        },
        // 帧里不含请求头 canary；仍用真实 canary 走统一脱敏。
        canary,
      )
      expect(interrupt.capability).toBe(true)
      expect(interrupt.queuedCancelled).toBe(true)
      expect(cancelAsync.queuedCancelled).toBe(true)
    },
    240_000,
  )
})

function snippetAround(text: string, marker: string, radius = 300): string | undefined {
  const index = text.indexOf(marker)
  if (index < 0) return undefined
  return text.slice(Math.max(0, index - radius), index + radius)
}

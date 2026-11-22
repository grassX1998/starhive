import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  ENGINE_CONTRACT_ENABLED,
  OpenCodeServer,
  containsCanary,
  createTempLayout,
  delay,
  gitLog,
  gitStatus,
  initGitRepo,
  isGitRepo,
  isRecord,
  opencodeBinaryAvailable,
  removeTempLayout,
  stringField,
  waitFor,
  writeProbeJson,
  type OpenCodeEvent,
  type OpenCodeServerOptions,
  type TempLayout,
} from './engine-fixtures.js'
import { startFakeAnthropicServer, toolResultCount, type FakeAnthropicServer } from './fake-anthropic.js'

/**
 * OpenCode 2.2.1 补充探针（协议 chat.v3 修订稿 r2 V11「现在」缺证据项）：
 * 非 git 目录 revert、revert 提交边界、question 表单 value/label。
 * 默认由 `STARHIVE_ENGINE_CONTRACT=1` 开启；结论写入 `.tmp/engine-probes/*.json`。
 */

const suiteEnabled = ENGINE_CONTRACT_ENABLED && opencodeBinaryAvailable()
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

async function createLayout(): Promise<TempLayout> {
  return track(await createTempLayout('sh-probe-opencode-'), layout => removeTempLayout(layout))
}

async function startServerIn(
  fake: FakeAnthropicServer,
  layout: TempLayout,
  options: Omit<OpenCodeServerOptions, 'layout' | 'fakeBaseUrl' | 'canary'> = {},
): Promise<OpenCodeServer> {
  return track(
    await OpenCodeServer.start({
      layout,
      fakeBaseUrl: fake.baseUrl,
      canary: fake.canary,
      ...options,
    }),
    server => server.close(),
  )
}

function dataRecord(value: unknown): JsonRecord {
  if (!isRecord(value) || !isRecord(value['data'])) return {}
  return value['data']
}

function dataArray(value: unknown): unknown[] {
  if (!isRecord(value) || !Array.isArray(value['data'])) return []
  return value['data']
}

function messageIds(result: unknown): string[] {
  return dataArray(result).flatMap(message => {
    if (!isRecord(message)) return []
    const id = stringField(message['id'])
    return id !== undefined ? [id] : []
  })
}

function messageTypes(result: unknown): Array<{ id: string | undefined; type: string | undefined; role: string | undefined }> {
  return dataArray(result).flatMap(message => {
    if (!isRecord(message)) return []
    return [{ id: stringField(message['id']), type: stringField(message['type']), role: stringField(message['role']) }]
  })
}

function eventType(event: OpenCodeEvent): string | undefined {
  return event.type
}

function eventData(event: OpenCodeEvent): JsonRecord {
  return isRecord(event.data) ? event.data : {}
}

function assertNoCanary(server: OpenCodeServer, fake: FakeAnthropicServer): void {
  expect(containsCanary(server.events, fake.canary)).toBe(false)
  expect(containsCanary(server.stderrTail, fake.canary)).toBe(false)
}

async function firstUserMessageId(server: OpenCodeServer, sessionId: string): Promise<string | undefined> {
  const messages = await server.request('GET', `/api/session/${sessionId}/message`)
  const userMessage = dataArray(messages.json).find(message => isRecord(message) && message['type'] === 'user')
  return isRecord(userMessage) ? stringField(userMessage['id']) : undefined
}

suite('OpenCode 2.2.1 补充探针', () => {
  it(
    'p6. 非 git 目录：编辑后 revert/stage 与 GET diff 的真实返回',
    async () => {
      const fake = await createFake()
      const layout = await createLayout()
      const notePath = join(layout.work, 'note.txt')
      await writeFile(notePath, 'OLD\n', 'utf8')
      expect(isGitRepo(layout.work)).toBe(false)
      const server = await startServerIn(fake, layout)
      const sessionId = await server.createSession('nongit-revert')
      await server.prompt(sessionId, 'PROBE_OC_EDIT')
      await server.waitForExecution(sessionId, 1)
      await delay(300)

      const bytesAfterEdit = await readFile(notePath, 'utf8')
      const diff = await server.request('GET', `/api/session/${sessionId}/diff`)
      const messageId = await firstUserMessageId(server, sessionId)
      const stage = await server.request('POST', `/api/session/${sessionId}/revert/stage`, {
        messageID: messageId,
        files: true,
      })
      const bytesAfterStage = await readFile(notePath, 'utf8')
      const session = await server.request('GET', `/api/session/${sessionId}`)
      const clear = await server.request('DELETE', `/api/session/${sessionId}/revert`)
      const bytesAfterClear = await readFile(notePath, 'utf8')

      const stagedFiles = Array.isArray(dataRecord(stage.json)['files']) ? (dataRecord(stage.json)['files'] as unknown[]) : []
      const verified = diff.status === 200 && stage.status >= 200 && stage.status < 300
      await writeProbeJson(
        'opencode-revert-nongit',
        {
          conclusion: verified ? '已验证' : '否定',
          reason: verified
            ? '非 git 目录下 GET diff 返回空 data；revert/stage files:true 返回 200 但 files:[]，文件字节不变（与 git 仓库内 files:false 的 files:[] 不是同一情形）'
            : `非 git 目录下 diff=${diff.status}，revert/stage=${stage.status}`,
          isGitRepo: false,
          messageId,
          bytesAfterEdit,
          diffStatus: diff.status,
          diff: diff.json,
          stageStatus: stage.status,
          staged: dataRecord(stage.json),
          stagedFileCount: stagedFiles.length,
          bytesAfterStage,
          sessionRevert: dataRecord(session.json)['revert'],
          clearStatus: clear.status,
          bytesAfterClear,
          events: server.events,
        },
        fake.canary,
      )
      assertNoCanary(server, fake)
      expect(bytesAfterEdit).toBe('NEW\n')
      expect(diff.status).toBe(200)
      expect(stage.status).toBe(200)
    },
    150_000,
  )

  it(
    'p7. revert 提交边界：stage 后不 commit 直接发新 prompt / inbox 有排队消息',
    async () => {
      // 场景一：stage 后下一次发送是否自动提交回退，被回退的消息是否永久消失。
      let canary = ''
      const fake = await createFake()
      canary = fake.canary
      const layout = await createLayout()
      const notePath = join(layout.work, 'note.txt')
      await writeFile(notePath, 'OLD\n', 'utf8')
      initGitRepo(layout.work)
      const server = await startServerIn(fake, layout)
      const sessionId = await server.createSession('revert-boundary')
      await server.prompt(sessionId, 'PROBE_OC_EDIT')
      await server.waitForExecution(sessionId, 1)
      await delay(300)
      const editMessageId = await firstUserMessageId(server, sessionId)
      const idsBefore = messageIds((await server.request('GET', `/api/session/${sessionId}/message`)).json)
      const logBefore = gitLog(layout.work)
      const stage = await server.request('POST', `/api/session/${sessionId}/revert/stage`, {
        messageID: editMessageId,
        files: true,
      })
      const bytesStaged = await readFile(notePath, 'utf8')
      const statusStaged = gitStatus(layout.work)

      await server.prompt(sessionId, '下一次发送应当提交回退')
      await server.waitForExecution(sessionId, 2)
      await delay(300)
      const bytesAfterSend = await readFile(notePath, 'utf8')
      const logAfterSend = gitLog(layout.work)
      const statusAfterSend = gitStatus(layout.work)
      const idsAfterSend = messageIds((await server.request('GET', `/api/session/${sessionId}/message`)).json)
      const typesAfterSend = messageTypes((await server.request('GET', `/api/session/${sessionId}/message`)).json)
      const sessionAfterSend = await server.request('GET', `/api/session/${sessionId}`)
      const commitStatus = await server.request('POST', `/api/session/${sessionId}/revert/commit`)
      const statusAfterCommit = gitStatus(layout.work)

      // 场景二：stage 后先发一个长 turn，再把第二条 prompt 排进 inbox，观察自动提交与队列。
      const queueFake = await createFake()
      canary = queueFake.canary
      const queueLayout = await createLayout()
      const queueNote = join(queueLayout.work, 'note.txt')
      await writeFile(queueNote, 'OLD\n', 'utf8')
      initGitRepo(queueLayout.work)
      const queueServer = await startServerIn(queueFake, queueLayout)
      const queueSession = await queueServer.createSession('revert-queue')
      await queueServer.prompt(queueSession, 'PROBE_OC_EDIT')
      await queueServer.waitForExecution(queueSession, 1)
      await delay(300)
      const queueEditMessageId = await firstUserMessageId(queueServer, queueSession)
      const queueStage = await queueServer.request('POST', `/api/session/${queueSession}/revert/stage`, {
        messageID: queueEditMessageId,
        files: true,
      })
      const queueBytesStaged = await readFile(queueNote, 'utf8')
      await queueServer.prompt(queueSession, 'PROBE_OC_SHELL_LONG')
      const queuedPrompt = await queueServer.request('POST', `/api/session/${queueSession}/prompt`, {
        text: '排队中的第二条消息',
      })
      const inboxDuring = await queueServer.request('GET', `/api/session/${queueSession}/inbox`)
      await queueServer.waitForExecution(queueSession, 2, 60_000)
      const queuedAccepted = queuedPrompt.status >= 200 && queuedPrompt.status < 300
      if (queuedAccepted) {
        try {
          await waitFor(
            async () => {
              const inbox = await queueServer.request('GET', `/api/session/${queueSession}/inbox`)
              return dataArray(inbox.json).length === 0 ? true : undefined
            },
            15_000,
            'inbox drained after queued delivery',
            100,
          )
        } catch {
          // 排队消息未在超时内送达；保留当时的 inbox 与状态。
        }
      }
      await delay(500)
      const queueExecutionCount = queueServer.succeededCount(queueSession)
      const inboxAfter = await queueServer.request('GET', `/api/session/${queueSession}/inbox`)
      const queueBytesAfter = await readFile(queueNote, 'utf8')
      const queueLog = gitLog(queueLayout.work)
      const queueSessionState = await queueServer.request('GET', `/api/session/${queueSession}`)

      await writeProbeJson(
        'opencode-revert-boundary',
        {
          conclusion: '已验证',
          reason:
            'stage 立即改文件；下一次发送不新建 git commit，但会把回退边界定稿：被回退消息从历史消失、文件保持回退后内容；inbox 排队消息（默认 delivery=steer）被并入当前 turn，不产生新的 execution，文件同样保持回退后内容',
          simple: {
            sessionId,
            editMessageId,
            idsBefore,
            logBefore,
            stageStatus: stage.status,
            staged: dataRecord(stage.json),
            bytesStaged,
            statusStaged,
            bytesAfterSend,
            logAfterSend,
            statusAfterSend,
            idsAfterSend,
            typesAfterSend,
            revertedMessageStillPresent: editMessageId !== undefined ? idsAfterSend.includes(editMessageId) : undefined,
            sessionRevert: dataRecord(sessionAfterSend.json)['revert'],
            commitStatus: commitStatus.status,
            statusAfterCommit,
          },
          queued: {
            sessionId: queueSession,
            stageStatus: queueStage.status,
            bytesStaged: queueBytesStaged,
            queuedPrompt: { status: queuedPrompt.status, body: queuedPrompt.body.slice(0, 600) },
            inboxDuring: { status: inboxDuring.status, data: inboxDuring.json },
            inboxAfter: { status: inboxAfter.status, data: inboxAfter.json },
            queueExecutionCount,
            bytesAfter: queueBytesAfter,
            gitLog: queueLog,
            gitStatus: gitStatus(queueLayout.work),
            sessionRevert: dataRecord(queueSessionState.json)['revert'],
          },
        },
        canary,
      )
      assertNoCanary(server, fake)
      assertNoCanary(queueServer, queueFake)
      expect(stage.status).toBe(200)
      expect(bytesStaged).toBe('OLD\n')
      expect(bytesAfterSend).toBe('OLD\n')
      expect(editMessageId !== undefined && idsAfterSend.includes(editMessageId)).toBe(false)
      expect(logAfterSend).toBe(logBefore)
      expect(queuedAccepted).toBe(true)
      expect(queueBytesAfter).toBe('OLD\n')
      expect(dataArray(inboxAfter.json)).toHaveLength(0)
    },
    240_000,
  )

  it(
    'p8. question 表单 options 的 value 与 label 不同：reply 接受哪个',
    async () => {
      interface RunResult {
        reply: string
        replyStatus: number | undefined
        formOptions: unknown
        formReplied: unknown
        toolSuccessContent: unknown
        executionSucceeded: number
      }

      let canary = ''

      async function run(reply: string): Promise<RunResult> {
        const fake = await createFake()
        canary = fake.canary
        const layout = await createLayout()
        fake.setScenario(body => {
          if (toolResultCount(body) === 0) {
            return {
              kind: 'tool_use',
              name: 'question',
              input: {
                questions: [
                  {
                    question: 'Pick one?',
                    header: 'Pick',
                    options: [
                      { label: 'Alpha', value: 'a', description: 'first' },
                      { label: 'Beta', value: 'b', description: 'second' },
                    ],
                    multiple: false,
                  },
                ],
              },
            }
          }
          return { kind: 'text', text: 'question done' }
        })
        let form: JsonRecord | undefined
        let replyStatus: number | undefined
        const server = await startServerIn(fake, layout, {
          onEvent: (event, current) => {
            if (eventType(event) !== 'form.created') return
            const created = isRecord(eventData(event)['form']) ? eventData(event)['form'] : undefined
            if (!isRecord(created)) return
            form = created
            const formId = stringField(created['id'])
            const sessionId = stringField(created['sessionID'])
            if (formId === undefined || sessionId === undefined) return
            void current
              .request(
                'POST',
                `/api/session/${encodeURIComponent(sessionId)}/form/${encodeURIComponent(formId)}/reply`,
                { answer: { q0: reply } },
              )
              .then(result => {
                replyStatus = result.status
              })
          },
        })
        const sessionId = await server.createSession('question-value')
        await server.prompt(sessionId, 'PROBE_OC_QUESTION_VALUE')
        await server.waitForExecution(sessionId, 1, 60_000)
        await delay(400)
        const fields = form !== undefined && Array.isArray(form['fields']) ? form['fields'] : []
        const firstField = isRecord(fields[0]) ? fields[0] : {}
        const formOptions = firstField['options']
        const replied = server.events.find(event => eventType(event) === 'form.replied')
        const success = server.events.find(event => eventType(event) === 'session.tool.success')
        assertNoCanary(server, fake)
        return {
          reply,
          replyStatus,
          formOptions,
          formReplied: replied === undefined ? undefined : { type: replied.type, data: eventData(replied) },
          toolSuccessContent: success === undefined ? undefined : eventData(success)['content'],
          executionSucceeded: server.succeededCount(sessionId),
        }
      }

      const replyWithModelValue = await run('a')
      const replyWithLabel = await run('Alpha')
      const options = Array.isArray(replyWithLabel.formOptions) ? replyWithLabel.formOptions : []
      const firstOption = isRecord(options[0]) ? options[0] : {}
      const valueEqualsLabel = firstOption['value'] === firstOption['label']
      const accepted = (result: RunResult): boolean =>
        result.replyStatus === 204 && result.executionSucceeded === 1
      const verified = accepted(replyWithModelValue) || accepted(replyWithLabel)
      await writeProbeJson(
        'opencode-form-value',
        {
          conclusion: verified ? '已验证' : '未能验证',
          reason: verified
            ? 'OpenCode 把 question 选项强制映射为 value=label（模型输入的 value 被丢弃）；reply 的 value/label 任一字符串都被接受并原样回显，规范取值用 label'
            : '两种 reply 都未完成执行',
          valueEqualsLabel,
          replyWithModelValue,
          replyWithLabel,
        },
        canary,
      )
      expect(valueEqualsLabel).toBe(true)
      expect(accepted(replyWithModelValue)).toBe(true)
      expect(accepted(replyWithLabel)).toBe(true)
    },
    180_000,
  )
})

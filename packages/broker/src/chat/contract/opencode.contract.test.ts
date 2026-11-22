import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  ENGINE_CONTRACT_ENABLED,
  OpenCodeServer,
  containsCanary,
  createTempLayout,
  delay,
  gitStatus,
  initGitRepo,
  isRecord,
  numberField,
  opencodeBinaryAvailable,
  removeTempLayout,
  stringField,
  waitFor,
  writeProbeJson,
  type OpenCodeEvent,
  type OpenCodeServerOptions,
  type TempLayout,
} from './engine-fixtures.js'
import { startFakeAnthropicServer, type FakeAnthropicServer } from './fake-anthropic.js'

/**
 * OpenCode 2.2.1 第一层真实引擎契约测试（探针 i–o）。
 *
 * 直接启动锁定版本的 `opencode serve`，用假 Anthropic-compatible 模型驱动；
 * 断言真实 HTTP/SSE 形状并写入 `.tmp/engine-probes/*.json`。
 * 默认由 `STARHIVE_ENGINE_CONTRACT=1` 开启。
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
      // 清理失败不掩盖测试结论。
    }
  }
})

async function createFake(): Promise<FakeAnthropicServer> {
  return track(await startFakeAnthropicServer(), server => server.close())
}

async function createLayout(): Promise<TempLayout> {
  return track(await createTempLayout('sh-contract-opencode-'), layout => removeTempLayout(layout))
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

function parseSseData(body: string): unknown[] {
  const items: unknown[] = []
  for (const rawLine of body.split('\n')) {
    const line = rawLine.replace(/\r$/, '')
    if (!line.startsWith('data:')) continue
    const payload = line.slice(5).trim()
    if (payload.length === 0) continue
    try {
      items.push(JSON.parse(payload))
    } catch {
      // 非 JSON 行忽略。
    }
  }
  return items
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

suite('OpenCode 2.2.1 引擎契约', () => {
  it(
    'i. OPENCODE_DB 持久：重启进程后 GET session/message 取回原会话',
    async () => {
      const fake = await createFake()
      const layout = await createLayout()
      const first = await startServerIn(fake, layout)
      const sessionId = await first.createSession('persist')
      await first.prompt(sessionId, 'hello one')
      await first.waitForExecution(sessionId, 1)
      const before = await first.request('GET', `/api/session/${sessionId}/message`)
      expect(before.status).toBe(200)
      const beforeIds = messageIds(before.json)
      expect(beforeIds.length).toBeGreaterThan(0)
      await first.close()

      const second = await startServerIn(fake, layout)
      const session = await second.request('GET', `/api/session/${sessionId}`)
      expect(session.status).toBe(200)
      expect(dataRecord(session.json)['id']).toBe(sessionId)
      const after = await second.request('GET', `/api/session/${sessionId}/message`)
      expect(after.status).toBe(200)
      expect(messageIds(after.json)).toEqual(beforeIds)
      const list = await second.request('GET', '/api/session')
      const listed = dataArray(list.json).flatMap(item => {
        if (!isRecord(item)) return []
        const id = stringField(item['id'])
        return id !== undefined ? [id] : []
      })
      expect(listed).toContain(sessionId)
      assertNoCanary(second, fake)
      await writeProbeJson(
        'opencode-persistence',
        {
          sessionId,
          messageIds: beforeIds,
          sessionAfterRestart: dataRecord(session.json),
          listed,
        },
        fake.canary,
      )
    },
    120_000,
  )

  it(
    'j. 权限 once 后新会话仍询问；always 后新会话不再询问并写入项目规则',
    async () => {
      const fake = await createFake()
      const layout = await createLayout()
      await writeFile(join(layout.work, '.env'), 'SECRET=1\n', 'utf8')
      let decision: 'once' | 'always' = 'once'
      const asks: Array<{ sessionId: string; action: string | undefined; resources: unknown; save: unknown }> = []
      const server = await startServerIn(fake, layout, {
        onEvent: (event, current) => {
          if (eventType(event) !== 'permission.asked') return
          const data = eventData(event)
          const sessionId = stringField(data['sessionID'])
          const requestId = stringField(data['id'])
          if (sessionId === undefined || requestId === undefined) return
          asks.push({
            sessionId,
            action: stringField(data['action']),
            resources: data['resources'],
            save: data['save'],
          })
          void current.request(
            'POST',
            `/api/session/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(requestId)}/reply`,
            { decision },
          )
        },
      })
      async function readEnv(label: string): Promise<number> {
        const before = asks.length
        const sessionId = await server.createSession(label)
        await server.prompt(sessionId, 'PROBE_OC_READ_ENV')
        await server.waitForExecution(sessionId, 1)
        await delay(300)
        return asks.length - before
      }
      expect(await readEnv('once-1')).toBe(1)
      expect(await readEnv('once-2')).toBe(1)
      decision = 'always'
      expect(await readEnv('always-1')).toBe(1)
      expect(await readEnv('always-2')).toBe(0)
      const saved = await server.request('GET', '/api/permission/saved')
      expect(saved.status).toBe(200)
      const rules = dataArray(saved.json)
      expect(rules.length).toBeGreaterThan(0)
      const readRule = rules.find(rule => isRecord(rule) && rule['action'] === 'read')
      expect(readRule).toBeDefined()
      expect(stringField((readRule as JsonRecord)['resource'])).toBe('*')
      expect(stringField((readRule as JsonRecord)['projectID'])).toBeDefined()
      assertNoCanary(server, fake)
      await writeProbeJson(
        'opencode-permission',
        { asks, saved: rules, alwaysStopsAsking: true },
        fake.canary,
      )
    },
    150_000,
  )

  it(
    'k. /api/experimental/session/:id/log 只返回 log.synced 水位（无法补齐持久事件）',
    async () => {
      const fake = await createFake()
      const layout = await createLayout()
      const server = await startServerIn(fake, layout)
      const sessionId = await server.createSession('log')
      await server.prompt(sessionId, 'hello one')
      await server.waitForExecution(sessionId, 1)
      await delay(300)
      const afterZero = await server.request(
        'GET',
        `/api/experimental/session/${sessionId}/log?after=0&follow=false`,
      )
      expect(afterZero.status).toBe(200)
      const items = parseSseData(afterZero.body)
      expect(items).toHaveLength(1)
      const synced = isRecord(items[0]) ? items[0] : {}
      expect(synced['type']).toBe('log.synced')
      expect(synced['aggregateID']).toBe(sessionId)
      expect(numberField(synced['seq'])).toBeGreaterThan(0)
      expect(items.every(item => isRecord(item) && item['type'] === 'log.synced')).toBe(true)

      const seq = numberField(synced['seq']) as number
      const afterMid = await server.request(
        'GET',
        `/api/experimental/session/${sessionId}/log?after=${Math.max(0, seq - 1)}&follow=false`,
      )
      const midItems = parseSseData(afterMid.body)
      expect(midItems).toHaveLength(1)
      expect((isRecord(midItems[0]) ? midItems[0] : {})['type']).toBe('log.synced')
      assertNoCanary(server, fake)
      await writeProbeJson(
        'opencode-log',
        {
          sessionId,
          rawAfterZero: afterZero.body,
          items,
          rawAfterMid: afterMid.body,
          eventReplayAvailable: false,
          reason: 'event 表空；log 仅发 log.synced 水位，follow=true 也不回放历史/实时事件',
        },
        fake.canary,
      )
    },
    60_000,
  )

  it(
    'l. question 工具产生 form.created；reply {answer:{key:value}} 后表单完成',
    async () => {
      const fake = await createFake()
      const layout = await createLayout()
      const forms: JsonRecord[] = []
      const replyStatuses: number[] = []
      let toolUseId: string | undefined
      const server = await startServerIn(fake, layout, {
        onEvent: (event, current) => {
          if (eventType(event) !== 'form.created') return
          const form = isRecord(eventData(event)['form']) ? eventData(event)['form'] : undefined
          if (!isRecord(form)) return
          const formId = stringField(form['id'])
          const sessionId = stringField(form['sessionID'])
          if (formId === undefined || sessionId === undefined) return
          forms.push(form)
          const metadata = isRecord(form['metadata']) ? form['metadata'] : {}
          if (isRecord(metadata['tool'])) toolUseId = stringField(metadata['tool']['id'])
          const fields = Array.isArray(form['fields']) ? form['fields'] : []
          const answer: JsonRecord = {}
          for (const field of fields) {
            if (!isRecord(field)) continue
            const key = stringField(field['key'])
            if (key === undefined) continue
            const options = Array.isArray(field['options']) ? field['options'] : []
            const firstOption = options.find(option => isRecord(option) && typeof option['value'] === 'string')
            answer[key] = isRecord(firstOption) ? firstOption['value'] : 'A'
          }
          void current
            .request(
              'POST',
              `/api/session/${encodeURIComponent(sessionId)}/form/${encodeURIComponent(formId)}/reply`,
              { answer },
            )
            .then(result => replyStatuses.push(result.status))
        },
      })
      const sessionId = await server.createSession('question')
      await server.prompt(sessionId, 'PROBE_OC_QUESTION')
      await server.waitForExecution(sessionId, 1)
      await delay(300)
      expect(forms).toHaveLength(1)
      const form = forms[0]
      if (form === undefined) throw new Error('form.created 未收到')
      expect(stringField(form['title'])).toBe('Questions')
      const fields = Array.isArray(form['fields']) ? form['fields'] : []
      expect(fields.length).toBe(1)
      const field = isRecord(fields[0]) ? fields[0] : {}
      expect(field['key']).toBe('q0')
      expect(field['title']).toBe('Pick')
      expect(field['type']).toBe('string')
      expect(field['custom']).toBe(true)
      const options = Array.isArray(field['options']) ? field['options'] : []
      const firstOption = options.find(option => isRecord(option) && option['value'] === 'A')
      expect(firstOption).toBeDefined()
      await waitFor(() => replyStatuses.length > 0, 5_000, 'form reply status')
      expect(replyStatuses[0]).toBe(204)
      const replied = server.events.find(event => eventType(event) === 'form.replied')
      expect(replied).toBeDefined()
      const success = server.events.find(
        event => eventType(event) === 'session.tool.success' && eventData(event)['id'] === toolUseId,
      )
      expect(success).toBeDefined()
      expect(JSON.stringify(success === undefined ? {} : eventData(success)['content'])).toContain(
        'User has answered your questions',
      )
      assertNoCanary(server, fake)
      await writeProbeJson(
        'opencode-form',
        {
          form,
          replyStatus: replyStatuses[0],
          formReplied: replied === undefined ? undefined : { type: replied.type, data: eventData(replied) },
          toolSuccess: success === undefined ? undefined : eventData(success),
        },
        fake.canary,
      )
    },
    90_000,
  )

  it(
    'm. fork {before} 生成新 session，消息 ID 重新生成且在同一 DB/项目',
    async () => {
      const fake = await createFake()
      const layout = await createLayout()
      const server = await startServerIn(fake, layout)
      const sessionId = await server.createSession('fork-source')
      await server.prompt(sessionId, 'hello one')
      await server.waitForExecution(sessionId, 1)
      await delay(300)
      const source = await server.request('GET', `/api/session/${sessionId}/message`)
      const sourceIds = messageIds(source.json)
      const sourceMessages = dataArray(source.json)
      const assistant = sourceMessages.find(message => isRecord(message) && message['type'] === 'assistant')
      const assistantId = isRecord(assistant) ? stringField(assistant['id']) : undefined
      expect(assistantId).toBeDefined()

      const fork = await server.request('POST', `/api/session/${sessionId}/fork`, { before: assistantId })
      expect(fork.status).toBe(200)
      const forked = dataRecord(fork.json)
      const forkedId = stringField(forked['id'])
      expect(forkedId).toBeDefined()
      expect(forkedId).not.toBe(sessionId)
      const boundary = isRecord(forked['fork']) && isRecord(forked['fork']['boundary']) ? forked['fork']['boundary'] : {}
      expect(boundary['type']).toBe('before')
      expect(boundary['messageID']).toBe(assistantId)
      expect(forked['projectID']).toBe(dataRecord((await server.request('GET', `/api/session/${sessionId}`)).json)['projectID'])

      const forkedMessages = await server.request('GET', `/api/session/${forkedId}/message`)
      const forkedIds = messageIds(forkedMessages.json)
      expect(forkedIds.length).toBeGreaterThan(0)
      expect(forkedIds.some(id => sourceIds.includes(id))).toBe(false)
      const listed = dataArray((await server.request('GET', '/api/session')).json).flatMap(item => {
        if (!isRecord(item)) return []
        const id = stringField(item['id'])
        return id !== undefined ? [id] : []
      })
      expect(listed).toContain(sessionId)
      expect(listed).toContain(forkedId)
      assertNoCanary(server, fake)
      await writeProbeJson(
        'opencode-fork',
        {
          sessionId,
          forkedId,
          boundary,
          sourceIds,
          forkedIds,
          forked,
        },
        fake.canary,
      )
    },
    90_000,
  )

  it(
    'n. diff 可见文件改动；revert/stage files:true 还原文件，DELETE revert 撤销还原',
    async () => {
      const fake = await createFake()
      const layout = await createLayout()
      const notePath = join(layout.work, 'note.txt')
      await writeFile(notePath, 'OLD\n', 'utf8')
      initGitRepo(layout.work)
      const server = await startServerIn(fake, layout)
      const sessionId = await server.createSession('revert')
      await server.prompt(sessionId, 'PROBE_OC_EDIT')
      await server.waitForExecution(sessionId, 1)
      await delay(300)
      expect(await readFile(notePath, 'utf8')).toBe('NEW\n')
      expect(gitStatus(layout.work)).toContain('note.txt')

      const diff = await server.request('GET', `/api/session/${sessionId}/diff`)
      expect(diff.status).toBe(200)
      const diffs = dataArray(diff.json)
      const noteDiff = diffs.find(item => isRecord(item) && stringField(item['file']) === 'note.txt')
      expect(noteDiff).toBeDefined()

      const messages = await server.request('GET', `/api/session/${sessionId}/message`)
      const userMessage = dataArray(messages.json).find(message => isRecord(message) && message['type'] === 'user')
      const messageId = isRecord(userMessage) ? stringField(userMessage['id']) : undefined
      expect(messageId).toBeDefined()

      const stage = await server.request('POST', `/api/session/${sessionId}/revert/stage`, {
        messageID: messageId,
        files: true,
      })
      expect(stage.status).toBe(200)
      const staged = dataRecord(stage.json)
      expect(staged['messageID']).toBe(messageId)
      const stagedFiles = Array.isArray(staged['files']) ? staged['files'] : []
      expect(stagedFiles.some(file => isRecord(file) && file['file'] === 'note.txt')).toBe(true)
      expect(await readFile(notePath, 'utf8')).toBe('OLD\n')

      const clear = await server.request('DELETE', `/api/session/${sessionId}/revert`)
      expect(clear.status).toBe(204)
      expect(await readFile(notePath, 'utf8')).toBe('NEW\n')

      const stageNoFiles = await server.request('POST', `/api/session/${sessionId}/revert/stage`, {
        messageID: messageId,
        files: false,
      })
      expect(stageNoFiles.status).toBe(200)
      const stagedNoFiles = Array.isArray(dataRecord(stageNoFiles.json)['files'])
        ? (dataRecord(stageNoFiles.json)['files'] as unknown[])
        : []
      expect(stagedNoFiles).toHaveLength(0)
      expect(await readFile(notePath, 'utf8')).toBe('NEW\n')
      assertNoCanary(server, fake)
      await writeProbeJson(
        'opencode-revert',
        {
          sessionId,
          diff: diffs,
          staged,
          cleared: clear.status,
          stageNoFiles: dataRecord(stageNoFiles.json),
          filesAfter: await readFile(notePath, 'utf8'),
        },
        fake.canary,
      )
    },
    120_000,
  )

  it(
    'o. session.tool.progress 的 shellID 与 /api/shell/:id/output 形状',
    async () => {
      const fake = await createFake()
      const layout = await createLayout()
      const server = await startServerIn(fake, layout)
      const sessionId = await server.createSession('shell')
      await server.prompt(sessionId, 'PROBE_OC_SHELL')
      await server.waitForExecution(sessionId, 1)
      await delay(300)
      const progress = server.events.find(event => {
        if (eventType(event) !== 'session.tool.progress') return false
        return isRecord(eventData(event)['metadata'])
      })
      expect(progress).toBeDefined()
      const progressData = eventData(progress as OpenCodeEvent)
      const metadata = isRecord(progressData['metadata']) ? progressData['metadata'] : {}
      const shellId = stringField(metadata['shellID'])
      expect(shellId).toMatch(/^sh_/)
      const toolUseId = stringField(progressData['id'])

      const shell = await server.request('GET', `/api/shell/${shellId}`)
      expect(shell.status).toBe(200)
      const shellData = dataRecord(shell.json)
      expect(shellData['id']).toBe(shellId)
      expect(shellData['status']).toBe('exited')
      expect(shellData['command']).toBe('echo oc-shell-123')
      expect(shellData['exit']).toBe(0)

      const output = await server.request('GET', `/api/shell/${shellId}/output?cursor=0&limit=100`)
      expect(output.status).toBe(200)
      const outputData = dataRecord(output.json)
      expect(outputData['output']).toBe('oc-shell-123\n')
      expect(numberField(outputData['cursor'])).toBe(13)
      expect(numberField(outputData['size'])).toBe(13)
      expect(outputData['truncated']).toBe(false)

      const success = server.events.find(
        event => eventType(event) === 'session.tool.success' && eventData(event)['id'] === toolUseId,
      )
      expect(success).toBeDefined()
      const successData = eventData(success as OpenCodeEvent)
      expect(JSON.stringify(successData['content'])).toContain('oc-shell-123')
      expect(isRecord(successData['metadata']) ? successData['metadata']['exit'] : undefined).toBe(0)
      assertNoCanary(server, fake)
      await writeProbeJson(
        'opencode-shell',
        {
          sessionId,
          progress: progressData,
          shell: shellData,
          output: outputData,
          toolSuccess: successData,
        },
        fake.canary,
      )
    },
    90_000,
  )
})

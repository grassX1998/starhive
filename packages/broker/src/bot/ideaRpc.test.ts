import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  BOT_IDEA_IMAGE_DIR,
  BOT_IDEA_MAX_IMAGES,
  BOT_IDEA_NOTES_MAX_CHARS,
  BOT_IDEA_TITLE_MAX_CHARS,
  createGenesisStarhiveBot,
  safeBotIdeaDirName,
  type BotIdeaItem,
} from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { buildScopedControlTools } from '../hostAgent/toolsScoped.js'
import type { HostToolsBackend } from '../hostAgent/toolsShared.js'
import { BrokerRequestError } from '../shared/errors.js'
import { BotIdeaRpcHandler, buildPromoteIdeaPrompt } from './ideaRpc.js'
import { BOT_IDEAS_MAX_SERIALIZED_BYTES, BotIdeaStore } from './ideaStore.js'

const tempDirs: string[] = []

function makeTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-ideas-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('BotIdeaStore & BotIdeaRpcHandler', () => {
  it('persists ideas atomically under state/bots/<safeBotId>/ideas.json and emits changes', async () => {
    const root = makeTempRoot()
    const events: Array<{ botId: string; count: number; statuses: string[] }> = []
    let clock = 1730000000000
    const store = new BotIdeaStore({
      brokerRoot: root,
      now: () => new Date((clock += 1000)),
      onIdeasChanged: (botId, ideas) => {
        events.push({ botId, count: ideas.length, statuses: ideas.map(i => i.status) })
      },
    })

    const bot = createGenesisStarhiveBot('dev-root', clock)
    const created = await store.upsert(bot.id, {
      title: '调研工作区状态同步性能',
      notes: '关注 200+ Task 下的渲染帧率',
      priority: 'p0',
      projectPath: '/workspace/starhive',
      deviceId: 'dev-root',
    })
    expect(created.idea.id).toMatch(/^idea_/)
    expect(created.idea.status).toBe('backlog')
    expect(created.ideas).toHaveLength(1)

    const filePath = store.filePathFor(bot.id)
    expect(existsSync(filePath)).toBe(true)
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as { version: number; ideas: BotIdeaItem[] }
    expect(raw.version).toBe(1)
    expect(raw.ideas[0]?.title).toBe('调研工作区状态同步性能')

    // Partial update + clear notes
    const updated = await store.upsert(bot.id, {
      id: created.idea.id,
      priority: 'p1',
      notes: null,
      status: 'archived',
    })
    expect(updated.idea.priority).toBe('p1')
    expect(updated.idea.notes).toBeUndefined()
    expect(updated.idea.status).toBe('archived')

    // Delete
    const deleted = await store.delete(bot.id, created.idea.id)
    expect(deleted.deleted).toBe(true)
    expect(deleted.ideas).toHaveLength(0)
    expect(events).toHaveLength(3)
  })

  it('serializes concurrent upserts per bot without losing items', async () => {
    const root = makeTempRoot()
    const store = new BotIdeaStore({ brokerRoot: root })
    const botId = 'bot:scn_concurrent'

    await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        store.upsert(botId, { title: `并发灵感 ${idx}`, priority: 'p1' }),
      ),
    )

    expect(store.list(botId).ideas).toHaveLength(8)
  })

  it('promotes idea with origin=user wakeup, enforces idempotency, and rolls back on send failure', async () => {
    const root = makeTempRoot()
    const broadcastStatuses: string[] = []
    const store = new BotIdeaStore({
      brokerRoot: root,
      onIdeasChanged: (_botId, ideas) => {
        broadcastStatuses.push(ideas.map(i => i.status).join(','))
      },
    })
    const bot = createGenesisStarhiveBot('dev-root')
    const sendUserMessageWithDelivery = vi.fn().mockResolvedValue({
      hostId: 'device:self',
      acceptedSeq: 42,
      outcome: 'started',
    })
    const touchInteraction = vi.fn()
    const rpc = new BotIdeaRpcHandler({
      store,
      getRuntime: () => ({ sendUserMessageWithDelivery }),
      touchInteraction,
    })

    const { idea } = (await rpc.dispatch(bot, 'ideas.upsert', {
      title: '调研自定义看板缓存策略',
      priority: 'p0',
      projectPath: '/workspace/starhive',
    })) as { idea: BotIdeaItem }

    // 1. First promote succeeds -> status transitions to promoting & sends user prompt via queue
    const res1 = (await rpc.dispatch(bot, 'ideas.promoteToTask', { ideaId: idea.id })) as {
      idea: BotIdeaItem
      accepted: boolean
      seq?: number
      outcome?: string
    }
    expect(res1.accepted).toBe(true)
    expect(res1.seq).toBe(42)
    expect(res1.outcome).toBe('started')
    expect(res1.idea.status).toBe('promoting')
    expect(touchInteraction).toHaveBeenCalledWith(bot.id)
    expect(sendUserMessageWithDelivery).toHaveBeenCalledTimes(1)
    const sentInput = sendUserMessageWithDelivery.mock.calls[0]![1] as {
      text: string
      delivery: string
    }
    expect(sentInput.delivery).toBe('queue')
    expect(sentInput.text).toContain(idea.id)
    expect(sentInput.text).toContain('taskIntent: "explore"')
    expect(sentInput.text).toContain('/workspace/starhive')

    // 2. Duplicate promote while promoting -> idempotent no-op
    const res2 = (await rpc.dispatch(bot, 'ideas.promoteToTask', { ideaId: idea.id })) as {
      accepted: boolean
      alreadyPromoting?: boolean
    }
    expect(res2.accepted).toBe(false)
    expect(res2.alreadyPromoting).toBe(true)
    expect(sendUserMessageWithDelivery).toHaveBeenCalledTimes(1)

    // 3. After markPromoted -> duplicate promote returns alreadyLinked
    await store.markPromoted(bot.id, idea.id, { chatId: 'chat_explore_1', deviceId: 'dev-root' })
    const res3 = (await rpc.dispatch(bot, 'ideas.promoteToTask', { ideaId: idea.id })) as {
      accepted: boolean
      alreadyLinked?: boolean
      idea: BotIdeaItem
    }
    expect(res3.accepted).toBe(false)
    expect(res3.alreadyLinked).toBe(true)
    expect(res3.idea.linkedTaskChatId).toBe('chat_explore_1')

    // 4. Send failure -> immediately rolls back to backlog
    const { idea: idea2 } = (await rpc.dispatch(bot, 'ideas.upsert', {
      title: '离线失败回滚验证',
      priority: 'p2',
    })) as { idea: BotIdeaItem }
    sendUserMessageWithDelivery.mockRejectedValueOnce(new Error('host offline'))
    await expect(rpc.dispatch(bot, 'ideas.promoteToTask', { ideaId: idea2.id })).rejects.toThrow('host offline')
    expect(store.get(bot.id, idea2.id)?.status).toBe('backlog')
    expect(store.get(bot.id, idea2.id)?.promotingAt).toBeUndefined()
    expect(broadcastStatuses.at(-1)).toContain('backlog')

    // 5. Bot running -> queued outcome is forwarded transparently
    sendUserMessageWithDelivery.mockResolvedValueOnce({
      hostId: 'device:self',
      outcome: 'queued',
      clientMessageId: 'cm-idea-1',
    })
    const resQueued = (await rpc.dispatch(bot, 'ideas.promoteToTask', { ideaId: idea2.id })) as {
      accepted: boolean
      outcome?: string
      seq?: number
    }
    expect(resQueued.accepted).toBe(true)
    expect(resQueued.outcome).toBe('queued')
    expect(resQueued.seq).toBeUndefined()
  })

  it('builds auto-match prompt when projectPath is omitted', () => {
    const prompt = buildPromoteIdeaPrompt({
      id: 'idea_nomatch',
      title: '排查日志膨胀原因',
      priority: 'p1',
      status: 'promoting',
      createdAt: 1,
      updatedAt: 1,
    })
    expect(prompt).toContain('idea_nomatch')
    expect(prompt).toContain('自动匹配最相关项目')
  })

  it('deterministically marks idea promoted via create_task(ideaId) without adding new tools', async () => {
    const root = makeTempRoot()
    const store = new BotIdeaStore({ brokerRoot: root })
    const botId = 'bot:starhive'
    const { idea } = await store.upsert(botId, {
      title: '验证 create_task 确定性回填',
      priority: 'p0',
      projectPath: '/workspace/starhive',
    })
    await store.beginPromote(botId, idea.id)

    const createTask = vi.fn().mockResolvedValue({
      chatId: 'chat_task_99',
      deviceId: 'dev-root',
      projectPath: '/workspace/starhive',
      workspaceMode: 'inplace',
    })
    const backend: Partial<HostToolsBackend> = {
      listManagedProjects: () => ['/workspace/starhive'],
      createTask,
      markIdeaPromoted: (ideaId, link) => store.markPromoted(botId, ideaId, link),
    }
    const tools = buildScopedControlTools({ kind: 'device' }, backend as HostToolsBackend)
    const toolNames = tools.map(t => t.name)
    // Ensure no extra idea_* tools were added (protects Prompt Cache)
    expect(toolNames.some(n => n.includes('idea'))).toBe(false)

    const createTaskTool = tools.find(t => t.name === 'create_task')!
    const props = (createTaskTool.inputSchema as { properties: Record<string, unknown> }).properties
    expect(props.ideaId).toBeDefined()

    const execRes = await createTaskTool.execute(
      {
        projectPath: '/workspace/starhive',
        title: '调研 create_task 确定性回填',
        prompt: '只读调研',
        taskIntent: 'explore',
        ideaId: idea.id,
      },
      {
        hostId: 'device:self',
        scope: { kind: 'device' },
        origin: 'user',
        signal: new AbortController().signal,
      },
    )
    expect(execRes.isError).toBeUndefined()
    const updated = store.get(botId, idea.id)
    expect(updated?.status).toBe('promoted')
    expect(updated?.linkedTaskChatId).toBe('chat_task_99')
    expect(updated?.linkedTaskDeviceId).toBe('dev-root')
    expect(updated?.promotingAt).toBeUndefined()
    expect(updated?.promotedAt).toBeTypeOf('number')
  })

  it('maps Zod validation errors to friendly Chinese BAD_REQUEST errors and blocks whitespace edit', async () => {
    const root = makeTempRoot()
    const store = new BotIdeaStore({ brokerRoot: root })
    const bot = createGenesisStarhiveBot('dev-root')
    const rpc = new BotIdeaRpcHandler({
      store,
      getRuntime: () => ({ sendUserMessageWithDelivery: vi.fn() }),
    })

    await expect(
      rpc.dispatch(bot, 'ideas.upsert', { title: 'a'.repeat(BOT_IDEA_TITLE_MAX_CHARS + 1) }),
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Idea 内容最多支持 4,000 字，请精简后重试',
    })

    await expect(rpc.dispatch(bot, 'ideas.upsert', { title: '' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Idea 内容不能为空',
    })

    await expect(
      rpc.dispatch(bot, 'ideas.upsert', {
        title: 'ok',
        notes: 'n'.repeat(BOT_IDEA_NOTES_MAX_CHARS + 1),
      }),
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: '备注最多支持 8,000 字，请精简后重试',
    })

    const created = await store.upsert(bot.id, { title: '原始想法' })
    await expect(
      store.upsert(bot.id, { id: created.idea.id, title: '   \n\t  ' }),
    ).rejects.toBeInstanceOf(BrokerRequestError)
    await expect(
      store.upsert(bot.id, { id: created.idea.id, title: '   ' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'Idea 内容不能为空' })
  })

  it('enforces 768 KiB per-bot serialized storage soft limit', async () => {
    expect(BOT_IDEAS_MAX_SERIALIZED_BYTES).toBe(768 * 1024)
    const root = makeTempRoot()
    const store = new BotIdeaStore({ brokerRoot: root })
    const botId = 'bot:size_limit'
    // Each entry ~11.8 KB ASCII (title 3900 + notes 7900), ~65 entries exceed 768 KiB
    const bigTitle = 't'.repeat(3900)
    const bigNotes = 'n'.repeat(7900)
    let hitLimit = false
    for (let i = 0; i < 80; i += 1) {
      try {
        await store.upsert(botId, { title: bigTitle, notes: bigNotes })
      } catch (err) {
        expect(err).toBeInstanceOf(BrokerRequestError)
        expect((err as BrokerRequestError).code).toBe('BAD_REQUEST')
        expect((err as BrokerRequestError).message).toBe(
          'Idea List 存储空间接近上限，请先清理部分已转或归档条目',
        )
        hitLimit = true
        break
      }
    }
    expect(hitLimit).toBe(true)
  })

  it('formats multiline title and notes as indented markdown blockquotes in promote prompt', () => {
    const prompt = buildPromoteIdeaPrompt({
      id: 'idea_multiline',
      title: '第一行核心问题\n第二行补充细节',
      notes: '备注行 1\n备注行 2',
      priority: 'p0',
      status: 'promoting',
      createdAt: 1,
      updatedAt: 1,
    })
    expect(prompt).toContain('- **标题**：\n  > 第一行核心问题\n  > 第二行补充细节')
    expect(prompt).toContain('- **备注 / 关注点**：\n  > 备注行 1\n  > 备注行 2')
  })

  it('cleans up orphan images on edit/delete while protecting shared refs and blocking path traversal', async () => {
    const root = makeTempRoot()
    const fakeHome = makeTempRoot()
    const bot = createGenesisStarhiveBot('dev-root')
    const store = new BotIdeaStore({ brokerRoot: root, homeDir: fakeHome })
    const imgDir = join(fakeHome, BOT_IDEA_IMAGE_DIR, safeBotIdeaDirName(bot.id))
    mkdirSync(imgDir, { recursive: true })

    const imgA = join(imgDir, 'a.png')
    const imgB = join(imgDir, 'b.png')
    const imgShared = join(imgDir, 'shared.png')
    const outsideFile = join(fakeHome, 'outside.png')
    const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    writeFileSync(imgA, pngHeader)
    writeFileSync(imgB, pngHeader)
    writeFileSync(imgShared, pngHeader)
    writeFileSync(outsideFile, pngHeader)

    const traversalPath = join(imgDir, '..', '..', '..', '..', 'outside.png')
    const idea1 = await store.upsert(bot.id, {
      title: '带图想法 1',
      images: [
        { path: imgA, mimeType: 'image/png', name: 'a.png' },
        { path: imgShared, mimeType: 'image/png', name: 'shared.png' },
        { path: traversalPath, mimeType: 'image/png' },
      ],
    })
    const idea2 = await store.upsert(bot.id, {
      title: '带图想法 2',
      images: [
        { path: imgShared, mimeType: 'image/png' },
        { path: imgB, mimeType: 'image/png' },
      ],
    })

    // Edit idea1: remove imgA & traversalPath, keep imgShared
    await store.upsert(bot.id, {
      id: idea1.idea.id,
      images: [{ path: imgShared, mimeType: 'image/png' }],
    })
    await vi.waitFor(() => {
      expect(existsSync(imgA)).toBe(false)
    })
    expect(existsSync(imgShared)).toBe(true)
    expect(existsSync(outsideFile)).toBe(true)

    // Delete idea2: imgB becomes orphan and is unlinked; imgShared still referenced by idea1
    await store.delete(bot.id, idea2.idea.id)
    await vi.waitFor(() => {
      expect(existsSync(imgB)).toBe(false)
    })
    expect(existsSync(imgShared)).toBe(true)

    // Delete idea1: imgShared is now unreferenced and unlinked
    await store.delete(bot.id, idea1.idea.id)
    await vi.waitFor(() => {
      expect(existsSync(imgShared)).toBe(false)
    })
    expect(existsSync(outsideFile)).toBe(true)
  })

  it('forwards valid image attachments in promoteToTask and degrades gracefully when a cached image is missing', async () => {
    const root = makeTempRoot()
    const fakeHome = makeTempRoot()
    const bot = createGenesisStarhiveBot('dev-root')
    const store = new BotIdeaStore({ brokerRoot: root, homeDir: fakeHome })
    const imgDir = join(fakeHome, BOT_IDEA_IMAGE_DIR, safeBotIdeaDirName(bot.id))
    mkdirSync(imgDir, { recursive: true })

    const existingImg = join(imgDir, 'ok.png')
    const missingImg = join(imgDir, 'gone.png')
    writeFileSync(existingImg, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]))

    const sendUserMessageWithDelivery = vi
      .fn()
      .mockResolvedValue({ hostId: 'device:self', acceptedSeq: 7, outcome: 'started' })
    const rpc = new BotIdeaRpcHandler({
      store,
      homeDir: fakeHome,
      getRuntime: () => ({ sendUserMessageWithDelivery }),
    })

    const { idea } = (await rpc.dispatch(bot, 'ideas.upsert', {
      title: '图片想法（2 张截图）',
      projectPath: '/workspace/starhive',
      images: [
        { path: `~/${BOT_IDEA_IMAGE_DIR}/${safeBotIdeaDirName(bot.id)}/ok.png`, mimeType: 'image/png' },
        { path: missingImg, mimeType: 'image/png' },
      ],
    })) as { idea: BotIdeaItem }

    const res = (await rpc.dispatch(bot, 'ideas.promoteToTask', {
      ideaId: idea.id,
    })) as { accepted: boolean }
    expect(res.accepted).toBe(true)
    expect(sendUserMessageWithDelivery).toHaveBeenCalledTimes(1)

    const [, sentInput] = sendUserMessageWithDelivery.mock.calls[0]!
    expect(sentInput.delivery).toBe('queue')
    expect(sentInput.attachments).toEqual([
      { kind: 'image', path: existingImg, mimeType: 'image/png', sizeBytes: 9 },
    ])
    expect(sentInput.text).toContain(existingImg)
    expect(sentInput.text).toContain(missingImg)
    expect(sentInput.text).toContain('缺失附件')
    expect(sentInput.text).toContain('结合你直接看到的截图视觉内容提炼关键信息')

    // Exceeding max image count yields friendly Chinese error
    const tooMany = Array.from({ length: BOT_IDEA_MAX_IMAGES + 1 }, (_, i) => ({
      path: join(imgDir, `${i}.png`),
      mimeType: 'image/png',
    }))
    await expect(
      rpc.dispatch(bot, 'ideas.upsert', { title: 'too many', images: tooMany }),
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: `单条 Idea 最多支持 ${BOT_IDEA_MAX_IMAGES} 张图片，请删减后重试`,
    })
  })

  it('stores generic attachments, cleans up orphan files, and forwards them in promoteToTask', async () => {
    const root = makeTempRoot()
    const fakeHome = makeTempRoot()
    const bot = createGenesisStarhiveBot('dev-root')
    const store = new BotIdeaStore({ brokerRoot: root, homeDir: fakeHome })
    const attDir = join(fakeHome, BOT_IDEA_IMAGE_DIR, safeBotIdeaDirName(bot.id))
    mkdirSync(attDir, { recursive: true })
    const pdfPath = join(attDir, 'design.pdf')
    const orphanPath = join(attDir, 'old.txt')
    writeFileSync(pdfPath, Buffer.from('%PDF-1.4\n%%EOF\n'))
    writeFileSync(orphanPath, 'stale notes', 'utf8')

    const sendUserMessageWithDelivery = vi
      .fn()
      .mockResolvedValue({ hostId: 'device:self', acceptedSeq: 11, outcome: 'started' })
    const rpc = new BotIdeaRpcHandler({
      store,
      homeDir: fakeHome,
      getRuntime: () => ({ sendUserMessageWithDelivery }),
    })

    const { idea } = (await rpc.dispatch(bot, 'ideas.upsert', {
      title: '通用附件想法',
      attachments: [
        { kind: 'attachment', path: pdfPath, mimeType: 'application/pdf', name: 'design.pdf', sizeBytes: 15 },
        { kind: 'attachment', path: orphanPath, mimeType: 'text/plain', name: 'old.txt', sizeBytes: 11 },
      ],
    })) as { idea: BotIdeaItem }
    expect(idea.attachments).toHaveLength(2)

    // 移除 orphanPath，触发孤儿清理
    await rpc.dispatch(bot, 'ideas.upsert', {
      id: idea.id,
      attachments: [
        { kind: 'attachment', path: pdfPath, mimeType: 'application/pdf', name: 'design.pdf', sizeBytes: 15 },
      ],
    })
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(existsSync(orphanPath)).toBe(false)
    expect(existsSync(pdfPath)).toBe(true)

    const promoted = (await rpc.dispatch(bot, 'ideas.promoteToTask', {
      ideaId: idea.id,
    })) as { accepted: boolean }
    expect(promoted.accepted).toBe(true)
    const [, sentInput] = sendUserMessageWithDelivery.mock.calls[0]!
    expect(sentInput.attachments).toEqual([
      { kind: 'attachment', path: pdfPath, mimeType: 'application/pdf', name: 'design.pdf', sizeBytes: 15 },
    ])
    expect(sentInput.text).toContain(pdfPath)
    expect(sentInput.text).toContain('attachments')
  })
})

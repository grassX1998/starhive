import { describe, expect, it } from 'vitest'

import {
  BOT_IDEA_IMAGE_DIR,
  BOT_IDEA_MAX_IMAGES,
  BOT_IDEA_NOTES_MAX_CHARS,
  BOT_IDEA_TITLE_MAX_CHARS,
  BOT_IDEAS_MAX_ITEMS,
  BOT_RPC_ACTIONS,
  MAX_CHAT_IMAGES_PER_MESSAGE,
  botIdeaImageSchema,
  botIdeaItemSchema,
  botIdeasDeletePayloadSchema,
  botIdeasListResponseSchema,
  botIdeasPromoteToTaskPayloadSchema,
  botIdeasPromoteToTaskResponseSchema,
  botIdeasUpsertPayloadSchema,
  hostAgentStreamEventSchema,
  safeBotIdeaDirName,
} from './index.js'

describe('botIdeas protocol schemas', () => {
  const sampleIdea = {
    id: 'idea_abc123',
    title: '调研自定义主题色 Token 同步方案',
    notes: '重点看桌面端与 Web 端 CSS 变量对齐',
    priority: 'p0' as const,
    status: 'backlog' as const,
    projectPath: '/workspace/starhive',
    deviceId: 'dev_local',
    createdAt: 1730000000000,
    updatedAt: 1730000000000,
  }

  it('validates BotIdeaItem and list response', () => {
    const parsed = botIdeaItemSchema.parse(sampleIdea)
    expect(parsed.id).toBe('idea_abc123')
    expect(parsed.priority).toBe('p0')
    expect(parsed.status).toBe('backlog')

    const listRes = botIdeasListResponseSchema.parse({
      ideas: [parsed],
      updatedAt: 1730000000000,
    })
    expect(listRes.ideas).toHaveLength(1)
  })

  it('requires title when creating new idea and allows partial patch when id is given', () => {
    expect(() => botIdeasUpsertPayloadSchema.parse({ priority: 'p0' })).toThrow()

    const createPayload = botIdeasUpsertPayloadSchema.parse({
      title: '新灵感',
      priority: 'p1',
      projectPath: '/workspace/starhive',
    })
    expect(createPayload.title).toBe('新灵感')

    const patchPayload = botIdeasUpsertPayloadSchema.parse({
      id: 'idea_abc123',
      status: 'backlog',
      projectPath: null,
      notes: null,
    })
    expect(patchPayload.id).toBe('idea_abc123')
    expect(patchPayload.projectPath).toBeNull()
  })

  it('validates delete and promoteToTask schemas', () => {
    expect(botIdeasDeletePayloadSchema.parse({ ideaId: 'idea_abc123' }).ideaId).toBe('idea_abc123')
    expect(botIdeasPromoteToTaskPayloadSchema.parse({ ideaId: 'idea_abc123' }).ideaId).toBe('idea_abc123')

    const promoteRes = botIdeasPromoteToTaskResponseSchema.parse({
      idea: { ...sampleIdea, status: 'promoting', promotingAt: 1730000001000 },
      accepted: true,
      seq: 12,
    })
    expect(promoteRes.accepted).toBe(true)
    expect(promoteRes.idea.status).toBe('promoting')
  })

  it('registers ideas.* RPC actions and ideas_changed stream event', () => {
    expect(BOT_RPC_ACTIONS).toContain('ideas.list')
    expect(BOT_RPC_ACTIONS).toContain('ideas.upsert')
    expect(BOT_RPC_ACTIONS).toContain('ideas.delete')
    expect(BOT_RPC_ACTIONS).toContain('ideas.promoteToTask')

    const ev = hostAgentStreamEventSchema.parse({
      type: 'ideas_changed',
      ideas: [sampleIdea],
      updatedAt: 1730000000000,
    })
    expect(ev.type).toBe('ideas_changed')
  })

  it('enforces 4000-char title and 8000-char notes limits', () => {
    expect(BOT_IDEAS_MAX_ITEMS).toBe(500)
    expect(BOT_IDEA_TITLE_MAX_CHARS).toBe(4000)
    expect(BOT_IDEA_NOTES_MAX_CHARS).toBe(8000)

    const maxTitle = '字'.repeat(BOT_IDEA_TITLE_MAX_CHARS)
    const maxNotes = '注'.repeat(BOT_IDEA_NOTES_MAX_CHARS)
    expect(botIdeasUpsertPayloadSchema.safeParse({ title: maxTitle, notes: maxNotes }).success).toBe(true)
    expect(botIdeaItemSchema.safeParse({ ...sampleIdea, title: maxTitle, notes: maxNotes }).success).toBe(true)

    expect(botIdeasUpsertPayloadSchema.safeParse({ title: `${maxTitle}x` }).success).toBe(false)
    expect(botIdeasUpsertPayloadSchema.safeParse({ title: 'ok', notes: `${maxNotes}x` }).success).toBe(false)
  })

  it('validates botIdeaImageSchema, max image count, and safeBotIdeaDirName', () => {
    expect(BOT_IDEA_MAX_IMAGES).toBe(MAX_CHAT_IMAGES_PER_MESSAGE)
    expect(BOT_IDEA_IMAGE_DIR).toBe('.cache/starhive/bot-ideas')

    const img = botIdeaImageSchema.parse({
      path: '~/.cache/starhive/bot-ideas/bot_starhive-12345678/abc.png',
      mimeType: 'image/png',
      name: 'screenshot.png',
    })
    expect(img.mimeType).toBe('image/png')

    // Reject relative path, unsupported mimeType, and extra base64 fields
    expect(botIdeaImageSchema.safeParse({ path: 'relative/a.png', mimeType: 'image/png' }).success).toBe(false)
    expect(botIdeaImageSchema.safeParse({ path: '/tmp/a.svg', mimeType: 'image/svg+xml' }).success).toBe(false)
    expect(
      botIdeaImageSchema.safeParse({ path: '/tmp/a.png', mimeType: 'image/png', base64: 'AAA' }).success,
    ).toBe(false)

    const maxImages = Array.from({ length: BOT_IDEA_MAX_IMAGES }, (_, i) => ({
      path: `/home/u/.cache/starhive/bot-ideas/b/${i}.webp`,
      mimeType: 'image/webp' as const,
    }))
    expect(botIdeaItemSchema.safeParse({ ...sampleIdea, images: maxImages }).success).toBe(true)
    expect(botIdeasUpsertPayloadSchema.safeParse({ title: 'with imgs', images: maxImages }).success).toBe(true)
    expect(botIdeasUpsertPayloadSchema.safeParse({ id: 'idea_1', images: null }).success).toBe(true)

    const tooMany = [...maxImages, { path: '/home/u/.cache/starhive/bot-ideas/b/extra.png', mimeType: 'image/png' as const }]
    expect(botIdeasUpsertPayloadSchema.safeParse({ title: 'too many', images: tooMany }).success).toBe(false)

    const dirA = safeBotIdeaDirName('bot:starhive')
    const dirB = safeBotIdeaDirName('bot_starhive')
    expect(dirA).toMatch(/^[a-zA-Z0-9._-]+-[0-9a-f]{8}$/)
    expect(dirA).not.toBe(dirB)
    expect(safeBotIdeaDirName('../../etc/passwd')).not.toContain('..')
    expect(safeBotIdeaDirName('../../etc/passwd')).not.toContain('/')
  })
})

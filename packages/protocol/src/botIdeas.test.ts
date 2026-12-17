import { describe, expect, it } from 'vitest'

import {
  BOT_IDEA_NOTES_MAX_CHARS,
  BOT_IDEA_TITLE_MAX_CHARS,
  BOT_IDEAS_MAX_ITEMS,
  BOT_RPC_ACTIONS,
  botIdeaItemSchema,
  botIdeasDeletePayloadSchema,
  botIdeasListResponseSchema,
  botIdeasPromoteToTaskPayloadSchema,
  botIdeasPromoteToTaskResponseSchema,
  botIdeasUpsertPayloadSchema,
  hostAgentStreamEventSchema,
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
})

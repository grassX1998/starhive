import type { BotIdeaItem } from '@starhive/protocol'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { ConnectionEvent } from '../../../conn/types'
import { BotIdeaListCard } from './BotIdeaListCard'
import { useBotIdeas, type BotIdeasConnection } from './useBotIdeas'

function createMockIdeasConn(initial: BotIdeaItem[]) {
  let ideas = [...initial]
  const listeners = new Set<(ev: ConnectionEvent) => void>()

  const emitChanged = (botId: string) => {
    const ev: ConnectionEvent = {
      type: 'bot-event',
      botId,
      hostDeviceId: 'dev-local',
      event: { type: 'ideas_changed', ideas: [...ideas], updatedAt: Date.now() },
    }
    for (const fn of listeners) fn(ev)
  }

  const conn: BotIdeasConnection = {
    bot: {
      ideas: {
        list: vi.fn(async () => ({ ideas: [...ideas], updatedAt: Date.now() })),
        upsert: vi.fn(async (_botId, input) => {
          const now = Date.now()
          if (input.id) {
            ideas = ideas.map(item =>
              item.id === input.id
                ? {
                    ...item,
                    ...(input.title !== undefined ? { title: input.title } : {}),
                    ...(input.priority !== undefined ? { priority: input.priority } : {}),
                    ...(input.status !== undefined ? { status: input.status } : {}),
                    updatedAt: now,
                  }
                : item,
            )
            const updated = ideas.find(i => i.id === input.id)!
            return { idea: updated, ideas: [...ideas] }
          }
          const created: BotIdeaItem = {
            id: `idea_${ideas.length + 1}`,
            title: input.title!,
            ...(typeof input.notes === 'string' ? { notes: input.notes } : {}),
            priority: input.priority ?? 'p1',
            status: input.status ?? 'backlog',
            ...(typeof input.projectPath === 'string' ? { projectPath: input.projectPath } : {}),
            createdAt: now,
            updatedAt: now,
          }
          ideas = [created, ...ideas]
          return { idea: created, ideas: [...ideas] }
        }),
        delete: vi.fn(async (_botId, ideaId) => {
          ideas = ideas.filter(i => i.id !== ideaId)
          return { deleted: true, ideas: [...ideas] }
        }),
        promoteToTask: vi.fn(async (_botId, ideaId) => {
          ideas = ideas.map(i =>
            i.id === ideaId ? { ...i, status: 'promoting' as const, promotingAt: Date.now() } : i,
          )
          const idea = ideas.find(i => i.id === ideaId)!
          return { idea, accepted: true, seq: 1 }
        }),
      },
    },
    subscribe: fn => {
      listeners.add(fn)
      return () => {
        listeners.delete(fn)
      }
    },
  }

  return {
    conn,
    markPromoted: (botId: string, ideaId: string, chatId: string) => {
      ideas = ideas.map(i =>
        i.id === ideaId
          ? {
              ...i,
              status: 'promoted' as const,
              linkedTaskChatId: chatId,
              linkedTaskDeviceId: 'dev-local',
              promotedAt: Date.now(),
            }
          : i,
      )
      emitChanged(botId)
    },
  }
}

function Harness(props: {
  conn: BotIdeasConnection
  botId: string
  onOpenTask?: (chatId: string, deviceId?: string) => void
}) {
  const state = useBotIdeas(props.conn, props.botId, true)
  return (
    <div>
      <div data-testid="highlighted-tasks">{[...state.recentlyPromotedTaskIds].join(',')}</div>
      <BotIdeaListCard
        ideas={state.ideas}
        loading={state.loading}
        error={state.error}
        promotingIds={state.promotingIds}
        projectOptions={[{ projectPath: '/workspace/starhive', deviceId: 'dev-local' }]}
        canWrite
        onUpsertIdea={state.upsertIdea}
        onDeleteIdea={state.deleteIdea}
        onPromoteIdea={state.promoteIdea}
        {...(props.onOpenTask !== undefined ? { onOpenTask: props.onOpenTask } : {})}
      />
    </div>
  )
}

describe('BotIdeaListCard + useBotIdeas', () => {
  it('supports adding, promoting, deterministic removal to history, and task jump', async () => {
    const mock = createMockIdeasConn([])
    const onOpenTask = vi.fn()

    render(<Harness conn={mock.conn} botId="bot:starhive" onOpenTask={onOpenTask} />)

    await waitFor(() => {
      expect(screen.getByTestId('idea-empty-state')).toBeTruthy()
    })

    // Add a new idea
    fireEvent.change(screen.getByTestId('idea-new-title-input'), {
      target: { value: '调研多列概览页首屏性能' },
    })
    fireEvent.click(screen.getByTestId('idea-add-btn'))

    await waitFor(() => {
      expect(screen.getByTestId('idea-item-idea_1')).toBeTruthy()
    })
    expect(screen.getByTestId('idea-backlog-count').textContent).toBe('1 待调研')

    // Click promote -> transitions to promoting with revert fallback
    fireEvent.click(screen.getByTestId('idea-promote-btn-idea_1'))
    await waitFor(() => {
      expect(screen.getByTestId('idea-promoting-idea_1')).toBeTruthy()
      expect(screen.getByTestId('idea-revert-btn-idea_1')).toBeTruthy()
    })

    // Broker emits ideas_changed after create_task(ideaId) succeeds
    act(() => {
      mock.markPromoted('bot:starhive', 'idea_1', 'chat_explore_99')
    })

    // Immediately removed from inbox, moved to history, and task highlighted
    await waitFor(() => {
      expect(screen.queryByTestId('idea-item-idea_1')).toBeNull()
      expect(screen.getByTestId('idea-backlog-count').textContent).toBe('0 待调研')
      expect(screen.getByTestId('idea-tab-history').textContent).toContain('(1)')
      expect(screen.getByTestId('highlighted-tasks').textContent).toBe('chat_explore_99')
    })

    // Switch to history tab and click linked task chip
    fireEvent.click(screen.getByTestId('idea-tab-history'))
    const linkChip = await screen.findByTestId('idea-linked-task-idea_1')
    fireEvent.click(linkChip)
    expect(onOpenTask).toHaveBeenCalledWith('chat_explore_99', 'dev-local')
  })

  it('allows reverting a stuck promoting idea back to backlog', async () => {
    const mock = createMockIdeasConn([
      {
        id: 'idea_stuck',
        title: '卡住的派发中条目',
        priority: 'p0',
        status: 'promoting',
        promotingAt: Date.now() - 60_000,
        createdAt: Date.now() - 120_000,
        updatedAt: Date.now() - 60_000,
      },
    ])

    render(<Harness conn={mock.conn} botId="bot:starhive" />)

    const revertBtn = await screen.findByTestId('idea-revert-btn-idea_stuck')
    fireEvent.click(revertBtn)

    await waitFor(() => {
      expect(screen.getByTestId('idea-promote-btn-idea_stuck')).toBeTruthy()
    })
  })
})

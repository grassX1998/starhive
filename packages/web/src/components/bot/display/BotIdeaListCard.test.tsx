import {
  BOT_IDEA_TITLE_MAX_CHARS,
  createGenesisStarhiveBot,
  type BotIdeaItem,
} from '@starhive/protocol'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { ConnectionEvent } from '../../../conn/types'
import { PreviewOverlayScopeProvider } from '../../../layout/OverlayPortal'
import { BotDefaultOverviewPage } from './BotDefaultOverviewPage'
import { BotIdeaListCard } from './BotIdeaListCard'
import { formatIdeaErrorMessage, useBotIdeas, type BotIdeasConnection } from './useBotIdeas'
import { defaultTitleForIdeaImages, type IdeaImageBridge } from './useIdeaImages'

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
                    ...(input.images === null
                      ? { images: undefined }
                      : input.images !== undefined
                        ? { images: input.images }
                        : {}),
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
            ...(Array.isArray(input.images) && input.images.length > 0 ? { images: input.images } : {}),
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
        onClearError={state.clearError}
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

  it('does not regress promoted state when stale promoting RPC response resolves after ideas_changed', async () => {
    const initialIdea: BotIdeaItem = {
      id: 'idea_race',
      title: '竞态防倒退测试',
      priority: 'p0',
      status: 'backlog',
      createdAt: Date.now() - 10_000,
      updatedAt: Date.now() - 10_000,
    }
    const mock = createMockIdeasConn([initialIdea])
    let resolvePromote!: (value: { idea: BotIdeaItem; accepted: boolean; seq: number }) => void
    mock.conn.bot.ideas.promoteToTask = vi.fn(
      () =>
        new Promise<{ idea: BotIdeaItem; accepted: boolean; seq: number }>(resolve => {
          resolvePromote = resolve
        }),
    )

    render(<Harness conn={mock.conn} botId="bot:starhive" />)

    const promoteBtn = await screen.findByTestId('idea-promote-btn-idea_race')
    fireEvent.click(promoteBtn)

    // Broker's ideas_changed(promoted) arrives before promoteToTask RPC resolves
    act(() => {
      mock.markPromoted('bot:starhive', 'idea_race', 'chat_race_1')
    })

    await waitFor(() => {
      expect(screen.queryByTestId('idea-item-idea_race')).toBeNull()
      expect(screen.getByTestId('idea-tab-history').textContent).toContain('(1)')
    })

    // Stale RPC response with status:'promoting' resolves afterwards -> must NOT regress back to inbox
    await act(async () => {
      resolvePromote({
        idea: { ...initialIdea, status: 'promoting', promotingAt: Date.now() },
        accepted: true,
        seq: 1,
      })
      await Promise.resolve()
    })

    expect(screen.queryByTestId('idea-item-idea_race')).toBeNull()
    expect(screen.getByTestId('idea-backlog-count').textContent).toBe('0 待调研')
    expect(screen.getByTestId('idea-tab-history').textContent).toContain('(1)')
  })

  it('supports multiline composer, Cmd/Ctrl+Enter submit, notes fold, over-limit guard, and expand/collapse', async () => {
    const longTitle = '第一行需求说明\n第二行上下文\n第三行风险点\n第四行验收标准\n第五行补充说明'
    const mock = createMockIdeasConn([
      {
        id: 'idea_long',
        title: longTitle,
        notes: '多行备注内容',
        priority: 'p1',
        status: 'backlog',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ])

    render(<Harness conn={mock.conn} botId="bot:starhive" />)

    // Long item shows expand/collapse toggle
    const expandBtn = await screen.findByTestId('idea-expand-btn-idea_long')
    expect(expandBtn.textContent).toBe('展开全部')
    fireEvent.click(expandBtn)
    expect(expandBtn.textContent).toBe('收起')

    // Notes input is collapsed by default; toggle chip expands it
    expect(screen.queryByTestId('idea-new-notes-input')).toBeNull()
    fireEvent.click(screen.getByTestId('idea-toggle-notes-btn'))
    const notesInput = screen.getByTestId('idea-new-notes-input')
    fireEvent.change(notesInput, { target: { value: '关注点 A\n关注点 B' } })
    expect(screen.getByTestId('idea-toggle-notes-btn').textContent).toBe('备注 ✓')

    // Plain Enter does not submit; Ctrl+Enter submits
    const titleInput = screen.getByTestId('idea-new-title-input')
    fireEvent.change(titleInput, { target: { value: '多行 Idea\n第二行' } })
    fireEvent.keyDown(titleInput, { key: 'Enter' })
    expect(mock.conn.bot.ideas.upsert).not.toHaveBeenCalled()

    fireEvent.keyDown(titleInput, { key: 'Enter', ctrlKey: true })
    await waitFor(() => {
      expect(mock.conn.bot.ideas.upsert).toHaveBeenCalledWith(
        'bot:starhive',
        expect.objectContaining({
          title: '多行 Idea\n第二行',
          notes: '关注点 A\n关注点 B',
        }),
      )
    })

    // Over-limit blocks submit and displays friendly Chinese error + char counter
    fireEvent.change(titleInput, {
      target: { value: '超'.repeat(BOT_IDEA_TITLE_MAX_CHARS + 1) },
    })
    expect((screen.getByTestId('idea-add-btn') as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByTestId('idea-char-count').textContent).toBe(
      `${BOT_IDEA_TITLE_MAX_CHARS + 1}/${BOT_IDEA_TITLE_MAX_CHARS}`,
    )
    expect(screen.getByTestId('idea-error-bar').textContent).toContain('4,000')
  })

  it('sanitizes raw Zod JSON errors and clears error on close or input', () => {
    const rawZod = JSON.stringify([
      { code: 'too_big', path: ['title'], message: 'String must contain at most 4000 character(s)' },
    ])
    expect(formatIdeaErrorMessage(new Error(rawZod))).toBe(
      'Idea 内容最多支持 4,000 字，请精简后重试',
    )
  })

  it('renders Idea List as the rightmost column in BotDefaultOverviewPage', () => {
    const bot = createGenesisStarhiveBot('dev-local')
    render(
      <BotDefaultOverviewPage
        bot={bot}
        allBots={[bot]}
        devices={[]}
        scopedProjects={[]}
        allProjects={[]}
        hostManagedProjects={[]}
        hostName="local"
        hostOffline={false}
        subtasks={{ tasks: [], decisions: [], confirmations: [] }}
        unifiedFlows={[]}
        flowRuns={[]}
        crons={[]}
        triggers={[]}
        triggerTaskTitles={{}}
        canWrite
        busyAction={false}
        onCompressNow={async () => undefined}
        onFocusDecision={() => undefined}
        onOpenTaskById={() => undefined}
        onEnterTask={() => undefined}
        onUpsertFlow={async () => true}
        onToggleFlow={async () => true}
        onDeleteFlow={async () => true}
        onRunFlowNow={async () => true}
      />,
    )

    const cols = screen.getByTestId('bot-overview-columns')
    const childTestIds = Array.from(cols.children).map(el => el.getAttribute('data-testid'))
    expect(childTestIds).toEqual([
      'bot-overview-primary-col',
      'bot-overview-secondary-col',
      'bot-overview-ideas-col',
    ])
  })

  it('supports pure-image submission with default title, scoped OverlayPortal Lightbox, and edit image removal', async () => {
    expect(defaultTitleForIdeaImages([{ path: '/a.png', mimeType: 'image/png' }])).toBe(
      '图片想法（1 张截图）',
    )

    const mock = createMockIdeasConn([])
    let seq = 0
    const imageBridge: IdeaImageBridge = {
      uploadImage: vi.fn(async (file: File) => {
        seq += 1
        return {
          path: `/home/u/.cache/starhive/bot-ideas/bot_starhive-12345678/img-${seq}.png`,
          mimeType: 'image/png' as const,
          name: file.name || `shot-${seq}.png`,
        }
      }),
      loadImage: vi.fn(async path => `blob:mock-${path}`),
    }

    const scopedHost = document.createElement('div')
    scopedHost.setAttribute('data-testid', 'mock-right-pane-overlay-host')
    document.body.appendChild(scopedHost)

    try {
      function ImageHarness() {
        const state = useBotIdeas(mock.conn, 'bot:starhive', true)
        return (
          <PreviewOverlayScopeProvider container={scopedHost}>
            <BotIdeaListCard
              ideas={state.ideas}
              loading={state.loading}
              error={state.error}
              onClearError={state.clearError}
              promotingIds={state.promotingIds}
              projectOptions={[]}
              canWrite
              imageBridge={imageBridge}
              onUpsertIdea={state.upsertIdea}
              onDeleteIdea={state.deleteIdea}
              onPromoteIdea={state.promoteIdea}
            />
          </PreviewOverlayScopeProvider>
        )
      }

      render(<ImageHarness />)

      // Upload 2 images via hidden file input without entering any text
      const fileInput = screen.getByTestId('idea-image-file-input') as HTMLInputElement
      const file1 = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'first.png', {
        type: 'image/png',
      })
      const file2 = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'second.png', {
        type: 'image/png',
      })
      fireEvent.change(fileInput, { target: { files: [file1, file2] } })

      await waitFor(() => {
        const drafts = screen.getAllByTestId('idea-draft-image')
        expect(drafts).toHaveLength(2)
        expect(drafts.every(d => d.getAttribute('data-image-status') === 'ready')).toBe(true)
      })

      // Submit button enabled even when title is empty
      const addBtn = screen.getByTestId('idea-add-btn') as HTMLButtonElement
      expect(addBtn.disabled).toBe(false)
      fireEvent.click(addBtn)

      await waitFor(() => {
        expect(mock.conn.bot.ideas.upsert).toHaveBeenCalledWith(
          'bot:starhive',
          expect.objectContaining({
            title: '图片想法（2 张截图）',
            images: [
              expect.objectContaining({ name: 'first.png', mimeType: 'image/png' }),
              expect.objectContaining({ name: 'second.png', mimeType: 'image/png' }),
            ],
          }),
        )
      })

      // Display mode renders 2 thumbnails; clicking opens scoped Lightbox inside scopedHost
      const thumbs = await screen.findAllByTestId('idea-image-thumb')
      expect(thumbs).toHaveLength(2)
      fireEvent.click(thumbs[0]!)

      const lightbox = await screen.findByTestId('idea-image-lightbox')
      expect(lightbox.getAttribute('data-scoped')).toBe('true')
      expect(scopedHost.contains(lightbox)).toBe(true)
      expect(lightbox.textContent).toContain('1/2 · first.png')

      // ArrowRight switches to second image
      fireEvent.keyDown(window, { key: 'ArrowRight' })
      expect(lightbox.textContent).toContain('2/2 · second.png')

      // Escape closes Lightbox
      fireEvent.keyDown(window, { key: 'Escape' })
      await waitFor(() => {
        expect(screen.queryByTestId('idea-image-lightbox')).toBeNull()
      })

      // Inline edit: remove both images and save -> sends images: null
      fireEvent.click(screen.getByTestId('idea-edit-btn-idea_1'))
      const removeBtns = await screen.findAllByTestId('idea-draft-image-remove')
      expect(removeBtns).toHaveLength(2)
      fireEvent.click(removeBtns[0]!)
      fireEvent.click(screen.getByTestId('idea-draft-image-remove'))
      fireEvent.click(screen.getByTestId('idea-edit-save-idea_1'))

      await waitFor(() => {
        expect(mock.conn.bot.ideas.upsert).toHaveBeenLastCalledWith(
          'bot:starhive',
          expect.objectContaining({
            id: 'idea_1',
            images: null,
          }),
        )
      })
    } finally {
      scopedHost.remove()
    }
  })
})

import {
  DEFAULT_BOT_ATTENTION_POLICY,
  type BotDefinition,
  type BotListResponse,
} from '@starhive/protocol'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { PROJECT_UI } from './copy'
import { ACTIVE_KEY } from './state/persistence'
import { bytesToBase64 } from './conn/helpers'
import { makeDevice, makeSession } from './test/fixtures'
import { createFakeApi, renderApp, subscribe, waitForMain } from './test/harness'

vi.mock('./components/editor/MonacoPane', () => ({
  default: (props: { value?: string; onChange?: (value: string) => void }) => (
    <textarea
      aria-label="编辑器内容"
      value={props.value ?? ''}
      onChange={event => props.onChange?.(event.target.value)}
    />
  ),
}))

const PROJECT_A = '/home/alpha/projects/starhive'
const DEVICE = makeDevice({
  deviceId: 'd-1',
  hostname: 'alpha',
  home: '/home/alpha',
  caps: ['fs', 'git', 'chat'],
})
const PROJECT = { deviceId: 'd-1', path: PROJECT_A, addedAt: '2026-11-20T00:00:00.000Z' }

describe('鉴权失效', () => {
  it('鉴权失效回到登录页', async () => {
    const api = createFakeApi({ devices: [DEVICE], sessions: { 'd-1': [] } })
    renderApp(api)
    await waitForMain()

    const handler = api.setUnauthorizedHandler.mock.calls.at(-1)?.[0]
    expect(handler).toBeTypeOf('function')
    act(() => handler?.())

    expect(await screen.findByRole('heading', { name: '登录 starhive' })).toBeInTheDocument()
  })
})

describe('远端移除项目', () => {
  it('有未保存草稿时保留为本地游离工作区，内容仍可访问', async () => {
    const session = makeSession({ name: 'shell-a1b2c3-d4e5f6', kind: 'shell', cwd: PROJECT_A })
    const api = createFakeApi({
      devices: [DEVICE],
      sessions: { 'd-1': [session] },
      projects: [PROJECT],
    })
    const { sockets } = renderApp(api)
    await waitForMain()
    const socket = await subscribe(sockets, [DEVICE])

    // 打开项目里的文件并改出未保存内容。
    await waitFor(() => expect(socket.pending('fs.list')).toBeDefined())
    await act(async () => {
      socket.respond('fs.list', {
        entries: [{ name: 'a.ts', type: 'file', size: 9, mtimeMs: 1 }],
      })
    })
    await waitFor(() => expect(socket.pending('git.status')).toBeDefined())
    await act(async () => {
      socket.respond('git.status', { branch: 'main', ahead: 0, behind: 0, changes: [] })
    })

    fireEvent.click(await screen.findByText('a.ts'))
    await waitFor(() => expect(socket.pending('fs.stat')).toBeDefined())
    await act(async () => {
      socket.respond('fs.stat', {
        type: 'file',
        size: 9,
        mtimeMs: 1,
        mode: 0o644,
        isBinary: false,
        sha256: 'a'.repeat(64),
      })
    })
    await waitFor(() => expect(socket.pending('fs.read')).toBeDefined())
    await act(async () => {
      socket.respond('fs.read', {
        data: bytesToBase64(new TextEncoder().encode('const a=1')),
        eof: true,
        totalSize: 9,
      })
    })
    await waitFor(() => expect(socket.pending('fs.watch')).toBeDefined())
    await act(async () => {
      socket.respond('fs.watch', { watchId: 'w-1' })
    })
    fireEvent.change(await screen.findByLabelText('编辑器内容'), {
      target: { value: 'const a=2' },
    })

    act(() => socket.event('projects', { projects: [] }))

    const sidebar = screen.getByRole('complementary', { name: '设备与会话' })
    expect(await within(sidebar).findByText(PROJECT_UI.orphanGroup)).toBeInTheDocument()
    const orphan = within(sidebar)
      .getAllByRole('listitem')
      .find(row => row.title.includes(PROJECT_A))!
    expect(within(orphan).getByText('starhive')).toBeInTheDocument()
    // 草稿所在的编辑器保持挂载，内容没有丢。
    expect(screen.getByLabelText('编辑器内容')).toHaveValue('const a=2')

    fireEvent.click(orphan)
    expect(await screen.findByText(PROJECT_UI.removedBanner)).toBeInTheDocument()
    expect(screen.getByLabelText('编辑器内容')).toHaveValue('const a=2')
  })

  it('无持久化状态且存在 bot:starhive 时默认落到 Starhive Bot，不误落 device-workspace 草稿页', async () => {
    const hiddenWorkspace = {
      deviceId: 'd-1',
      path: '/home/alpha/.local/share/starhive-broker2/state/device-workspace',
      addedAt: '2026-11-19T00:00:00.000Z',
    }
    const api = createFakeApi({
      devices: [DEVICE],
      sessions: { 'd-1': [] },
      projects: [hiddenWorkspace, PROJECT],
    })
    const resolvers: Array<(value: BotListResponse) => void> = []
    api.bots.listBots.mockImplementation(
      () =>
        new Promise<BotListResponse>(resolve => {
          resolvers.push(resolve)
        }),
    )

    const { sockets } = renderApp(api)
    await waitForMain()
    await subscribe(sockets, [DEVICE])
    // 模拟 /api/projects 已先返回，/api/bots 稍后返回
    await waitFor(() => expect(api.listProjects).toHaveBeenCalled())
    expect(screen.queryByText('新建并行任务（延迟创建）')).toBeNull()

    const starhiveBot: BotDefinition = {
      id: 'bot:starhive',
      kind: 'starhive',
      name: 'Starhive',
      description: '全局主控助手',
      personaPrompt: '',
      hostDeviceId: 'd-1',
      scope: { mode: 'cluster' },
      attentionPolicy: DEFAULT_BOT_ATTENTION_POLICY,
      createdAt: 1,
      updatedAt: 1,
    }
    const botsPayload: BotListResponse = {
      bots: [starhiveBot],
      tags: { version: 1, deviceTags: {}, projectTags: {} },
    }
    await act(async () => {
      for (const resolve of resolvers.splice(0)) resolve(botsPayload)
    })

    expect(await screen.findByTestId('bot-workspace')).toBeInTheDocument()
    expect(screen.queryByText('新建并行任务（延迟创建）')).toBeNull()
    expect(window.sessionStorage.getItem(ACTIVE_KEY)).toBe(
      JSON.stringify({ type: 'bot', botId: 'bot:starhive' }),
    )
  })

  it('刷新时保留上次停留的 Scenario Bot 视图', async () => {
    window.sessionStorage.setItem(
      ACTIVE_KEY,
      JSON.stringify({ type: 'bot', botId: 'bot:scn_ops' }),
    )
    const api = createFakeApi({
      devices: [DEVICE],
      sessions: { 'd-1': [] },
      projects: [PROJECT],
    })
    api.bots.listBots.mockResolvedValue({
      bots: [
        {
          id: 'bot:starhive',
          kind: 'starhive',
          name: 'Starhive',
          description: '全局主控助手',
          personaPrompt: '',
          hostDeviceId: 'd-1',
          scope: { mode: 'cluster' },
          attentionPolicy: DEFAULT_BOT_ATTENTION_POLICY,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: 'bot:scn_ops',
          kind: 'scenario',
          name: '运维值守',
          description: '监控并处理节点告警',
          personaPrompt: '',
          hostDeviceId: 'd-1',
          scope: { mode: 'cluster' },
          attentionPolicy: DEFAULT_BOT_ATTENTION_POLICY,
          createdAt: 2,
          updatedAt: 2,
        },
      ],
      tags: { version: 1, deviceTags: {}, projectTags: {} },
    })

    const { sockets } = renderApp(api)
    await waitForMain()
    await subscribe(sockets, [DEVICE])

    const botWs = await screen.findByTestId('bot-workspace')
    expect(botWs).toHaveAttribute('data-bot-id', 'bot:scn_ops')
  })
})

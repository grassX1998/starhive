import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { PROJECT_UI } from './copy'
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
})

import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { bytesToBase64 } from './conn/UiConnection'
import { makeDevice } from './test/fixtures'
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

const DEVICE = makeDevice({
  deviceId: 'd-1',
  hostname: 'alpha',
  home: '/srv/app',
  caps: ['fs', 'git', 'chat'],
})

describe('App：打开文件夹与编辑器标签', () => {
  it('侧栏文件夹一步打开编辑器标签，关闭未保存标签前确认', async () => {
    const api = createFakeApi({ devices: [DEVICE], sessions: { 'd-1': [] } })
    const { sockets } = renderApp(api)
    await waitForMain()
    const socket = await subscribe(sockets, [DEVICE])

    const sidebar = screen.getByRole('complementary', { name: '设备与会话' })
    const bar = within(sidebar).getByRole('group', { name: 'alpha 的快捷新建' })
    fireEvent.click(within(bar).getByRole('button', { name: /文件夹/ }))

    await waitFor(() => expect(socket.pending('fs.list')).toBeDefined())
    expect(socket.pending('fs.list')?.body).toMatchObject({ deviceId: 'd-1', path: '/srv/app' })
    await act(async () => {
      socket.respond('fs.list', {
        entries: [{ name: 'a.ts', type: 'file', size: 9, mtimeMs: 1 }],
      })
    })
    await waitFor(() => expect(socket.pending('git.status')).toBeDefined())
    await act(async () => {
      socket.respond('git.status', { branch: 'main', ahead: 0, behind: 0, changes: [] })
    })

    const tab = await screen.findByRole('tab', { name: /app/ })
    expect(tab).toHaveTextContent('app')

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

    const editor = await screen.findByLabelText('编辑器内容')
    fireEvent.change(editor, { target: { value: 'const a=2' } })
    await waitFor(() => expect(tab).toHaveTextContent('app'))

    fireEvent.click(screen.getByRole('button', { name: '关闭标签 app' }))
    const dialog = await screen.findByRole('dialog', { name: '关闭文件夹' })
    expect(within(dialog).getByText('「app」还有未保存的更改')).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: '不保存' }))
    await waitFor(() => expect(screen.queryByRole('tab', { name: /app/ })).not.toBeInTheDocument())
  })
})

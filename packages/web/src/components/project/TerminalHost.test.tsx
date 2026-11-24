import { Terminal } from '@xterm/xterm'
import { act, render, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { UiConnection } from '../../conn/UiConnection'
import type { TerminalTab } from '../../state/appState'
import { TerminalHost } from './TerminalHost'

function makeConnection(): UiConnection {
  return {
    subscribe: () => () => undefined,
    writeTerminal: vi.fn(),
    resizeTerminal: vi.fn(),
    addTerminal: vi.fn(),
    attachTerminal: vi.fn(),
    detachTerminal: vi.fn(),
  } as unknown as UiConnection
}

function makeTab(): TerminalTab {
  return {
    type: 'terminal',
    key: 'terminal\u0000d-1\u0000s-1',
    deviceId: 'd-1',
    session: 's-1',
    kind: 'shell',
    cwd: '/r',
    displayName: 'Shell',
    status: 'ok',
    channel: 1,
  }
}

/** 等 effect 里 setTimeout(0) 的 fit / focus 排空。 */
async function flush(): Promise<void> {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0))
  })
}

describe('TerminalHost 挂载策略', () => {
  it('不可见时不实例化 xterm，也不 attach', async () => {
    const open = vi.spyOn(Terminal.prototype, 'open')
    const connection = makeConnection()
    render(<TerminalHost tab={makeTab()} connection={connection} visible={false} />)
    await flush()
    expect(open).not.toHaveBeenCalled()
    expect(connection.attachTerminal).not.toHaveBeenCalled()
    open.mockRestore()
  })

  it('可见时才创建 xterm 并 attach；切走即 detach', async () => {
    const open = vi.spyOn(Terminal.prototype, 'open')
    const connection = makeConnection()
    const { rerender } = render(
      <TerminalHost tab={makeTab()} connection={connection} visible />,
    )
    await waitFor(() => expect(open).toHaveBeenCalledTimes(1))
    await flush()
    expect(connection.addTerminal).toHaveBeenCalledWith({
      key: 'terminal\u0000d-1\u0000s-1',
      deviceId: 'd-1',
      session: 's-1',
      cols: 80,
      rows: 24,
    })
    expect(connection.attachTerminal).toHaveBeenCalledWith('terminal\u0000d-1\u0000s-1')

    rerender(<TerminalHost tab={makeTab()} connection={connection} visible={false} />)
    await flush()
    expect(connection.detachTerminal).toHaveBeenCalledWith('terminal\u0000d-1\u0000s-1')
    open.mockRestore()
  })

  it('重新可见时重新 attach，但不复用旧实例', async () => {
    const open = vi.spyOn(Terminal.prototype, 'open')
    const connection = makeConnection()
    const { rerender } = render(
      <TerminalHost tab={makeTab()} connection={connection} visible />,
    )
    await waitFor(() => expect(open).toHaveBeenCalledTimes(1))
    await flush()
    rerender(<TerminalHost tab={makeTab()} connection={connection} visible={false} />)
    await flush()
    rerender(<TerminalHost tab={makeTab()} connection={connection} visible />)
    await waitFor(() => expect(open).toHaveBeenCalledTimes(2))
    await flush()
    expect(connection.attachTerminal).toHaveBeenCalledTimes(2)
    open.mockRestore()
  })

  it('可见期间的显式聚焦请求单独生效', async () => {
    const focus = vi.spyOn(Terminal.prototype, 'focus')
    const connection = makeConnection()
    const { rerender } = render(
      <TerminalHost tab={makeTab()} connection={connection} visible focusRequest={0} />,
    )
    await waitFor(() => expect(focus).toHaveBeenCalledTimes(1))
    await flush()

    rerender(<TerminalHost tab={makeTab()} connection={connection} visible focusRequest={1} />)
    await waitFor(() => expect(focus).toHaveBeenCalledTimes(2))
    await flush()
    focus.mockRestore()
  })
})

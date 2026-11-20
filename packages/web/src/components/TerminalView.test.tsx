import { Terminal } from '@xterm/xterm'
import { act, render } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { UiConnection } from '../conn/UiConnection'
import type { TerminalTab } from '../state/appState'
import { TerminalView } from './TerminalView'

function makeConnection(): UiConnection {
  return {
    subscribe: () => () => undefined,
    writeTerminal: vi.fn(),
    resizeTerminal: vi.fn(),
    attachTerminal: vi.fn(),
    detachTerminal: vi.fn(),
  } as unknown as UiConnection
}

function makeTab(status: TerminalTab['status']): TerminalTab {
  return {
    type: 'terminal',
    key: 'terminal\u0000d-1\u0000s-1',
    deviceId: 'd-1',
    session: 's-1',
    kind: 'shell',
    cwd: '/r',
    displayName: 'Shell',
    status,
    channel: status === 'ok' ? 1 : null,
  }
}

/** 等 effect 里 setTimeout(0) 的 fit / focus 排空。 */
async function flush(): Promise<void> {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0))
  })
}

describe('TerminalView 焦点', () => {
  it('重连成功（status 变化）不再自动聚焦', async () => {
    const focus = vi.spyOn(Terminal.prototype, 'focus')
    const connection = makeConnection()
    const { rerender } = render(
      <TerminalView tab={makeTab('ok')} active connection={connection} />,
    )
    await flush()
    expect(focus).toHaveBeenCalledTimes(1)

    rerender(<TerminalView tab={makeTab('reconnecting')} active connection={connection} />)
    rerender(<TerminalView tab={makeTab('ok')} active connection={connection} />)
    await flush()
    expect(focus).toHaveBeenCalledTimes(1)
    focus.mockRestore()
  })

  it('切到终端标签（active 变 true）时聚焦', async () => {
    const focus = vi.spyOn(Terminal.prototype, 'focus')
    const connection = makeConnection()
    const { rerender } = render(
      <TerminalView tab={makeTab('ok')} active={false} connection={connection} />,
    )
    await flush()
    expect(focus).not.toHaveBeenCalled()

    rerender(<TerminalView tab={makeTab('ok')} active connection={connection} />)
    await flush()
    expect(focus).toHaveBeenCalledTimes(1)
    focus.mockRestore()
  })
})

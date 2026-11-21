import { FitAddon } from '@xterm/addon-fit'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { Terminal } from '@xterm/xterm'
import { act, fireEvent, render } from '@testing-library/react'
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

describe('TerminalView：尺寸上报', () => {
  it('容器没有布局盒时不 fit，也不发尺寸（避免隐藏终端缩小 tmux 共享窗口）', async () => {
    const fit = vi.spyOn(FitAddon.prototype, 'fit')
    const connection = makeConnection()
    render(<TerminalView tab={makeTab('ok')} active connection={connection} />)
    await flush()

    expect(fit).not.toHaveBeenCalled()
    expect(connection.resizeTerminal).not.toHaveBeenCalled()
    fit.mockRestore()
  })

  it('获得焦点时重新 fit 并上报当前尺寸（让正在使用的窗口夺回尺寸控制权）', async () => {
    const offsetParent = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetParent')
    const rect = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockReturnValue({ width: 800, height: 400 } as DOMRect)
    Object.defineProperty(HTMLElement.prototype, 'offsetParent', {
      configurable: true,
      get: () => document.body,
    })
    const fit = vi.spyOn(FitAddon.prototype, 'fit')
    const connection = makeConnection()
    try {
      const { container } = render(
        <TerminalView tab={makeTab('ok')} active connection={connection} />,
      )
      await flush()
      expect(connection.resizeTerminal).toHaveBeenCalled()
      const before = vi.mocked(connection.resizeTerminal).mock.calls.length
      fit.mockClear()

      const host = container.querySelector('.terminal-fit')
      if (host === null) throw new Error('terminal host missing')
      fireEvent.focusIn(host)

      expect(fit).toHaveBeenCalledTimes(1)
      expect(vi.mocked(connection.resizeTerminal).mock.calls.length).toBe(before + 1)
    } finally {
      fit.mockRestore()
      rect.mockRestore()
      if (offsetParent === undefined) delete (HTMLElement.prototype as { offsetParent?: unknown }).offsetParent
      else Object.defineProperty(HTMLElement.prototype, 'offsetParent', offsetParent)
    }
  })
})

describe('TerminalView 字符宽度', () => {
  it('加载 Unicode 11 宽度表，与设备 tmux 的字符宽度一致', async () => {
    const loadAddon = vi.spyOn(Terminal.prototype, 'loadAddon')
    render(<TerminalView tab={makeTab('ok')} active connection={makeConnection()} />)
    await flush()
    expect(loadAddon.mock.calls.some(([addon]) => addon instanceof Unicode11Addon)).toBe(true)
    loadAddon.mockRestore()
  })
})

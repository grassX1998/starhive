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

describe('TerminalView 字符宽度与设备查询拦截', () => {
  it('加载 Unicode 11 宽度表，与设备 tmux 的字符宽度一致', async () => {
    const loadAddon = vi.spyOn(Terminal.prototype, 'loadAddon')
    render(<TerminalView tab={makeTab('ok')} active connection={makeConnection()} />)
    await flush()
    expect(loadAddon.mock.calls.some(([addon]) => addon instanceof Unicode11Addon)).toBe(true)
    loadAddon.mockRestore()
  })

  it('拦截 DA1/DA2 设备属性查询与远端鼠标追踪模式，但放行非鼠标私有模式', async () => {
    const registered: Array<{
      id: { prefix?: string; final: string }
      handler: (params: number[]) => boolean
    }> = []
    const disposed: Array<{ prefix?: string; final: string }> = []
    const openSpy = vi.spyOn(Terminal.prototype, 'open').mockImplementation(function (this: Terminal) {
      vi.spyOn(this.parser, 'registerCsiHandler').mockImplementation((id, handler) => {
        const key = id as { prefix?: string; final: string }
        registered.push({ id: key, handler: params => Boolean(handler(params)) })
        return {
          dispose: () => {
            disposed.push(key)
          },
        }
      })
    })
    try {
      const { unmount } = render(
        <TerminalView tab={makeTab('ok')} active connection={makeConnection()} />,
      )
      await flush()
      expect(registered.map(item => item.id)).toEqual([
        { final: 'c' },
        { prefix: '>', final: 'c' },
        { prefix: '?', final: 'h' },
        { prefix: '?', final: 'l' },
      ])
      // DA1 / DA2 始终吞掉
      expect(registered[0]?.handler([])).toBe(true)
      expect(registered[1]?.handler([])).toBe(true)
      // tmux mouse on（?1000h/?1002h/?1006h）被拦截，保留 xterm 原生选区；?1049h 等非鼠标模式放行。
      expect(registered[2]?.handler([1000])).toBe(true)
      expect(registered[2]?.handler([1049])).toBe(false)
      expect(registered[3]?.handler([1000])).toBe(true)
      expect(registered[3]?.handler([2004])).toBe(false)

      unmount()
      expect(disposed).toEqual([
        { final: 'c' },
        { prefix: '>', final: 'c' },
        { prefix: '?', final: 'h' },
        { prefix: '?', final: 'l' },
      ])
    } finally {
      openSpy.mockRestore()
    }
  })
})

describe('TerminalView 复制、OSC 52、滚轮桥接与右键菜单', () => {
  it('拦截 tmux 鼠标模式后把滚轮按 SGR 转发给终端', async () => {
    let mouseSetHandler: ((params: number[]) => boolean) | undefined
    let wheelHandler: ((event: WheelEvent) => boolean) | undefined
    const openSpy = vi.spyOn(Terminal.prototype, 'open').mockImplementation(function (this: Terminal) {
      vi.spyOn(this.parser, 'registerCsiHandler').mockImplementation((id, handler) => {
        const key = id as { prefix?: string; final: string }
        if (key.prefix === '?' && key.final === 'h') {
          mouseSetHandler = params => Boolean(handler(params))
        }
        return { dispose: () => undefined }
      })
      vi.spyOn(this, 'attachCustomWheelEventHandler').mockImplementation(handler => {
        wheelHandler = handler
      })
    })
    const connection = makeConnection()
    try {
      render(<TerminalView tab={makeTab('ok')} active connection={connection} />)
      await flush()
      expect(mouseSetHandler).toBeDefined()
      expect(wheelHandler).toBeDefined()

      // 模拟 tmux 发送 ?1006h 与 ?1000h
      expect(mouseSetHandler?.([1006])).toBe(true)
      expect(mouseSetHandler?.([1000])).toBe(true)

      const preventDefault = vi.fn()
      const handled = wheelHandler?.({
        deltaY: -3,
        deltaMode: 1,
        clientX: 0,
        clientY: 0,
        shiftKey: false,
        altKey: false,
        ctrlKey: false,
        preventDefault,
      } as unknown as WheelEvent)
      expect(handled).toBe(false)
      expect(preventDefault).toHaveBeenCalledTimes(1)
      expect(connection.writeTerminal).toHaveBeenCalledWith(makeTab('ok').key, '\x1b[<64;1;1M')
    } finally {
      openSpy.mockRestore()
    }
  })

  it('接收 OSC 52 UTF-8 文本写入剪贴板；异步失败时可由 ⌘C 同步补写', async () => {
    let osc52Handler: ((data: string) => boolean | Promise<boolean>) | undefined
    let keyHandler: ((event: KeyboardEvent) => boolean) | undefined
    const openSpy = vi.spyOn(Terminal.prototype, 'open').mockImplementation(function (this: Terminal) {
      vi.spyOn(this.parser, 'registerOscHandler').mockImplementation((ident, handler) => {
        if (ident === 52) osc52Handler = handler
        return { dispose: () => undefined }
      })
      vi.spyOn(this, 'attachCustomKeyEventHandler').mockImplementation(handler => {
        keyHandler = handler
      })
    })
    const originalPlatform = Object.getOwnPropertyDescriptor(navigator, 'platform')
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    const writeText = vi
      .fn()
      .mockRejectedValueOnce(new Error('NotAllowedError'))
      .mockResolvedValueOnce(undefined)
    Object.defineProperty(navigator, 'platform', { configurable: true, value: 'MacIntel' })
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    try {
      render(<TerminalView tab={makeTab('ok')} active connection={makeConnection()} />)
      await flush()
      expect(osc52Handler).toBeDefined()
      expect(keyHandler).toBeDefined()

      const payload = Buffer.from('你好 starhive', 'utf8').toString('base64')
      expect(osc52Handler?.(`c;${payload}`)).toBe(true)
      await flush()
      expect(writeText).toHaveBeenNthCalledWith(1, '你好 starhive')

      // 首次异步写入被拒后，用户按 ⌘C 在同步手势内完成补写。
      const preventDefault = vi.fn()
      const passThrough = keyHandler?.({
        type: 'keydown',
        code: 'KeyC',
        metaKey: true,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        preventDefault,
      } as unknown as KeyboardEvent)
      expect(passThrough).toBe(false)
      expect(preventDefault).toHaveBeenCalledTimes(1)
      await flush()
      expect(writeText).toHaveBeenNthCalledWith(2, '你好 starhive')
    } finally {
      openSpy.mockRestore()
      if (originalPlatform === undefined) Reflect.deleteProperty(navigator, 'platform')
      else Object.defineProperty(navigator, 'platform', originalPlatform)
      if (originalClipboard === undefined) Reflect.deleteProperty(navigator, 'clipboard')
      else Object.defineProperty(navigator, 'clipboard', originalClipboard)
    }
  })

  it('右键菜单支持复制选区、粘贴剪贴板与全选，无选区时禁用复制', async () => {
    const hasSelection = vi.spyOn(Terminal.prototype, 'hasSelection').mockReturnValue(false)
    const getSelection = vi.spyOn(Terminal.prototype, 'getSelection').mockReturnValue('')
    const paste = vi.spyOn(Terminal.prototype, 'paste')
    const selectAll = vi.spyOn(Terminal.prototype, 'selectAll')
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    const writeText = vi.fn().mockResolvedValue(undefined)
    const readText = vi.fn().mockResolvedValue('ls -la')
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText, readText },
    })
    try {
      const { container, getByRole } = render(
        <TerminalView tab={makeTab('ok')} active connection={makeConnection()} />,
      )
      await flush()
      const pane = container.querySelector('.terminal-pane')
      if (pane === null) throw new Error('terminal pane missing')

      // 无选区右键：「复制」禁用，「粘贴」可用。
      fireEvent.contextMenu(pane, { clientX: 120, clientY: 80 })
      const copyItemDisabled = getByRole('menuitem', { name: /复制/ })
      expect(copyItemDisabled).toBeDisabled()
      const pasteItem = getByRole('menuitem', { name: /粘贴/ })
      expect(pasteItem).not.toBeDisabled()
      fireEvent.click(pasteItem)
      await flush()
      expect(readText).toHaveBeenCalledTimes(1)
      expect(paste).toHaveBeenCalledWith('ls -la')

      // 有选区右键：「复制」可用并写入选区文本。
      hasSelection.mockReturnValue(true)
      getSelection.mockReturnValue('selected output')
      fireEvent.contextMenu(pane, { clientX: 160, clientY: 90 })
      const copyItem = getByRole('menuitem', { name: /复制/ })
      expect(copyItem).not.toBeDisabled()
      fireEvent.click(copyItem)
      await flush()
      expect(writeText).toHaveBeenCalledWith('selected output')

      // 「全选」调用 terminal.selectAll()
      fireEvent.contextMenu(pane, { clientX: 160, clientY: 90 })
      fireEvent.click(getByRole('menuitem', { name: /全选/ }))
      expect(selectAll).toHaveBeenCalledTimes(1)
    } finally {
      hasSelection.mockRestore()
      getSelection.mockRestore()
      paste.mockRestore()
      selectAll.mockRestore()
      if (originalClipboard === undefined) Reflect.deleteProperty(navigator, 'clipboard')
      else Object.defineProperty(navigator, 'clipboard', originalClipboard)
    }
  })
})

describe('TerminalView 挂载顺序与重连重置', () => {
  it('容器有真实布局尺寸时先 fit 上报尺寸再 attachTerminal（避免 80x24 挤压 tmux）', async () => {
    const offsetParent = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetParent')
    const rect = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockReturnValue({ width: 800, height: 400 } as DOMRect)
    Object.defineProperty(HTMLElement.prototype, 'offsetParent', {
      configurable: true,
      get: () => document.body,
    })
    const order: string[] = []
    const fit = vi.spyOn(FitAddon.prototype, 'fit').mockImplementation(() => {
      order.push('fit')
    })
    const connection = makeConnection()
    vi.mocked(connection.resizeTerminal).mockImplementation(() => {
      order.push('resize')
    })
    vi.mocked(connection.attachTerminal).mockImplementation(() => {
      order.push('attach')
    })
    try {
      render(<TerminalView tab={makeTab('ok')} active connection={connection} />)
      await flush()
      expect(order.slice(0, 3)).toEqual(['fit', 'resize', 'attach'])
    } finally {
      fit.mockRestore()
      rect.mockRestore()
      if (offsetParent === undefined) delete (HTMLElement.prototype as { offsetParent?: unknown }).offsetParent
      else Object.defineProperty(HTMLElement.prototype, 'offsetParent', offsetParent)
    }
  })

  it('断线重连重新绑定通道时先 reset xterm，首次 attach 不 reset', async () => {
    const listeners = new Set<(event: unknown) => void>()
    const connection = {
      ...makeConnection(),
      subscribe: (listener: (event: unknown) => void) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    } as unknown as UiConnection
    const reset = vi.spyOn(Terminal.prototype, 'reset')
    const key = makeTab('connecting').key
    try {
      render(<TerminalView tab={makeTab('connecting')} active connection={connection} />)
      await flush()

      // 首次 attach 成功：全新终端无需 reset。
      for (const listener of listeners) {
        listener({ type: 'terminal', key, status: 'ok', channel: 1 })
      }
      expect(reset).not.toHaveBeenCalled()

      // 断线后重连再次 ok（哪怕通道号复用为 1）：必须先 reset 清掉旧屏幕与滚动区。
      for (const listener of listeners) {
        listener({ type: 'terminal', key, status: 'reconnecting' })
      }
      for (const listener of listeners) {
        listener({ type: 'terminal', key, status: 'ok', channel: 1 })
      }
      expect(reset).toHaveBeenCalledTimes(1)
    } finally {
      reset.mockRestore()
    }
  })
})

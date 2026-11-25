import { describe, expect, it, vi } from 'vitest'

import {
  copyTextToClipboard,
  createTerminalMouseBridge,
  decodeOsc52Text,
  evaluateTerminalShortcut,
  readTextFromClipboard,
} from './terminalClipboard'

function toBase64Utf8(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64')
}

describe('decodeOsc52Text', () => {
  it('按 UTF-8 正确解码 ASCII、中文与 emoji', () => {
    expect(decodeOsc52Text(`c;${toBase64Utf8('hello world')}`)).toBe('hello world')
    expect(decodeOsc52Text(`;${toBase64Utf8('你好，终端 🚀')}`)).toBe('你好，终端 🚀')
    // 兼容折行 base64
    const b64 = toBase64Utf8('line1\nline2')
    expect(decodeOsc52Text(`c;${b64.slice(0, 4)}\n${b64.slice(4)}`)).toBe('line1\nline2')
  })

  it('拒绝剪贴板读取查询（?）、空负载与非法 base64', () => {
    expect(decodeOsc52Text('c;?')).toBeNull()
    expect(decodeOsc52Text(';?')).toBeNull()
    expect(decodeOsc52Text('c;')).toBeNull()
    expect(decodeOsc52Text('invalid-no-semicolon')).toBeNull()
    expect(decodeOsc52Text('c;%%%not-base64%%%')).toBeNull()
  })
})

describe('evaluateTerminalShortcut', () => {
  const base = {
    type: 'keydown',
    code: 'KeyC',
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    mac: false,
    hasSelection: false,
    hasPendingOscCopy: false,
  }

  it('macOS：⌘C 在有选区或待补写 OSC 52 时复制，Ctrl+C 保持放行发 SIGINT', () => {
    expect(evaluateTerminalShortcut({ ...base, mac: true, metaKey: true, hasSelection: true })).toBe(
      'copy',
    )
    expect(
      evaluateTerminalShortcut({ ...base, mac: true, metaKey: true, hasPendingOscCopy: true }),
    ).toBe('copy')
    expect(evaluateTerminalShortcut({ ...base, mac: true, metaKey: true })).toBeNull()
    expect(evaluateTerminalShortcut({ ...base, mac: true, ctrlKey: true, hasSelection: true })).toBeNull()
  })

  it('Win/Linux：Ctrl+Shift+C 复制，Ctrl+C 仅在有选区时复制并清选区，Ctrl+Shift+V 走原生粘贴', () => {
    expect(evaluateTerminalShortcut({ ...base, ctrlKey: true, shiftKey: true })).toBe('copy')
    expect(evaluateTerminalShortcut({ ...base, ctrlKey: true, hasSelection: true })).toBe(
      'copy-and-clear',
    )
    expect(evaluateTerminalShortcut({ ...base, ctrlKey: true, hasSelection: false })).toBeNull()
    expect(
      evaluateTerminalShortcut({ ...base, code: 'KeyV', ctrlKey: true, shiftKey: true }),
    ).toBe('paste-native')
    expect(evaluateTerminalShortcut({ ...base, type: 'keyup', ctrlKey: true, shiftKey: true })).toBeNull()
  })
})

describe('createTerminalMouseBridge', () => {
  const rect = { left: 100, top: 50, width: 800, height: 480 }

  it('拦截 tmux 鼠标追踪与编码模式，但不拦截 alternate screen / bracketed paste 等其他私有模式', () => {
    const bridge = createTerminalMouseBridge()
    expect(bridge.isRemoteMouseActive()).toBe(false)

    expect(bridge.handlePrivateModeSet([1049])).toBe(false)
    expect(bridge.handlePrivateModeSet([2004])).toBe(false)
    expect(bridge.handlePrivateModeSet([1049, 1000])).toBe(false)
    expect(bridge.isRemoteMouseActive()).toBe(false)

    expect(bridge.handlePrivateModeSet([1006])).toBe(true)
    expect(bridge.handlePrivateModeSet([1000])).toBe(true)
    expect(bridge.handlePrivateModeSet([1002])).toBe(true)
    expect(bridge.isRemoteMouseActive()).toBe(true)

    expect(bridge.handlePrivateModeReset([1000, 1002])).toBe(true)
    expect(bridge.isRemoteMouseActive()).toBe(false)
  })

  it('远端激活鼠标后把滚轮编码为 SGR / X10 序列，并平滑处理触控板微滚', () => {
    const bridge = createTerminalMouseBridge()
    // 未激活时不拦截，交给 xterm 默认滚动。
    expect(
      bridge.encodeWheelEvent(
        { deltaY: -100, deltaMode: 0, clientX: 200, clientY: 150, shiftKey: false, altKey: false, ctrlKey: false },
        rect,
        80,
        24,
      ),
    ).toBeNull()

    bridge.handlePrivateModeSet([1006, 1000, 1002])
    // 整行向下滚动：button=65
    expect(
      bridge.encodeWheelEvent(
        { deltaY: 3, deltaMode: 1, clientX: 100, clientY: 50, shiftKey: false, altKey: false, ctrlKey: false },
        rect,
        80,
        24,
      ),
    ).toBe('\x1b[<65;1;1M')
    // 整行向上滚动：button=64
    expect(
      bridge.encodeWheelEvent(
        { deltaY: -3, deltaMode: 1, clientX: 500, clientY: 290, shiftKey: false, altKey: false, ctrlKey: false },
        rect,
        80,
        24,
      ),
    ).toBe('\x1b[<64;41;13M')

    // 触控板微滚：单次 10px 折算 10/20*0.3=0.15 行，尚未满 1 步先消费返回空串。
    expect(
      bridge.encodeWheelEvent(
        { deltaY: -10, deltaMode: 0, clientX: 100, clientY: 50, shiftKey: false, altKey: false, ctrlKey: false },
        rect,
        80,
        24,
      ),
    ).toBe('')

    // 关闭 SGR 后退化为 X10 编码；reset 清空所有状态。
    bridge.handlePrivateModeReset([1006])
    const x10 = bridge.encodeWheelEvent(
      { deltaY: -1, deltaMode: 1, clientX: 100, clientY: 50, shiftKey: false, altKey: false, ctrlKey: false },
      rect,
      80,
      24,
    )
    expect(x10).toBe(`\x1b[M${String.fromCharCode(32 + 64, 33, 33)}`)

    bridge.reset()
    expect(bridge.isRemoteMouseActive()).toBe(false)
  })
})

describe('剪贴板读写兜底', () => {
  it('优先调用 navigator.clipboard.writeText，失败时回退 document.execCommand("copy")', async () => {
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    const originalExecCommand = Object.getOwnPropertyDescriptor(document, 'execCommand')
    const writeText = vi.fn().mockResolvedValue(undefined)
    const readText = vi.fn().mockResolvedValue('from clipboard')
    const execCommand = vi.fn().mockReturnValue(true)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText, readText },
    })
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: execCommand,
    })
    try {
      expect(await copyTextToClipboard('hello')).toBe(true)
      expect(writeText).toHaveBeenCalledWith('hello')
      expect(execCommand).not.toHaveBeenCalled()

      writeText.mockRejectedValueOnce(new Error('NotAllowedError'))
      expect(await copyTextToClipboard('fallback')).toBe(true)
      expect(execCommand).toHaveBeenCalledWith('copy')

      expect(await readTextFromClipboard()).toBe('from clipboard')
    } finally {
      if (originalClipboard === undefined) Reflect.deleteProperty(navigator, 'clipboard')
      else Object.defineProperty(navigator, 'clipboard', originalClipboard)
      if (originalExecCommand === undefined) Reflect.deleteProperty(document, 'execCommand')
      else Object.defineProperty(document, 'execCommand', originalExecCommand)
    }
  })
})

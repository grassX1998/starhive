import { afterEach, describe, expect, it, vi } from 'vitest'

import { copyTextToClipboard, copyWithExecCommand, readTextFromClipboard } from './clipboard'

const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
const originalExecCommand = Object.getOwnPropertyDescriptor(document, 'execCommand')
const originalSecureContext = Object.getOwnPropertyDescriptor(window, 'isSecureContext')

afterEach(() => {
  if (originalClipboard === undefined) Reflect.deleteProperty(navigator, 'clipboard')
  else Object.defineProperty(navigator, 'clipboard', originalClipboard)

  if (originalExecCommand === undefined) Reflect.deleteProperty(document, 'execCommand')
  else Object.defineProperty(document, 'execCommand', originalExecCommand)

  if (originalSecureContext === undefined) Reflect.deleteProperty(window, 'isSecureContext')
  else Object.defineProperty(window, 'isSecureContext', originalSecureContext)

  document.body.innerHTML = ''
})

describe('clipboard 工具', () => {
  it('安全上下文下优先调用 navigator.clipboard.writeText，成功时不走 execCommand', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    const execCommand = vi.fn().mockReturnValue(true)
    Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true })
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    Object.defineProperty(document, 'execCommand', { configurable: true, value: execCommand })

    expect(await copyTextToClipboard('echo ok')).toBe(true)
    expect(writeText).toHaveBeenCalledWith('echo ok')
    expect(execCommand).not.toHaveBeenCalled()
  })

  it('navigator.clipboard.writeText 被拒绝时自动回退到 execCommand("copy")', async () => {
    const writeText = vi.fn().mockRejectedValue(new DOMException('Denied', 'NotAllowedError'))
    const execCommand = vi.fn().mockReturnValue(true)
    Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true })
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    Object.defineProperty(document, 'execCommand', { configurable: true, value: execCommand })

    expect(await copyTextToClipboard('scutil --proxy')).toBe(true)
    expect(writeText).toHaveBeenCalledWith('scutil --proxy')
    expect(execCommand).toHaveBeenCalledWith('copy')
  })

  it('非安全上下文（如 HTTP IP）跳过 writeText 直接使用 execCommand("copy")', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    const execCommand = vi.fn().mockReturnValue(true)
    Object.defineProperty(window, 'isSecureContext', { configurable: true, value: false })
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    Object.defineProperty(document, 'execCommand', { configurable: true, value: execCommand })

    expect(await copyTextToClipboard('http-fallback')).toBe(true)
    expect(writeText).not.toHaveBeenCalled()
    expect(execCommand).toHaveBeenCalledWith('copy')
  })

  it('navigator.clipboard 缺失且 execCommand 也失败时返回 false，空文本返回 false', async () => {
    Reflect.deleteProperty(navigator, 'clipboard')
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: vi.fn().mockReturnValue(false),
    })

    expect(await copyTextToClipboard('fail')).toBe(false)
    expect(await copyTextToClipboard('')).toBe(false)
  })

  it('execCommand 兜底会恢复原有焦点与文本选区，且不残留临时 textarea', () => {
    const button = document.createElement('button')
    const paragraph = document.createElement('p')
    paragraph.textContent = 'existing selection'
    document.body.append(button, paragraph)
    button.focus()

    const range = document.createRange()
    range.setStart(paragraph.firstChild!, 0)
    range.setEnd(paragraph.firstChild!, 8)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)

    let copiedValue = ''
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: vi.fn(() => {
        const active = document.activeElement as HTMLTextAreaElement | null
        copiedValue = active?.value ?? ''
        return true
      }),
    })

    expect(copyWithExecCommand('copied code')).toBe(true)
    expect(copiedValue).toBe('copied code')
    expect(document.querySelector('textarea')).toBeNull()
    expect(document.activeElement).toBe(button)
    expect(window.getSelection()?.toString()).toBe('existing')
  })

  it('readTextFromClipboard 在不可用或报错时返回 null', async () => {
    Reflect.deleteProperty(navigator, 'clipboard')
    expect(await readTextFromClipboard()).toBeNull()

    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { readText: vi.fn().mockRejectedValue(new Error('denied')) },
    })
    expect(await readTextFromClipboard()).toBeNull()

    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { readText: vi.fn().mockResolvedValue('hello') },
    })
    expect(await readTextFromClipboard()).toBe('hello')
  })
})

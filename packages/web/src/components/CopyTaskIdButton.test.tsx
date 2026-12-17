import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { CopyTaskIdButton } from './CopyTaskIdButton'

describe('CopyTaskIdButton', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('copies taskId via Clipboard API, shows transient feedback, and stops propagation', async () => {
    vi.useFakeTimers()
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })
    const parentClick = vi.fn()

    render(
      <div onClick={parentClick}>
        <CopyTaskIdButton taskId="w3e954r5srq9" />
      </div>,
    )

    const btn = screen.getByTestId('copy-task-id-w3e954r5srq9')
    expect(btn.textContent).toContain('w3e954r5srq9')

    await act(async () => {
      fireEvent.click(btn)
      await Promise.resolve()
    })

    expect(writeText).toHaveBeenCalledWith('w3e954r5srq9')
    expect(parentClick).not.toHaveBeenCalled()
    expect(btn.getAttribute('data-copied')).toBe('true')
    expect(btn.textContent).toContain('已复制')

    await act(async () => {
      vi.advanceTimersByTime(1_700)
    })
    expect(btn.getAttribute('data-copied')).toBe('false')
    expect(btn.textContent).toContain('w3e954r5srq9')
  })

  it('falls back to document.execCommand when Clipboard API is unavailable', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: undefined,
    })
    const execCommand = vi.fn(() => true)
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: execCommand,
    })

    render(<CopyTaskIdButton taskId="fallback-123" variant="icon" />)
    const btn = screen.getByTestId('copy-task-id-fallback-123')
    expect(btn.textContent).toBe('')

    await act(async () => {
      fireEvent.click(btn)
      await Promise.resolve()
    })

    expect(execCommand).toHaveBeenCalledWith('copy')
    expect(btn.getAttribute('data-copied')).toBe('true')
  })
})

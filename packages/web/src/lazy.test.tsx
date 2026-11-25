import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { ErrorBoundary } from './components/ErrorBoundary'
import {
  installPreloadErrorRecovery,
  isChunkLoadError,
  tryRecoverFromChunkError,
} from './lazy'

describe('lazy chunk 失效自愈与 ErrorBoundary', () => {
  it('识别各浏览器的动态模块加载失败错误', () => {
    expect(
      isChunkLoadError(new TypeError('Failed to fetch dynamically imported module: /assets/SettingsWindow.js')),
    ).toBe(true)
    expect(isChunkLoadError(new TypeError('Importing a module script failed.'))).toBe(true)
    expect(isChunkLoadError(new Error('Unable to preload CSS for /assets/AgentConfigView.css'))).toBe(true)
    expect(isChunkLoadError(new Error('ordinary runtime error'))).toBe(false)
    expect(isChunkLoadError(null)).toBe(false)
  })

  it('冷却窗口内最多自动刷新一次，避免离线或真缺包时死循环', () => {
    const map = new Map<string, string>()
    const storage = {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => {
        map.set(key, value)
      },
    }
    let clock = 100_000
    const reload = vi.fn()

    expect(tryRecoverFromChunkError({ now: () => clock, reload, storage })).toBe(true)
    expect(reload).toHaveBeenCalledTimes(1)

    // 冷却窗口内再次触发不再自动刷新
    clock += 5_000
    expect(tryRecoverFromChunkError({ now: () => clock, reload, storage })).toBe(false)
    expect(reload).toHaveBeenCalledTimes(1)

    // 超过冷却窗口后允许再次自愈刷新
    clock += 20_000
    expect(tryRecoverFromChunkError({ now: () => clock, reload, storage })).toBe(true)
    expect(reload).toHaveBeenCalledTimes(2)
  })

  it('vite:preloadError 监听在可自愈时调用 preventDefault 并刷新', () => {
    const map = new Map<string, string>()
    const storage = {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => {
        map.set(key, value)
      },
    }
    const reload = vi.fn()
    const dispose = installPreloadErrorRecovery({ now: () => 50_000, reload, storage })
    try {
      const event = new Event('vite:preloadError', { cancelable: true })
      window.dispatchEvent(event)
      expect(event.defaultPrevented).toBe(true)
      expect(reload).toHaveBeenCalledTimes(1)
    } finally {
      dispose()
    }
  })

  it('ErrorBoundary 捕获 chunk 错误时展示可恢复弹窗，不卸载整棵应用树', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const onClose = vi.fn()
    function Boom(): never {
      throw new TypeError('Failed to fetch dynamically imported module: /assets/SettingsWindow-old.js')
    }
    try {
      render(
        <ErrorBoundary variant="modal" resetKey="prefs" onClose={onClose}>
          <Boom />
        </ErrorBoundary>,
      )
      expect(screen.getByRole('dialog', { name: '页面资源已更新' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: '刷新页面' })).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: '关闭' }))
      expect(onClose).toHaveBeenCalledTimes(1)
    } finally {
      consoleError.mockRestore()
    }
  })
})

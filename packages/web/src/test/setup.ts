import '@testing-library/jest-dom/vitest'
import { cleanup } from '@testing-library/react'
import { afterEach, vi } from 'vitest'

import { OVERLAY_ROOT_ID } from '../layout/OverlayPortal'
import { resetAppearanceForTests } from '../state/appearance'

// xterm 在 jsdom 下没有 canvas/尺寸；组件测试只关心标签/通道行为，用替身。
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    cols = 80
    rows = 24
    unicode = { activeVersion: '6' }
    parser = {
      registerCsiHandler(): { dispose: () => void } {
        return { dispose: () => undefined }
      },
      registerOscHandler(): { dispose: () => void } {
        return { dispose: () => undefined }
      },
    }
    loadAddon(): void {}
    open(): void {}
    focus(): void {}
    reset(): void {}
    write(): void {}
    paste(): void {}
    hasSelection(): boolean {
      return false
    }
    getSelection(): string {
      return ''
    }
    clearSelection(): void {}
    selectAll(): void {}
    attachCustomKeyEventHandler(): void {}
    attachCustomWheelEventHandler(): void {}
    dispose(): void {}
    onData(): { dispose: () => void } {
      return { dispose: () => undefined }
    }
  },
}))

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit(): void {}
  },
}))

vi.mock('@xterm/addon-unicode11', () => ({
  Unicode11Addon: class {},
}))

afterEach(() => {
  cleanup()
  resetAppearanceForTests()
  document.getElementById(OVERLAY_ROOT_ID)?.remove()
  window.localStorage.clear()
  window.sessionStorage.clear()
})

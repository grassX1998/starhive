import { render } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mockState = vi.hoisted(() => {
  type Listener = () => void
  type LineChange = {
    originalStartLineNumber: number
    originalEndLineNumber: number
    modifiedStartLineNumber: number
    modifiedEndLineNumber: number
  }

  let lineChanges: LineChange[] | null = null
  let listeners: Listener[] = []
  let lineCount = 200
  const setPosition = vi.fn()
  const revealLineInCenter = vi.fn()
  const updateOptions = vi.fn()
  const layout = vi.fn()
  const disposeDiff = vi.fn()

  const createModel = vi.fn((initial: string) => {
    let value = initial
    return {
      getValue: () => value,
      setValue: vi.fn((next: string) => {
        value = next
      }),
      getLineCount: () => lineCount,
      dispose: vi.fn(),
    }
  })

  const createDiffEditor = vi.fn(() => {
    let modifiedModel: ReturnType<typeof createModel> | null = null
    return {
      setModel: vi.fn((pair: { original: ReturnType<typeof createModel>; modified: ReturnType<typeof createModel> }) => {
        modifiedModel = pair.modified
      }),
      onDidUpdateDiff: vi.fn((listener: Listener) => {
        listeners.push(listener)
        return {
          dispose: vi.fn(() => {
            listeners = listeners.filter(item => item !== listener)
          }),
        }
      }),
      getLineChanges: vi.fn(() => lineChanges),
      getModifiedEditor: vi.fn(() => ({
        getModel: () => modifiedModel,
        setPosition,
        revealLineInCenter,
      })),
      updateOptions,
      layout,
      dispose: disposeDiff,
    }
  })

  return {
    reset() {
      lineChanges = null
      listeners = []
      lineCount = 200
      setPosition.mockClear()
      revealLineInCenter.mockClear()
      updateOptions.mockClear()
      layout.mockClear()
      disposeDiff.mockClear()
      createModel.mockClear()
      createDiffEditor.mockClear()
    },
    setLineChanges(next: LineChange[] | null) {
      lineChanges = next
    },
    setLineCount(next: number) {
      lineCount = next
    },
    emitDiffUpdated() {
      for (const listener of [...listeners]) listener()
    },
    setPosition,
    revealLineInCenter,
    updateOptions,
    createModel,
    createDiffEditor,
  }
})

vi.mock('./monacoSetup', () => ({
  languageForPath: () => 'typescript',
  monacoThemeFor: () => 'starhive-dark',
  ensureMonacoTheme: () => 'starhive-dark',
  applyMonacoTheme: () => 'starhive-dark',
  monaco: {
    editor: {
      setTheme: vi.fn(),
      defineTheme: vi.fn(),
      createDiffEditor: mockState.createDiffEditor,
      createModel: mockState.createModel,
      create: vi.fn(),
      setModelLanguage: vi.fn(),
    },
  },
}))

import MonacoPane from './MonacoPane'

describe('MonacoPane Diff 自动跳转到第一处改动', () => {
  beforeEach(() => {
    mockState.reset()
  })

  it('首次打开 diff 等待计算完成后自动滚动并定位到第一处改动', () => {
    render(
      <MonacoPane
        mode="diff"
        path="/r/a.ts"
        original="a"
        modified="b"
        renderSideBySide={false}
        revealFirstDiffSeq={1}
        active
      />,
    )
    expect(mockState.revealLineInCenter).not.toHaveBeenCalled()

    mockState.setLineChanges([
      {
        originalStartLineNumber: 120,
        originalEndLineNumber: 122,
        modifiedStartLineNumber: 125,
        modifiedEndLineNumber: 128,
      },
      {
        originalStartLineNumber: 180,
        originalEndLineNumber: 181,
        modifiedStartLineNumber: 185,
        modifiedEndLineNumber: 186,
      },
    ])
    mockState.emitDiffUpdated()

    expect(mockState.setPosition).toHaveBeenCalledWith({ lineNumber: 125, column: 1 })
    expect(mockState.revealLineInCenter).toHaveBeenCalledWith(125)
  })

  it('文件顶部纯删除（modifiedStartLineNumber 为 0）时安全钳制到第 1 行', () => {
    mockState.setLineCount(10)
    render(
      <MonacoPane
        mode="diff"
        path="/r/a.ts"
        original="deleted\nkeep"
        modified="keep"
        revealFirstDiffSeq={1}
        active
      />,
    )
    mockState.setLineChanges([
      {
        originalStartLineNumber: 1,
        originalEndLineNumber: 1,
        modifiedStartLineNumber: 0,
        modifiedEndLineNumber: 0,
      },
    ])
    mockState.emitDiffUpdated()

    expect(mockState.setPosition).toHaveBeenCalledWith({ lineNumber: 1, column: 1 })
    expect(mockState.revealLineInCenter).toHaveBeenCalledWith(1)
  })

  it('再次点击同一文件（revealFirstDiffSeq 递增）时重新跳到第一处改动，切换行内/并排不触发重跳', () => {
    const { rerender } = render(
      <MonacoPane
        mode="diff"
        path="/r/a.ts"
        original="old"
        modified="new"
        renderSideBySide={false}
        revealFirstDiffSeq={1}
        active
      />,
    )
    mockState.setLineChanges([
      {
        originalStartLineNumber: 40,
        originalEndLineNumber: 40,
        modifiedStartLineNumber: 42,
        modifiedEndLineNumber: 44,
      },
    ])
    mockState.emitDiffUpdated()
    expect(mockState.revealLineInCenter).toHaveBeenCalledTimes(1)

    // 仅切换行内/并排模式，不应重跳。
    rerender(
      <MonacoPane
        mode="diff"
        path="/r/a.ts"
        original="old"
        modified="new"
        renderSideBySide
        revealFirstDiffSeq={1}
        active
      />,
    )
    expect(mockState.revealLineInCenter).toHaveBeenCalledTimes(1)

    // 同一文件再次点击（内容未变，revealFirstDiffSeq 递增），立即重新定位。
    rerender(
      <MonacoPane
        mode="diff"
        path="/r/a.ts"
        original="old"
        modified="new"
        renderSideBySide
        revealFirstDiffSeq={2}
        active
      />,
    )
    expect(mockState.revealLineInCenter).toHaveBeenCalledTimes(2)
    expect(mockState.revealLineInCenter).toHaveBeenLastCalledWith(42)

    // 内容变化且 revealFirstDiffSeq 递增，等新一轮 diff 算完后再定位。
    rerender(
      <MonacoPane
        mode="diff"
        path="/r/a.ts"
        original="old"
        modified="newer"
        renderSideBySide
        revealFirstDiffSeq={3}
        active
      />,
    )
    expect(mockState.revealLineInCenter).toHaveBeenCalledTimes(2)

    mockState.setLineChanges([
      {
        originalStartLineNumber: 88,
        originalEndLineNumber: 89,
        modifiedStartLineNumber: 90,
        modifiedEndLineNumber: 92,
      },
    ])
    mockState.emitDiffUpdated()
    expect(mockState.revealLineInCenter).toHaveBeenCalledTimes(3)
    expect(mockState.revealLineInCenter).toHaveBeenLastCalledWith(90)
  })

  it('卸载后延迟触发的 onDidUpdateDiff 不再操作编辑器', () => {
    const { unmount } = render(
      <MonacoPane
        mode="diff"
        path="/r/a.ts"
        original="a"
        modified="b"
        revealFirstDiffSeq={1}
        active
      />,
    )
    unmount()
    mockState.setLineChanges([
      {
        originalStartLineNumber: 10,
        originalEndLineNumber: 10,
        modifiedStartLineNumber: 10,
        modifiedEndLineNumber: 11,
      },
    ])
    mockState.emitDiffUpdated()
    expect(mockState.revealLineInCenter).not.toHaveBeenCalled()
  })
})

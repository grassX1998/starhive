import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { EditorAreaProps, FileDoc } from './EditorArea'
import { EditorArea } from './EditorArea'

vi.mock('./MonacoPane', () => ({
  default: (props: { mode: string; value?: string; modified?: string }) => (
    <div data-testid="monaco" data-mode={props.mode}>
      {props.value ?? props.modified ?? ''}
    </div>
  ),
}))

function makeDoc(overrides: Partial<FileDoc> = {}): FileDoc {
  return {
    kind: 'file',
    id: 'file:/r/a.ts',
    path: '/r/a.ts',
    name: 'a.ts',
    content: 'const a = 1',
    savedContent: 'const a = 1',
    baseSha256: 'a'.repeat(64),
    readOnly: false,
    externalChanged: false,
    ...overrides,
  }
}

function makeProps(overrides: Partial<EditorAreaProps> = {}): EditorAreaProps {
  return {
    rootPath: '/r',
    docs: [makeDoc()],
    activeDocId: 'file:/r/a.ts',
    connectionOpen: true,
    canWrite: true,
    onActivateDoc: vi.fn(),
    onCloseDoc: vi.fn(),
    onChangeDoc: vi.fn(),
    onSaveDoc: vi.fn(async () => true),
    onRevertDoc: vi.fn(),
    onToggleDiffMode: vi.fn(),
    onExternalViewDiff: vi.fn(),
    onExternalReload: vi.fn(),
    onExternalKeep: vi.fn(),
    onResolveConflictMine: vi.fn(async () => true),
    onResolveConflictTheirs: vi.fn(),
    onReferenceFile: vi.fn(),
    ...overrides,
  }
}

describe('EditorArea 三种编辑状态', () => {
  it('路径条从项目根目录名开始显示，完整路径放在悬停提示里', () => {
    const doc = makeDoc({ id: 'file:/home/u/repo/src/a.ts', path: '/home/u/repo/src/a.ts' })
    render(
      <EditorArea
        {...makeProps({ rootPath: '/home/u/repo/', docs: [doc], activeDocId: doc.id })}
      />,
    )
    const crumbs = screen
      .getAllByTitle('/home/u/repo/src/a.ts')
      .find(element => element.classList.contains('crumbs'))
    expect(crumbs).toHaveTextContent(/^repo\/src\/a\.ts$/)
  })

  it('有未保存修改时显示保存/还原，并拦截关闭前确认', async () => {
    const props = makeProps({ docs: [makeDoc({ content: 'const a = 2' })] })
    render(<EditorArea {...props} />)

    expect(screen.getByText('有未保存的更改')).toBeInTheDocument()
    const save = screen.getAllByRole('button', { name: /保存/ })[0]
    expect(save).toBeEnabled()
    fireEvent.click(save!)
    expect(props.onSaveDoc).toHaveBeenCalledWith('file:/r/a.ts')

    fireEvent.click(screen.getByRole('button', { name: '关闭 a.ts' }))
    expect(await screen.findByRole('dialog', { name: '未保存的更改' })).toBeInTheDocument()
    expect(props.onCloseDoc).not.toHaveBeenCalled()
  })

  it('关闭未保存文件时「不保存」才真正关闭', async () => {
    const props = makeProps({ docs: [makeDoc({ content: 'changed' })] })
    render(<EditorArea {...props} />)
    fireEvent.click(screen.getByRole('button', { name: '关闭 a.ts' }))
    const dialog = await screen.findByRole('dialog', { name: '未保存的更改' })
    fireEvent.click(screen.getByRole('button', { name: '不保存' }))
    expect(props.onCloseDoc).toHaveBeenCalledWith('file:/r/a.ts')
  })

  it('外部修改提醒条提供查看对比 / 重新加载 / 保留当前', () => {
    const props = makeProps({ docs: [makeDoc({ externalChanged: true })] })
    render(<EditorArea {...props} />)
    expect(screen.getByText('此文件已在设备上被其他程序修改')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '查看对比' }))
    fireEvent.click(screen.getByRole('button', { name: '重新加载' }))
    fireEvent.click(screen.getByRole('button', { name: '保留当前' }))
    expect(props.onExternalViewDiff).toHaveBeenCalledWith('file:/r/a.ts')
    expect(props.onExternalReload).toHaveBeenCalledWith('file:/r/a.ts')
    expect(props.onExternalKeep).toHaveBeenCalledWith('file:/r/a.ts')
  })

  it('保存冲突引导对比，并可覆盖或采用设备版本', () => {
    const props = makeProps({
      docs: [
        makeDoc({
          content: 'mine',
          conflict: { remoteContent: 'theirs', remoteSha256: 'b'.repeat(64) },
        }),
      ],
    })
    render(<EditorArea {...props} />)
    expect(screen.getByText('保存未完成：文件在你编辑期间已被修改')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '采用我的修改并保存' }))
    fireEvent.click(screen.getByRole('button', { name: '采用设备上的版本' }))
    expect(props.onResolveConflictMine).toHaveBeenCalledWith('file:/r/a.ts')
    expect(props.onResolveConflictTheirs).toHaveBeenCalledWith('file:/r/a.ts')
  })

  it('大文件/二进制只读说明卡不加载编辑器', () => {
    const props = makeProps({
      docs: [
        makeDoc({
          readOnly: true,
          readOnlyReason: '文件过大或不是纯文本，暂不支持直接编辑（12.4 MB）',
        }),
      ],
    })
    render(<EditorArea {...props} />)
    expect(screen.getByRole('note')).toHaveTextContent('文件过大或不是纯文本')
    expect(screen.queryByTestId('monaco')).not.toBeInTheDocument()
  })

  it('diff 子标签带「对比」徽章并支持行内/并排切换', () => {
    const props = makeProps({
      docs: [
        makeDoc(),
        {
          kind: 'diff',
          id: 'diff:HEAD:/r/a.ts',
          path: '/r/a.ts',
          name: 'a.ts',
          baseContent: 'old',
          modifiedContent: 'new',
          mode: 'inline',
        },
      ],
      activeDocId: 'diff:HEAD:/r/a.ts',
    })
    render(<EditorArea {...props} />)
    expect(screen.getByText('对比')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '行内对比' }))
    expect(props.onToggleDiffMode).toHaveBeenCalledWith('diff:HEAD:/r/a.ts')
    expect(screen.getByTestId('monaco')).toHaveAttribute('data-mode', 'diff')
  })
})

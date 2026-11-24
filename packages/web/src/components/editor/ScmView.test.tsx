import type { GitChange, GitStatusResult } from '../../conn/UiConnection'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { ScmView, type ScmViewProps } from './ScmView'

function change(overrides: Partial<GitChange>): GitChange {
  return {
    path: 'a.ts',
    index: 'unmodified',
    workingTree: 'unmodified',
    kind: 'modified',
    ...overrides,
  }
}

const STATUS: GitStatusResult = {
  branch: 'feat/editor-chat',
  ahead: 0,
  behind: 0,
  changes: [
    change({ path: 'src/a.ts', index: 'modified', workingTree: 'unmodified', kind: 'modified' }),
    change({ path: 'src/b.ts', index: 'unmodified', workingTree: 'modified', kind: 'modified' }),
    change({ path: 'notes.md', index: 'untracked', workingTree: 'untracked', kind: 'untracked' }),
  ],
}

function makeConnection(overrides: Record<string, unknown> = {}) {
  return {
    gitStatus: vi.fn(async () => STATUS),
    gitBranches: vi.fn(async () => ({
      current: 'feat/editor-chat',
      branches: [
        { name: 'feat/editor-chat', current: true },
        { name: 'main', current: false },
      ],
    })),
    gitCheckout: vi.fn(async () => undefined),
    gitStage: vi.fn(async () => undefined),
    gitUnstage: vi.fn(async () => undefined),
    gitDiscard: vi.fn(async () => undefined),
    gitCommit: vi.fn(async () => undefined),
    ...overrides,
  }
}

function makeProps(connection: ReturnType<typeof makeConnection>): ScmViewProps {
  return {
    connection: connection as never,
    connectionOpen: true,
    deviceId: 'd-1',
    rootPath: '/r',
    canWrite: true,
    refreshToken: 0,
    onOpenDiff: vi.fn(),
    onChangeCount: vi.fn(),
    onStatus: vi.fn(),
  }
}

describe('ScmView 本地 Git', () => {
  it('分组展示已暂存/未暂存，并显示分支', async () => {
    const connection = makeConnection()
    render(<ScmView {...makeProps(connection)} />)
    expect(await screen.findByText('已暂存的更改 (1)')).toBeInTheDocument()
    expect(screen.getByText('更改 (2)')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '切换分支' })).toHaveTextContent('feat/editor-chat')
  })

  it('暂存、取消暂存、放弃修改分别走对应操作，放弃需二次确认', async () => {
    const connection = makeConnection()
    render(<ScmView {...makeProps(connection)} />)
    await screen.findByText('已暂存的更改 (1)')

    fireEvent.click(screen.getByRole('button', { name: '暂存 src/b.ts' }))
    await waitFor(() => expect(connection.gitStage).toHaveBeenCalledWith('d-1', '/r', ['src/b.ts']))

    fireEvent.click(screen.getByRole('button', { name: '取消暂存 src/a.ts' }))
    await waitFor(() => expect(connection.gitUnstage).toHaveBeenCalledWith('d-1', '/r', ['src/a.ts']))

    fireEvent.click(screen.getByRole('button', { name: '放弃修改 src/b.ts' }))
    expect(screen.getByText(/确认放弃对「b.ts」的修改/)).toBeInTheDocument()
    expect(connection.gitDiscard).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '确认放弃' }))
    await waitFor(() => expect(connection.gitDiscard).toHaveBeenCalledWith('d-1', '/r', ['src/b.ts']))
  })

  it('提交前校验说明与暂存数量，成功后清空输入', async () => {
    const connection = makeConnection()
    render(<ScmView {...makeProps(connection)} />)
    await screen.findByText('已暂存的更改 (1)')

    fireEvent.click(screen.getByRole('button', { name: /提交（1 个已暂存）/ }))
    expect(await screen.findByText('请先填写提交说明')).toBeInTheDocument()
    expect(connection.gitCommit).not.toHaveBeenCalled()

    const message = screen.getByLabelText('提交说明')
    fireEvent.change(message, { target: { value: '编辑器与 Git' } })
    fireEvent.click(screen.getByRole('button', { name: /提交（1 个已暂存）/ }))
    await waitFor(() =>
      expect(connection.gitCommit).toHaveBeenCalledWith('d-1', '/r', '编辑器与 Git'),
    )
    await waitFor(() => expect(message).toHaveValue(''))
  })

  it('分支下拉支持筛选与切换', async () => {
    const connection = makeConnection()
    render(<ScmView {...makeProps(connection)} />)
    await screen.findByText('已暂存的更改 (1)')
    fireEvent.click(screen.getByRole('button', { name: '切换分支' }))
    await screen.findByRole('dialog', { name: '分支' })
    fireEvent.change(screen.getByLabelText('搜索分支'), { target: { value: 'mai' } })
    fireEvent.click(screen.getByRole('option', { name: /main/ }))
    await waitFor(() => expect(connection.gitCheckout).toHaveBeenCalledWith('d-1', '/r', 'main'))
  })

  it('index.lock 冲突给出人话提示，不暴露内部错误码', async () => {
    const connection = makeConnection({
      gitCommit: vi.fn(async () => {
        throw { code: 'CONFLICT', message: 'index.lock exists' }
      }),
    })
    render(<ScmView {...makeProps(connection)} />)
    await screen.findByText('已暂存的更改 (1)')
    fireEvent.change(screen.getByLabelText('提交说明'), { target: { value: 'x' } })
    fireEvent.click(screen.getByRole('button', { name: /提交（1 个已暂存）/ }))
    expect(await screen.findByText('另一个 Git 操作正在进行，请稍候再试')).toBeInTheDocument()
    expect(document.body.textContent).not.toContain('index.lock')
  })

  it('点击文件按分组请求对应差异', async () => {
    const connection = makeConnection()
    const props = makeProps(connection)
    render(<ScmView {...props} />)
    await screen.findByText('已暂存的更改 (1)')
    fireEvent.click(screen.getByText('a.ts'))
    expect(props.onOpenDiff).toHaveBeenCalledWith('src/a.ts', 'HEAD')
    fireEvent.click(screen.getByText('notes.md'))
    expect(props.onOpenDiff).toHaveBeenCalledWith('notes.md', 'INDEX')
  })

  it('状态字母固定位于行尾（操作按钮之后），根目录文件不渲染空路径，并支持当前选中高亮', async () => {
    const connection = makeConnection()
    const props = {
      ...makeProps(connection),
      activeDiff: { path: 'src/b.ts', ref: 'INDEX' as const },
    }
    render(<ScmView {...props} />)
    await screen.findByText('已暂存的更改 (1)')

    const modifiedRow = screen.getByTitle('src/b.ts')
    expect(modifiedRow).toHaveClass('sel')
    expect(modifiedRow).toHaveAttribute('aria-current', 'true')
    const acts = modifiedRow.querySelector('.acts')
    const mark = modifiedRow.querySelector('.git-mark')
    expect(acts).not.toBeNull()
    expect(mark).not.toBeNull()
    expect(acts!.compareDocumentPosition(mark!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(modifiedRow.querySelector('.scm-label .parent')).toHaveTextContent('src')

    const rootRow = screen.getByTitle('notes.md')
    expect(rootRow).not.toHaveClass('sel')
    expect(rootRow.querySelector('.parent')).toBeNull()
  })

  it('按改动文件路径位置排序（而非把未跟踪文件统一排到末尾）', async () => {
    const connection = makeConnection({
      gitStatus: vi.fn(async () => ({
        branch: 'main',
        ahead: 0,
        behind: 0,
        changes: [
          change({
            path: 'src/TankGateway.Action/GatewayServiceDefinitions.cs',
            workingTree: 'modified',
            kind: 'modified',
          }),
          change({
            path: 'tests/TankGateway.Tests/GatewayOptionsValidatorTests.cs',
            workingTree: 'modified',
            kind: 'modified',
          }),
          change({
            path: 'src/TankGateway.Action/ScheduleExecServiceDefinition.cs',
            index: 'untracked',
            workingTree: 'untracked',
            kind: 'untracked',
          }),
          change({
            path: 'README.md',
            index: 'untracked',
            workingTree: 'untracked',
            kind: 'untracked',
          }),
        ],
      })),
    })
    const { container } = render(<ScmView {...makeProps(connection)} />)
    await screen.findByText('更改 (4)')

    const paths = [...container.querySelectorAll<HTMLButtonElement>('.scm-row')].map(row => row.title)
    expect(paths).toEqual([
      'README.md',
      'src/TankGateway.Action/GatewayServiceDefinitions.cs',
      'src/TankGateway.Action/ScheduleExecServiceDefinition.cs',
      'tests/TankGateway.Tests/GatewayOptionsValidatorTests.cs',
    ])
  })
})

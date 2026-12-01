import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { ConnectionEvent, FsEntry } from '../../conn/types'
import type { UiConnection } from '../../conn/UiConnection'
import { ConnectionError } from '../../conn/types'
import { makeDevice } from '../../test/fixtures'
import type { EditorTab } from '../../state/appState'
import { EditorWorkspace, type EditorGuard } from './EditorWorkspace'

vi.mock('./MonacoPane', () => ({
  default: (props: {
    value?: string
    onChange?: (value: string) => void
  }) => (
    <textarea
      aria-label="编辑器内容"
      value={props.value ?? ''}
      onChange={event => props.onChange?.(event.target.value)}
    />
  ),
}))

const TAB: EditorTab = {
  type: 'editor',
  key: 'editor\u0000d-1\u0000/r',
  deviceId: 'd-1',
  rootPath: '/r',
  label: 'r',
}

const SHA = 'a'.repeat(64)

function makeConnection() {
  let remoteContent = 'const a = 1'
  let remoteSha = SHA
  const listeners: Array<(event: ConnectionEvent) => void> = []
  const connection = {
    listDirectory: vi.fn(async (): Promise<FsEntry[]> => [
      { name: 'a.ts', type: 'file', size: 10, mtimeMs: 1 },
    ]),
    statFile: vi.fn(async () => ({
      type: 'file' as const,
      size: 10,
      mtimeMs: 1,
      mode: 0o644,
      isBinary: false,
      sha256: remoteSha,
    })),
    readFile: vi.fn(async () => ({ content: remoteContent, totalSize: remoteContent.length })),
    readFileChunks: vi.fn(async () => [new TextEncoder().encode(remoteContent)]),
    readFileBytes: vi.fn(async () => new TextEncoder().encode(remoteContent)),
    writeFile: vi.fn(async () => ({ sha256: SHA, mtimeMs: 2 })),
    watchFile: vi.fn(async () => 'w-1'),
    unwatchFile: vi.fn(async () => undefined),
    makeDirectory: vi.fn(async () => undefined),
    renamePath: vi.fn(async () => undefined),
    deletePath: vi.fn(async () => undefined),
    gitStatus: vi.fn(async () => ({ branch: 'main', ahead: 0, behind: 0, changes: [] })),
    gitBranches: vi.fn(async () => ({ current: 'main', branches: [] })),
    gitDiffBase: vi.fn(async () => ''),
    gitStage: vi.fn(async () => undefined),
    gitUnstage: vi.fn(async () => undefined),
    gitDiscard: vi.fn(async () => undefined),
    gitCommit: vi.fn(async () => undefined),
    gitCheckout: vi.fn(async () => undefined),
    subscribe: vi.fn((listener: (event: ConnectionEvent) => void) => {
      listeners.push(listener)
      return () => {
        const index = listeners.indexOf(listener)
        if (index >= 0) listeners.splice(index, 1)
      }
    }),
  }
  return {
    connection: connection as unknown as UiConnection,
    raw: connection,
    listeners,
    emit: (event: ConnectionEvent) => {
      for (const listener of [...listeners]) listener(event)
    },
    setRemote: (content: string, sha = remoteSha) => {
      remoteContent = content
      remoteSha = sha
    },
  }
}

function makeProps() {
  const guards = new Map<string, EditorGuard>()
  return {
    tab: TAB,
    active: true,
    connection: null as UiConnection | null,
    connectionOpen: true,
    device: makeDevice({ deviceId: 'd-1', caps: ['fs', 'git', 'chat'] }),
    canWrite: true,
    onDirtyChange: vi.fn(),
    registerGuard: (key: string, guard: EditorGuard | null) => {
      if (guard === null) guards.delete(key)
      else guards.set(key, guard)
    },
    guards,
    onToast: vi.fn(),
  }
}


describe('EditorWorkspace 编辑闭环', () => {
  it('打开文件并保留未保存修改，注册 dirty guard', async () => {
    const fake = makeConnection()
    const props = makeProps()
    render(<EditorWorkspace {...props} connection={fake.connection} />)
    const file = await screen.findByText('a.ts')
    fireEvent.click(file)
    const editor = await screen.findByLabelText('编辑器内容')
    expect(editor).toHaveValue('const a = 1')
    expect(fake.raw.watchFile).toHaveBeenCalledWith('d-1', '/r/a.ts')

    fireEvent.change(editor, { target: { value: 'const a = 2' } })
    await waitFor(() => expect(props.onDirtyChange).toHaveBeenCalledWith(TAB.key, true))
    expect(props.guards.get(TAB.key)?.hasDirty()).toBe(true)
  })

  it('保存冲突后进入对比，采用设备版本会替换内容并清除未保存状态', async () => {
    const fake = makeConnection()
    const props = makeProps()
    render(<EditorWorkspace {...props} connection={fake.connection} />)
    const file = await screen.findByText('a.ts')
    fireEvent.click(file)
    const editor = await screen.findByLabelText('编辑器内容')

    fake.setRemote('theirs', 'b'.repeat(64))
    fake.raw.writeFile.mockRejectedValueOnce(new ConnectionError('CONFLICT', 'sha mismatch'))
    fireEvent.change(editor, { target: { value: 'mine' } })
    fireEvent.keyDown(editor, { key: 's', code: 'KeyS', ctrlKey: true })

    expect(
      await screen.findByText('保存未完成：文件在你编辑期间已被修改'),
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '采用设备上的版本' }))
    await waitFor(() => expect(editor).toHaveValue('theirs'))
    await waitFor(() => expect(props.onDirtyChange).toHaveBeenLastCalledWith(TAB.key, false))
  })

  it('采用我的修改并保存时用远端 sha 作为新的基线', async () => {
    const fake = makeConnection()
    const props = makeProps()
    render(<EditorWorkspace {...props} connection={fake.connection} />)
    fireEvent.click(await screen.findByText('a.ts'))
    const editor = await screen.findByLabelText('编辑器内容')

    fake.setRemote('their version', 'b'.repeat(64))
    fake.raw.writeFile.mockRejectedValueOnce(new ConnectionError('CONFLICT', 'sha mismatch'))
    fireEvent.change(editor, { target: { value: 'mine' } })
    fireEvent.keyDown(editor, { key: 's', code: 'KeyS', ctrlKey: true })
    await screen.findByText('保存未完成：文件在你编辑期间已被修改')

    fireEvent.click(screen.getByRole('button', { name: '采用我的修改并保存' }))
    await waitFor(() =>
      expect(fake.raw.writeFile).toHaveBeenLastCalledWith(
        'd-1',
        '/r/a.ts',
        'mine',
        'b'.repeat(64),
      ),
    )
  })

  it('外部修改提醒条出现后可重新加载设备上的版本', async () => {
    const fake = makeConnection()
    render(<EditorWorkspace {...makeProps()} connection={fake.connection} />)
    fireEvent.click(await screen.findByText('a.ts'))
    const editor = await screen.findByLabelText('编辑器内容')

    fake.setRemote('changed on device', 'b'.repeat(64))
    act(() => {
      fake.emit({
        type: 'fs-changed',
        deviceId: 'd-1',
        watchId: 'w-1',
        path: '/r/a.ts',
        kind: 'modified',
      })
    })
    expect(
      await screen.findByText('此文件已在设备上被其他程序修改'),
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '重新加载' }))
    await waitFor(() => expect(editor).toHaveValue('changed on device'))
  })

  it('设备内容 sha256 与基线一致时（自身保存回声）不提示外部修改', async () => {
    const fake = makeConnection()
    render(<EditorWorkspace {...makeProps()} connection={fake.connection} />)
    fireEvent.click(await screen.findByText('a.ts'))
    await screen.findByLabelText('编辑器内容')

    const statCalls = fake.raw.statFile.mock.calls.length
    act(() => {
      fake.emit({
        type: 'fs-changed',
        deviceId: 'd-1',
        watchId: 'w-1',
        path: '/r/a.ts',
        kind: 'modified',
      })
    })
    await waitFor(() => expect(fake.raw.statFile.mock.calls.length).toBeGreaterThan(statCalls))
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.queryByText('此文件已在设备上被其他程序修改')).not.toBeInTheDocument()
  })

  it('没有 fs 能力时不显示可打开的根目录（入口由侧栏/命令面板置灰）', async () => {
    const fake = makeConnection()
    const props = makeProps()
    props.device = makeDevice({ deviceId: 'd-1' })
    render(<EditorWorkspace {...props} connection={null} connectionOpen={false} />)
    expect(screen.getByRole('tablist', { name: '编辑器视图' })).toBeInTheDocument()
    expect(screen.queryByText('a.ts')).not.toBeInTheDocument()
  })

  it('未激活的编辑器不移步 Cmd/Ctrl+S', async () => {
    const fake = makeConnection()
    const props = makeProps()
    props.active = false
    render(<EditorWorkspace {...props} connection={fake.connection} />)
    fireEvent.click(await screen.findByText('a.ts'))
    const editor = await screen.findByLabelText('编辑器内容')
    fireEvent.change(editor, { target: { value: 'x' } })
    const spy = fake.raw.writeFile
    fireEvent.keyDown(editor, { key: 's', code: 'KeyS', ctrlKey: true })
    expect(spy).not.toHaveBeenCalled()
  })

  it('快捷键只在焦点位于编辑器区域时生效', async () => {
    const fake = makeConnection()
    render(<EditorWorkspace {...makeProps()} connection={fake.connection} />)
    fireEvent.click(await screen.findByText('a.ts'))
    const editor = await screen.findByLabelText('编辑器内容')
    fireEvent.change(editor, { target: { value: 'changed' } })

    // 焦点在编辑器外（工具条/侧栏等）时，全局按下 Ctrl+S 不应触发保存。
    fireEvent.keyDown(document.body, { key: 's', code: 'KeyS', ctrlKey: true })
    expect(fake.raw.writeFile).not.toHaveBeenCalled()

    fireEvent.keyDown(editor, { key: 's', code: 'KeyS', ctrlKey: true })
    await waitFor(() => expect(fake.raw.writeFile).toHaveBeenCalled())
  })

  it('左侧 VS Code 风格活动栏支持切换文件/更改/Agent 状态并再次点击折叠侧栏', async () => {
    const fake = makeConnection()
    const onOpenChildSession = vi.fn()
    const onFocusTool = vi.fn()
    const { container } = render(
      <EditorWorkspace
        {...makeProps()}
        connection={fake.connection}
        agentRuntime={{
          deviceId: 'd-1',
          chatId: 'chat-1',
          title: '重构编辑器',
          engine: 'agy',
          modelLabel: 'Gemini 4 Neon',
          effortLabel: 'High',
          mode: 'auto',
          turnState: 'idle',
          pendingApprovals: [],
          pendingQuestionsCount: 0,
          todo: {
            items: [
              { id: 't1', text: '移除顶部 tab', status: 'completed' },
              { id: 't2', text: '新增 Agent 状态栏', status: 'in_progress' },
            ],
          },
          subagents: [
            {
              kind: 'tool',
              id: 't-sub-1',
              toolId: 'sub-1',
              name: 'Codebase Researcher',
              toolKind: 'other',
              summary: '调研现有组件',
              status: 'running',
              durationMs: 42_000,
              childRef: 'child-1',
            },
          ],
          bgTasks: [
            {
              kind: 'tool',
              id: 't-bg-1',
              toolId: 'bg-1',
              name: 'pnpm test',
              toolKind: 'exec',
              summary: '全量单元测试',
              status: 'running',
              durationMs: 12_000,
            },
          ],
          runningSubagents: 1,
          runningBgTasks: 1,
        }}
        onOpenChildSession={onOpenChildSession}
        onFocusTool={onFocusTool}
      />,
    )

    const filesTab = screen.getByRole('tab', { name: '文件' })
    const agentTab = screen.getByRole('tab', { name: 'Agent 运行状态' })
    expect(filesTab).toHaveAttribute('aria-selected', 'true')

    // 切换到 Agent 运行状态，显示子 Agent 运行中、计划清单、子 Agent 与后台任务。
    fireEvent.click(agentTab)
    expect(agentTab).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByText('1 个子 Agent · 1 个后台任务运行中')).toBeInTheDocument()
    expect(screen.getByText('移除顶部 tab')).toBeInTheDocument()
    expect(screen.getByText('调研现有组件')).toBeInTheDocument()
    expect(screen.getByText('全量单元测试')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '查看' }))
    expect(onOpenChildSession).toHaveBeenCalledWith('child-1', '调研现有组件')
    fireEvent.click(screen.getByRole('button', { name: '定位' }))
    expect(onFocusTool).toHaveBeenCalledWith('bg-1')

    // 再次点击当前激活的图标收起侧栏，再点一次重新展开。
    fireEvent.click(agentTab)
    expect(container.querySelector('.ed-side')).toBeNull()
    fireEvent.click(agentTab)
    expect(container.querySelector('.ed-side')).not.toBeNull()
  })

  it('Agent 状态面板支持展示 exit_plan_mode 计划与 Artifact 文档并一键打开或定位', async () => {
    const fake = makeConnection()
    const onFocusTool = vi.fn()
    render(
      <EditorWorkspace
        {...makeProps()}
        connection={fake.connection}
        agentRuntime={{
          deviceId: 'd-1',
          chatId: 'chat-1',
          title: 'Agent 配置中心 v2',
          engine: 'agy',
          mode: 'bypassPermissions',
          turnState: 'idle',
          pendingApprovals: [],
          pendingQuestionsCount: 0,
          latestPlan: {
            toolId: 'plan-1',
            title: 'Stage 1 Plan: Agent 配置中心 v2',
            steps: ['Step 1: 设计文档', 'Step 2: Demo 截图'],
            status: 'succeeded',
          },
          planArtifacts: [
            {
              path: '/home/u/.gemini/brain/conv-1/agent_center_v2_design.md',
              name: 'agent_center_v2_design.md',
              summary: '架构与原型方案',
              awaitingFeedback: true,
              toolId: 'doc-1',
            },
          ],
          subagents: [],
          bgTasks: [],
          runningSubagents: 0,
          runningBgTasks: 0,
        }}
        onFocusTool={onFocusTool}
      />,
    )

    fireEvent.click(screen.getByRole('tab', { name: 'Agent 运行状态' }))
    expect(screen.getByText('Stage 1 Plan: Agent 配置中心 v2')).toBeInTheDocument()
    expect(screen.getByText('Step 1: 设计文档')).toBeInTheDocument()
    expect(screen.getByText('agent_center_v2_design.md')).toBeInTheDocument()
    expect(screen.getByText('待确认')).toBeInTheDocument()
    expect(screen.queryByText('当前对话暂无计划步骤')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '定位' }))
    expect(onFocusTool).toHaveBeenCalledWith('plan-1')

    fireEvent.click(screen.getByRole('button', { name: '打开' }))
    await waitFor(() =>
      expect(fake.raw.statFile).toHaveBeenCalledWith(
        'd-1',
        '/home/u/.gemini/brain/conv-1/agent_center_v2_design.md',
      ),
    )
  })

  it('Agent 状态面板子代理优先显示 subagent 类型（fixer / debugger 等）而非通用「子代理：」前缀', () => {
    const fake = makeConnection()
    const onOpenChildSession = vi.fn()
    render(
      <EditorWorkspace
        {...makeProps()}
        connection={fake.connection}
        agentRuntime={{
          deviceId: 'd-1',
          chatId: 'chat-1',
          title: '排查网关',
          engine: 'opencode',
          mode: 'Orchestrator',
          turnState: 'idle',
          pendingApprovals: [],
          pendingQuestionsCount: 0,
          subagents: [
            {
              kind: 'tool',
              id: 't-sub-fixer',
              toolId: 'sub-fixer',
              name: 'subagent',
              toolKind: 'task',
              summary: '子代理：实现 ScheduleExecService 网关定义',
              detail: {
                description: '实现 ScheduleExecService 网关定义',
                subagentType: 'fixer',
              },
              status: 'running',
              childRef: 'ses_fixer',
            },
            {
              kind: 'tool',
              id: 't-sub-debugger',
              toolId: 'sub-debugger',
              name: 'task',
              toolKind: 'task',
              summary: '子代理：排查连接超时',
              input: JSON.stringify({ subagent_type: 'debugger', description: '排查连接超时' }),
              status: 'succeeded',
              durationMs: 90_000,
              childRef: 'ses_debugger',
            },
          ],
          bgTasks: [],
          runningSubagents: 1,
          runningBgTasks: 0,
        }}
        onOpenChildSession={onOpenChildSession}
      />,
    )

    fireEvent.click(screen.getByRole('tab', { name: 'Agent 运行状态' }))
    expect(screen.getByText('fixer：实现 ScheduleExecService 网关定义')).toBeInTheDocument()
    expect(screen.getByText('debugger：排查连接超时')).toBeInTheDocument()
    expect(screen.queryByText(/^子代理：/)).toBeNull()

    fireEvent.click(screen.getAllByRole('button', { name: '查看' })[0]!)
    expect(onOpenChildSession).toHaveBeenCalledWith('ses_fixer', 'fixer：实现 ScheduleExecService 网关定义')
  })

  it('右侧文件树仅对文件展示下载按钮，点击下载不触发打开文件且弹出提示；编辑器路径栏也可下载', async () => {
    const fake = makeConnection()
    fake.raw.listDirectory.mockResolvedValue([
      { name: 'src', type: 'dir' as const, size: 0, mtimeMs: 1 },
      { name: 'a.ts', type: 'file' as const, size: 11, mtimeMs: 1 },
    ])
    const origCreateObjectURL = URL.createObjectURL
    const origRevokeObjectURL = URL.revokeObjectURL
    const createObjectURL = vi.fn(() => 'blob:test-a-ts')
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: createObjectURL,
    })
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(() => undefined),
    })
    const clicked: string[] = []
    const origCreateElement = document.createElement.bind(document)
    vi.spyOn(document, 'createElement').mockImplementation((tagName: string) => {
      const el = origCreateElement(tagName)
      if (tagName.toLowerCase() === 'a') {
        const anchor = el as HTMLAnchorElement
        vi.spyOn(anchor, 'click').mockImplementation(() => {
          clicked.push(anchor.download)
        })
      }
      return el
    })

    try {
      const props = makeProps()
      render(<EditorWorkspace {...props} connection={fake.connection} />)
      await screen.findByText('a.ts')

      // 目录不展示下载按钮，文件展示下载按钮。
      expect(screen.queryByRole('button', { name: '下载 src' })).not.toBeInTheDocument()
      const treeDownload = screen.getByRole('button', { name: '下载 a.ts' })
      fireEvent.click(treeDownload)

      await waitFor(() => expect(fake.raw.readFileChunks).toHaveBeenCalledWith('d-1', '/r/a.ts', 100 * 1024 * 1024))
      expect(clicked).toEqual(['a.ts'])
      expect(props.onToast).toHaveBeenCalledWith('已开始下载 a.ts')
      // 点击文件树下载按钮不应同时打开文件编辑器。
      expect(screen.queryByLabelText('编辑器内容')).not.toBeInTheDocument()

      // 打开文件后，编辑器路径栏也支持一键下载。
      fireEvent.click(screen.getByText('a.ts'))
      await screen.findByLabelText('编辑器内容')
      fireEvent.click(screen.getByRole('button', { name: '下载' }))
      await waitFor(() => expect(fake.raw.readFileChunks).toHaveBeenCalledTimes(2))
      expect(clicked).toEqual(['a.ts', 'a.ts'])
      expect(createObjectURL).toHaveBeenCalledTimes(2)
    } finally {
      Object.defineProperty(URL, 'createObjectURL', {
        configurable: true,
        writable: true,
        value: origCreateObjectURL,
      })
      Object.defineProperty(URL, 'revokeObjectURL', {
        configurable: true,
        writable: true,
        value: origRevokeObjectURL,
      })
      vi.restoreAllMocks()
    }
  })
})

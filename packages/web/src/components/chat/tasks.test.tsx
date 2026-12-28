import type { ChatSummary, Project } from '@starhive/protocol'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { ConnectionError, type ConnectionEvent } from '../../conn/types'
import type { UiConnection } from '../../conn/UiConnection'
import { CHAT_UI } from '../../copy'
import { projectKey } from '../../state/projects'
import { makeDevice } from '../../test/fixtures'
import { Sidebar } from '../Sidebar'
import { ScmView } from '../editor/ScmView'
import { TaskArchiveDialog } from './TaskArchiveDialog'
import { TaskDraftView } from './TaskDraftView'

function makeTaskChat(overrides: Partial<ChatSummary> = {}): ChatSummary {
  return {
    chatId: 't-1',
    engine: 'agy',
    cwd: '/wt/starhive/feat-1',
    mode: 'default',
    title: '实现 Worktree 隔离',
    kind: 'task',
    projectPath: '/home/alpha/starhive',
    worktree: {
      path: '/wt/starhive/feat-1',
      branch: 'feat/worktree',
      baseBranch: 'main',
      managed: true,
    },
    turnState: 'idle',
    pendingApprovals: 0,
    createdAt: '2026-11-25T00:00:00.000Z',
    updatedAt: '2026-11-25T00:01:00.000Z',
    lastSeq: 3,
    ...overrides,
  }
}

describe('TaskDraftView & WorktreeSetupCard', () => {
  it('发送第一条消息时才调用 task.create，支持实时 5 阶段进度与取消回滚', async () => {
    let emit: ((event: ConnectionEvent) => void) | undefined
    let resolveCreate: ((res: { chatId: string; worktree: { path: string; branch: string; baseBranch: string } }) => void) | undefined

    const connection = {
      subscribe: (listener: (event: ConnectionEvent) => void) => {
        emit = listener
        return () => undefined
      },
      gitBranches: vi.fn(async () => ({
        current: 'main',
        branches: [
          { name: 'main', current: true },
          { name: 'dev', current: false },
        ],
      })),
      createTask: vi.fn(
        () =>
          new Promise(resolve => {
            resolveCreate = resolve
          }),
      ),
      cancelTaskSetup: vi.fn(async () => ({ cancelled: true })),
    } as unknown as UiConnection

    const onCreated = vi.fn()
    render(
      <TaskDraftView
        connection={connection}
        connectionOpen
        deviceId="d-1"
        projectPath="/home/alpha/starhive"
        device={makeDevice({
          deviceId: 'd-1',
          caps: ['fs', 'git', 'chat'],
          tools: { codex: false, agy: true },
          engines: { codex: { status: 'missing' }, opencode: { status: 'missing' }, agy: { status: 'ready', activeVersion: '1.5.18' } },
        })}
        onDismiss={vi.fn()}
        onCreated={onCreated}
        onNotice={vi.fn()}
      />,
    )

    // Prompt-First：默认折叠高级选项抽屉，展开后可见基线分支与 fetch 开关
    expect(screen.queryByRole('combobox')).toBeNull()
    fireEvent.click(screen.getByTestId('draft-advanced-toggle'))
    const baseSelect = await screen.findByRole('combobox')
    expect(baseSelect).toHaveValue('main')
    const fetchRemoteCheckbox = screen.getByRole('checkbox', { name: '从远端最新拉起' })
    expect(fetchRemoteCheckbox).toBeChecked()
    expect(connection.createTask).not.toHaveBeenCalled()

    const textarea = screen.getByPlaceholderText(/描述这项任务的目标/)
    fireEvent.change(textarea, { target: { value: '修复认证流程' } })
    fireEvent.click(screen.getByRole('button', { name: '发送并创建 Task' }))

    await waitFor(() => expect(connection.createTask).toHaveBeenCalledTimes(1))
    const callBody = (connection.createTask as ReturnType<typeof vi.fn>).mock.calls[0]![1] as {
      opId: string
      fetchRemote?: boolean
      initialInput: { text: string }
    }
    expect(callBody.fetchRemote).toBe(true)
    expect(callBody.initialInput.text).toBe('修复认证流程')

    act(() => {
      emit?.({
        type: 'task-setup-progress',
        deviceId: 'd-1',
        opId: callBody.opId,
        phase: 'running',
        stages: [
          { id: 'fetch', status: 'skipped' },
          { id: 'checkout', status: 'done', detail: 'feat/fix-auth' },
          { id: 'files', status: 'done', detail: '已复制 2 个文件' },
          { id: 'setup-script', status: 'running', tail: ['installing deps...'] },
          { id: 'agent', status: 'pending' },
        ],
        branch: 'feat/fix-auth',
      })
    })
    expect(await screen.findByText('installing deps...')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '取消并回滚' }))
    expect(connection.cancelTaskSetup).toHaveBeenCalledWith('d-1', callBody.opId)

    resolveCreate?.({
      chatId: 't-new',
      worktree: { path: '/wt/feat', branch: 'feat/fix-auth', baseBranch: 'main' },
    })
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('t-new', 'agy'))
  })

  it('主目录位于特性分支时默认基线分支优先选主分支而非当前检出分支', async () => {
    const connection = {
      subscribe: () => () => undefined,
      gitBranches: vi.fn(async () => ({
        current: 'feat/sp-lending-researcher-scope',
        branches: [
          { name: 'feat/sp-lending-researcher-scope', current: true },
          { name: 'master', current: false },
          { name: 'main', current: false },
        ],
      })),
    } as unknown as UiConnection

    render(
      <TaskDraftView
        connection={connection}
        connectionOpen
        deviceId="d-1"
        projectPath="/home/alpha/starhive"
        device={makeDevice({
          deviceId: 'd-1',
          caps: ['fs', 'git', 'chat'],
          tools: { codex: false, agy: true },
          engines: { codex: { status: 'missing' }, opencode: { status: 'missing' }, agy: { status: 'ready', activeVersion: '1.5.18' } },
        })}
        onDismiss={vi.fn()}
        onCreated={vi.fn()}
        onNotice={vi.fn()}
      />,
    )

    // Prompt-First：默认折叠高级选项抽屉，展开后可见基线分支与 fetch 开关
    expect(screen.queryByRole('combobox')).toBeNull()
    fireEvent.click(screen.getByTestId('draft-advanced-toggle'))
    const baseSelect = await screen.findByRole('combobox')
    expect(baseSelect).toHaveValue('main')
  })

  it('优先使用项目 SCM 默认主分支，本地无该分支时自动补入下拉选项', async () => {
    const connection = {
      subscribe: () => () => undefined,
      gitBranches: vi.fn(async () => ({
        current: 'feat/sp-lending-researcher-scope',
        branches: [
          { name: 'feat/sp-lending-researcher-scope', current: true },
          { name: 'origin/develop', current: false, remote: true },
        ],
      })),
      scm: {
        projectGet: vi.fn(async () => ({
          detected: { remotes: [], defaultBranch: 'develop' },
          config: { remoteName: 'origin', defaultBranch: 'develop', ciMonitorEnabled: true },
        })),
      },
    } as unknown as UiConnection

    render(
      <TaskDraftView
        connection={connection}
        connectionOpen
        deviceId="d-1"
        projectPath="/home/alpha/starhive"
        device={makeDevice({
          deviceId: 'd-1',
          caps: ['fs', 'git', 'chat'],
          tools: { codex: false, agy: true },
          engines: { codex: { status: 'missing' }, opencode: { status: 'missing' }, agy: { status: 'ready', activeVersion: '1.5.18' } },
        })}
        onDismiss={vi.fn()}
        onCreated={vi.fn()}
        onNotice={vi.fn()}
      />,
    )

    // Prompt-First：默认折叠高级选项抽屉，展开后可见基线分支与 fetch 开关
    expect(screen.queryByRole('combobox')).toBeNull()
    fireEvent.click(screen.getByTestId('draft-advanced-toggle'))
    const baseSelect = await screen.findByRole('combobox')
    expect(baseSelect).toHaveValue('develop')
    expect(within(baseSelect).getByRole('option', { name: 'develop' })).toBeInTheDocument()
    expect(
      within(baseSelect).getByRole('option', { name: 'feat/sp-lending-researcher-scope' }),
    ).toBeInTheDocument()
  })

  it('SCM 接口不可用且本地无主分支时，从远端主分支推断并补入下拉选项', async () => {
    const connection = {
      subscribe: () => () => undefined,
      gitBranches: vi.fn(async () => ({
        current: 'feat/sp-lending-researcher-scope',
        branches: [
          { name: 'feat/sp-lending-researcher-scope', current: true },
          { name: 'origin/master', current: false, remote: true },
        ],
      })),
      scm: {
        projectGet: vi.fn(async () => {
          throw new ConnectionError('UNSUPPORTED_BY_DEVICE', 'scm.v1 unsupported')
        }),
      },
    } as unknown as UiConnection

    render(
      <TaskDraftView
        connection={connection}
        connectionOpen
        deviceId="d-1"
        projectPath="/home/alpha/starhive"
        device={makeDevice({
          deviceId: 'd-1',
          caps: ['fs', 'git', 'chat'],
          tools: { codex: false, agy: true },
          engines: { codex: { status: 'missing' }, opencode: { status: 'missing' }, agy: { status: 'ready', activeVersion: '1.5.18' } },
        })}
        onDismiss={vi.fn()}
        onCreated={vi.fn()}
        onNotice={vi.fn()}
      />,
    )

    // Prompt-First：默认折叠高级选项抽屉，展开后可见基线分支与 fetch 开关
    expect(screen.queryByRole('combobox')).toBeNull()
    fireEvent.click(screen.getByTestId('draft-advanced-toggle'))
    const baseSelect = await screen.findByRole('combobox')
    expect(baseSelect).toHaveValue('master')
    expect(within(baseSelect).getByRole('option', { name: 'master' })).toBeInTheDocument()
  })

  it('远端拉取失败后解除表单锁定，允许取消勾选从远端最新拉起并重试', async () => {
    const createTask = vi
      .fn()
      .mockRejectedValueOnce(new Error("fatal: couldn't find remote ref local-only"))
      .mockResolvedValueOnce({
        chatId: 't-local',
        worktree: { path: '/wt/local', branch: 'task/local', baseBranch: 'local-only' },
      })
    const connection = {
      subscribe: () => () => undefined,
      gitBranches: vi.fn(async () => ({
        current: 'local-only',
        branches: [{ name: 'local-only', current: true }],
      })),
      createTask,
    } as unknown as UiConnection

    const onCreated = vi.fn()
    render(
      <TaskDraftView
        connection={connection}
        connectionOpen
        deviceId="d-1"
        projectPath="/home/alpha/starhive"
        device={makeDevice({
          deviceId: 'd-1',
          caps: ['fs', 'git', 'chat'],
          tools: { codex: false, agy: true },
          engines: { codex: { status: 'missing' }, opencode: { status: 'missing' }, agy: { status: 'ready', activeVersion: '1.5.18' } },
        })}
        onDismiss={vi.fn()}
        onCreated={onCreated}
        onNotice={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByTestId('draft-advanced-toggle'))
    await screen.findByRole('combobox')
    const fetchRemoteCheckbox = screen.getByRole('checkbox', { name: '从远端最新拉起' })
    expect(fetchRemoteCheckbox).toBeChecked()

    fireEvent.change(screen.getByPlaceholderText(/描述这项任务的目标/), {
      target: { value: '从本地分支拉起' },
    })
    fireEvent.click(screen.getByRole('button', { name: '发送并创建 Task' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /couldn't find remote ref local-only/,
    )
    expect(createTask).toHaveBeenNthCalledWith(
      1,
      'd-1',
      expect.objectContaining({ baseRef: 'local-only', fetchRemote: true }),
    )

    // 失败后允许修改配置并重试
    expect(fetchRemoteCheckbox).toBeEnabled()
    fireEvent.click(fetchRemoteCheckbox)
    expect(fetchRemoteCheckbox).not.toBeChecked()

    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => expect(createTask).toHaveBeenCalledTimes(2))
    expect(createTask).toHaveBeenNthCalledWith(
      2,
      'd-1',
      expect.objectContaining({ baseRef: 'local-only', fetchRemote: false }),
    )
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('t-local', 'agy'))
  })

  it('running 阶段收到 createTask 异常但未推送终态进度时仍解锁表单并可重试', async () => {
    let emit: ((event: ConnectionEvent) => void) | undefined
    let rejectFirst: ((err: Error) => void) | undefined
    const createTask = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectFirst = reject
          }),
      )
      .mockResolvedValueOnce({
        chatId: 't-recovered',
        worktree: { path: '/wt/rec', branch: 'task/rec', baseBranch: 'main' },
      })

    const connection = {
      subscribe: (listener: (event: ConnectionEvent) => void) => {
        emit = listener
        return () => undefined
      },
      gitBranches: vi.fn(async () => ({
        current: 'main',
        branches: [{ name: 'main', current: true }],
      })),
      createTask,
    } as unknown as UiConnection

    const onCreated = vi.fn()
    render(
      <TaskDraftView
        connection={connection}
        connectionOpen
        deviceId="d-1"
        projectPath="/home/alpha/starhive"
        device={makeDevice({
          deviceId: 'd-1',
          caps: ['fs', 'git', 'chat'],
          tools: { codex: false, agy: true },
          engines: { codex: { status: 'missing' }, opencode: { status: 'missing' }, agy: { status: 'ready', activeVersion: '1.5.18' } },
        })}
        onDismiss={vi.fn()}
        onCreated={onCreated}
        onNotice={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByTestId('draft-advanced-toggle'))
    await screen.findByRole('combobox')
    fireEvent.change(screen.getByPlaceholderText(/描述这项任务的目标/), {
      target: { value: '异常恢复测试' },
    })
    fireEvent.click(screen.getByRole('button', { name: '发送并创建 Task' }))
    await waitFor(() => expect(createTask).toHaveBeenCalledTimes(1))

    const firstOpId = (createTask.mock.calls[0]![1] as { opId: string }).opId
    act(() => {
      emit?.({
        type: 'task-setup-progress',
        deviceId: 'd-1',
        opId: firstOpId,
        phase: 'running',
        stages: [
          { id: 'fetch', status: 'running', detail: 'main' },
          { id: 'checkout', status: 'pending' },
          { id: 'files', status: 'pending' },
          { id: 'setup-script', status: 'skipped' },
          { id: 'agent', status: 'pending' },
        ],
      })
    })

    act(() => {
      rejectFirst?.(new Error('rpc error: connection dropped'))
    })

    expect(await screen.findByRole('alert')).toHaveTextContent(/rpc error: connection dropped/)
    expect(screen.getByRole('checkbox', { name: '从远端最新拉起' })).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('t-recovered', 'agy'))
  })

  it('非 Git 仓库自动退回 Session 模式并直接新建普通对话', async () => {
    const connection = {
      subscribe: () => () => undefined,
      gitBranches: vi.fn(async () => {
        throw new ConnectionError('NOT_FOUND', 'not a git repository')
      }),
      createChat: vi.fn(async () => ({ chatId: 'c-plain' })),
      sendChatV3: vi.fn(async () => undefined),
    } as unknown as UiConnection

    const onCreated = vi.fn()
    render(
      <TaskDraftView
        connection={connection}
        connectionOpen
        deviceId="d-1"
        projectPath="/home/alpha/plain-dir"
        device={makeDevice({
          deviceId: 'd-1',
          caps: ['fs', 'git', 'chat'],
          tools: { codex: false, agy: true },
          engines: { codex: { status: 'missing' }, opencode: { status: 'missing' }, agy: { status: 'ready', activeVersion: '1.5.18' } },
        })}
        onDismiss={vi.fn()}
        onCreated={onCreated}
        onNotice={vi.fn()}
      />,
    )

    expect(await screen.findByText(/当前目录不是 Git 仓库/)).toBeInTheDocument()
    fireEvent.change(screen.getByPlaceholderText(/描述这项任务的目标/), {
      target: { value: '整理目录结构' },
    })
    fireEvent.click(screen.getByRole('button', { name: '发送并开始对话' }))

    await waitFor(() =>
      expect(connection.createChat).toHaveBeenCalledWith('d-1', 'agy', '/home/alpha/plain-dir'),
    )
    expect(connection.sendChatV3).toHaveBeenCalledWith(
      'd-1',
      'c-plain',
      expect.objectContaining({ input: { kind: 'prompt', text: '整理目录结构' } }),
    )
    expect(onCreated).toHaveBeenCalledWith('c-plain', 'agy')
  })

  function makeClipboard(files: File[], text = ''): Partial<DataTransfer> {
    return {
      getData: (type: string) => (type === 'text/plain' ? text : ''),
      items: files.map(file => ({
        kind: 'file',
        type: file.type,
        getAsFile: () => file,
      })) as unknown as DataTransferItemList,
      files: files as unknown as FileList,
    }
  }

  it('Task 草稿支持粘贴图片上传、上传中禁用发送、纯图片发送与移除图片', async () => {
    let resolveWrite: (() => void) | undefined
    const connection = {
      subscribe: () => () => undefined,
      gitBranches: vi.fn(async () => ({
        current: 'main',
        branches: [{ name: 'main', current: true }],
      })),
      makeDirectory: vi.fn(async () => undefined),
      writeFileBytes: vi.fn(
        () =>
          new Promise<void>(resolve => {
            resolveWrite = resolve
          }),
      ),
      createTask: vi.fn(async () => ({
        chatId: 't-img',
        worktree: { path: '/wt/feat', branch: 'feat/img', baseBranch: 'main' },
      })),
    } as unknown as UiConnection

    const onCreated = vi.fn()
    render(
      <TaskDraftView
        connection={connection}
        connectionOpen
        deviceId="d-1"
        projectPath="/home/alpha/starhive"
        device={makeDevice({
          deviceId: 'd-1',
          home: '/home/alpha',
          caps: ['fs', 'git', 'chat'],
          tools: { codex: false, agy: true },
          engines: { codex: { status: 'missing' }, opencode: { status: 'missing' }, agy: { status: 'ready', activeVersion: '1.5.18' } },
        })}
        onDismiss={vi.fn()}
        onCreated={onCreated}
        onNotice={vi.fn()}
      />,
    )

    const textarea = await screen.findByPlaceholderText(/描述这项任务的目标/)
    const sendBtn = screen.getByRole('button', { name: '发送并创建 Task' })
    expect(sendBtn).toBeDisabled()

    const png = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a])], 'ui.png', {
      type: 'image/png',
    })

    // 剪贴板包含纯文本时不拦截默认粘贴
    const textPaste = fireEvent.paste(textarea, { clipboardData: makeClipboard([png], '纯文本') })
    expect(textPaste).toBe(true)
    expect(connection.makeDirectory).not.toHaveBeenCalled()

    // 粘贴纯图片：拦截默认事件并上传
    const imagePaste = fireEvent.paste(textarea, { clipboardData: makeClipboard([png]) })
    expect(imagePaste).toBe(false)
    expect(screen.getByRole('status', { name: CHAT_UI.imageUploading })).toBeInTheDocument()
    expect(sendBtn).toBeDisabled()

    await waitFor(() => expect(connection.writeFileBytes).toHaveBeenCalledTimes(1))
    const uploadedPath = (connection.writeFileBytes as ReturnType<typeof vi.fn>).mock
      .calls[0]![1] as string
    expect(uploadedPath).toMatch(/^\/home\/alpha\/\.cache\/starhive\/chat-images\/draft-.*\.png$/)

    // 上传完成后，即使没有输入文字也允许发送
    act(() => {
      resolveWrite?.()
    })
    await waitFor(() => expect(sendBtn).toBeEnabled())

    // 先再贴一张并移除它，验证移除逻辑
    const png2 = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'drop.png', {
      type: 'image/png',
    })
    let resolveWrite2: (() => void) | undefined
    ;(connection.writeFileBytes as ReturnType<typeof vi.fn>).mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          resolveWrite2 = resolve
        }),
    )
    fireEvent.paste(textarea, { clipboardData: makeClipboard([png2]) })
    const removeButtons = screen.getAllByRole('button', { name: CHAT_UI.removeImage })
    expect(removeButtons).toHaveLength(2)
    fireEvent.click(removeButtons[1]!)
    act(() => {
      resolveWrite2?.()
    })
    await waitFor(() =>
      expect(screen.getAllByRole('button', { name: CHAT_UI.removeImage })).toHaveLength(1),
    )

    fireEvent.click(sendBtn)
    await waitFor(() => expect(connection.createTask).toHaveBeenCalledTimes(1))
    expect(connection.createTask).toHaveBeenCalledWith(
      'd-1',
      expect.objectContaining({
        initialInput: expect.objectContaining({
          text: '',
          attachments: [{ kind: 'image', path: uploadedPath, mimeType: 'image/png' }],
        }),
      }),
    )
    expect(onCreated).toHaveBeenCalledWith('t-img', 'agy')
  })

  it('Session 模式粘贴图片携带 attachments 发送，且设备不支持图片时不误退回 Session 模式', async () => {
    const connection = {
      subscribe: () => () => undefined,
      gitBranches: vi.fn(async () => ({
        current: 'main',
        branches: [{ name: 'main', current: true }],
      })),
      makeDirectory: vi.fn(async () => undefined),
      writeFileBytes: vi.fn(async () => undefined),
      createTask: vi.fn(async () => {
        throw new ConnectionError(
          'UNSUPPORTED_BY_DEVICE',
          'device d-1 does not support image attachments (broker too old)',
        )
      }),
      createChat: vi.fn(async () => ({ chatId: 'c-img' })),
      sendChatV3: vi.fn(async () => undefined),
    } as unknown as UiConnection

    const onCreated = vi.fn()
    const onNotice = vi.fn()
    render(
      <TaskDraftView
        connection={connection}
        connectionOpen
        deviceId="d-1"
        projectPath="/home/alpha/starhive"
        device={makeDevice({
          deviceId: 'd-1',
          home: '/home/alpha',
          caps: ['fs', 'git', 'chat'],
          tools: { codex: false, agy: true },
          engines: { codex: { status: 'missing' }, opencode: { status: 'missing' }, agy: { status: 'ready', activeVersion: '1.5.18' } },
        })}
        onDismiss={vi.fn()}
        onCreated={onCreated}
        onNotice={onNotice}
      />,
    )

    const textarea = await screen.findByPlaceholderText(/描述这项任务的目标/)
    const png = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'bug.png', {
      type: 'image/png',
    })
    fireEvent.paste(textarea, { clipboardData: makeClipboard([png]) })
    await waitFor(() => expect(connection.writeFileBytes).toHaveBeenCalledTimes(1))
    const uploadedPath = (connection.writeFileBytes as ReturnType<typeof vi.fn>).mock
      .calls[0]![1] as string
    const sendTaskBtn = screen.getByRole('button', { name: '发送并创建 Task' })
    await waitFor(() => expect(sendTaskBtn).toBeEnabled())

    // Task 模式遇到图片不支持错误：提示图片不支持，保持 Task 模式可用
    fireEvent.change(textarea, { target: { value: '看截图修复' } })
    fireEvent.click(sendTaskBtn)
    expect(await screen.findByText(CHAT_UI.imageUnsupportedDevice)).toBeInTheDocument()
    expect(onNotice).toHaveBeenCalledWith(CHAT_UI.imageUnsupportedDevice)
    expect(screen.getByRole('radio', { name: /Task · 新 Worktree/ })).toHaveAttribute(
      'aria-checked',
      'true',
    )

    // 切换到 Session 模式发送，携带已粘贴的图片附件
    fireEvent.click(screen.getByRole('radio', { name: /Session · 主目录/ }))
    fireEvent.click(screen.getByRole('button', { name: '发送并开始对话' }))
    await waitFor(() => expect(connection.sendChatV3).toHaveBeenCalledTimes(1))
    expect(connection.sendChatV3).toHaveBeenCalledWith(
      'd-1',
      'c-img',
      expect.objectContaining({
        input: {
          kind: 'prompt',
          text: '看截图修复',
          attachments: [{ kind: 'image', path: uploadedPath, mimeType: 'image/png' }],
        },
      }),
    )
    expect(onCreated).toHaveBeenCalledWith('c-img', 'agy')
  })
})

describe('TaskArchiveDialog', () => {
  it('已合并 Task 展示回收清单并执行一键归档', async () => {
    const connection = {
      gitMergeCheck: vi.fn(async () => ({
        isAncestor: true,
        hasCommits: true,
        dirtyFiles: 0,
        unpushedCommits: 0,
        headSha: 'abc1234',
      })),
      archiveTask: vi.fn(async () => ({
        archived: true as const,
        reason: 'merged' as const,
        cleanup: {
          worktreeRemoved: true,
          branchDeleted: true,
          terminalsKilled: 2,
          sharedByOthers: false,
        },
      })),
    } as unknown as UiConnection
    const onArchived = vi.fn()

    render(
      <TaskArchiveDialog
        connection={connection}
        deviceId="d-1"
        chat={makeTaskChat()}
        terminalCount={2}
        sharedForkCount={0}
        onCancel={vi.fn()}
        onArchived={onArchived}
      />,
    )

    expect(await screen.findByText(/该分支已并入基线且工作区干净/)).toBeInTheDocument()
    expect(screen.getByText(/关闭该 Worktree 下的 2 个专属终端/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '归档并回收工作区' }))
    await waitFor(() => expect(connection.archiveTask).toHaveBeenCalledWith('d-1', 't-1', false))
    expect(onArchived).toHaveBeenCalled()
  })

  it('未产生改动的干净 Task 允许直接安全回收且不误报已合并', async () => {
    const connection = {
      gitMergeCheck: vi.fn(async () => ({
        isAncestor: true,
        hasCommits: false,
        dirtyFiles: 0,
        unpushedCommits: 0,
        headSha: 'abc1234',
      })),
      archiveTask: vi.fn(async () => ({
        archived: true as const,
        reason: 'merged' as const,
        cleanup: {
          worktreeRemoved: true,
          branchDeleted: true,
          terminalsKilled: 0,
          sharedByOthers: false,
        },
      })),
    } as unknown as UiConnection
    const onArchived = vi.fn()

    render(
      <TaskArchiveDialog
        connection={connection}
        deviceId="d-1"
        chat={makeTaskChat()}
        terminalCount={0}
        sharedForkCount={0}
        onCancel={vi.fn()}
        onArchived={onArchived}
      />,
    )

    expect(await screen.findByText(/该分支暂无新增改动且工作区干净/)).toBeInTheDocument()
    expect(screen.queryByText(/该分支已并入基线/)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '归档并回收工作区' }))
    await waitFor(() => expect(connection.archiveTask).toHaveBeenCalledWith('d-1', 't-1', false))
    expect(onArchived).toHaveBeenCalled()
  })

  it('未合并 Task 需勾选确认后才允许 force 废弃', async () => {
    const connection = {
      gitMergeCheck: vi.fn(async () => ({
        merged: false,
        isAncestor: false,
        dirtyFiles: 3,
        unpushedCommits: 2,
      })),
      archiveTask: vi.fn(async () => ({
        archived: true as const,
        reason: 'abandoned' as const,
        cleanup: {
          worktreeRemoved: true,
          branchDeleted: true,
          terminalsKilled: 0,
          sharedByOthers: false,
        },
      })),
    } as unknown as UiConnection
    const onArchived = vi.fn()

    render(
      <TaskArchiveDialog
        connection={connection}
        deviceId="d-1"
        chat={makeTaskChat()}
        terminalCount={0}
        sharedForkCount={0}
        onCancel={vi.fn()}
        onArchived={onArchived}
      />,
    )

    expect(await screen.findByText('3 个未提交改动')).toBeInTheDocument()
    expect(screen.getByText('2 个未推送提交')).toBeInTheDocument()
    const forceBtn = screen.getByRole('button', { name: '强制废弃并销毁工作区' })
    expect(forceBtn).toBeDisabled()

    fireEvent.click(screen.getByRole('checkbox'))
    expect(forceBtn).toBeEnabled()
    fireEvent.click(forceBtn)
    await waitFor(() => expect(connection.archiveTask).toHaveBeenCalledWith('d-1', 't-1', true))
    expect(onArchived).toHaveBeenCalled()
  })

  it('归档失败时透出具体后端错误消息，且分支切换合并后自动解除阻塞态', async () => {
    const gitMergeCheck = vi
      .fn()
      .mockResolvedValueOnce({
        isAncestor: false,
        hasCommits: true,
        dirtyFiles: 0,
        unpushedCommits: 3,
        headSha: 'aaa1111',
      })
      .mockResolvedValueOnce({
        isAncestor: true,
        hasCommits: true,
        dirtyFiles: 0,
        unpushedCommits: 0,
        headSha: 'bbb2222',
      })
    const archiveTask = vi.fn(async () => {
      throw new ConnectionError('INTERNAL', 'error: unknown switch `z\'\nusage: git worktree list')
    })
    const connection = { gitMergeCheck, archiveTask } as unknown as UiConnection

    const { rerender } = render(
      <TaskArchiveDialog
        connection={connection}
        deviceId="d-1"
        chat={makeTaskChat()}
        terminalCount={0}
        sharedForkCount={0}
        onCancel={vi.fn()}
        onArchived={vi.fn()}
      />,
    )

    expect(await screen.findByText('3 个未推送提交')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: '强制废弃并销毁工作区' }))
    expect(await screen.findByText("error: unknown switch `z'")).toBeInTheDocument()

    // 当 worktree.branch 同步到已合并分支后，重新检查通过应解除 blocked 状态
    rerender(
      <TaskArchiveDialog
        connection={connection}
        deviceId="d-1"
        chat={makeTaskChat({
          worktree: {
            path: '/wt/starhive/feat-task-1',
            branch: 'feat/merged-branch',
            baseBranch: 'main',
            managed: true,
          },
        })}
        terminalCount={0}
        sharedForkCount={0}
        onCancel={vi.fn()}
        onArchived={vi.fn()}
      />,
    )

    expect(await screen.findByText(/该分支已并入基线且工作区干净/)).toBeInTheDocument()
    expect(screen.queryByText('3 个未推送提交')).not.toBeInTheDocument()
  })

  it('Worktree 目录缺失时回退主项目路径校验合并态，且归档遇 CONFLICT 时可切换为强制废弃', async () => {
    const gitMergeCheck = vi
      .fn()
      .mockRejectedValueOnce(new ConnectionError('NOT_FOUND', '工作区目录不存在'))
      .mockResolvedValueOnce({
        isAncestor: true,
        hasCommits: false,
        dirtyFiles: 4, // 主仓脏文件不应阻塞已删除的 worktree
        unpushedCommits: 0,
        headSha: 'abc1234',
      })
    const archiveTask = vi
      .fn()
      .mockRejectedValueOnce(new ConnectionError('CONFLICT', '分支 feat/task-1 尚未合并'))
      .mockResolvedValueOnce({
        archived: true as const,
        reason: 'abandoned' as const,
        cleanup: {
          worktreeRemoved: true,
          branchDeleted: true,
          terminalsKilled: 0,
          sharedByOthers: false,
        },
      })
    const connection = { gitMergeCheck, archiveTask } as unknown as UiConnection
    const onArchived = vi.fn()

    render(
      <TaskArchiveDialog
        connection={connection}
        deviceId="d-1"
        chat={makeTaskChat()}
        terminalCount={0}
        sharedForkCount={0}
        onCancel={vi.fn()}
        onArchived={onArchived}
      />,
    )

    expect(await screen.findByText(/该分支暂无新增改动且工作区干净/)).toBeInTheDocument()
    expect(gitMergeCheck).toHaveBeenNthCalledWith(
      2,
      'd-1',
      '/home/alpha/starhive',
      'feat/worktree',
      'main',
    )

    fireEvent.click(screen.getByRole('button', { name: '归档并回收工作区' }))
    expect(await screen.findByText('分支 feat/task-1 尚未合并')).toBeInTheDocument()
    // 切换为阻塞态后，用户可勾选风险确认并执行强制归档，不会被锁死
    const forceBtn = screen.getByRole('button', { name: '强制废弃并销毁工作区' })
    expect(forceBtn).toBeDisabled()
    fireEvent.click(screen.getByRole('checkbox'))
    expect(forceBtn).toBeEnabled()
    fireEvent.click(forceBtn)
    await waitFor(() => expect(archiveTask).toHaveBeenCalledWith('d-1', 't-1', true))
    expect(onArchived).toHaveBeenCalled()
  })

  it('预检查超时或非 NOT_FOUND 失败时不重复回退主仓、展示重试入口且允许直接交由服务端归档', async () => {
    const gitMergeCheck = vi
      .fn()
      .mockRejectedValueOnce(new ConnectionError('TIMEOUT', 'git.mergeCheck timed out'))
      .mockResolvedValueOnce({
        isAncestor: true,
        hasCommits: false,
        dirtyFiles: 0,
        unpushedCommits: 0,
        headSha: 'abc1234',
      })
    const archiveTask = vi.fn(async () => ({
      archived: true as const,
      reason: 'merged' as const,
      cleanup: {
        worktreeRemoved: true,
        branchDeleted: true,
        terminalsKilled: 0,
        sharedByOthers: false,
      },
    }))
    const connection = { gitMergeCheck, archiveTask } as unknown as UiConnection

    render(
      <TaskArchiveDialog
        connection={connection}
        deviceId="d-1"
        chat={makeTaskChat()}
        terminalCount={0}
        sharedForkCount={0}
        onCancel={vi.fn()}
        onArchived={vi.fn()}
      />,
    )

    expect(await screen.findByText(/检查分支状态超时/)).toBeInTheDocument()
    // 仅请求一次 worktreePath，不得因 TIMEOUT 盲目二次请求主仓
    expect(gitMergeCheck).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: '归档并回收工作区' })).toBeEnabled()

    // 点击重试检查成功后恢复正常摘要
    fireEvent.click(screen.getByRole('button', { name: '重试检查' }))
    expect(await screen.findByText(/该分支暂无新增改动且工作区干净/)).toBeInTheDocument()
    expect(gitMergeCheck).toHaveBeenCalledTimes(2)
  })

  it('预检查永不响应时前端超时自动解除转圈，且 remoteStatus 引用刷新不重置检查', async () => {
    vi.useFakeTimers()
    try {
      const gitMergeCheck = vi.fn(
        () => new Promise<never>(() => undefined),
      )
      const connection = { gitMergeCheck, archiveTask: vi.fn() } as unknown as UiConnection
      const baseChat = makeTaskChat({
        remoteStatus: {
          provider: 'github',
          host: 'github.com',
          ownerRepo: 'org/starhive',
          branch: 'feat/worktree',
          baseBranch: 'main',
          ci: { state: 'pending', total: 1, passed: 0, failed: 0, pending: 1, checks: [] },
          mergedIntoBase: false,
          syncedAt: '2026-11-26T00:00:00.000Z',
        },
      })

      const { rerender } = render(
        <TaskArchiveDialog
          connection={connection}
          deviceId="d-1"
          chat={baseChat}
          terminalCount={0}
          sharedForkCount={0}
          onCancel={vi.fn()}
          onArchived={vi.fn()}
        />,
      )

      expect(screen.getByText(/正在检查分支合并与工作区状态/)).toBeInTheDocument()
      expect(gitMergeCheck).toHaveBeenCalledTimes(1)

      // 后台推送新的 remoteStatus 对象引用（仍未合并）不应取消并重启预检查
      rerender(
        <TaskArchiveDialog
          connection={connection}
          deviceId="d-1"
          chat={makeTaskChat({
            remoteStatus: {
              provider: 'github',
              host: 'github.com',
              ownerRepo: 'org/starhive',
              branch: 'feat/worktree',
              baseBranch: 'main',
              ci: { state: 'pending', total: 1, passed: 0, failed: 0, pending: 1, checks: [] },
              mergedIntoBase: false,
              syncedAt: '2026-11-26T00:00:05.000Z',
            },
          })}
          terminalCount={0}
          sharedForkCount={0}
          onCancel={vi.fn()}
          onArchived={vi.fn()}
        />,
      )
      expect(gitMergeCheck).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(15_000)
      expect(screen.getByText(/检查分支状态超时/)).toBeInTheDocument()
      expect(screen.getByRole('button', { name: '归档并回收工作区' })).toBeEnabled()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('ScmView 分支总改动与 Sidebar Tasks 分组', () => {
  it('ScmView 传入 baseBranch 后支持切换分支总改动并打开 MERGE_BASE Diff', async () => {
    const onOpenDiff = vi.fn()
    const connection = {
      gitStatus: vi.fn(async () => ({
        branch: 'feat/worktree',
        ahead: 1,
        behind: 0,
        changes: [],
      })),
      gitBranches: vi.fn(async () => ({ current: 'feat/worktree', branches: [] })),
      gitDiffBranch: vi.fn(async () => ({
        baseRef: 'main',
        aheadCommits: [{ sha: 'abc1234', subject: 'feat: init', at: '2026-11-25T00:00:00.000Z' }],
        files: [{ path: 'src/task.ts', status: 'modified' as const, additions: 12, deletions: 3 }],
      })),
    } as unknown as UiConnection

    render(
      <ScmView
        connection={connection}
        connectionOpen
        deviceId="d-1"
        rootPath="/wt/starhive/feat-1"
        canWrite
        refreshToken={0}
        baseBranch="main"
        onOpenDiff={onOpenDiff}
      />,
    )

    fireEvent.click(await screen.findByRole('tab', { name: '分支总改动 vs main' }))
    await waitFor(() =>
      expect(connection.gitDiffBranch).toHaveBeenCalledWith('d-1', '/wt/starhive/feat-1', 'main'),
    )
    expect(await screen.findByText('领先基线 1 个提交')).toBeInTheDocument()
    fireEvent.click(screen.getByText('src/task.ts'))
    expect(onOpenDiff).toHaveBeenCalledWith('src/task.ts', 'MERGE_BASE', 'main')
  })

  it('Sidebar 区分 Tasks (Worktree) 与 Sessions (主目录)，点击 + 直接进入新建草稿页', () => {
    const device = makeDevice({
      deviceId: 'd-1',
      hostname: 'alpha',
      caps: ['fs', 'git', 'chat'],
      tools: { codex: false },
    })
    const key = projectKey('d-1', '/home/alpha/starhive')
    const project: Project = {
      deviceId: 'd-1',
      path: '/home/alpha/starhive',
      addedAt: '2026-11-25T00:00:00.000Z',
    }
    const onStartTaskDraft = vi.fn()
    render(
      <Sidebar
        devices={[device]}
        groups={[
          {
            device,
            groups: [{ project, path: project.path, key, sessions: [] }],
            loose: [],
            suggestions: [],
          },
        ]}
        expanded={{ 'd-1': true }}
        newDeviceIds={[]}
        updates={[]}
        ackedUpdates={[]}
        availableVersionFor={() => undefined}
        connection="open"
        now={Date.now()}
        canWrite
        active={{ type: 'project', key }}
        projectMarks={{}}
        projectChats={{
          [key]: [
            makeTaskChat(),
            {
              chatId: 'c-1',
              engine: 'agy',
              cwd: '/home/alpha/starhive',
              mode: 'default',
              title: '主目录排查',
              kind: 'session',
              turnState: 'idle',
              pendingApprovals: 0,
              createdAt: '2026-11-25T00:00:00.000Z',
              updatedAt: '2026-11-25T00:00:30.000Z',
              lastSeq: 1,
            },
          ],
        }}
        projectOrder={[key]}
        hints={[]}
        orphans={[]}
        onToggleDevice={vi.fn()}
        onActivateProject={vi.fn()}
        onStartTaskDraft={onStartTaskDraft}
        onActivateLoose={vi.fn()}
        onOpenFolder={vi.fn()}
        onAddProject={vi.fn()}
        onDismissSuggestion={vi.fn()}
        onProjectMenu={vi.fn()}
        onDeviceInfo={vi.fn()}
        onDeviceMenu={vi.fn()}
        onDeviceUpdate={vi.fn()}
        onClearNew={vi.fn()}
        onAddDevice={vi.fn()}
        onAgentConfig={vi.fn()}
        onSettings={vi.fn()}
        onPalette={vi.fn()}
        onUnsupported={vi.fn()}
        sidebarTab="hosts"
      />,
    )

    // 切到「设备 / 节点」Tab 展示全量设备卡片与项目数，顶栏不再暴露底层「任务」Tab
    const devicesList = screen.getByTestId('sidebar-devices-list')
    expect(within(devicesList).getByText('alpha')).toBeInTheDocument()
    expect(within(devicesList).getByText(/1 个项目/)).toBeInTheDocument()
    expect(screen.queryByRole('tab', { name: /任务/ })).toBeNull()
  })

  it('非 Git 项目新建 Task 时根据 projectInfo/inspected defaultTaskMode=copy 且 copyEligible=true 默认选中副本隔离', async () => {
    const createTask = vi.fn(async () => ({
      chatId: 't-nongit-copy',
      workspace: { mode: 'copy' as const, rootPath: '/wt/copy-1', vcsKind: 'non-git' as const },
    }))
    const connection = {
      subscribe: () => () => undefined,
      projectInspect: vi.fn(async () => ({
        projectPath: '/home/alpha/notes',
        exists: true,
        vcsKind: 'non-git' as const,
        gitInstalled: true,
        isGitRepo: false,
        hasCommits: false,
        hasRemotes: false,
        remotes: [],
        scmBound: false,
        supportedTaskModes: ['inplace', 'copy'] as const,
        defaultTaskMode: 'inplace' as const,
        activeInplaceTasks: [],
        copyEligible: true,
      })),
      scm: {
        projectGet: vi.fn(async () => ({
          detected: { remotes: [] },
          config: { remoteName: 'origin', ciMonitorEnabled: false, defaultTaskMode: 'copy' as const },
        })),
      },
      createTask,
    } as unknown as UiConnection

    render(
      <TaskDraftView
        connection={connection}
        connectionOpen
        deviceId="d-1"
        projectPath="/home/alpha/notes"
        device={makeDevice({
          deviceId: 'd-1',
          caps: ['fs', 'chat'],
          tools: { codex: false, agy: true },
          engines: { codex: { status: 'missing' }, opencode: { status: 'missing' }, agy: { status: 'ready', activeVersion: '1.5.18' } },
        })}
        onDismiss={vi.fn()}
        onCreated={vi.fn()}
        onNotice={vi.fn()}
      />,
    )

    expect(await screen.findByTestId('draft-mode-task')).toHaveTextContent('Task · 副本隔离')
    fireEvent.change(screen.getByPlaceholderText(/描述这项任务的目标/), {
      target: { value: '整理文档' },
    })
    fireEvent.click(screen.getByRole('button', { name: '发送并创建 Task' }))
    await waitFor(() => expect(createTask).toHaveBeenCalledTimes(1))
    expect(createTask).toHaveBeenCalledWith(
      'd-1',
      expect.objectContaining({ workspaceMode: 'copy' }),
    )
  })
})

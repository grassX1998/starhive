import type {
  DeviceSummary,
  HostAgentScope,
  HostAgentTranscriptEntry,
  Project,
} from '@starhive/protocol'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ConnectionEvent } from '../../conn/types'
import type { UiConnection } from '../../conn/UiConnection'
import { keyForProject } from '../../state/workspaceState'
import { resetChatImagePreviews } from '../chat/chatImages'
import { DeviceHostWorkspace } from './DeviceHostWorkspace'
import { HostAgentView } from './HostAgentView'

const DEVICE: DeviceSummary = {
  deviceId: 'dev-1',
  hostname: 'macbook-pro',
  os: 'darwin',
  arch: 'arm64',
  version: '0.45.0',
  home: '/Users/demo',
  status: 'online',
  lastSeenAt: '2026-12-04T08:00:00.000Z',
}

const PROJECTS: Project[] = [
  {
    deviceId: 'dev-1',
    path: '/workspace/starhive',
    addedAt: '2026-12-04T08:00:00.000Z',
  },
]

function mockObjectUrl(value: string): () => void {
  const original = Object.getOwnPropertyDescriptor(URL, 'createObjectURL')
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    writable: true,
    value: vi.fn(() => value),
  })
  return () => {
    if (original === undefined) {
      delete (URL as { createObjectURL?: unknown }).createObjectURL
    } else {
      Object.defineProperty(URL, 'createObjectURL', original)
    }
  }
}

function createMockConnection(options: {
  entries: HostAgentTranscriptEntry[]
  boardOverride?: Partial<import('@starhive/protocol').HostAgentStateBoard>
  statFile?: (deviceId: string, path: string) => Promise<unknown>
  readFile?: (deviceId: string, path: string) => Promise<{ content: string; totalSize: number }>
  readFileBytes?: (deviceId: string, path: string, maxBytes?: number) => Promise<Uint8Array>
}) {
  const listeners = new Set<(ev: ConnectionEvent) => void>()

  const makeSummary = (scope: HostAgentScope) => ({
    hostId: scope.kind === 'project' ? 'project:starhive' : 'device:self',
    scope,
    title: 'macbook-pro · Host Agent',
    turnState: 'idle' as const,
    modelSelection: {},
    resolvedProviderId: 'magpie',
    resolvedModel: 'claude-sonnet-4-5',
    activeTasksCount: 0,
    pendingDecisionsCount: 0,
    enabledCronsCount: 0,
    compression: {
      estimatedTokens: 600,
      softBudgetTokens: 14000,
      hardBudgetTokens: 24000,
      compressedSpans: 0,
      prunedToolResults: 0,
      archiveDigestCount: 0,
      memoryBytes: 0,
    },
    lastSeq: options.entries[options.entries.length - 1]?.seq ?? 0,
    updatedAt: '2026-12-04T08:00:00.000Z',
  })

  const makeBoard = (scope: HostAgentScope) => ({
    generatedAt: '2026-12-04T08:00:00.000Z',
    scope,
    activeTasks: [],
    pendingDecisions: [],
    pendingTaskConfirmations: [],
    enabledCronsCount: 0,
    ...options.boardOverride,
  })

  const hostAgent = {
    subscribe: vi.fn(async (_deviceId: string, scope: HostAgentScope) => ({
      hostId: scope.kind === 'project' ? 'project:starhive' : 'device:self',
      summary: makeSummary(scope),
      board: makeBoard(scope),
      entries: options.entries,
      hasMore: false,
    })),
    get: vi.fn(async (_deviceId: string, scope: HostAgentScope) => ({
      summary: makeSummary(scope),
      board: makeBoard(scope),
      memory: '',
      projectMemories: {},
      models: [],
    })),
    listCrons: vi.fn(async () => ({ jobs: [], recentRuns: [] })),
    queueList: vi.fn(async () => ({ queue: [] })),
    send: vi.fn(async () => ({ hostId: 'device:self', acceptedSeq: 1 })),
    abort: vi.fn(async () => ({})),
    configure: vi.fn(async (_deviceId: string, input: { scope: HostAgentScope }) => ({
      summary: makeSummary(input.scope),
    })),
    compress: vi.fn(async () => ({
      compression: makeSummary({ kind: 'device' }).compression,
    })),
  }

  const statFile = vi.fn(
    options.statFile ??
      (async (_deviceId: string, path: string) => {
        if (path.endsWith('.png')) {
          return { type: 'file' as const, size: 12000, mtimeMs: 0, mode: 0o644, isBinary: true }
        }
        if (path.endsWith('.zip')) {
          return { type: 'file' as const, size: 409600, mtimeMs: 0, mode: 0o644, isBinary: true }
        }
        return {
          type: 'file' as const,
          size: 256,
          mtimeMs: 0,
          mode: 0o644,
          isBinary: false,
          sha256: 'a'.repeat(64),
        }
      }),
  )
  const readFile = vi.fn(
    options.readFile ??
      (async (_deviceId: string, path: string) => {
        if (path === '/Users/demo/docs/design.md') {
          return { content: '# 总体架构\n\n详见 [子文档](./sub.md)。', totalSize: 32 }
        }
        if (path === '/Users/demo/docs/sub.md') {
          return { content: '# 子文档标题\n\n子文档正文。', totalSize: 24 }
        }
        if (path === '/workspace/starhive/README.md') {
          return { content: '# Starhive README\n\n项目说明。', totalSize: 28 }
        }
        if (path === '/workspace/starhive/packages/web/src/App.tsx') {
          return { content: 'export function App() {\n  return null\n}', totalSize: 38 }
        }
        return {
          content: 'const a = 1\nconst targetLine = 2\nconst c = 3',
          totalSize: 44,
        }
      }),
  )
  const readFileBytes = vi.fn(
    options.readFileBytes ?? (async () => new Uint8Array([137, 80, 78, 71])),
  )

  const connection = {
    hostAgent,
    subscribe: vi.fn((fn: (ev: ConnectionEvent) => void) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    }),
    approveChat: vi.fn(async () => ({})),
    chatAnswer: vi.fn(async () => ({})),
    subscribeChat: vi.fn(async () => ({
      summary: {
        chatId: 'rem-task-1',
        engine: 'claude',
        cwd: '/srv/api',
        mode: 'default',
        turnState: 'idle',
        createdAt: '2026-12-04T08:00:00.000Z',
        updatedAt: '2026-12-04T08:00:00.000Z',
        lastSeq: 1,
      },
      events: [],
      hasMore: false,
    })),
    unsubscribeChat: vi.fn(async () => ({})),
    statFile,
    readFile,
    readFileBytes,
  } as unknown as UiConnection

  return { connection, hostAgent, statFile, readFile, readFileBytes }
}

describe('DeviceHostWorkspace 原地图片与文档预览（不误跳新建 Task）', () => {
  afterEach(() => {
    cleanup()
    resetChatImagePreviews()
  })

  it('在设备总控点击用户图片、Markdown 图片、文档链接、代码行号与二进制附件均原地弹窗预览，不触发项目切换', async () => {
    const restoreObjectUrl = mockObjectUrl('blob:device-host-preview')
    try {
      const mock = createMockConnection({
        entries: [
          {
            seq: 1,
            at: '2026-12-04T08:00:01.000Z',
            kind: 'user',
            text: '看下这张截图',
            attachments: [
              {
                kind: 'image',
                path: '/Users/demo/.cache/starhive/chat-images/host/user-shot.png',
                mimeType: 'image/png',
              },
            ],
          },
          {
            seq: 2,
            at: '2026-12-04T08:00:02.000Z',
            kind: 'assistant',
            origin: 'user',
            text: [
              '巡检结果：',
              '',
              '![架构截图](/Users/demo/shots/arch.png)',
              '',
              '[![外链包图](/Users/demo/shots/cov.png)](/Users/demo/shots/cov.png)',
              '',
              '文档：[设计方案](/Users/demo/docs/design.md) · [项目说明](./README.md) · [核心代码](/Users/demo/src/app.ts#L2) · [归档包](/Users/demo/release.zip) · [官网](https://example.com)',
            ].join('\n'),
          },
        ],
      })

      const onOpenProjectFile = vi.fn()
      const onOpenProject = vi.fn()
      const onOpenProjectChat = vi.fn()

      render(
        <DeviceHostWorkspace
          device={DEVICE}
          projects={PROJECTS}
          initialFocusProjectPath="/workspace/starhive"
          connection={mock.connection}
          connectionOpen
          sidebarVisible
          onShowSidebar={vi.fn()}
          onOpenUpdates={vi.fn()}
          onOpenProjectFile={onOpenProjectFile}
          onOpenProject={onOpenProject}
          onOpenProjectChat={onOpenProjectChat}
          onToast={vi.fn()}
        />,
      )

      // 1. 点击用户上传的图片缩略图 -> 弹出限定在右侧主视窗的居中模态弹窗，不锁 body 滚动且绝不调用 onOpenProjectFile
      const userImg = await waitFor(() => screen.getByRole('img', { name: 'user-shot.png' }))
      fireEvent.click(userImg.closest('button')!)
      const overlayHost = screen.getByTestId('device-preview-overlay-host')
      const userImgModal = await waitFor(() => screen.getByTestId('host-agent-file-preview-modal'))
      expect(overlayHost).toContainElement(userImgModal)
      expect(userImgModal).toHaveAttribute('role', 'dialog')
      expect(userImgModal).toHaveAttribute('aria-modal', 'true')
      expect(userImgModal).toHaveAttribute('data-scoped', 'true')
      expect(document.body.style.overflow).toBe('')
      expect(within(userImgModal).getByRole('img', { name: 'user-shot.png' })).toHaveAttribute(
        'src',
        'blob:device-host-preview',
      )
      fireEvent.click(within(userImgModal).getByRole('button', { name: '原始尺寸' }))
      expect(within(userImgModal).getByRole('button', { name: '适应窗口' })).toBeTruthy()
      fireEvent.click(within(userImgModal).getByRole('button', { name: '关闭' }))
      expect(screen.queryByTestId('host-agent-file-preview-modal')).toBeNull()
      expect(document.body.style.overflow).toBe('')

      // 2. 点击助手消息中的 Markdown 图片与外层链接包裹图片 -> 均居中模态弹窗预览，支持遮罩点击关闭（且防弹窗内拖选误关）
      const archImg = await waitFor(() => screen.getByRole('img', { name: '架构截图' }))
      fireEvent.click(archImg)
      const archPreview = await waitFor(() => screen.getByTestId('host-agent-file-preview-modal'))
      expect(within(archPreview).getByRole('img', { name: 'arch.png' })).toBeTruthy()
      // 从弹窗内部 mousedown 后在遮罩上 click 不应误关闭
      fireEvent.mouseDown(within(archPreview).getByRole('img', { name: 'arch.png' }))
      fireEvent.click(archPreview)
      expect(screen.getByTestId('host-agent-file-preview-modal')).toBeTruthy()
      // 直接点击遮罩应关闭弹窗
      fireEvent.mouseDown(archPreview)
      fireEvent.click(archPreview)
      expect(screen.queryByTestId('host-agent-file-preview-modal')).toBeNull()

      const covImg = await waitFor(() => screen.getByRole('img', { name: '外链包图' }))
      fireEvent.click(covImg)
      const covPreview = await waitFor(() => screen.getByTestId('host-agent-file-preview-modal'))
      expect(within(covPreview).getByRole('img', { name: 'cov.png' })).toBeTruthy()
      fireEvent.click(within(covPreview).getByRole('button', { name: '关闭' }))

      // 3. 点击 Markdown 文档链接 -> 居中模态弹窗预览，支持文档内链跳转与返回、切源码与 Esc 关闭
      fireEvent.click(screen.getByRole('link', { name: '设计方案' }))
      const mdPreview = await waitFor(() => screen.getByTestId('host-agent-file-preview-modal'))
      await waitFor(() => expect(within(mdPreview).getByRole('heading', { name: '总体架构' })).toBeTruthy())

      fireEvent.click(within(mdPreview).getByRole('link', { name: '子文档' }))
      await waitFor(() => expect(within(mdPreview).getByRole('heading', { name: '子文档标题' })).toBeTruthy())
      fireEvent.click(within(mdPreview).getByRole('button', { name: '← 返回' }))
      await waitFor(() => expect(within(mdPreview).getByRole('heading', { name: '总体架构' })).toBeTruthy())
      fireEvent.click(within(mdPreview).getByRole('button', { name: '源码' }))
      expect(within(mdPreview).getByText('# 总体架构')).toBeTruthy()

      fireEvent.keyDown(window, { key: 'Escape' })
      expect(screen.queryByTestId('host-agent-file-preview-modal')).toBeNull()

      // 4. 点击聚焦项目的相对路径文档 -> 解析为 /workspace/starhive/README.md 弹窗预览
      fireEvent.click(screen.getByRole('link', { name: '项目说明' }))
      const readmePreview = await waitFor(() => screen.getByTestId('host-agent-file-preview-modal'))
      await waitFor(() =>
        expect(within(readmePreview).getByRole('heading', { name: 'Starhive README' })).toBeTruthy(),
      )
      fireEvent.click(within(readmePreview).getByRole('button', { name: '关闭' }))

      // 5. 点击带行号代码链接 -> 高亮目标行
      fireEvent.click(screen.getByRole('link', { name: '核心代码' }))
      const codePreview = await waitFor(() => screen.getByTestId('host-agent-file-preview-modal'))
      await waitFor(() => expect(within(codePreview).getByText('const targetLine = 2')).toBeTruthy())
      expect(codePreview.querySelector('tr[data-line="2"]')?.className).toContain('codeRowActive')
      fireEvent.click(within(codePreview).getByRole('button', { name: '关闭' }))

      // 6. 点击二进制附件 -> 只读下载提示
      fireEvent.click(screen.getByRole('link', { name: '归档包' }))
      const zipPreview = await waitFor(() => screen.getByTestId('host-agent-file-preview-modal'))
      await waitFor(() =>
        expect(within(zipPreview).getAllByRole('button', { name: '下载' }).length).toBeGreaterThan(0),
      )
      fireEvent.click(within(zipPreview).getByRole('button', { name: '关闭' }))

      // 7. 外部 https 链接仍保持新标签打开，且全程未触发任何跳出设备总控的回调
      expect(screen.getByRole('link', { name: '官网' })).toHaveAttribute('target', '_blank')
      expect(onOpenProjectFile).not.toHaveBeenCalled()
      expect(onOpenProject).not.toHaveBeenCalled()
      expect(onOpenProjectChat).not.toHaveBeenCalled()
    } finally {
      restoreObjectUrl()
    }
  })

  it('独立渲染 HostAgentView 且未传 onOpenFile 时以居中模态弹窗预览；传入 onOpenFile 时委托外部处理', async () => {
    const restoreObjectUrl = mockObjectUrl('blob:standalone-host-img')
    try {
      const mock = createMockConnection({
        entries: [
          {
            seq: 1,
            at: '2026-12-04T08:00:01.000Z',
            kind: 'assistant',
            origin: 'user',
            text: '![截图](/Users/demo/shots/arch.png)\n\n[说明](/Users/demo/docs/design.md)',
          },
        ],
      })

      const { unmount } = render(
        <HostAgentView
          variant="page"
          deviceId="dev-1"
          device={DEVICE}
          scope={{ kind: 'device' }}
          title="macbook-pro"
          connection={mock.connection}
          connectionOpen
          onToast={vi.fn()}
        />,
      )

      fireEvent.click(await waitFor(() => screen.getByRole('link', { name: '说明' })))
      const modal = await waitFor(() => screen.getByTestId('host-agent-file-preview-modal'))
      expect(modal).toHaveAttribute('role', 'dialog')
      expect(modal).toHaveAttribute('aria-modal', 'true')
      await waitFor(() => expect(within(modal).getByRole('heading', { name: '总体架构' })).toBeTruthy())
      unmount()

      const externalOpenFile = vi.fn()
      render(
        <HostAgentView
          variant="column"
          deviceId="dev-1"
          device={DEVICE}
          scope={{ kind: 'project', projectPath: '/workspace/starhive' }}
          title="starhive"
          connection={mock.connection}
          connectionOpen
          onOpenFile={externalOpenFile}
          onToast={vi.fn()}
        />,
      )

      fireEvent.click(await waitFor(() => screen.getByRole('link', { name: '说明' })))
      expect(externalOpenFile).toHaveBeenCalledWith('/Users/demo/docs/design.md', undefined)
      expect(screen.queryByTestId('host-agent-file-preview-modal')).toBeNull()
    } finally {
      restoreObjectUrl()
    }
  })

  it('窄屏下点击文件链接直接弹出居中模态弹窗，不切走当前对话 Tab', async () => {
    const originalWidth = window.innerWidth
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 720 })
    try {
      const mock = createMockConnection({
        entries: [
          {
            seq: 1,
            at: '2026-12-04T08:00:01.000Z',
            kind: 'assistant',
            origin: 'user',
            text: '[设计方案](/Users/demo/docs/design.md)',
          },
        ],
      })

      render(
        <DeviceHostWorkspace
          device={DEVICE}
          projects={PROJECTS}
          connection={mock.connection}
          connectionOpen
          sidebarVisible
          onShowSidebar={vi.fn()}
          onOpenUpdates={vi.fn()}
          onToast={vi.fn()}
        />,
      )

      const chatTab = screen.getByRole('tab', { name: '对话与待确认' })
      const panelTab = screen.getByRole('tab', { name: '总控与画布' })
      expect(chatTab).toHaveAttribute('aria-selected', 'true')

      fireEvent.click(await waitFor(() => screen.getByRole('link', { name: '设计方案' })))
      expect(chatTab).toHaveAttribute('aria-selected', 'true')
      expect(panelTab).toHaveAttribute('aria-selected', 'false')
      const preview = await waitFor(() => screen.getByTestId('host-agent-file-preview-modal'))
      await waitFor(() => expect(within(preview).getByRole('heading', { name: '总体架构' })).toBeTruthy())

      fireEvent.click(within(preview).getByRole('button', { name: '关闭' }))
      expect(screen.queryByTestId('host-agent-file-preview-modal')).toBeNull()
      expect(chatTab).toHaveAttribute('aria-selected', 'true')
    } finally {
      Object.defineProperty(window, 'innerWidth', {
        configurable: true,
        writable: true,
        value: originalWidth,
      })
    }
  })

  it('跨设备态势浮层、远端任务徽章、实时右侧预览、引用回复与审批路由均精准指向远端目标设备', async () => {
    const mock = createMockConnection({
      entries: [],
      boardOverride: {
        clusterDevices: [
          {
            deviceId: 'dev-1',
            hostname: 'macbook-pro',
            isSelf: true,
            online: true,
            role: 'root',
            supportsRemoteHost: true,
            canDispatch: true,
            managedProjectsCount: 1,
            activeTasksCount: 0,
            blockedDecisionsCount: 0,
          },
          {
            deviceId: 'dev-2',
            hostname: 'VM-0-5-ubuntu',
            isSelf: false,
            online: true,
            role: 'trusted',
            supportsRemoteHost: true,
            canDispatch: true,
            managedProjectsCount: 1,
            activeTasksCount: 1,
            blockedDecisionsCount: 1,
          },
        ],
        activeTasks: [
          {
            chatId: 'rem-task-1',
            title: '修复远端支付回调',
            engine: 'claude',
            projectPath: '/srv/api',
            turnState: 'running',
            branch: 'task/rem-pay',
            blockedKind: 'approval',
            blockedSummary: 'bash: npm test',
            deviceId: 'dev-2',
            deviceHostname: 'VM-0-5-ubuntu',
            isRemote: true,
            updatedAt: '2026-12-04T08:01:00.000Z',
          },
        ],
        pendingDecisions: [
          {
            chatId: 'rem-task-1',
            taskTitle: '修复远端支付回调',
            projectPath: '/srv/api',
            branch: 'task/rem-pay',
            kind: 'approval',
            requestId: 'abcd1234-1',
            summary: 'bash: npm test',
            tool: 'bash',
            command: 'npm test',
            choices: ['once', 'session', 'reject'],
            deviceId: 'dev-2',
            deviceHostname: 'VM-0-5-ubuntu',
            isRemote: true,
            createdAt: '2026-12-04T08:01:00.000Z',
          },
        ],
      },
    })

    const onOpenProjectChat = vi.fn()
    const onToast = vi.fn()
    const allProjects: Project[] = [
      ...PROJECTS,
      { deviceId: 'dev-2', path: '/srv/api', addedAt: '2026-12-04T08:00:00.000Z' },
    ]

    const origWidth = window.innerWidth
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1440 })
    try {
      render(
        <DeviceHostWorkspace
          device={DEVICE}
          projects={allProjects}
          connection={mock.connection}
          connectionOpen
          sidebarVisible
          onShowSidebar={vi.fn()}
          onOpenUpdates={vi.fn()}
          onOpenProjectChat={onOpenProjectChat}
          onToast={onToast}
        />,
      )

    // 1. 集群态势浮层展示 2/2 在线与远端节点
    const clusterPill = await waitFor(() => screen.getByTestId('host-agent-cluster-pill'))
    expect(clusterPill.textContent).toContain('集群 2/2 在线')
    fireEvent.click(clusterPill)
    const dropdown = await waitFor(() => screen.getByTestId('host-agent-cluster-dropdown'))
    expect(dropdown.textContent).toContain('VM-0-5-ubuntu')
    expect(dropdown.textContent).toContain('可调度')

    // 2. 活跃任务卡与待决策卡均标注 [VM-0-5-ubuntu]
    expect(screen.getByTestId('host-control-task-remote-rem-task-1').textContent).toContain('[VM-0-5-ubuntu]')
    expect(screen.getByTestId('decision-remote-badge-rem-task-1').textContent).toContain('[VM-0-5-ubuntu]')

    // 3. 任务卡收敛为 1 个主动作按钮（去拍板）+ 次级菜单；通过次级菜单触发引用回复 -> 回复横幅携带 [VM-0-5-ubuntu]
    const taskRow = screen.getByTestId('host-control-task-rem-task-1')
    const taskActs = within(taskRow).getByTestId('host-control-task-acts-rem-task-1')
    expect(within(taskActs).getAllByRole('button')).toHaveLength(2)
    expect(within(taskActs).getByRole('button', { name: '去拍板' })).toBeTruthy()
    fireEvent.click(within(taskRow).getByTestId('host-control-task-more-rem-task-1'))
    fireEvent.click(within(screen.getByTestId('host-control-task-menu-rem-task-1')).getByRole('menuitem', { name: '引用回复' }))
    const replyBanner = await waitFor(() => screen.getByTestId('host-reply-banner'))
    expect(replyBanner.textContent).toContain('[VM-0-5-ubuntu]')

    // 4. 点击任务卡片 -> Tab 1 原地钻取，以 dev-2 订阅远端实时会话且不污染顶部 Tab 栏
    fireEvent.click(taskRow)
    await waitFor(() => expect(screen.getByTestId('host-canvas-task-remote-rem-task-1')).toBeTruthy())
    expect(mock.connection.subscribeChat).toHaveBeenCalledWith(
      'dev-2',
      'rem-task-1',
      expect.anything(),
    )

    // 返回概览后通过次级菜单点击「进会话 ↗」-> 路由到远端 dev-2 项目
    fireEvent.click(screen.getByTestId('host-canvas-back-overview'))
    const restoredRow = await waitFor(() => screen.getByTestId('host-control-task-rem-task-1'))
    fireEvent.click(within(restoredRow).getByTestId('host-control-task-more-rem-task-1'))
    fireEvent.click(within(screen.getByTestId('host-control-task-menu-rem-task-1')).getByRole('menuitem', { name: '进会话 ↗' }))
    expect(onOpenProjectChat).toHaveBeenCalledWith(
      keyForProject({ deviceId: 'dev-2', path: '/srv/api' }),
      'rem-task-1',
    )

    // 6. 在 DecisionDeck 点击允许本次 -> approveChat 精准转发到 dev-2，且原地展示 feedbackBanner 不再触发全局 Toast
    const deck = screen.getByTestId('host-agent-decision-bar')
    fireEvent.click(within(deck).getByRole('button', { name: '允许本次' }))
    await waitFor(() =>
      expect(mock.connection.approveChat).toHaveBeenCalledWith(
        'dev-2',
        'rem-task-1',
        'abcd1234-1',
        'once',
        undefined,
      ),
    )
    expect(onToast).not.toHaveBeenCalled()
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: origWidth })
    }
  })

  it('支持折叠对话区、防困死展开侧栏按钮、窄屏隐藏折叠按钮且彻底脱离 Bot 自举页与 Idea List', async () => {
    const mock = createMockConnection({ entries: [] })
    const onShowSidebar = vi.fn()
    const origWidth = window.innerWidth
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1440 })
    try {
      const { unmount } = render(
        <DeviceHostWorkspace
          device={DEVICE}
          projects={PROJECTS}
          connection={mock.connection}
          connectionOpen
          sidebarVisible={false}
          onShowSidebar={onShowSidebar}
          onOpenUpdates={vi.fn()}
          onToast={vi.fn()}
        />,
      )

      expect(screen.getByTestId('device-chat-pane')).toBeTruthy()
      expect(screen.queryByTestId('device-display-expand-sidebar')).toBeNull()
      expect(screen.queryByTestId('bot-display-tab-bar')).toBeNull()
      expect(screen.queryByTestId('bot-display-new-page-btn')).toBeNull()
      expect(screen.queryByTestId('device-overview-ideas-col')).toBeNull()

      fireEvent.click(screen.getByTestId('device-display-toggle-chat'))
      expect(screen.queryByTestId('device-chat-pane')).toBeNull()
      fireEvent.click(screen.getByTestId('device-display-expand-sidebar'))
      expect(onShowSidebar).toHaveBeenCalledTimes(1)

      // 再次点击恢复对话区
      fireEvent.click(screen.getByTestId('device-display-toggle-chat'))
      expect(screen.getByTestId('device-chat-pane')).toBeTruthy()
      unmount()

      // 窄屏（<960px）切到画布面板时隐藏 [◧] 按钮，保留独立顶部控制栏
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 760 })
      render(
        <DeviceHostWorkspace
          device={DEVICE}
          projects={PROJECTS}
          connection={mock.connection}
          connectionOpen
          sidebarVisible
          onShowSidebar={vi.fn()}
          onOpenUpdates={vi.fn()}
          onToast={vi.fn()}
        />,
      )
      fireEvent.click(screen.getByRole('tab', { name: '总控与画布' }))
      expect(screen.queryByTestId('device-display-toggle-chat')).toBeNull()
      expect(screen.getByTestId('device-display-top-bar')).toBeTruthy()
      expect(screen.getByTestId('device-display-title')).toHaveTextContent('设备概览')
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: origWidth })
    }
  })
})

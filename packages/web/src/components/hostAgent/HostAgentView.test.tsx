import type {
  DeviceSummary,
  HostAgentScope,
  HostAgentTranscriptEntry,
  HostProposal,
} from '@starhive/protocol'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ConnectionEvent } from '../../conn/types'
import type { UiConnection } from '../../conn/UiConnection'
import { resetChatImagePreviews } from '../chat/chatImages'
import { HostAgentView } from './HostAgentView'

const ONLINE_DEVICE: DeviceSummary = {
  deviceId: 'dev-1',
  hostname: 'macbook-pro',
  os: 'darwin',
  arch: 'arm64',
  version: '0.2.0',
  home: '/Users/demo',
  status: 'online',
  lastSeenAt: '2026-04-20T00:00:00.000Z',
}

const PROJECT_SCOPE: HostAgentScope = {
  kind: 'project',
  projectPath: '/workspace/starhive',
}

const DEVICE_SCOPE: HostAgentScope = { kind: 'device' }

function createMockConnection(overrides?: {
  proposals?: HostProposal[]
  entries?: HostAgentTranscriptEntry[]
  subscribeImpl?: (deviceId: string, scope: HostAgentScope) => Promise<unknown>
  statFile?: (deviceId: string, path: string) => Promise<unknown>
  readFile?: (deviceId: string, path: string) => Promise<{ content: string; totalSize: number }>
  readFileBytes?: (deviceId: string, path: string, maxBytes?: number) => Promise<Uint8Array>
}) {
  const listeners = new Set<(ev: ConnectionEvent) => void>()
  const proposals: HostProposal[] = overrides?.proposals ?? []
  const initialEntries: HostAgentTranscriptEntry[] = overrides?.entries ?? []

  const hostAgent = {
    subscribe: vi.fn(async (deviceId: string, scope: HostAgentScope) => {
      if (overrides?.subscribeImpl) return overrides.subscribeImpl(deviceId, scope)
      const isProject = scope.kind === 'project'
      return {
        hostId: isProject ? 'project:abc' : 'device:self',
        summary: {
          hostId: isProject ? 'project:abc' : 'device:self',
          scope,
          title: isProject ? 'starhive · Host Agent' : 'macbook-pro · Host Agent',
          turnState: 'idle' as const,
          modelSelection: {},
          resolvedProviderId: 'magpie',
          resolvedModel: 'claude-sonnet-4-5',
          activeTasksCount: 1,
          pendingDecisionsCount: 0,
          pendingProposalsCount: proposals.filter(p => p.status === 'pending').length,
          enabledCronsCount: 1,
          compression: {
            estimatedTokens: 1200,
            softBudgetTokens: 14000,
            hardBudgetTokens: 24000,
            compressedSpans: 0,
            prunedToolResults: 0,
            archiveDigestCount: 0,
            memoryBytes: 12,
          },
          lastSeq: 1,
          updatedAt: '2026-04-20T00:00:00.000Z',
        },
        board: {
          generatedAt: '2026-04-20T00:00:00.000Z',
          scope,
          activeTasks: [],
          pendingDecisions: [],
          pendingProposalsCount: proposals.filter(p => p.status === 'pending').length,
          enabledCronsCount: 1,
        },
        entries: initialEntries,
      }
    }),
    get: vi.fn(async (_deviceId: string, scope: HostAgentScope) => ({
      summary: {
        hostId: scope.kind === 'project' ? 'project:abc' : 'device:self',
        scope,
        title: scope.kind === 'project' ? 'starhive · Host Agent' : 'macbook-pro · Host Agent',
        turnState: 'idle' as const,
        modelSelection: {},
        resolvedProviderId: 'magpie',
        resolvedModel: 'claude-sonnet-4-5',
        activeTasksCount: 0,
        pendingDecisionsCount: 0,
        pendingProposalsCount: 0,
        enabledCronsCount: 1,
        compression: {
          estimatedTokens: 1200,
          softBudgetTokens: 14000,
          hardBudgetTokens: 24000,
          compressedSpans: 0,
          prunedToolResults: 0,
          archiveDigestCount: 0,
          memoryBytes: 12,
        },
        lastSeq: 0,
        updatedAt: '2026-04-20T00:00:00.000Z',
      },
      board: {
        generatedAt: '2026-04-20T00:00:00.000Z',
        scope,
        activeTasks: [],
        pendingDecisions: [],
        pendingProposalsCount: 0,
        enabledCronsCount: 1,
      },
      memory: '请优先保证架构简洁。',
      models: [
        {
          providerId: 'magpie',
          providerName: 'Magpie',
          model: 'claude-sonnet-4-5',
          label: 'Claude Sonnet 4.5',
          protocol: 'anthropic-messages' as const,
        },
      ],
    })),
    listProposals: vi.fn(async () => ({ proposals })),
    listCrons: vi.fn(async () => ({ jobs: [], recentRuns: [] })),
    send: vi.fn(async () => ({ hostId: 'project:abc', acceptedSeq: 1 })),
    abort: vi.fn(async () => ({})),
    configure: vi.fn(async (_deviceId: string, input: { scope: HostAgentScope }) => ({
      summary: {
        hostId: input.scope.kind === 'project' ? 'project:abc' : 'device:self',
        scope: input.scope,
        title: 'starhive · Host Agent',
        turnState: 'idle' as const,
        modelSelection: { providerId: 'magpie', model: 'claude-sonnet-4-5' },
        resolvedProviderId: 'magpie',
        resolvedModel: 'claude-sonnet-4-5',
        activeTasksCount: 0,
        pendingDecisionsCount: 0,
        pendingProposalsCount: 0,
        enabledCronsCount: 0,
        compression: {
          estimatedTokens: 1200,
          softBudgetTokens: 14000,
          hardBudgetTokens: 24000,
          compressedSpans: 0,
          prunedToolResults: 0,
          archiveDigestCount: 0,
          memoryBytes: 12,
        },
        lastSeq: 0,
        updatedAt: '2026-04-20T00:00:00.000Z',
      },
    })),
    compress: vi.fn(async () => ({
      compression: {
        estimatedTokens: 600,
        softBudgetTokens: 14000,
        hardBudgetTokens: 24000,
        compressedSpans: 1,
        prunedToolResults: 0,
        archiveDigestCount: 0,
        memoryBytes: 12,
      },
    })),
    approveProposal: vi.fn(async () => ({
      proposal: proposals[0]!,
      taskChatId: 'task-new-1',
    })),
    rejectProposal: vi.fn(async () => ({
      proposal: { ...proposals[0]!, status: 'rejected' as const },
    })),
    upsertCron: vi.fn(async () => ({})),
    toggleCron: vi.fn(async () => ({})),
    deleteCron: vi.fn(async () => ({})),
    runCronNow: vi.fn(async () => ({ run: { status: 'succeeded' } })),
  }

  const statFile = vi.fn(
    overrides?.statFile ??
      (async () => ({
        type: 'file' as const,
        size: 128,
        mtimeMs: 0,
        isBinary: false,
        sha256: 'sha-default',
      })),
  )
  const readFile = vi.fn(
    overrides?.readFile ?? (async () => ({ content: '# 默认文档', totalSize: 14 })),
  )
  const readFileBytes = vi.fn(
    overrides?.readFileBytes ?? (async () => new Uint8Array([137, 80, 78, 71])),
  )

  const connection = {
    hostAgent,
    subscribe: vi.fn((fn: (ev: ConnectionEvent) => void) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    }),
    approveChat: vi.fn(async () => ({})),
    chatAnswer: vi.fn(async () => ({})),
    statFile,
    readFile,
    readFileBytes,
  } as unknown as UiConnection

  return {
    connection,
    hostAgent,
    statFile,
    readFile,
    readFileBytes,
    emit: (ev: ConnectionEvent) => {
      for (const fn of listeners) fn(ev)
    },
  }
}

describe('HostAgentView', () => {
  afterEach(() => {
    cleanup()
    resetChatImagePreviews()
  })

  it('在项目对话列中以极简形态渲染，支持发消息、流式展示、模型切换与内联提案审批', async () => {
    const proposal: HostProposal = {
      id: 'prop-1',
      hostId: 'project:abc',
      scope: PROJECT_SCOPE,
      status: 'pending',
      title: '修复空指针风险',
      category: 'bugfix',
      severity: 'high',
      fingerprint: 'bug:npe',
      summary: '在解析配置时缺少空值检查',
      context: 'packages/broker/src/config.ts',
      proposedPlan: '补充空值防御并添加单测',
      affectedFiles: ['packages/broker/src/config.ts'],
      createdAt: '2026-04-20T00:00:00.000Z',
      updatedAt: '2026-04-20T00:00:00.000Z',
    }
    const mock = createMockConnection({ proposals: [proposal] })
    const onToast = vi.fn()

    render(
      <HostAgentView
        variant="column"
        deviceId="dev-1"
        device={ONLINE_DEVICE}
        scope={PROJECT_SCOPE}
        title="starhive"
        connection={mock.connection}
        connectionOpen
        onToast={onToast}
      />,
    )

    await waitFor(() => expect(mock.hostAgent.subscribe).toHaveBeenCalledTimes(1))
    expect(screen.getByTestId('project-host-agent-view')).toBeTruthy()
    expect(document.body.textContent).not.toContain('管家')

    // 待确认提案自动内联呈现在对话区
    expect(screen.getByTestId('proposal-card-prop-1')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '确认派发执行' }))
    await waitFor(() => expect(mock.hostAgent.approveProposal).toHaveBeenCalledTimes(1))

    // 输入消息发送并渲染流式事件
    const textarea = screen.getByLabelText('向 Host Agent 发送消息')
    fireEvent.change(textarea, { target: { value: '梳理当前任务状态' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    await waitFor(() =>
      expect(mock.hostAgent.send).toHaveBeenCalledWith('dev-1', PROJECT_SCOPE, '梳理当前任务状态'),
    )

    mock.emit({
      type: 'host-agent-event',
      deviceId: 'dev-1',
      hostId: 'project:abc',
      scope: PROJECT_SCOPE,
      event: { type: 'text_delta', delta: '当前一切正常。' },
    })
    await waitFor(() => expect(screen.getByTestId('host-agent-streaming').textContent).toContain('当前一切正常。'))

    // 底部栏切换模型
    fireEvent.change(screen.getByLabelText('选择路由模型'), {
      target: { value: 'magpie::claude-sonnet-4-5' },
    })
    await waitFor(() => expect(mock.hostAgent.configure).toHaveBeenCalled())
  })

  it('通过右上角轻量菜单按需打开定时任务、长期记忆并触发上下文压缩', async () => {
    const mock = createMockConnection()
    const onToast = vi.fn()

    render(
      <HostAgentView
        variant="page"
        deviceId="dev-1"
        device={ONLINE_DEVICE}
        scope={DEVICE_SCOPE}
        title="macbook-pro"
        connection={mock.connection}
        connectionOpen
        onToast={onToast}
      />,
    )

    await waitFor(() => expect(mock.hostAgent.subscribe).toHaveBeenCalledTimes(1))
    expect(screen.getByTestId('device-host-agent-view')).toBeTruthy()

    // 打开轻量菜单 -> 定时任务弹层
    fireEvent.click(screen.getByRole('button', { name: 'Host Agent 选项' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /定时任务/ }))
    expect(screen.getByTestId('host-agent-modal-crons')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '关闭' }))

    // 打开轻量菜单 -> 长期记忆弹层
    fireEvent.click(screen.getByRole('button', { name: 'Host Agent 选项' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /长期记忆/ }))
    expect(screen.getByTestId('host-agent-modal-memory')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '保存记忆' }))
    await waitFor(() => expect(mock.hostAgent.configure).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { name: '关闭' }))

    // 打开轻量菜单 -> 压缩上下文
    fireEvent.click(screen.getByRole('button', { name: 'Host Agent 选项' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /压缩上下文/ }))
    await waitFor(() => expect(mock.hostAgent.compress).toHaveBeenCalledWith('dev-1', DEVICE_SCOPE))
  })

  it('在设备不支持 hostAgent.v1 时优雅降级展示升级提示', async () => {
    const mock = createMockConnection({
      subscribeImpl: async () => {
        throw new Error('PROTOCOL_UNSUPPORTED: device dev-1 does not support hostAgent.v1')
      },
    })
    const onOpenUpdates = vi.fn()

    render(
      <HostAgentView
        variant="column"
        deviceId="dev-1"
        device={ONLINE_DEVICE}
        scope={PROJECT_SCOPE}
        title="starhive"
        connection={mock.connection}
        connectionOpen
        onOpenUpdates={onOpenUpdates}
        onToast={vi.fn()}
      />,
    )

    await waitFor(() => expect(screen.getByText('需要升级设备版本')).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: '查看版本与更新' }))
    expect(onOpenUpdates).toHaveBeenCalledTimes(1)
  })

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

  it('设备总控（page 模式）自动加载本地图片，点击图片与文档/附件原地弹出预览且不跳转页面', async () => {
    const restoreObjectUrl = mockObjectUrl('blob:host-agent-preview')
    try {
      const mock = createMockConnection({
        entries: [
          {
            seq: 1,
            at: '2026-04-20T00:00:01.000Z',
            kind: 'assistant',
            origin: 'user',
            text: [
              '以下是巡检结果：',
              '',
              '![架构截图](/Users/demo/shots/arch.png)',
              '',
              '文档：[设计方案](/Users/demo/docs/design.md) · [核心代码](/Users/demo/src/app.ts#L2) · [归档包](/Users/demo/release.zip) · [官网](https://example.com)',
            ].join('\n'),
          },
        ],
        statFile: async (_deviceId, path) => {
          if (path.endsWith('.png')) {
            return { type: 'file' as const, size: 20480, mtimeMs: 0, isBinary: true }
          }
          if (path.endsWith('.zip')) {
            return { type: 'file' as const, size: 409600, mtimeMs: 0, isBinary: true }
          }
          return {
            type: 'file' as const,
            size: 256,
            mtimeMs: 0,
            isBinary: false,
            sha256: `sha-${path}`,
          }
        },
        readFile: async (_deviceId, path) => {
          if (path === '/Users/demo/docs/design.md') {
            return {
              content: '# 总体架构\n\n详见 [子文档](./sub.md)。',
              totalSize: 32,
            }
          }
          if (path === '/Users/demo/docs/sub.md') {
            return {
              content: '# 子文档标题\n\n子文档正文。',
              totalSize: 24,
            }
          }
          return {
            content: 'const a = 1\nconst targetLine = 2\nconst c = 3',
            totalSize: 44,
          }
        },
      })

      render(
        <HostAgentView
          variant="page"
          deviceId="dev-1"
          device={ONLINE_DEVICE}
          scope={DEVICE_SCOPE}
          title="macbook-pro"
          connection={mock.connection}
          connectionOpen
          onToast={vi.fn()}
        />,
      )

      // 1. 消息内本地图片自动拉取渲染，点击弹出图片预览弹窗并支持原始尺寸切换
      const inlineImg = await waitFor(() => screen.getByRole('img', { name: '架构截图' }))
      expect(inlineImg).toHaveAttribute('src', 'blob:host-agent-preview')
      fireEvent.click(inlineImg)

      const imgModal = await waitFor(() => screen.getByTestId('host-agent-file-preview-modal'))
      expect(within(imgModal).getByRole('img', { name: 'arch.png' })).toHaveAttribute(
        'src',
        'blob:host-agent-preview',
      )
      fireEvent.click(within(imgModal).getByRole('button', { name: '原始尺寸' }))
      expect(within(imgModal).getByRole('button', { name: '适应窗口' })).toBeTruthy()
      fireEvent.click(within(imgModal).getByRole('button', { name: '关闭' }))
      expect(screen.queryByTestId('host-agent-file-preview-modal')).toBeNull()

      // 2. 点击 Markdown 文档链接原地预览，支持切换源码及内链跳转与返回
      const mdLink = screen.getByRole('link', { name: '设计方案' })
      expect(mdLink).not.toHaveAttribute('target')
      fireEvent.click(mdLink)

      const mdModal = await waitFor(() => screen.getByTestId('host-agent-file-preview-modal'))
      await waitFor(() => expect(within(mdModal).getByRole('heading', { name: '总体架构' })).toBeTruthy())
      fireEvent.click(within(mdModal).getByRole('link', { name: '子文档' }))
      await waitFor(() => expect(within(mdModal).getByRole('heading', { name: '子文档标题' })).toBeTruthy())
      fireEvent.click(within(mdModal).getByRole('button', { name: '← 返回' }))
      await waitFor(() => expect(within(mdModal).getByRole('heading', { name: '总体架构' })).toBeTruthy())
      fireEvent.click(within(mdModal).getByRole('button', { name: '源码' }))
      expect(within(mdModal).getByText('# 总体架构')).toBeTruthy()
      fireEvent.click(within(mdModal).getByRole('button', { name: '关闭' }))

      // 3. 点击带行号的代码链接自动定位并高亮该行
      fireEvent.click(screen.getByRole('link', { name: '核心代码' }))
      const codeModal = await waitFor(() => screen.getByTestId('host-agent-file-preview-modal'))
      await waitFor(() => expect(within(codeModal).getByText('const targetLine = 2')).toBeTruthy())
      const highlighted = codeModal.querySelector('tr[data-line="2"]')
      expect(highlighted?.className).toContain('codeRowActive')
      fireEvent.click(within(codeModal).getByRole('button', { name: '关闭' }))

      // 4. 点击二进制附件展示只读下载提示
      fireEvent.click(screen.getByRole('link', { name: '归档包' }))
      const zipModal = await waitFor(() => screen.getByTestId('host-agent-file-preview-modal'))
      await waitFor(() => expect(within(zipModal).getAllByRole('button', { name: '下载' }).length).toBeGreaterThan(0))
      fireEvent.click(within(zipModal).getByRole('button', { name: '关闭' }))

      // 5. 外部 https 链接仍保持新标签打开
      expect(screen.getByRole('link', { name: '官网' })).toHaveAttribute('target', '_blank')
    } finally {
      restoreObjectUrl()
    }
  })

  it('项目级 Host Agent（column 模式）支持远程图片加载，点击图片与文档委托右侧编辑器打开', async () => {
    const restoreObjectUrl = mockObjectUrl('blob:project-host-img')
    try {
      const mock = createMockConnection({
        entries: [
          {
            seq: 1,
            at: '2026-04-20T00:00:01.000Z',
            kind: 'assistant',
            origin: 'user',
            text: '![项目图](./assets/demo.png)\n\n查看 [README](./README.md#L15)',
          },
        ],
      })
      const onOpenFile = vi.fn()

      render(
        <HostAgentView
          variant="column"
          deviceId="dev-1"
          device={ONLINE_DEVICE}
          scope={PROJECT_SCOPE}
          title="starhive"
          connection={mock.connection}
          connectionOpen
          onOpenFile={onOpenFile}
          onToast={vi.fn()}
        />,
      )

      const img = await waitFor(() => screen.getByRole('img', { name: '项目图' }))
      expect(mock.readFileBytes).toHaveBeenCalledWith(
        'dev-1',
        '/workspace/starhive/assets/demo.png',
        expect.any(Number),
      )
      fireEvent.click(img)
      expect(onOpenFile).toHaveBeenCalledWith('/workspace/starhive/assets/demo.png', undefined)

      fireEvent.click(screen.getByRole('link', { name: 'README' }))
      expect(onOpenFile).toHaveBeenCalledWith('/workspace/starhive/README.md', 15)
      expect(screen.queryByTestId('host-agent-file-preview-modal')).toBeNull()
    } finally {
      restoreObjectUrl()
    }
  })
})

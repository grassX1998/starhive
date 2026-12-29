import type {
  ChatCatalogResponse,
  ChatQuestionRequestEvent,
  ChatStreamEvent,
  ChatSummary,
} from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

import { CHAT_UI } from '../../copy'
import { chatReducer, createChatState, type ChatState, type ChatUserItem } from '../../state/chatStore'
import { buildAgentRuntimeSnapshot, sameAgentRuntimeSnapshot } from './buildAgentRuntimeSnapshot'
import {
  MAX_CHAT_IMAGE_PREVIEW_CACHE,
  loadChatImagePreview,
  rememberChatImagePreview,
  resetChatImagePreviews,
} from './chatImages'
import { ChatComposer, type ChatComposerProps } from './ChatComposer'
import {
  featureSet as features,
  makeChatViewProps,
  makeComposerProps,
} from './chatTestHarness'
import { ChatView } from './ChatView'
import { MarkdownView, resetMarkdownImageCache } from './MarkdownView'
import { ProposalCard } from './ProposalCard'
import { QuestionCard } from './QuestionCard'

afterEach(() => {
  cleanup()
  resetChatImagePreviews()
  resetMarkdownImageCache()
  vi.restoreAllMocks()
})

const catalog: ChatCatalogResponse = {
  configRev: 1,
  features: ['commands', 'mentions', 'shell', 'queue', 'queueCancel', 'steer', 'interrupt', 'setModel'],
  commands: [
    { name: 'compact', description: '压缩上下文', source: 'builtin' },
    { name: 'review', description: '审查改动', args: '[分支]' },
  ],
  models: [
    { id: 'group/main', label: 'main', note: '主力', thinking: true, efforts: ['low', 'high'], contextWindow: 200000 },
    { id: 'group/flash', label: 'flash', note: '快速', contextWindow: 128000 },
  ],
  current: { model: 'group/main', effort: 'high' },
  agents: [],
  skills: [],
  mcp: [],
}

const composerProps = (overrides: Partial<ChatComposerProps> = {}): ChatComposerProps =>
  makeComposerProps(catalog, overrides)

function questionRequest(): ChatQuestionRequestEvent {
  return {
    type: 'question_req',
    requestId: 'q-1',
    ownerRef: 'owner-1',
    questions: [
      {
        key: 'scope',
        header: '范围',
        question: '修复哪些页面？',
        multiSelect: true,
        allowOther: true,
        required: true,
        options: [
          { value: 'login', label: '登录页', description: '只修登录' },
          { value: 'register', label: '注册页' },
        ],
      },
      {
        key: 'retry',
        header: '重试',
        question: '刷新失败怎么处理？',
        multiSelect: false,
        allowOther: false,
        required: true,
        options: [
          { value: 'backoff', label: '指数退避' },
          { value: 'fail', label: '立即失败' },
        ],
      },
    ],
  }
}

describe('chat.v3 问题卡', () => {
  it('多选 + allowOther + 必答校验，提交逐题答案', () => {
    const onAnswer = vi.fn()
    render(<QuestionCard request={questionRequest()} engineLabel="Claude" disabled={false} onAnswer={onAnswer} onCancel={vi.fn()} />)
    const submit = screen.getByRole('button', { name: CHAT_UI.questionSubmit })
    expect(submit).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: /登录页/ }))
    fireEvent.click(screen.getByRole('button', { name: /其他/ }))
    fireEvent.change(screen.getByPlaceholderText(CHAT_UI.questionOtherPlaceholder), {
      target: { value: '找回密码页' },
    })
    expect(submit).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: /重试/ }))
    fireEvent.click(screen.getByRole('button', { name: /指数退避/ }))
    expect(submit).toBeEnabled()
    fireEvent.click(submit)
    expect(onAnswer).toHaveBeenCalledWith({ scope: ['login', '找回密码页'], retry: ['backoff'] })
  })

  it('取消回答走独立回调', () => {
    const onCancel = vi.fn()
    render(<QuestionCard request={questionRequest()} engineLabel="Claude" disabled={false} onAnswer={vi.fn()} onCancel={onCancel} />)
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.questionCancel }))
    expect(onCancel).toHaveBeenCalledTimes(1)
  })
})

const editEvent: Extract<ChatStreamEvent, { type: 'approval_req' }> = {
  type: 'approval_req',
  requestId: 'edit-1',
  kind: 'edit',
  tool: 'Edit',
  summary: '修复刷新竞态',
  choices: ['once', 'reject'],
  proposal: {
    proposalId: 'p-1',
    path: '/r/src/session.ts',
    added: 2,
    removed: 1,
    preview: '@@ -1,2 +1,3 @@\n-old\n+new\n+extra',
    baseState: 'present',
    editable: true,
  },
}

describe('chat.v3 提案审阅卡', () => {
  it('接受只回 proposalId', () => {
    const onDecide = vi.fn()
    render(
      <ProposalCard
        request={editEvent}
        engineLabel="Claude"
        features={features('proposalReview')}
        disabled={false}
        onDecide={onDecide}
        onOpenDiff={vi.fn()}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.proposalAccept }))
    expect(onDecide).toHaveBeenCalledWith({ decision: 'once', proposalId: 'p-1' })
    expect(screen.queryByRole('button', { name: CHAT_UI.proposalEditAccept })).not.toBeInTheDocument()
  })

  it('有 proposalEdit 时编辑后接受提交 edited', () => {
    const onDecide = vi.fn()
    render(
      <ProposalCard
        request={editEvent}
        engineLabel="Claude"
        features={features('proposalReview', 'proposalEdit')}
        disabled={false}
        onDecide={onDecide}
        onOpenDiff={vi.fn()}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.proposalEditAccept }))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'new\nchanged' } })
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.proposalSaveAndAccept }))
    expect(onDecide).toHaveBeenCalledWith({
      decision: 'once',
      proposalId: 'p-1',
      edited: { proposalId: 'p-1', text: 'new\nchanged' },
    })
  })

  it('拒绝可附带修改意见', () => {
    const onDecide = vi.fn()
    render(
      <ProposalCard
        request={editEvent}
        engineLabel="Claude"
        features={features('proposalReview')}
        disabled={false}
        onDecide={onDecide}
        onOpenDiff={vi.fn()}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.proposalReject }))
    fireEvent.change(screen.getByPlaceholderText(CHAT_UI.proposalRejectPlaceholder), {
      target: { value: '先补测试' },
    })
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.proposalRejectSend }))
    expect(onDecide).toHaveBeenCalledWith({ decision: 'reject', proposalId: 'p-1', message: '先补测试' })
  })

  it('loadFull 在卸载时中断进行中的请求并忽略过期响应', async () => {
    let capturedSignal: AbortSignal | undefined
    let resolveBlob: ((text: string) => void) | undefined
    const loadBlob = vi.fn(
      (_ref, _onProgress, signal?: AbortSignal) =>
        new Promise<string>(resolve => {
          capturedSignal = signal
          resolveBlob = resolve
        }),
    )
    const { unmount } = render(
      <ProposalCard
        request={{
          ...editEvent,
          proposal: {
            ...editEvent.proposal!,
            patchRef: { blobId: 'b-patch', bytes: 16, sha256: 'a'.repeat(64), mime: 'text/plain' },
          },
        }}
        engineLabel="Claude"
        features={features('proposalReview')}
        disabled={false}
        loadBlob={loadBlob}
        onDecide={vi.fn()}
        onOpenDiff={vi.fn()}
      />,
    )
    fireEvent.click(screen.getAllByRole('button', { name: CHAT_UI.proposalOpenDiff })[0]!)
    expect(loadBlob).toHaveBeenCalledTimes(1)
    expect(capturedSignal?.aborted).toBe(false)
    unmount()
    expect(capturedSignal?.aborted).toBe(true)
    resolveBlob?.('+stale')
    await Promise.resolve()
  })

  it('未声明 planReview 能力时 plan 请求仍不给出允许/拒绝按钮', () => {
    let state = createChatState({ deviceId: 'd-1', chatId: 'abc123def456', engine: 'agy', mode: 'plan' })
    state = chatReducer(state, {
      type: 'event',
      seq: 1,
      event: {
        type: 'approval_req',
        requestId: 'plan-1',
        kind: 'plan',
        tool: 'ExitPlanMode',
        summary: '计划待审阅',
        choices: ['once', 'reject'],
        plan: { text: '计划正文', editable: false },
      },
    })
    render(
      <ChatView
        state={state}
        connectionOpen
        deviceOnline
        synced
        v3
        catalog={{ ...catalog, features: ['proposalReview'] }}
        catalogStatus="ready"
        attachments={[]}
        submittingApproval={null}
        onAttach={vi.fn()}
        onRemoveAttachment={vi.fn()}
        onSend={vi.fn()}
        onInterrupt={vi.fn()}
        onDecide={vi.fn()}
        onSetMode={vi.fn()}
        onOpenDiff={vi.fn()}
      />,
    )
    expect(screen.getByText(CHAT_UI.unsupportedInteraction)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: CHAT_UI.proposalAccept })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: CHAT_UI.approvalChoices.once })).not.toBeInTheDocument()
  })
})

describe('chat.v3 输入区：命令、提及、shell、排队与模型', () => {
  it('斜杠菜单选中命令后按 args 发送 command；未知命令仍走 prompt', async () => {
    const onSendV3 = vi.fn(async () => true)
    render(<ChatComposer {...composerProps({ onSendV3 })} />)
    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: '/' } })
    expect(screen.getByText('/compact')).toBeInTheDocument()
    fireEvent.click(screen.getByText('/compact'))
    fireEvent.change(input, { target: { value: '/compact 保留测试' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() =>
      expect(onSendV3).toHaveBeenCalledWith(
        { kind: 'command', name: 'compact', args: '保留测试' },
        expect.objectContaining({ displayText: '/compact 保留测试' }),
      ),
    )

    onSendV3.mockClear()
    fireEvent.change(input, { target: { value: '/unknown' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() =>
      expect(onSendV3).toHaveBeenCalledWith(
        { kind: 'prompt', text: '/unknown' },
        expect.objectContaining({ displayText: '/unknown' }),
      ),
    )
  })

  it('@ 提及带入 input.mentions', async () => {
    const onSendV3 = vi.fn(async () => true)
    render(<ChatComposer {...composerProps({ onSendV3 })} />)
    const input = screen.getByRole('textbox') as HTMLTextAreaElement
    fireEvent.change(input, { target: { value: '看看 @sess' } })
    input.setSelectionRange(8, 8)
    fireEvent.change(input, { target: { value: '看看 @sess' } })
    fireEvent.click(screen.getByText('session.ts'))
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() =>
      expect(onSendV3).toHaveBeenCalledWith(
        { kind: 'prompt', text: '看看 @/r/src/session.ts', mentions: [{ path: '/r/src/session.ts' }] },
        expect.objectContaining({ displayText: '看看 @/r/src/session.ts' }),
      ),
    )
  })

  it('! 首字符进入 shell 模式并发送 shell input', async () => {
    const onSendV3 = vi.fn(async () => true)
    render(
      <ChatComposer
        {...composerProps({
          engine: 'codex',
          features: features('shell'),
          onSendV3,
        })}
      />,
    )
    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: '!git status' } })
    expect(screen.getByPlaceholderText(CHAT_UI.shellPlaceholder)).toBeInTheDocument()
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() =>
      expect(onSendV3).toHaveBeenCalledWith(
        { kind: 'shell', command: 'git status' },
        expect.objectContaining({ displayText: 'git status' }),
      ),
    )
  })

  it('运行中支持 steer 时默认 Enter 插话、修饰键 Enter 排队；排队条按 item.actions 显示动作并调用 queueEdit', async () => {
    const onSendV3 = vi.fn(async () => true)
    const onQueueEdit = vi.fn(async () => true)
    render(
      <ChatComposer
        {...composerProps({
          busy: true,
          onSendV3,
          onQueueEdit,
          queue: [
            {
              clientMessageId: 'c1',
              preview: '继续查',
              delivery: 'queue',
              state: 'queued',
              version: 3,
              actions: ['cancel', 'steer'],
            },
            {
              clientMessageId: 'c2',
              preview: '补充测试',
              delivery: 'steer',
              state: 'queued',
              version: 1,
              actions: ['cancel'],
            },
          ],
        })}
      />,
    )
    expect(screen.getByText(CHAT_UI.queueTitle(2))).toBeInTheDocument()
    fireEvent.click(screen.getAllByRole('button', { name: CHAT_UI.queueSteer })[0]!)
    expect(onQueueEdit).toHaveBeenCalledWith('c1', 3, 'steer')
    fireEvent.click(screen.getAllByRole('button', { name: CHAT_UI.queueCancel })[0]!)
    expect(onQueueEdit).toHaveBeenCalledWith('c1', 3, 'cancel')

    const input = screen.getByRole('textbox')
    expect(input).toHaveAttribute('placeholder', CHAT_UI.composerPlaceholderSteer)
    expect(screen.getByText(new RegExp(CHAT_UI.composerHintRunningSteer))).toBeInTheDocument()

    fireEvent.change(input, { target: { value: '顺便看下日志' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() =>
      expect(onSendV3).toHaveBeenCalledWith(
        { kind: 'prompt', text: '顺便看下日志' },
        expect.objectContaining({ delivery: 'steer', displayText: '顺便看下日志' }),
      ),
    )

    onSendV3.mockClear()
    fireEvent.change(input, { target: { value: '下一轮再问' } })
    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true })
    await waitFor(() =>
      expect(onSendV3).toHaveBeenCalledWith(
        { kind: 'prompt', text: '下一轮再问' },
        expect.objectContaining({ delivery: 'queue', displayText: '下一轮再问' }),
      ),
    )
  })

  it('运行中支持 steer + queue + interrupt 时主按钮默认插话，菜单首项为插话并可切排队', async () => {
    const onSendV3 = vi.fn(async () => true)
    render(
      <ChatComposer
        {...composerProps({
          engine: 'codex',
          busy: true,
          features: features('queue', 'steer', 'interrupt'),
          onSendV3,
        })}
      />,
    )
    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: '直接插话这条' } })
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.sendSteer }))
    await waitFor(() =>
      expect(onSendV3).toHaveBeenCalledWith(
        { kind: 'prompt', text: '直接插话这条' },
        expect.objectContaining({ delivery: 'steer' }),
      ),
    )

    onSendV3.mockClear()
    fireEvent.change(input, { target: { value: '手动改排队' } })
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.sendMenuTitle }))
    const menuItems = screen.getAllByRole('menuitem')
    expect(menuItems[0]).toHaveTextContent(CHAT_UI.sendSteer)
    expect(menuItems[1]).toHaveTextContent(CHAT_UI.sendQueue)
    expect(menuItems[2]).toHaveTextContent(CHAT_UI.sendNow)
    fireEvent.click(menuItems[1]!)
    await waitFor(() =>
      expect(onSendV3).toHaveBeenCalledWith(
        { kind: 'prompt', text: '手动改排队' },
        expect.objectContaining({ delivery: 'queue' }),
      ),
    )
  })

  it('不支持 steer 时（如 Claude）运行中自动回退为默认 Enter 排队、修饰键 Enter 立即发送', async () => {
    const onSendV3 = vi.fn(async () => true)
    render(
      <ChatComposer
        {...composerProps({
          engine: 'agy',
          busy: true,
          features: features('queue', 'interrupt'),
          onSendV3,
        })}
      />,
    )
    const input = screen.getByRole('textbox')
    expect(input).toHaveAttribute('placeholder', CHAT_UI.composerPlaceholderQueue)
    expect(screen.getByText(new RegExp(CHAT_UI.composerHintRunning))).toBeInTheDocument()

    fireEvent.change(input, { target: { value: '先排队' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() =>
      expect(onSendV3).toHaveBeenCalledWith(
        { kind: 'prompt', text: '先排队' },
        expect.objectContaining({ delivery: 'queue' }),
      ),
    )

    onSendV3.mockClear()
    fireEvent.change(input, { target: { value: '打断重来' } })
    fireEvent.keyDown(input, { key: 'Enter', metaKey: true })
    await waitFor(() =>
      expect(onSendV3).toHaveBeenCalledWith(
        { kind: 'prompt', text: '打断重来' },
        expect.objectContaining({ delivery: 'interrupt' }),
      ),
    )
  })

  it('模型选择器切换模型；失败时回退到原显示', async () => {
    const onSetModel = vi.fn(async () => true)
    const first = render(<ChatComposer {...composerProps({ onSetModel })} />)
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.modelMenuTitle }))
    fireEvent.click(screen.getByRole('button', { name: /flash/ }))
    expect(onSetModel).toHaveBeenCalledWith({ model: 'group/flash' })
    await waitFor(() =>
      expect(screen.getByRole('button', { name: CHAT_UI.modelMenuTitle })).toHaveTextContent('flash'),
    )
    first.unmount()

    const failing = vi.fn(async () => false)
    render(<ChatComposer {...composerProps({ onSetModel: failing })} />)
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.modelMenuTitle }))
    fireEvent.click(screen.getByRole('button', { name: /flash/ }))
    await waitFor(() =>
      expect(screen.getByRole('button', { name: CHAT_UI.modelMenuTitle })).toHaveTextContent('main'),
    )
  })

  it('Antigravity 的模型目录只有 id 与名称：走非 Claude 路径，无变体/力度也能切换', async () => {
    const agyCatalog: ChatCatalogResponse = {
      configRev: 0,
      features: ['usage', 'toolOutput', 'interrupt', 'setModel'],
      commands: [],
      models: [
        { id: 'gemini-3-pro', label: 'Gemini 3 Pro' },
        { id: 'gemini-3-flash', label: 'Gemini 3 Flash' },
      ],
      current: { model: 'gemini-3-pro' },
      agents: [],
      skills: [],
      mcp: [],
    }
    const onSetModel = vi.fn(async () => true)
    render(
      <ChatComposer
        {...composerProps({
          engine: 'agy',
          mode: 'default',
          modes: ['default', 'accept-edits', 'plan'],
          features: features('usage', 'toolOutput', 'interrupt', 'setModel'),
          catalog: agyCatalog,
          model: { model: 'gemini-3-pro' },
          onSetModel,
        })}
      />,
    )
    const pill = screen.getByRole('button', { name: CHAT_UI.modelMenuTitle })
    expect(pill).toHaveTextContent(/^Gemini 3 Pro$/)
    fireEvent.click(pill)
    expect(screen.getByText(CHAT_UI.modelNoVariant)).toBeInTheDocument()
    expect(screen.queryByText(/思考（Thinking）/)).toBeNull()
    expect(screen.queryByText(/力度（Effort）/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Gemini 3 Flash/ }))
    expect(onSetModel).toHaveBeenCalledWith({ model: 'gemini-3-flash' })
    await waitFor(() =>
      expect(screen.getByRole('button', { name: CHAT_UI.modelMenuTitle })).toHaveTextContent(/^Gemini 3 Flash$/),
    )
  })

  it('带 (Low/Medium/High/XHigh) 后缀的模型目录拆分为独立的模型与 Effort 选择器', async () => {
    const agyEffortCatalog: ChatCatalogResponse = {
      configRev: 0,
      features: ['usage', 'toolOutput', 'interrupt', 'setModel'],
      commands: [],
      models: [
        { id: 'neon-high', label: 'Gemini 4 Neon (High)' },
        { id: 'neon-xhigh', label: 'Gemini 4 Neon (XHigh)' },
        { id: 'neon-medium', label: 'Gemini 4 Neon (Medium)' },
        { id: 'neon-low', label: 'Gemini 4 Neon (Low)' },
        { id: 'carbon-medium', label: 'Gemini 4 Carbon (Medium)' },
        { id: 'carbon-high', label: 'Gemini 4 Carbon (High)' },
        { id: 'carbon-low', label: 'Gemini 4 Carbon (Low)' },
      ],
      current: { model: 'neon-high' },
      agents: [],
      skills: [],
      mcp: [],
    }
    const onSetModel = vi.fn(async () => true)
    render(
      <ChatComposer
        {...composerProps({
          engine: 'agy',
          mode: 'default',
          modes: ['default', 'accept-edits', 'plan'],
          features: features('usage', 'toolOutput', 'interrupt', 'setModel'),
          catalog: agyEffortCatalog,
          model: { model: 'neon-high' },
          onSetModel,
        })}
      />,
    )

    const modelPill = screen.getByRole('button', { name: CHAT_UI.modelMenuTitle })
    const effortPill = screen.getByRole('button', { name: '思考力度' })
    expect(modelPill).toHaveTextContent('Gemini 4 Neon')
    expect(effortPill).toHaveTextContent('High')

    fireEvent.click(modelPill)
    const menu = screen.getByRole('menu')
    expect(menu.querySelectorAll('button.mi')).toHaveLength(2)
    expect(screen.queryByText(CHAT_UI.modelCapUnknownLimit)).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Gemini 4 Carbon' }))
    expect(onSetModel).toHaveBeenCalledWith({ model: 'carbon-high' })

    fireEvent.click(effortPill)
    fireEvent.click(screen.getByRole('button', { name: 'Medium' }))
    expect(onSetModel).toHaveBeenCalledWith({ model: 'carbon-medium' })
  })

  it('Orchestrator 模型展示独立分组与说明，选中时隐藏 Effort 控件且切回普通模型恢复 (AC-8)', async () => {
    const agyCatalog: ChatCatalogResponse = {
      configRev: 0,
      features: ['usage', 'toolOutput', 'interrupt', 'setModel'],
      commands: [],
      models: [
        { id: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low)' },
        { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)', default: true },
        { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
        { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)' },
        { id: 'gemini-pro-orchestrator-carbon', label: 'Orchestrator (Carbon)' },
      ],
      current: { model: 'gemini-4-neon-medium' },
      agents: [],
      skills: [],
      mcp: [],
    }
    const onSetModel = vi.fn(async () => true)
    render(
      <ChatComposer
        {...composerProps({
          engine: 'agy',
          mode: 'default',
          modes: ['default', 'accept-edits', 'plan'],
          features: features('usage', 'toolOutput', 'interrupt', 'setModel'),
          catalog: agyCatalog,
          model: { model: 'gemini-4-neon-medium' },
          onSetModel,
        })}
      />,
    )

    const modelPill = screen.getByRole('button', { name: CHAT_UI.modelMenuTitle })
    expect(modelPill).toHaveTextContent('Gemini 4 Neon')
    expect(screen.getByRole('button', { name: '思考力度' })).toHaveTextContent('Medium')

    // 打开模型下拉框：应展示 Orchestrator 分组标题、角标与说明
    fireEvent.click(modelPill)
    expect(screen.getByTestId('model-group-orchestrator')).toHaveTextContent(
      CHAT_UI.modelOrchestratorGroupTitle,
    )
    const orchNeonOption = screen.getByTestId('model-option-gemini-pro-orchestrator-neon')
    expect(orchNeonOption).toHaveTextContent('Orchestrator (Neon)')
    expect(orchNeonOption).toHaveTextContent(CHAT_UI.modelOrchestratorBadge)
    expect(orchNeonOption).toHaveTextContent(CHAT_UI.modelOrchestratorNote)

    // 切换到 Orchestrator (Neon)：模型回显更新、Effort 控件隐藏
    fireEvent.click(orchNeonOption)
    expect(onSetModel).toHaveBeenLastCalledWith({ model: 'gemini-pro-orchestrator-neon' })
    await waitFor(() => expect(modelPill).toHaveTextContent('Orchestrator (Neon)'))
    expect(screen.queryByRole('button', { name: '思考力度' })).toBeNull()

    // 再次打开菜单：不展示无意义的 modelNoVariant 提示，切回 Gemini 4 Neon 后恢复 Effort
    fireEvent.click(modelPill)
    expect(screen.queryByText(CHAT_UI.modelNoVariant)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Gemini 4 Neon' }))
    expect(onSetModel).toHaveBeenLastCalledWith({ model: 'gemini-4-neon-medium' })
    await waitFor(() => expect(modelPill).toHaveTextContent('Gemini 4 Neon'))
    expect(screen.getByRole('button', { name: '思考力度' })).toHaveTextContent('Medium')
  })

  it('v3 运行中允许切模式；v2 运行中仍禁用', () => {
    const { rerender } = render(
      <ChatComposer {...composerProps({ busy: true, features: features('queue'), allowRuntimeMode: true })} />,
    )
    expect(screen.getByRole('button', { name: CHAT_UI.modeLabel })).toBeEnabled()
    rerender(
      <ChatComposer {...composerProps({ busy: true, features: features('queue'), allowRuntimeMode: false })} />,
    )
    expect(screen.getByRole('button', { name: CHAT_UI.modeLabel })).toBeDisabled()
  })

  it('未协商 v3 能力时整套输入增强隐藏，保持 v2 文本发送', () => {
    const onSend = vi.fn()
    render(
      <ChatComposer
        {...composerProps({
          features: features(),
          catalog: null,
          onSend,
          onSendV3: undefined,
        })}
      />,
    )
    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: '/compact' } })
    expect(screen.queryByText(CHAT_UI.slashTitle)).not.toBeInTheDocument()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onSend).toHaveBeenCalledWith('/compact')
  })

  it('Antigravity 运行中支持排队与立即发送（interrupt）', async () => {
    const onSendV3 = vi.fn(async () => true)
    render(
      <ChatComposer
        {...composerProps({
          engine: 'agy',
          mode: 'default',
          modes: ['default', 'accept-edits', 'plan'],
          busy: true,
          features: features('usage', 'toolOutput', 'interrupt', 'setModel', 'queue', 'queueCancel'),
          onSendV3,
        })}
      />,
    )
    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: '先排队这条' } })
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.sendQueue }))
    await waitFor(() =>
      expect(onSendV3).toHaveBeenCalledWith(
        { kind: 'prompt', text: '先排队这条' },
        expect.objectContaining({ delivery: 'queue' }),
      ),
    )

    onSendV3.mockClear()
    fireEvent.change(input, { target: { value: '马上插话' } })
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.sendMenuTitle }))
    fireEvent.click(screen.getByRole('menuitem', { name: new RegExp(CHAT_UI.sendNow) }))
    await waitFor(() =>
      expect(onSendV3).toHaveBeenCalledWith(
        { kind: 'prompt', text: '马上插话' },
        expect.objectContaining({ delivery: 'interrupt' }),
      ),
    )
  })

  it('仅支持 interrupt（不含 queue）时运行中仍可立即发送', async () => {
    const onSendV3 = vi.fn(async () => true)
    render(
      <ChatComposer
        {...composerProps({
          engine: 'agy',
          busy: true,
          features: features('interrupt'),
          onSendV3,
        })}
      />,
    )
    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: '打断重来' } })
    const btn = screen.getByRole('button', { name: CHAT_UI.sendNow })
    expect(btn).toBeEnabled()
    fireEvent.click(btn)
    await waitFor(() =>
      expect(onSendV3).toHaveBeenCalledWith(
        { kind: 'prompt', text: '打断重来' },
        expect.objectContaining({ delivery: 'interrupt' }),
      ),
    )
  })

  it('重试纯图消息保留原附件，不清空输入框附件，且仅在重试成功后隐藏错误横幅', async () => {
    const imageOnlyUser: ChatUserItem = {
      id: 'u-img',
      kind: 'user',
      text: '',
      attachments: [{ kind: 'image', path: '/tmp/shot.png', mimeType: 'image/png' }],
    }
    const state: ChatState = {
      ...createChatState({ deviceId: 'dev-1', chatId: 'chat-1', engine: 'agy', mode: 'default' }),
      lastSeq: 1,
      nextItemId: 2,
      items: [imageOnlyUser],
      error: { kind: 'network', message: '网络断开' },
    }
    let nextOk = false
    const onRetryMessage = vi.fn(async () => nextOk)
    const onSend = vi.fn()
    const onRemoveAttachment = vi.fn()

    render(
      <ChatView
        {...makeChatViewProps(state, {
          attachments: [{ kind: 'file', path: '/tmp/draft-file.ts' }],
          onRemoveAttachment,
          onSend,
          onRetryMessage,
        })}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '重试上一条' }))
    await waitFor(() => expect(onRetryMessage).toHaveBeenCalledWith(imageOnlyUser))
    expect(screen.getByRole('alert')).toBeTruthy()
    expect(onSend).not.toHaveBeenCalled()
    expect(onRemoveAttachment).not.toHaveBeenCalled()

    nextOk = true
    fireEvent.click(screen.getByRole('button', { name: '重试上一条' }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
  })

  it('sameAgentRuntimeSnapshot 在流式文本增量时保持等价，避免触发 ProjectWorkspace 重渲染风暴', () => {
    const summary: ChatSummary = {
      chatId: 'c1',
      engine: 'agy',
      cwd: '/repo',
      mode: 'default',
      turnState: 'running',
      pendingApprovals: 0,
      lastSeq: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }
    const baseState: ChatState = {
      ...createChatState({ deviceId: 'd1', chatId: 'c1', engine: 'agy', mode: 'default' }),
      turnState: 'running',
      lastSeq: 1,
      nextItemId: 2,
      items: [{ id: 'a1', kind: 'assistant', text: 'hello', draft: true }],
    }
    const base = {
      deviceId: 'd1',
      chatId: 'c1',
      engine: 'agy' as const,
      summary,
      catalog: null,
      v3Ready: true,
      synced: true,
      connectionOpen: true,
      deviceOnline: true,
    }
    const snap1 = buildAgentRuntimeSnapshot({ ...base, state: baseState })
    const snap2 = buildAgentRuntimeSnapshot({
      ...base,
      state: {
        ...baseState,
        items: [{ id: 'a1', kind: 'assistant', text: 'hello world streaming delta', draft: true }],
      },
    })
    expect(sameAgentRuntimeSnapshot(snap1, snap2)).toBe(true)

    const snap3 = buildAgentRuntimeSnapshot({
      ...base,
      state: { ...baseState, turnState: 'idle' },
    })
    expect(sameAgentRuntimeSnapshot(snap1, snap3)).toBe(false)
  })

  it('MarkdownView 按 imageCacheScope 隔离跨设备同路径图片、离线失败后更新 loadImage 自动重试、chatImages LRU 自动 revoke', async () => {
    const loaderA = vi.fn(async () => 'blob:dev-a-img')
    const loaderB = vi.fn(async () => 'blob:dev-b-img')
    const { rerender, container } = render(
      <MarkdownView text="![img](/home/u/demo.png)" loadImage={loaderA} imageCacheScope="dev-a" />,
    )
    await waitFor(() => expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:dev-a-img'))

    rerender(<MarkdownView text="![img](/home/u/demo.png)" loadImage={loaderB} imageCacheScope="dev-b" />)
    await waitFor(() => expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:dev-b-img'))
    expect(loaderB).toHaveBeenCalledTimes(1)

    const failingLoader = vi.fn(async () => {
      throw new Error('offline')
    })
    const recoveredLoader = vi.fn(async () => 'blob:recovered-img')
    const view2 = render(
      <MarkdownView text="![retry](/home/u/retry.png)" loadImage={failingLoader} imageCacheScope="dev-c" />,
    )
    await waitFor(() => expect(view2.container.querySelector('.md-img-state.err')).not.toBeNull())
    view2.rerender(
      <MarkdownView text="![retry](/home/u/retry.png)" loadImage={recoveredLoader} imageCacheScope="dev-c" />,
    )
    await waitFor(() =>
      expect(view2.container.querySelector('img')?.getAttribute('src')).toBe('blob:recovered-img'),
    )

    const revoked: string[] = []
    const origRevoke = URL.revokeObjectURL
    const origCreate = URL.createObjectURL
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: (url: string) => revoked.push(url),
    })
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: () => `blob:lru-${Math.random()}`,
    })
    try {
      for (let i = 0; i < MAX_CHAT_IMAGE_PREVIEW_CACHE + 2; i += 1) {
        rememberChatImagePreview('dev-lru', `/img/${i}.png`, `blob:img-${i}`)
      }
      expect(revoked).toContain('blob:img-0')
      expect(revoked).toContain('blob:img-1')
      const readFileBytes = vi.fn(async () => new Uint8Array([1, 2]))
      await loadChatImagePreview({ readFileBytes } as never, 'dev-lru', '/img/0.png', 'image/png')
      expect(readFileBytes).toHaveBeenCalledTimes(1)
    } finally {
      Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: origRevoke })
      Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: origCreate })
    }
  })
})

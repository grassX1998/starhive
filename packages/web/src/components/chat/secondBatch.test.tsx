import type {
  ChatCatalogFeature,
  ChatCatalogResponse,
  ChatQuestionRequestEvent,
  ChatStreamEvent,
} from '@starhive/protocol'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { CHAT_UI } from '../../copy'
import { chatReducer, createChatState } from '../../state/chatStore'
import { ChatComposer, type ChatComposerProps } from './ChatComposer'
import { ChatView } from './ChatView'
import { ProposalCard } from './ProposalCard'
import { QuestionCard } from './QuestionCard'

const features = (...names: ChatCatalogFeature[]): ReadonlySet<ChatCatalogFeature> => new Set(names)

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

function composerProps(overrides: Partial<ChatComposerProps> = {}): ChatComposerProps {
  return {
    engine: 'claude',
    mode: 'default',
    modes: ['default', 'acceptEdits', 'plan', 'bypassPermissions'],
    busy: false,
    connectionOpen: true,
    deviceOnline: true,
    attachments: [],
    onAttach: vi.fn(),
    onRemoveAttachment: vi.fn(),
    onSend: vi.fn(),
    onSendV3: vi.fn(async () => true),
    onInterrupt: vi.fn(),
    onSetMode: vi.fn(),
    features: features('commands', 'mentions', 'setModel', 'queue', 'queueCancel', 'steer'),
    catalog,
    model: { model: 'group/main', effort: 'high' },
    mentionFiles: ['/r/src/App.tsx', '/r/src/session.ts'],
    queue: [],
    onQueueEdit: vi.fn(async () => true),
    onSetModel: vi.fn(async () => true),
    ...overrides,
  }
}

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

  it('未声明 planReview 能力时 plan 请求仍不给出允许/拒绝按钮', () => {
    let state = createChatState({ deviceId: 'd-1', chatId: 'abc123def456', engine: 'claude', mode: 'plan' })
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
          engine: 'opencode',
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
          engine: 'claude',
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
})

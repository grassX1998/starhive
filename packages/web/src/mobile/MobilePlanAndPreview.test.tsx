import type { ChatPlanState } from '@starhive/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { HTML_PREVIEW_SANDBOX } from '../components/editor/HtmlPreview'
import type { UiConnection } from '../conn/UiConnection'
import type { ChatApprovalState } from '../state/chat/types'
import { MobileBackStackProvider } from './mobileBackStack'
import { MobileChatMessageList } from './MobileChatMessageList'
import { MobileFilePreviewLayer } from './MobileFilePreviewLayer'
import { MobileInteractionDock } from './MobileInteractionDock'
import { collectMobilePlanDocs, MobilePlanSheet } from './MobilePlanSheet'

afterEach(() => {
  cleanup()
})

function makeMockConnection(files: Record<string, string>): UiConnection {
  return {
    statFile: vi.fn(async (_deviceId: string, path: string) => {
      const content = files[path]
      if (content === undefined) throw new Error(`ENOENT: ${path}`)
      return {
        type: 'file' as const,
        size: content.length,
        isBinary: false,
        sha256: 'abc123',
        mtimeMs: Date.now(),
      }
    }),
    readFile: vi.fn(async (_deviceId: string, path: string) => {
      const content = files[path]
      if (content === undefined) throw new Error(`ENOENT: ${path}`)
      return { content, sha256: 'abc123', size: content.length }
    }),
    readFileBytes: vi.fn(async () => ({ base64: '', size: 0 })),
  } as unknown as UiConnection
}

describe('MobileFilePreviewLayer', () => {
  it('预览 HTML 原型时严格保持安全沙箱、离线 CSP，并支持视口缩放与 LIFO 逐层退栈', async () => {
    const conn = makeMockConnection({
      '/proj/prototype.html': '<!doctype html><html><body><button id="demo">点我</button></body></html>',
    })
    const apiRef = { current: null as { dispatch: () => boolean } | null }
    const onGoBack = vi.fn()
    const onClose = vi.fn()

    render(
      <MobileBackStackProvider apiRef={apiRef as never}>
        <MobileFilePreviewLayer
          connection={conn}
          connectionOpen
          deviceId="dev-1"
          target={{ path: '/proj/prototype.html' }}
          canGoBack
          loadImage={vi.fn(async () => '')}
          onOpenFile={vi.fn()}
          onGoBack={onGoBack}
          onClose={onClose}
          onToast={vi.fn()}
        />
      </MobileBackStackProvider>,
    )

    const iframe = await screen.findByTitle('prototype.html')
    expect(iframe.tagName).toBe('IFRAME')
    expect(iframe.getAttribute('sandbox')).toBe(HTML_PREVIEW_SANDBOX)
    expect(iframe.getAttribute('sandbox')).not.toContain('allow-same-origin')
    expect(iframe.getAttribute('sandbox')).not.toContain('allow-top-navigation')
    expect(iframe.getAttribute('srcdoc')).toContain('Content-Security-Policy')
    expect(iframe.getAttribute('srcdoc')).toContain("connect-src 'none'")

    const overlay = screen.getByTestId('mobile-file-preview-layer')
    expect(overlay.getAttribute('data-swipe-ignore')).toBe('true')
    expect(overlay.getAttribute('aria-modal')).toBe('true')

    // 切换窄屏自适应 / 桌面缩放
    fireEvent.click(screen.getByTestId('mobile-preview-html-viewport'))
    expect(screen.getByTestId('mobile-preview-html-stage')).toHaveAttribute(
      'data-viewport',
      'desktop-fit',
    )

    // 进入沉浸全屏 -> 第一次返回键退出沉浸 -> 第二次返回键触发历史退栈
    fireEvent.click(screen.getByTestId('mobile-preview-html-immersive'))
    expect(screen.getByTestId('mobile-preview-exit-immersive')).toBeInTheDocument()

    act(() => {
      expect(apiRef.current?.dispatch()).toBe(true)
    })
    expect(screen.queryByTestId('mobile-preview-exit-immersive')).toBeNull()
    expect(onGoBack).not.toHaveBeenCalled()

    act(() => {
      expect(apiRef.current?.dispatch()).toBe(true)
    })
    expect(onGoBack).toHaveBeenCalledTimes(1)
    expect(onClose).not.toHaveBeenCalled()
  })

  it('预览 Markdown 时支持源码切换与内部文件链接跳转', async () => {
    const conn = makeMockConnection({
      '/proj/plan.md': '# 实施计划\n\n查看 [原型](./prototype.html)',
    })
    const onOpenFile = vi.fn()

    render(
      <MobileFilePreviewLayer
        connection={conn}
        connectionOpen
        deviceId="dev-1"
        target={{ path: '/proj/plan.md' }}
        canGoBack={false}
        loadImage={vi.fn(async () => '')}
        onOpenFile={onOpenFile}
        onGoBack={vi.fn()}
        onClose={vi.fn()}
        onToast={vi.fn()}
      />,
    )

    const link = await screen.findByRole('link', { name: '原型' })
    fireEvent.click(link)
    expect(onOpenFile).toHaveBeenCalledWith('/proj/prototype.html', undefined)

    fireEvent.click(screen.getByTestId('mobile-preview-mode-toggle'))
    expect(screen.getByTestId('mobile-preview-code')).toHaveTextContent('# 实施计划')
  })
})

describe('MobilePlanSheet & collectMobilePlanDocs', () => {
  it('合并去重 state.plan.docs 与 Plan Artifact，并支持文档打开、进度切换与待审阅操作', () => {
    const planState: ChatPlanState = {
      planDir: '/proj/plan',
      docs: [
        {
          path: '/proj/plan.md',
          name: 'plan.md',
          title: '一期实施方案',
          source: 'native',
          updatedAt: '2026-12-28T00:00:00Z',
        },
      ],
      tasks: [
        { text: '落地预览层', status: 'completed' },
        { text: '补齐单测', status: 'in_progress' },
      ],
    }
    const docs = collectMobilePlanDocs(planState, [
      {
        toolId: 't-1',
        path: '/proj/plan.md',
        name: 'plan.md',
        summary: '覆盖移动端 Plan 与 HTML 原型预览',
        awaitingFeedback: true,
      },
      {
        toolId: 't-2',
        path: '/proj/extra.md',
        name: 'extra.md',
        summary: '补充说明',
        awaitingFeedback: false,
      },
    ])
    expect(docs).toHaveLength(2)
    expect(docs[0]?.awaitingFeedback).toBe(true)

    const onOpenFile = vi.fn()
    const onDecidePlan = vi.fn()
    const onClose = vi.fn()
    const pendingPlan: ChatApprovalState = {
      status: 'pending',
      request: {
        type: 'approval_req',
        requestId: 'plan-1',
        kind: 'plan',
        tool: 'exit_plan_mode',
        summary: '请审阅实施方案',
        choices: ['once', 'reject'],
        plan: { text: '# 计划正文', editable: false },
      },
    }

    render(
      <MobilePlanSheet
        open
        onClose={onClose}
        docs={docs}
        tasks={planState.tasks ?? []}
        pendingPlan={pendingPlan}
        onOpenFile={onOpenFile}
        onDecidePlan={onDecidePlan}
      />,
    )

    fireEvent.click(screen.getAllByTestId('mobile-plan-doc-item')[0]!)
    expect(onOpenFile).toHaveBeenCalledWith('/proj/plan.md')

    fireEvent.click(screen.getByTestId('mobile-plan-tab-tasks'))
    expect(screen.getByText(/落地预览层/)).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('mobile-plan-sheet-approve-pending'))
    expect(onDecidePlan).toHaveBeenCalledWith('plan-1', {
      decision: 'once',
      nextMode: 'acceptEdits',
    })
  })
})

describe('MobileInteractionDock (kind === plan) & MobileChatMessageItem onOpenFile', () => {
  it('Plan 审阅卡加载冻结 blob、支持全屏阅读与批准/退回修改', async () => {
    const onDecidePlan = vi.fn()
    const onPreviewPlanText = vi.fn()
    const loadBlob = vi.fn(async () => '# 完整方案正文\n\n- 步骤一')
    const approvals: ChatApprovalState[] = [
      {
        status: 'pending',
        request: {
          type: 'approval_req',
          requestId: 'plan-req-1',
          kind: 'plan',
          tool: 'exit_plan_mode',
          summary: '计划待确认',
          choices: ['once', 'reject'],
          plan: {
            text: '# 截断预览',
            ref: { blobId: 'blob-1', bytes: 120, sha256: 'deadbeef', mime: 'text/markdown' },
            editable: false,
          },
        },
      },
    ]

    render(
      <MobileInteractionDock
        approvals={approvals}
        busy={false}
        loadBlob={loadBlob}
        onApprove={vi.fn()}
        onDecidePlan={onDecidePlan}
        onPreviewPlanText={onPreviewPlanText}
        onAnswer={vi.fn()}
      />,
    )

    await waitFor(() => {
      expect(screen.getByTestId('mobile-plan-approval-body-plan-req-1')).toHaveTextContent(
        '完整方案正文',
      )
    })

    fireEvent.click(screen.getByTestId('mobile-plan-approval-fullscreen-plan-req-1'))
    expect(onPreviewPlanText).toHaveBeenCalledWith('待审阅计划', '# 完整方案正文\n\n- 步骤一')

    fireEvent.click(screen.getByTestId('mobile-plan-approve-plan-req-1'))
    expect(onDecidePlan).toHaveBeenCalledWith('plan-req-1', {
      decision: 'once',
      nextMode: 'acceptEdits',
    })

    fireEvent.click(screen.getByTestId('mobile-plan-revise-plan-req-1'))
    fireEvent.change(screen.getByTestId('mobile-plan-revise-input-plan-req-1'), {
      target: { value: '请补充深色主题适配' },
    })
    fireEvent.click(screen.getByTestId('mobile-plan-revise-submit-plan-req-1'))
    expect(onDecidePlan).toHaveBeenCalledWith('plan-req-1', {
      decision: 'reject',
      message: '请补充深色主题适配',
    })
  })

  it('MobileChatMessageList 将 onOpenFile 透传至 assistant 消息 MarkdownView 支持点击打开原型链接', () => {
    const onOpenFile = vi.fn()
    render(
      <MobileChatMessageList
        items={[
          {
            id: 'm-1',
            kind: 'assistant',
            text: '已生成交互原型 [prototype.html](file:///proj/prototype.html)',
            draft: false,
          },
        ]}
        cwd="/proj"
        onOpenFile={onOpenFile}
      />,
    )
    fireEvent.click(screen.getByRole('link', { name: 'prototype.html' }))
    expect(onOpenFile).toHaveBeenCalledWith('/proj/prototype.html', undefined)
  })
})

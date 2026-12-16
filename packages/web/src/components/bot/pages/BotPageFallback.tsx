import { Component, type ErrorInfo, type ReactNode } from 'react'

import styles from './pageHost.module.css'

export interface SandboxErrorState {
  kind: 'compile' | 'timeout' | 'runtime' | 'boundary' | 'external'
  message: string
  stack?: string
}

export function buildFixPrompt(pageId: string, pageTitle: string, error: SandboxErrorState): string {
  const lines = [
    `自举页「${pageTitle}」（${pageId}）发生异常，请帮我排查并修复：`,
    `- 类型：${error.kind}`,
    `- 错误信息：${error.message}`,
  ]
  if (error.stack !== undefined && error.stack.trim().length > 0) {
    lines.push('```', error.stack.trim().slice(0, 1200), '```')
  }
  return lines.join('\n')
}

export interface SandboxFallbackBannerProps {
  error: SandboxErrorState
  rollingBack: boolean
  canRollback: boolean
  onRollback: () => void
  onSendErrorToBot: () => void
  onBackToOverview?: () => void
}

/** 自举页异常顶部兜底条：提供回滚、预填报错给 Bot 修复、切回概览三个一键动作。 */
export function SandboxFallbackBanner({
  error,
  rollingBack,
  canRollback,
  onRollback,
  onSendErrorToBot,
  onBackToOverview,
}: SandboxFallbackBannerProps): ReactNode {
  return (
    <div className={styles.fallbackBanner} role="alert" data-testid="bot-page-fallback-banner">
      <div className={styles.fallbackContent}>
        <div className={styles.fallbackTitle}>
          {error.kind === 'timeout' ? '自举页加载超时' : '自举页运行异常'}
        </div>
        <div className={styles.fallbackMessage}>{error.message}</div>
        {error.stack !== undefined && error.stack.trim().length > 0 ? (
          <pre className={styles.fallbackStack}>{error.stack}</pre>
        ) : null}
      </div>
      <div className={styles.fallbackActions}>
        <button
          type="button"
          className="btn"
          disabled={!canRollback || rollingBack}
          onClick={onRollback}
        >
          {rollingBack ? '回滚中…' : '回滚上一健康版本'}
        </button>
        <button type="button" className="btn pri" onClick={onSendErrorToBot}>
          把报错发给 Bot 修复
        </button>
        {onBackToOverview !== undefined ? (
          <button type="button" className="btn" onClick={onBackToOverview}>
            切回概览
          </button>
        ) : null}
      </div>
    </div>
  )
}

export interface BotPageErrorBoundaryProps {
  resetKey: string
  pageId: string
  pageTitle: string
  onPrefillChat: (text: string) => void
  onRollback?: () => Promise<void> | void
  onBackToOverview?: () => void
  children: ReactNode
}

interface BotPageErrorBoundaryState {
  error: Error | null
}

/** 独立 React ErrorBoundary：隔离单页渲染崩溃，不波及宿主页其余区域。 */
export class BotPageErrorBoundary extends Component<
  BotPageErrorBoundaryProps,
  BotPageErrorBoundaryState
> {
  override state: BotPageErrorBoundaryState = { error: null }

  static getDerivedStateFromError(error: unknown): BotPageErrorBoundaryState {
    return { error: error instanceof Error ? error : new Error(String(error)) }
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // 异常由本页独立兜底条承接，提供回滚/修复/切回概览动作。
  }

  override componentDidUpdate(prevProps: BotPageErrorBoundaryProps): void {
    if (this.state.error !== null && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null })
    }
  }

  override render(): ReactNode {
    const { error } = this.state
    if (error === null) return this.props.children
    const errState: SandboxErrorState = {
      kind: 'boundary',
      message: error.message || '自举页容器渲染崩溃',
      ...(error.stack !== undefined ? { stack: error.stack } : {}),
    }
    return (
      <div className={styles.sandboxRoot}>
        <SandboxFallbackBanner
          error={errState}
          rollingBack={false}
          canRollback={this.props.onRollback !== undefined}
          onRollback={() => {
            void this.props.onRollback?.()
          }}
          onSendErrorToBot={() => {
            this.props.onPrefillChat(buildFixPrompt(this.props.pageId, this.props.pageTitle, errState))
          }}
          {...(this.props.onBackToOverview !== undefined
            ? { onBackToOverview: this.props.onBackToOverview }
            : {})}
        />
      </div>
    )
  }
}

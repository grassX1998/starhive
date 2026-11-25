import { Component, type ErrorInfo, type ReactNode } from 'react'

import { isChunkLoadError } from '../lazy'
import { Modal } from './Modal'

export interface ErrorBoundaryProps {
  children: ReactNode
  /** 展示形态：整页 / 面板内 / 模态弹窗。 */
  variant?: 'page' | 'panel' | 'modal'
  /** 值变化时自动重置错误态（例如切换不同弹窗或工作区）。 */
  resetKey?: string
  /** modal 形态下的关闭回调。 */
  onClose?: () => void
}

interface ErrorBoundaryState {
  error: unknown
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { error: null }

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return { error }
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // 由边界统一渲染可恢复提示，避免未捕获异常把整个 React 树卸载成空白页。
  }

  override componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.error !== null && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null })
    }
  }

  private readonly handleReload = (): void => {
    window.location.reload()
  }

  private readonly handleRetry = (): void => {
    this.setState({ error: null })
  }

  override render(): ReactNode {
    if (this.state.error === null) return this.props.children

    const chunkError = isChunkLoadError(this.state.error)
    const title = chunkError ? '页面资源已更新' : '界面加载出错'
    const body = chunkError
      ? 'starhive 服务可能刚刚更新，请刷新页面以载入最新界面资源。'
      : '当前视图遇到了意外错误，可以重试或刷新页面恢复。'
    const variant = this.props.variant ?? 'panel'

    if (variant === 'modal') {
      const close = this.props.onClose ?? this.handleRetry
      return (
        <Modal label={title} onClose={close}>
          <div className="dh">
            <h2>{title}</h2>
          </div>
          <div className="db">
            <p style={{ margin: 0 }}>{body}</p>
          </div>
          <div className="df">
            <button type="button" className="btn" onClick={close}>
              关闭
            </button>
            <button type="button" className="btn pri" onClick={this.handleReload}>
              刷新页面
            </button>
          </div>
        </Modal>
      )
    }

    return (
      <div
        role="alert"
        style={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 10,
          padding: 24,
          height: variant === 'page' ? '100vh' : '100%',
          width: '100%',
          boxSizing: 'border-box',
          textAlign: 'center',
          color: 'var(--text)',
          background: 'var(--bg)',
        }}
      >
        <h2 style={{ margin: 0, fontSize: 16 }}>{title}</h2>
        <p className="muted small" style={{ margin: 0, maxWidth: 420 }}>
          {body}
        </p>
        <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
          {chunkError ? null : (
            <button type="button" className="btn" onClick={this.handleRetry}>
              重试
            </button>
          )}
          <button type="button" className="btn pri" onClick={this.handleReload}>
            刷新页面
          </button>
        </div>
      </div>
    )
  }
}

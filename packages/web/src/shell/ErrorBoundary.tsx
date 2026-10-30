import { Component, type ErrorInfo, type ReactNode } from 'react'
import { Icon } from '@starhive/web-icons'

interface StarhiveErrorBoundaryProps {
  children: ReactNode
  /** Short label naming the guarded region (shown in the card). */
  scope: string
}

/**
 * Visible error boundary for injected starhive regions.
 *
 * A thrown occupant must not blank the stock shell, so every injected region
 * gets its own boundary and renders an addressable error card instead.
 */
export class StarhiveErrorBoundary extends Component<StarhiveErrorBoundaryProps, { error: Error | null }> {
  override state: { error: Error | null } = { error: null }

  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error : new Error(String(error)) }
  }

  override componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(`[starhive-web-shell] ${this.props.scope} render failed`, error, info.componentStack)
  }

  retry = () => {
    this.setState({ error: null })
  }

  override render() {
    if (this.state.error) {
      return (
        <section
          className="sh-error-card"
          data-starhive-error="render"
          data-starhive-error-scope={this.props.scope}
          role="alert"
          aria-labelledby="sh-error-title"
        >
          <Icon id="star" size={24} />
          <h2 id="sh-error-title">界面暂时无法显示</h2>
          <p>starhive {this.props.scope} 渲染时遇到错误。可以重试；若问题持续，请保留下方错误信息。</p>
          <pre>{this.state.error.message}</pre>
          <button type="button" onClick={this.retry}>重试</button>
        </section>
      )
    }
    return this.props.children
  }
}

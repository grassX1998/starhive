import { Component, type ErrorInfo, type ReactNode } from 'react'
import { Icon } from '@starhive/web-icons'

/** Deterministic verification hook: `?starhive-error=1` throws inside a boundary. */
export function throwIfDebugError(): void {
  if (new URLSearchParams(window.location.search).get('starhive-error') === '1') {
    throw new Error('RV-2 验证错误：starhive-error=1')
  }
}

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
    // Clear only the explicit verification flag, so retry can recover the preview.
    const url = new URL(window.location.href)
    if (url.searchParams.get('starhive-error') === '1') {
      url.searchParams.delete('starhive-error')
      window.history.replaceState(window.history.state, '', url)
    }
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

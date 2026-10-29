/** DSH client entry: layout-only root replacement with a visible error boundary. */
import { Component, type ErrorInfo, type ReactNode } from 'react'
import type { ClientContext } from './client-context'
import { AppShell } from './shell/AppShell'
import { Icon } from './icons/Icon'
import { shellStyles } from './styles'

export const inject: string[] = ['slots']

class ShellErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  override state: { error: Error | null } = { error: null }

  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error : new Error(String(error)) }
  }

  override componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[starhive-web] shell render failed', error, info.componentStack)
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
        <section className="sh-error" data-starhive-error="render" role="alert" aria-labelledby="sh-error-title">
          <Icon id="star" size={32} />
          <h1 id="sh-error-title">界面暂时无法显示</h1>
          <p>starhive 布局加载时遇到错误。可以重试；若问题持续，请保留下方错误信息。</p>
          <pre>{this.state.error.message}</pre>
          <button type="button" onClick={this.retry}>重试</button>
        </section>
      )
    }
    return this.props.children
  }
}

function ShellContent() {
  // Deterministic RV-2 browser verification: ?starhive-error=1 must throw during
  // child render (inside the boundary), never before root registration.
  if (new URLSearchParams(window.location.search).get('starhive-error') === '1') {
    throw new Error('RV-2 验证错误：starhive-error=1')
  }
  return <AppShell />
}

function StarhiveShell() {
  return (
    <div className="sh-root" data-starhive-shell="rv2" lang="zh-CN">
      <style data-starhive-styles="rv2">{shellStyles}</style>
      <ShellErrorBoundary><ShellContent /></ShellErrorBoundary>
    </div>
  )
}

export function apply(ctx: ClientContext): void {
  console.info('[starhive-web] client apply() start')
  try {
    // ui-layout still owns sidebar/main/rightbar/shell.bottom/shell.overlay/
    // shell.leading declarations and services. Never declare these slots again.
    ctx.slots.register(
      {
        name: 'root',
        // LOWEST priority wins: shadow stock root (0), not its layout services.
        priority: -1,
      },
      StarhiveShell,
    )
  } catch (error) {
    console.error('[starhive-web] slots.register threw', error)
    throw error
  }
}

import './styles/layers.css'
import './theme.css'
import './chat.css'
import { createRoot } from 'react-dom/client'

import { App } from './App'
import { ErrorBoundary } from './components/ErrorBoundary'
import { installPreloadErrorRecovery } from './lazy'
import { initDesktopPlatformAttr } from './lib/clientBridge'
import { installHostExternalLinkInterceptor } from './lib/externalLinks'
import { initPageLifecycle } from './lib/pageLifecycle'
import { initAppearance } from './state/appearance'

// 首帧前落定配色与桌面宿主平台标识，避免先闪一下错误外观或 macOS 红绿灯遮挡。
initAppearance()
initDesktopPlatformAttr()
initPageLifecycle()
installHostExternalLinkInterceptor()
installPreloadErrorRecovery()

const container = document.getElementById('root')
if (container === null) throw new Error('missing #root')
createRoot(container).render(
  <ErrorBoundary variant="page">
    <App />
  </ErrorBoundary>,
)

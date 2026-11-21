import '@xterm/xterm/css/xterm.css'
import { createRoot } from 'react-dom/client'

import { App } from './App'
import { initAppearance } from './state/appearance'
import './theme.css'
import './chat.css'

// 首帧前落定配色，避免先闪一下错误外观。
initAppearance()

const container = document.getElementById('root')
if (container === null) throw new Error('missing #root')
createRoot(container).render(<App />)

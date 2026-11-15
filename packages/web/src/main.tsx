import '@xterm/xterm/css/xterm.css'
import { createRoot } from 'react-dom/client'

import { App } from './App'
import './theme.css'

const container = document.getElementById('root')
if (container === null) throw new Error('missing #root')
createRoot(container).render(<App />)

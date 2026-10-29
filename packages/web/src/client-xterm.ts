/**
 * Lazily executed xterm.js module (docs/21 §4.4, M1 experiment REPORT.md).
 *
 * This module is registered by the same client bundle under
 * `@starhive/web-term-xterm` and is only `require`d the first time the terminal
 * panel mounts. Keeping xterm out of the shell factory means the shell's React
 * code never initializes 120KB of terminal machinery on page load.
 *
 * The CSS is imported with esbuild's `text` loader and injected by web-term, so
 * no CSS asset pipeline is needed for the client bundle.
 *
 * @module @starhive/web-term-xterm
 */
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import xtermCss from '@xterm/xterm/css/xterm.css'

export { Terminal, FitAddon, xtermCss }

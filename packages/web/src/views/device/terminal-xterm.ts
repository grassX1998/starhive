/**
 * Lazily loaded xterm module (WP13 split).
 *
 * The terminal implementation stays out of the main bundle: `build:term`
 * writes the chunk and this loader resolves/caches it before `require`.
 *
 * @module @starhive/web/views/device/terminal-xterm
 */
import type { FitAddon as XtermFitAddon } from '@xterm/addon-fit'
import type { Terminal as XtermTerminal } from '@xterm/xterm'

export interface XtermModule {
  Terminal: new (options?: Record<string, unknown>) => XtermTerminal
  FitAddon: new () => XtermFitAddon
  xtermCss: string
}

declare const require: (id: string) => unknown

const TERM_ID = '@starhive/web-term-xterm'

/**
 * Package that carries the client bundle: the single starhive Loader row
 * (docs/21 §1.4). Its browser module id, `/plugins/<pkg>/` URL prefix and
 * `__DSH_BOOT__` row id all equal this package name.
 */
const SHELL_PACKAGE = '@starhive/dsh'

export function injectXtermCss(css: string): void {
  if (document.querySelector('style[data-starhive-xterm="1"]') !== null) return
  const tag = document.createElement('style')
  tag.dataset.starhiveXterm = '1'
  tag.textContent = css
  document.head.appendChild(tag)
}

/**
 * Revision of the shell bundle, used to fetch its package-local term chunk.
 *
 * DSH serves a package-local chunk only at its *entry* revision
 * (`/plugins/<pkg>/client.<name>.js?rev=<entry rev>`), which is the graph row
 * revision, not the combo script revision carried by the loaded script URL.
 */
function shellRevision(): string | undefined {
  const boot = (
    window as unknown as {
      __DSH_BOOT__?: { entries?: readonly { id: string; rev: string }[] }
    }
  ).__DSH_BOOT__
  const row = boot?.entries?.find((entry) => entry.id === SHELL_PACKAGE)
  if (row !== undefined && /^[0-9a-f]+$/.test(row.rev)) return row.rev
  for (const entry of performance.getEntriesByType('resource')) {
    const name = entry.name
    if (!name.includes(`${SHELL_PACKAGE}/client.js`)) continue
    const match = /[?&]rev=([0-9a-f]+)/.exec(name)
    if (match !== null) return match[1]
  }
  for (const script of document.querySelectorAll<HTMLScriptElement>('script[src]')) {
    const src = script.getAttribute('src') ?? ''
    if (!src.includes(`${SHELL_PACKAGE}/client.js`)) continue
    const match = /[?&]rev=([0-9a-f]+)/.exec(src)
    if (match !== null) return match[1]
  }
  return undefined
}

let xtermModule: XtermModule | undefined
let xtermLoading: Promise<XtermModule> | undefined

/**
 * Load `@starhive/web-term-xterm` from the optional chunk produced by
 * `build:term`. The loader must register the factory before `require`, so the
 * script element is awaited; xterm never enters the main bundle.
 */
export async function loadXterm(): Promise<XtermModule> {
  if (xtermModule !== undefined) return xtermModule
  try {
    xtermModule = require(TERM_ID) as XtermModule
    return xtermModule
  } catch {
    // Not registered yet: fall through to the package-local chunk.
  }
  if (xtermLoading !== undefined) return xtermLoading
  xtermLoading = (async () => {
    const rev = shellRevision()
    if (rev === undefined) {
      throw new Error('终端模块尚未注册（缺少 build:term 产物或 revision）')
    }
    await new Promise<void>((resolve, reject) => {
      const script = document.createElement('script')
      script.src = `plugins/${SHELL_PACKAGE}/client.term.js?rev=${rev}`
      script.async = true
      script.dataset.starhiveTermChunk = '1'
      script.onload = () => resolve()
      script.onerror = () => reject(new Error('终端模块加载失败（client.term.js）'))
      document.head.appendChild(script)
    })
    xtermModule = require(TERM_ID) as XtermModule
    return xtermModule
  })()
  try {
    return await xtermLoading
  } finally {
    xtermLoading = undefined
  }
}

/** Draw a small fixed local size hint so width/height are verifiable. */
export function drawLocalSize(term: XtermTerminal, cols: number, rows: number): void {
  const element = term.element
  if (element === null || element === undefined) return
  element.dataset.deviceTermSize = `${cols}x${rows}`
}

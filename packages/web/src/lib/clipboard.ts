/**
 * 统一剪贴板读写工具：
 * - 写入时优先使用安全上下文下的 Async Clipboard API；
 * - 在非安全上下文（如局域网/Tailnet HTTP）、Electron 权限被拒或浏览器拒绝 writeText 时，
 *   自动回退到同步 `document.execCommand('copy')`，并尽量保留用户原有焦点与页面选区。
 */

function copyWithExecCommandInternal(text: string): boolean {
  if (text.length === 0 || typeof document === 'undefined' || document.body === null) return false
  if (typeof document.execCommand !== 'function') return false

  const previousActive = document.activeElement instanceof HTMLElement ? document.activeElement : null
  const selection = typeof window !== 'undefined' ? window.getSelection() : null
  const savedRanges: Range[] = []
  if (selection !== null) {
    for (let index = 0; index < selection.rangeCount; index += 1) {
      savedRanges.push(selection.getRangeAt(index).cloneRange())
    }
  }

  // 若当前焦点位于原生 modal <dialog> 的 top layer 内，挂到 dialog 内部避免被 inert 拦截聚焦。
  const hostContainer =
    (previousActive?.closest('dialog[open]') as HTMLElement | null) ?? document.body

  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.setAttribute('readonly', '')
  textarea.style.position = 'fixed'
  textarea.style.left = '-9999px'
  textarea.style.top = '0'
  textarea.style.opacity = '0'
  textarea.style.fontSize = '16px'
  textarea.style.pointerEvents = 'none'
  hostContainer.appendChild(textarea)

  let copied = false
  try {
    textarea.focus({ preventScroll: true })
    textarea.select()
    textarea.setSelectionRange(0, textarea.value.length)
    copied = document.execCommand('copy')
  } catch {
    copied = false
  } finally {
    textarea.remove()
    if (previousActive !== null && previousActive.isConnected) {
      previousActive.focus({ preventScroll: true })
    }
    if (selection !== null) {
      try {
        selection.removeAllRanges()
        for (const range of savedRanges) {
          selection.addRange(range)
        }
      } catch {
        // 忽略选区节点已卸载等边缘异常。
      }
    }
  }
  return copied
}

/** 兜底的同步剪贴板写入（兼容非安全上下文或拒绝异步 writeText 的浏览器/桌面壳）。 */
export function copyWithExecCommand(text: string): boolean {
  return copyWithExecCommandInternal(text)
}

/**
 * 写入系统剪贴板：优先 Clipboard API，不可用或被拒时回退到 `execCommand('copy')`。
 * 在用户手势的调用栈内调用时，两条路径都能通过浏览器安全检查。
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (text.length === 0) return false
  const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined
  const secure = typeof window === 'undefined' || window.isSecureContext !== false
  if (secure && typeof clipboard?.writeText === 'function') {
    try {
      await clipboard.writeText(text)
      return true
    } catch {
      return copyWithExecCommandInternal(text)
    }
  }
  return copyWithExecCommandInternal(text)
}

/** 从系统剪贴板读取纯文本（供终端粘贴等交互使用）。 */
export async function readTextFromClipboard(): Promise<string | null> {
  const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined
  if (typeof clipboard?.readText !== 'function') return null
  try {
    return await clipboard.readText()
  } catch {
    return null
  }
}

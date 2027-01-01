import { getClientBridge, type ClientBridge } from './clientBridge'

/**
 * 判断 `rawHref` 是否为跨源外部 `http:` / `https:` URL；
 * 若是则返回规范化后的完整 URL，否则（同源路由、相对路径、`#hash` 或非 http(s) scheme）返回 `null`。
 */
export function resolveExternalHttpUrl(rawHref: string | null | undefined, currentOrigin: string): string | null {
  if (typeof rawHref !== 'string') return null
  const trimmed = rawHref.trim()
  if (trimmed.length === 0 || trimmed.startsWith('#')) return null

  let parsed: URL
  try {
    parsed = new URL(trimmed, currentOrigin)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  if (parsed.origin === currentOrigin) return null
  return parsed.href
}

export interface HostExternalLinkInterceptorOptions {
  win?: Window
  doc?: Document
  bridge?: Pick<ClientBridge, 'kind' | 'openExternal'>
}

/**
 * 宿主全局外部链接点击拦截器（仅在 Android / Desktop 宿主环境激活）：
 * - 统一截获任意 `<a href="https://...">`（聊天 Markdown、PR/CI/Release 徽章、急件抽屉及后续新增组件），
 *   通过 `clientBridge.openExternal(url)` 拉起系统浏览器；
 * - 严格放行站内同源链接、`#hash`、`download` 链接、非左键或修饰键点击，以及已被组件 `preventDefault()` 的事件。
 */
export function installHostExternalLinkInterceptor(
  options?: HostExternalLinkInterceptorOptions,
): () => void {
  const win = options?.win ?? (typeof window !== 'undefined' ? window : undefined)
  const doc = options?.doc ?? (typeof document !== 'undefined' ? document : undefined)
  if (win === undefined || doc === undefined) return () => undefined

  const resolveBridge = (): Pick<ClientBridge, 'kind' | 'openExternal'> =>
    options?.bridge ?? getClientBridge()

  const initialKind = resolveBridge().kind
  if (initialKind !== 'android' && initialKind !== 'desktop') {
    return () => undefined
  }

  const handleClick = (event: MouseEvent): void => {
    if (event.defaultPrevented) return
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      return
    }
    const target = event.target
    if (!(target instanceof Element)) return
    const anchor = target.closest('a[href]')
    if (!(anchor instanceof HTMLAnchorElement)) return
    if (anchor.hasAttribute('download')) return

    const externalUrl = resolveExternalHttpUrl(anchor.getAttribute('href'), win.location.origin)
    if (externalUrl === null) return

    const activeBridge = resolveBridge()
    if (activeBridge.kind !== 'android' && activeBridge.kind !== 'desktop') return

    event.preventDefault()
    void activeBridge.openExternal(externalUrl)
  }

  doc.addEventListener('click', handleClick, false)
  return () => {
    doc.removeEventListener('click', handleClick, false)
  }
}

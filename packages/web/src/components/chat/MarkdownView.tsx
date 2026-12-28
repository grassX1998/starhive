import ReactMarkdown, { defaultUrlTransform } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import {
  Children,
  createContext,
  isValidElement,
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
} from 'react'

import { EDITOR_UI } from '../../copy'
import {
  imageMimeForPath,
  parseFileLinkHref,
  resolveLocalImagePath,
} from '../../lib/filePreviewUtils'
import {
  BlockquoteBlock,
  MarkdownSourceContext,
  type MarkdownSourcePosition,
} from './BlockquoteBlock'
import { CarouselBlock } from './CarouselBlock'
import { onChatImagePreviewEvicted } from './chatImages'
import { CodeBlock } from './CodeBlock'
import { ForwardBlock, parseForwardFence } from './ForwardBlock'
import { prepareMarkdownBold, remarkStripBoldBoundarySentinels } from './markdownBold'
import { MermaidBlock } from './MermaidBlock'

/** 放行 `file://` 交由组件拦截到右侧编辑器，同时保留 react-markdown 对 `javascript:` 等危险协议的过滤。 */
function markdownUrlTransform(url: string): string {
  const trimmed = url.trim()
  if (/^file:\/\//i.test(trimmed)) return trimmed
  return defaultUrlTransform(url)
}

/**
 * 拉取数学渲染所需模块：remark-math / rehype-katex / KaTeX 样式。
 * 只有消息里出现 `$` 时才按需加载，避免把 KaTeX 与字体塞进首屏。
 */
type MathModules = {
  remarkMath: typeof import('remark-math').default
  rehypeKatex: typeof import('rehype-katex').default
}

let mathModulesPromise: Promise<MathModules> | null = null

function loadMathModules(): Promise<MathModules> {
  // KaTeX 样式只随数学模块一起按需下载；样式加载失败不影响公式渲染。
  void import('katex/dist/katex.min.css').catch(() => undefined)
  mathModulesPromise ??= Promise.all([import('remark-math'), import('rehype-katex')]).then(
    ([remarkMath, rehypeKatex]) => ({
      remarkMath: remarkMath.default,
      rehypeKatex: rehypeKatex.default,
    }),
  )
  return mathModulesPromise
}

function textOf(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (isValidElement<{ children?: ReactNode }>(node)) return textOf(node.props.children)
  return ''
}

const MAX_MARKDOWN_IMAGE_CACHE = 128

/** 按 (imageCacheScope, path) 隔离的有界 LRU 本地图片缓存，避免跨设备串图与无上限 Blob URL 泄漏。 */
const resolvedMarkdownImages = new Map<string, string>()

onChatImagePreviewEvicted(evictedUrl => {
  for (const [key, url] of resolvedMarkdownImages) {
    if (url === evictedUrl) resolvedMarkdownImages.delete(key)
  }
})

function markdownImageCacheKey(scope: string | undefined, path: string): string {
  return `${scope ?? 'default'}\n${path}`
}

function peekMarkdownImage(key: string): string | undefined {
  const hit = resolvedMarkdownImages.get(key)
  if (hit === undefined) return undefined
  resolvedMarkdownImages.delete(key)
  resolvedMarkdownImages.set(key, hit)
  return hit
}

function rememberMarkdownImage(key: string, url: string): void {
  resolvedMarkdownImages.delete(key)
  resolvedMarkdownImages.set(key, url)
  while (resolvedMarkdownImages.size > MAX_MARKDOWN_IMAGE_CACHE) {
    const oldestKey = resolvedMarkdownImages.keys().next().value
    if (oldestKey === undefined) break
    resolvedMarkdownImages.delete(oldestKey)
  }
}

/** 测试用：清空 Markdown 图片预览缓存。 */
export function resetMarkdownImageCache(): void {
  resolvedMarkdownImages.clear()
}

interface MarkdownImageRuntimeContextValue {
  loadImage: ((path: string, mimeType: string) => Promise<string>) | undefined
  imageCacheScope: string | undefined
}

const MarkdownImageRuntimeContext = createContext<MarkdownImageRuntimeContextValue>({
  loadImage: undefined,
  imageCacheScope: undefined,
})

/** 加载远程设备上的 Markdown 内嵌本地图片；点击优先在编辑器打开，无 onOpenFile 时回退触发 onPreviewImage。 */
function RemoteMarkdownImage({
  path,
  alt,
  onOpenFileRef,
  onPreviewImageRef,
  preferPreviewImage,
}: {
  path: string
  alt: string
  onOpenFileRef: MutableRefObject<((path: string, line?: number) => void) | undefined>
  onPreviewImageRef: MutableRefObject<((url: string, path: string) => void) | undefined>
  preferPreviewImage: boolean
}): ReactNode {
  const { loadImage, imageCacheScope } = useContext(MarkdownImageRuntimeContext)
  const cacheKey = markdownImageCacheKey(imageCacheScope, path)
  const [state, setState] = useState<{
    key: string
    url: string | null
    failed: boolean
  }>(() => {
    const cached = peekMarkdownImage(cacheKey)
    return { key: cacheKey, url: cached ?? null, failed: false }
  })
  const lastAttemptedRef = useRef<{ key: string; loader: typeof loadImage } | null>(null)

  useEffect(() => {
    const cached = peekMarkdownImage(cacheKey)
    if (cached !== undefined) {
      lastAttemptedRef.current = { key: cacheKey, loader: loadImage }
      setState(prev =>
        prev.key === cacheKey && prev.url === cached && !prev.failed
          ? prev
          : { key: cacheKey, url: cached, failed: false },
      )
      return
    }
    if (loadImage === undefined) return
    if (
      lastAttemptedRef.current?.key === cacheKey &&
      lastAttemptedRef.current.loader === loadImage
    ) {
      return
    }
    lastAttemptedRef.current = { key: cacheKey, loader: loadImage }
    let alive = true
    setState(prev =>
      prev.key === cacheKey && prev.url === null && !prev.failed
        ? prev
        : { key: cacheKey, url: null, failed: false },
    )
    const mime = imageMimeForPath(path) ?? 'image/png'
    loadImage(path, mime).then(
      loaded => {
        rememberMarkdownImage(cacheKey, loaded)
        if (alive) setState({ key: cacheKey, url: loaded, failed: false })
      },
      () => {
        if (alive) setState({ key: cacheKey, url: null, failed: true })
      },
    )
    return () => {
      alive = false
    }
  }, [cacheKey, path, loadImage])

  const effectiveUrl = state.key === cacheKey ? state.url : (peekMarkdownImage(cacheKey) ?? null)
  const effectiveFailed = state.key === cacheKey ? state.failed : false

  if (effectiveFailed) {
    return (
      <span className="md-img-state err" title={path}>
        {EDITOR_UI.imageFailed}：{alt || path.split('/').pop() || path}
      </span>
    )
  }
  if (effectiveUrl === null) {
    return (
      <span className="md-img-state" title={path}>
        {EDITOR_UI.imageLoading}
      </span>
    )
  }
  const canClick =
    onOpenFileRef.current !== undefined || onPreviewImageRef.current !== undefined
  return (
    <img
      src={effectiveUrl}
      alt={alt}
      title={path}
      className={canClick ? 'md-img clickable' : 'md-img'}
      onClick={
        canClick
          ? event => {
              // 若图片包裹在已拦截的本地文件链接内，交由外层链接统一打开，避免双触发。
              if (event.currentTarget.closest('a.md-file-link') !== null) return
              event.preventDefault()
              event.stopPropagation()
              if (preferPreviewImage && onPreviewImageRef.current !== undefined) {
                onPreviewImageRef.current(effectiveUrl, path)
              } else if (onOpenFileRef.current !== undefined) {
                onOpenFileRef.current(path)
              } else {
                onPreviewImageRef.current?.(effectiveUrl, path)
              }
            }
          : undefined
      }
    />
  )
}

const BLOCK_MATH_RE = /\$\$[\s\S]+?\$\$/
const INLINE_MATH_RE = /(?:^|[^\\$])\$(?!\s)(?:[^$\n\\]|\\.)+?(?<!\s)\$(?![\d$])/

/** 检查是否存在真实的 LaTeX 数学语法；跳过围栏代码块、行内代码与 `$PATH`/`$10` 类文本。 */
export function hasMathSyntax(text: string): boolean {
  if (!text.includes('$')) return false
  const stripped = text
    .replace(/```[\s\S]*?```/g, '')
    .replace(/~~~[\s\S]*?~~~/g, '')
    .replace(/`[^`\n]+`/g, '')
  if (!stripped.includes('$')) return false
  return BLOCK_MATH_RE.test(stripped) || INLINE_MATH_RE.test(stripped)
}

/**
 * 对话与编辑器 Markdown 渲染：启用 GFM 表格/任务列表与行内/块级数学，**不渲染原始 HTML**。
 * - `file://` 本地文件链接（以及提供了 `baseDir` 时的相对文件链接）交给 `onOpenFile` 在右侧编辑器打开；
 * - 本地图片路径经 `loadImage` 从设备实时拉取渲染。
 */
export const MarkdownView = memo(function MarkdownView({
  text,
  baseDir,
  onOpenFile,
  onPreviewImage,
  preferPreviewImage = false,
  loadImage,
  imageCacheScope,
  disableCarousel = false,
}: {
  text: string
  baseDir?: string
  onOpenFile?: (path: string, line?: number) => void
  onPreviewImage?: (url: string, path: string) => void
  preferPreviewImage?: boolean
  loadImage?: (path: string, mimeType: string) => Promise<string>
  /** 图片缓存隔离作用域（通常传 deviceId），防止多设备同路径图片串图。 */
  imageCacheScope?: string
  disableCarousel?: boolean
}): ReactNode {
  const [math, setMath] = useState<MathModules | null>(null)
  const needsMath = hasMathSyntax(text)
  const prepared = useMemo(() => prepareMarkdownBold(text), [text])
  const onOpenFileRef = useRef(onOpenFile)
  onOpenFileRef.current = onOpenFile
  const onPreviewImageRef = useRef(onPreviewImage)
  onPreviewImageRef.current = onPreviewImage
  const loadImageRef = useRef(loadImage)
  loadImageRef.current = loadImage
  const hasOpenFile = onOpenFile !== undefined
  const hasPreviewImage = onPreviewImage !== undefined
  const hasLoadImage = loadImage !== undefined
  const imageRuntimeValue = useMemo<MarkdownImageRuntimeContextValue>(
    () => ({ loadImage, imageCacheScope }),
    [loadImage, imageCacheScope],
  )
  const sourceValue = useMemo(
    () => ({ text: prepared.text, sentinel: prepared.sentinel }),
    [prepared.text, prepared.sentinel],
  )

  const stableOpenFile = useCallback((path: string, line?: number) => {
    if (line === undefined) onOpenFileRef.current?.(path)
    else onOpenFileRef.current?.(path, line)
  }, [])
  const stablePreviewImage = useCallback((url: string, path: string) => {
    onPreviewImageRef.current?.(url, path)
  }, [])
  const stableLoadImage = useCallback((path: string, mimeType: string) => {
    const loader = loadImageRef.current
    if (loader === undefined) return Promise.reject(new Error('loadImage unavailable'))
    return loader(path, mimeType)
  }, [])

  useEffect(() => {
    if (!needsMath || math !== null) return
    let alive = true
    loadMathModules().then(
      loaded => {
        if (alive) setMath(loaded)
      },
      () => undefined,
    )
    return () => {
      alive = false
    }
  }, [needsMath, math])

  const remarkPlugins = useMemo(() => {
    const plugins: NonNullable<Parameters<typeof ReactMarkdown>[0]['remarkPlugins']> = [remarkGfm]
    if (math !== null) plugins.push(math.remarkMath)
    if (prepared.sentinel !== null) {
      plugins.push(remarkStripBoldBoundarySentinels(prepared.sentinel))
    }
    return plugins
  }, [math, prepared.sentinel])
  const rehypePlugins = useMemo(() => (math === null ? [] : [math.rehypeKatex]), [math])

  const components = useMemo(
    () => ({
      a: ({ children, href }: { children?: ReactNode; href?: string }) => {
        const local = parseFileLinkHref(href, baseDir)
        if (local !== null) {
          if (hasOpenFile) {
            return (
              <a
                href={href}
                className="md-file-link"
                title={local.line === undefined ? local.path : `${local.path}:${local.line}`}
                onClick={event => {
                  event.preventDefault()
                  onOpenFileRef.current?.(local.path, local.line)
                }}
              >
                {children}
              </a>
            )
          }
          // 无文件打开回调时阻止把本地路径当成同源路由跳转（避免 SPA fallback 误跳页面）。
          return (
            <span
              className="md-file-link"
              title={local.line === undefined ? local.path : `${local.path}:${local.line}`}
            >
              {children}
            </span>
          )
        }
        if (href !== undefined && href.trim().startsWith('#')) {
          return <a href={href}>{children}</a>
        }
        return (
          <a href={href} target="_blank" rel="noreferrer noopener">
            {children}
          </a>
        )
      },
      img: ({ src, alt }: { src?: string; alt?: string }) => {
        const localPath = resolveLocalImagePath(src, baseDir)
        if (localPath !== null && hasLoadImage) {
          return (
            <RemoteMarkdownImage
              path={localPath}
              alt={alt ?? ''}
              onOpenFileRef={onOpenFileRef}
              onPreviewImageRef={onPreviewImageRef}
              preferPreviewImage={preferPreviewImage}
            />
          )
        }
        if (hasPreviewImage && src !== undefined && src.length > 0) {
          return (
            <img
              src={src}
              alt={alt ?? ''}
              className="md-img clickable"
              onClick={event => {
                if (event.currentTarget.closest('a.md-file-link') !== null) return
                event.preventDefault()
                event.stopPropagation()
                onPreviewImageRef.current?.(src, alt || src)
              }}
            />
          )
        }
        return <img src={src} alt={alt ?? ''} className="md-img" />
      },
      table: ({ children }: { children?: ReactNode }) => (
        <div className="md-table">
          <table>{children}</table>
        </div>
      ),
      blockquote: ({
        node,
        children,
      }: {
        node?: { position?: MarkdownSourcePosition }
        children?: ReactNode
      }) => <BlockquoteBlock position={node?.position}>{children}</BlockquoteBlock>,
      pre: ({
        node,
        children,
      }: {
        node?: {
          children?: Array<{ data?: { meta?: unknown } }>
        }
        children?: ReactNode
      }) => {
        const first = Children.toArray(children)[0]
        if (!isValidElement<{ className?: string; children?: ReactNode }>(first)) {
          return <pre>{children}</pre>
        }
        const rawMeta = node?.children?.[0]?.data?.meta
        const meta = typeof rawMeta === 'string' ? rawMeta : undefined
        const code = textOf(first.props.children)
        const forward = parseForwardFence(first.props.className, meta)
        if (forward !== null) {
          return (
            <ForwardBlock
              targetBotId={forward.targetBotId}
              label={forward.label}
              code={code}
            />
          )
        }
        const match = /language-([\w-]+)/.exec(first.props.className ?? '')
        const language = match?.[1]
        const normalized = language?.trim().toLowerCase()
        if (normalized === 'mermaid' || normalized === 'mmd') {
          return <MermaidBlock code={code} />
        }
        if (normalized === 'carousel' && !disableCarousel) {
          return (
            <CarouselBlock
              code={code}
              renderSlide={slide => (
                <MarkdownView
                  text={slide}
                  {...(baseDir === undefined ? {} : { baseDir })}
                  {...(hasOpenFile ? { onOpenFile: stableOpenFile } : {})}
                  {...(hasPreviewImage ? { onPreviewImage: stablePreviewImage } : {})}
                  {...(hasLoadImage ? { loadImage: stableLoadImage } : {})}
                  {...(imageCacheScope === undefined ? {} : { imageCacheScope })}
                  disableCarousel
                />
              )}
            />
          )
        }
        return <CodeBlock code={code} language={language} />
      },
    }),
    [
      baseDir,
      hasOpenFile,
      hasPreviewImage,
      hasLoadImage,
      disableCarousel,
      imageCacheScope,
      stableOpenFile,
      stablePreviewImage,
      stableLoadImage,
    ],
  )

  return (
    <MarkdownSourceContext.Provider value={sourceValue}>
      <MarkdownImageRuntimeContext.Provider value={imageRuntimeValue}>
        <div className="md">
          <ReactMarkdown
            remarkPlugins={remarkPlugins}
            rehypePlugins={rehypePlugins}
            urlTransform={markdownUrlTransform}
            skipHtml
            components={components}
          >
            {prepared.text}
          </ReactMarkdown>
        </div>
      </MarkdownImageRuntimeContext.Provider>
    </MarkdownSourceContext.Provider>
  )
})

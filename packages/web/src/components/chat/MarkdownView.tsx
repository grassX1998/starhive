import ReactMarkdown, { defaultUrlTransform } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import {
  Children,
  isValidElement,
  memo,
  useCallback,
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
import { CarouselBlock } from './CarouselBlock'
import { CodeBlock } from './CodeBlock'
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

/** 同步缓存已解析的本地图片 object URL，避免重渲染时退回「加载中」导致页面闪烁跳动。 */
const resolvedMarkdownImages = new Map<string, string>()

/** 加载远程设备上的 Markdown 内嵌本地图片；点击可在编辑器以原图打开。 */
function RemoteMarkdownImage({
  path,
  alt,
  loadImageRef,
  onOpenFileRef,
}: {
  path: string
  alt: string
  loadImageRef: MutableRefObject<((path: string, mimeType: string) => Promise<string>) | undefined>
  onOpenFileRef: MutableRefObject<((path: string, line?: number) => void) | undefined>
}): ReactNode {
  const [url, setUrl] = useState<string | null>(() => resolvedMarkdownImages.get(path) ?? null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    const cached = resolvedMarkdownImages.get(path)
    if (cached !== undefined) {
      setUrl(cached)
      setFailed(false)
      return
    }
    const loader = loadImageRef.current
    if (loader === undefined) return
    let alive = true
    setUrl(null)
    setFailed(false)
    const mime = imageMimeForPath(path) ?? 'image/png'
    loader(path, mime).then(
      loaded => {
        resolvedMarkdownImages.set(path, loaded)
        if (alive) setUrl(loaded)
      },
      () => {
        if (alive) setFailed(true)
      },
    )
    return () => {
      alive = false
    }
  }, [path, loadImageRef])

  if (failed) {
    return (
      <span className="md-img-state err" title={path}>
        {EDITOR_UI.imageFailed}：{alt || path.split('/').pop() || path}
      </span>
    )
  }
  if (url === null) {
    return (
      <span className="md-img-state" title={path}>
        {EDITOR_UI.imageLoading}
      </span>
    )
  }
  const hasOpen = onOpenFileRef.current !== undefined
  return (
    <img
      src={url}
      alt={alt}
      title={path}
      className={hasOpen ? 'md-img clickable' : 'md-img'}
      onClick={
        hasOpen
          ? event => {
              // 若图片包裹在已拦截的本地文件链接内，交由外层链接统一打开，避免双触发。
              if (event.currentTarget.closest('a.md-file-link') !== null) return
              event.preventDefault()
              event.stopPropagation()
              onOpenFileRef.current?.(path)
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
  loadImage,
  disableCarousel = false,
}: {
  text: string
  baseDir?: string
  onOpenFile?: (path: string, line?: number) => void
  loadImage?: (path: string, mimeType: string) => Promise<string>
  disableCarousel?: boolean
}): ReactNode {
  const [math, setMath] = useState<MathModules | null>(null)
  const needsMath = hasMathSyntax(text)
  const onOpenFileRef = useRef(onOpenFile)
  onOpenFileRef.current = onOpenFile
  const loadImageRef = useRef(loadImage)
  loadImageRef.current = loadImage
  const hasOpenFile = onOpenFile !== undefined
  const hasLoadImage = loadImage !== undefined

  const stableOpenFile = useCallback((path: string, line?: number) => {
    if (line === undefined) onOpenFileRef.current?.(path)
    else onOpenFileRef.current?.(path, line)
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

  const remarkPlugins = useMemo(
    () => (math === null ? [remarkGfm] : [remarkGfm, math.remarkMath]),
    [math],
  )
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
              loadImageRef={loadImageRef}
              onOpenFileRef={onOpenFileRef}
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
      pre: ({ children }: { children?: ReactNode }) => {
        const first = Children.toArray(children)[0]
        if (!isValidElement<{ className?: string; children?: ReactNode }>(first)) {
          return <pre>{children}</pre>
        }
        const match = /language-([\w-]+)/.exec(first.props.className ?? '')
        const language = match?.[1]
        const normalized = language?.trim().toLowerCase()
        const code = textOf(first.props.children)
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
                  {...(hasLoadImage ? { loadImage: stableLoadImage } : {})}
                  disableCarousel
                />
              )}
            />
          )
        }
        return <CodeBlock code={code} language={language} />
      },
    }),
    [baseDir, hasOpenFile, hasLoadImage, disableCarousel, stableOpenFile, stableLoadImage],
  )

  return (
    <div className="md">
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        rehypePlugins={rehypePlugins}
        urlTransform={markdownUrlTransform}
        skipHtml
        components={components}
      >
        {text}
      </ReactMarkdown>
    </div>
  )
})

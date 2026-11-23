import ReactMarkdown, { defaultUrlTransform } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { Children, isValidElement, memo, useEffect, useMemo, useState, type ReactNode } from 'react'

import { EDITOR_UI } from '../../copy'
import {
  imageMimeForPath,
  parseFileLinkHref,
  resolveLocalImagePath,
} from '../editor/filePreviewUtils'
import { CodeBlock } from './CodeBlock'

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

/** 代码围栏交给 CodeBlock：语言标签、复制按钮与高亮都在组件内完成。 */
function MarkdownPre({ children }: { children?: ReactNode }): ReactNode {
  const first = Children.toArray(children)[0]
  if (!isValidElement<{ className?: string; children?: ReactNode }>(first)) {
    return <pre>{children}</pre>
  }
  const match = /language-([\w-]+)/.exec(first.props.className ?? '')
  return <CodeBlock code={textOf(first.props.children)} language={match?.[1]} />
}

/** 加载远程设备上的 Markdown 内嵌本地图片；点击可在编辑器以原图打开。 */
function RemoteMarkdownImage({
  path,
  alt,
  loadImage,
  onOpenFile,
}: {
  path: string
  alt: string
  loadImage: (path: string, mimeType: string) => Promise<string>
  onOpenFile?: (path: string, line?: number) => void
}): ReactNode {
  const [url, setUrl] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let alive = true
    setUrl(null)
    setFailed(false)
    const mime = imageMimeForPath(path) ?? 'image/png'
    loadImage(path, mime).then(
      loaded => {
        if (alive) setUrl(loaded)
      },
      () => {
        if (alive) setFailed(true)
      },
    )
    return () => {
      alive = false
    }
  }, [path, loadImage])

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
  return (
    <img
      src={url}
      alt={alt}
      title={path}
      className={onOpenFile === undefined ? 'md-img' : 'md-img clickable'}
      onClick={onOpenFile === undefined ? undefined : () => onOpenFile(path)}
    />
  )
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
}: {
  text: string
  baseDir?: string
  onOpenFile?: (path: string, line?: number) => void
  loadImage?: (path: string, mimeType: string) => Promise<string>
}): ReactNode {
  const [math, setMath] = useState<MathModules | null>(null)
  const needsMath = text.includes('$')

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

  return (
    <div className="md">
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        rehypePlugins={rehypePlugins}
        urlTransform={markdownUrlTransform}
        skipHtml
        components={{
          a: ({ children, href }) => {
            const local = parseFileLinkHref(href, baseDir)
            if (local !== null && onOpenFile !== undefined) {
              return (
                <a
                  href={href}
                  className="md-file-link"
                  title={local.line === undefined ? local.path : `${local.path}:${local.line}`}
                  onClick={event => {
                    event.preventDefault()
                    onOpenFile(local.path, local.line)
                  }}
                >
                  {children}
                </a>
              )
            }
            return (
              <a href={href} target="_blank" rel="noreferrer noopener">
                {children}
              </a>
            )
          },
          img: ({ src, alt }) => {
            const localPath = resolveLocalImagePath(src, baseDir)
            if (localPath !== null && loadImage !== undefined) {
              return (
                <RemoteMarkdownImage
                  path={localPath}
                  alt={alt ?? ''}
                  loadImage={loadImage}
                  {...(onOpenFile === undefined ? {} : { onOpenFile })}
                />
              )
            }
            return <img src={src} alt={alt ?? ''} className="md-img" />
          },
          table: ({ children }) => (
            <div className="md-table">
              <table>{children}</table>
            </div>
          ),
          pre: MarkdownPre,
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  )
})

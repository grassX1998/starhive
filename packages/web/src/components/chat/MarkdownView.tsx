import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { Children, isValidElement, memo, useEffect, useMemo, useState, type ReactNode } from 'react'

import { CodeBlock } from './CodeBlock'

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

/**
 * 对话 Markdown 渲染：启用 GFM 表格/任务列表与行内/块级数学，**不渲染原始 HTML**。
 * 代码块由 CodeBlock 统一出语言标签与复制按钮；KaTeX 样式按需加载。
 */
export const MarkdownView = memo(function MarkdownView({ text }: { text: string }): ReactNode {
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
        skipHtml
        components={{
          a: ({ children, href }) => (
            <a href={href} target="_blank" rel="noreferrer noopener">
              {children}
            </a>
          ),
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

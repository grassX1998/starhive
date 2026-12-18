import {
  createContext,
  isValidElement,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'

import { CHAT_UI } from '../../copy'
import { Icon } from '../../icons'
import { copyTextToClipboard } from '../../lib/clipboard'
import { stripBoldBoundarySentinels } from './markdownBold'

export interface MarkdownSourcePosition {
  start?: { line?: number; column?: number; offset?: number }
  end?: { line?: number; column?: number; offset?: number }
}

export interface MarkdownSourceContextValue {
  text: string
  sentinel: string | null
}

export const MarkdownSourceContext = createContext<MarkdownSourceContextValue>({
  text: '',
  sentinel: null,
})

export const MarkdownQuoteDepthContext = createContext<number>(0)

/** 极短单行引用块阈值（去空白字符数 < 12 时降噪，避免短标注常驻按钮）。 */
export const SHORT_SINGLE_LINE_QUOTE_LIMIT = 12

type CopyState = 'idle' | 'copied' | 'failed'

function fallbackTextOf(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(fallbackTextOf).join('')
  if (isValidElement<{ children?: ReactNode }>(node)) return fallbackTextOf(node.props.children)
  return ''
}

/** 剥离每一行最外层的 Markdown blockquote `>` 前缀（保留嵌套 `>`、列表、代码块缩进与空行）。 */
export function stripOuterQuotePrefix(raw: string): string {
  const normalized = raw.replace(/\r\n?/g, '\n')
  const stripped = normalized
    .split('\n')
    .map(line => line.replace(/^[ \t]{0,3}> ?/, ''))
    .join('\n')
  const trimmedBlankLines = stripped.replace(/^(?:[ \t]*\n)+|(?:\n[ \t]*)+$/g, '')
  return trimmedBlankLines.includes('\n') ? trimmedBlankLines.trimEnd() : trimmedBlankLines.trim()
}

/**
 * 基于 HAST `node.position` 从原始 Markdown 切片并剥离外层 `>` 前缀，
 * 避免读取渲染后 DOM 导致的按钮文案污染，并完整保留列表、代码块、行内代码与链接。
 * 当 `position` 不可用时回退至节点纯文本。
 */
export function extractBlockquoteCopyText(
  source: string,
  position: MarkdownSourcePosition | undefined,
  sentinel: string | null,
  fallbackText = '',
): string {
  let raw: string | null = null
  const startOffset = position?.start?.offset
  const endOffset = position?.end?.offset
  if (
    typeof startOffset === 'number' &&
    typeof endOffset === 'number' &&
    startOffset >= 0 &&
    endOffset >= startOffset &&
    endOffset <= source.length
  ) {
    raw = source.slice(startOffset, endOffset)
  } else {
    const startLine = position?.start?.line
    const endLine = position?.end?.line
    if (
      typeof startLine === 'number' &&
      typeof endLine === 'number' &&
      startLine >= 1 &&
      endLine >= startLine
    ) {
      const lines = source.replace(/\r\n?/g, '\n').split('\n')
      if (startLine <= lines.length) {
        raw = lines.slice(startLine - 1, endLine).join('\n')
      }
    }
  }

  if (raw === null) {
    const fallback = sentinel !== null ? stripBoldBoundarySentinels(fallbackText, sentinel) : fallbackText
    return fallback.replace(/\r\n?/g, '\n').trim()
  }

  const cleaned = sentinel !== null ? stripBoldBoundarySentinels(raw, sentinel) : raw
  return stripOuterQuotePrefix(cleaned)
}

/** 判断引用块是否为「极短单行引用」（单行且去空白后 < 12 字符），用于降噪隐藏常驻按钮。 */
export function isShortSingleLineQuote(text: string): boolean {
  const trimmed = text.trim()
  if (trimmed === '' || trimmed.includes('\n')) return false
  return trimmed.replace(/\s+/g, '').length < SHORT_SINGLE_LINE_QUOTE_LIMIT
}

/**
 * Markdown `blockquote` 渲染器：
 * - 仅最外层渲染一键复制按钮，嵌套引用不重复渲染；
 * - 复制内容直接从原始 Markdown 切片去 `>`，零按钮文案污染；
 * - 极短单行引用默认降噪隐藏，仅桌面 hover / focus 时弱显。
 */
export function BlockquoteBlock({
  position,
  children,
}: {
  position?: MarkdownSourcePosition | undefined
  children?: ReactNode
}): ReactNode {
  const depth = useContext(MarkdownQuoteDepthContext)
  const { text, sentinel } = useContext(MarkdownSourceContext)
  const [copyState, setCopyState] = useState<CopyState>('idle')
  const timerRef = useRef<number | undefined>(undefined)

  useEffect(
    () => () => {
      if (timerRef.current !== undefined) window.clearTimeout(timerRef.current)
    },
    [],
  )

  const copyText = useMemo(() => {
    if (depth > 0) return ''
    const hasPos =
      position?.start?.offset !== undefined || position?.start?.line !== undefined
    return extractBlockquoteCopyText(
      text,
      position,
      sentinel,
      hasPos ? '' : fallbackTextOf(children),
    )
  }, [depth, text, position, sentinel, children])

  if (depth > 0) {
    return (
      <MarkdownQuoteDepthContext.Provider value={depth + 1}>
        <blockquote>{children}</blockquote>
      </MarkdownQuoteDepthContext.Provider>
    )
  }

  const canCopy = copyText.trim() !== ''
  const isShort = canCopy && isShortSingleLineQuote(copyText)

  async function onCopy(): Promise<void> {
    const ok = await copyTextToClipboard(copyText)
    setCopyState(ok ? 'copied' : 'failed')
    if (timerRef.current !== undefined) window.clearTimeout(timerRef.current)
    timerRef.current = window.setTimeout(() => setCopyState('idle'), 1500)
  }

  const copyLabel =
    copyState === 'copied'
      ? CHAT_UI.codeCopied
      : copyState === 'failed'
        ? CHAT_UI.codeCopyFailed
        : CHAT_UI.codeCopy

  return (
    <MarkdownQuoteDepthContext.Provider value={1}>
      <div
        className={`md-quote${isShort ? ' md-quote-short' : ''}${copyState !== 'idle' ? ' md-quote-active' : ''}`}
        data-testid="md-blockquote"
        data-short-quote={isShort ? 'true' : 'false'}
      >
        <blockquote>{children}</blockquote>
        {canCopy ? (
          <button
            type="button"
            className={`btn sm md-quote-copy${copyState === 'copied' ? ' ok' : ''}`}
            aria-label="复制引用内容"
            title={copyLabel}
            data-testid="md-blockquote-copy"
            onClick={() => void onCopy()}
          >
            <Icon name="copy" />
            <span>{copyLabel}</span>
          </button>
        ) : null}
      </div>
    </MarkdownQuoteDepthContext.Provider>
  )
}

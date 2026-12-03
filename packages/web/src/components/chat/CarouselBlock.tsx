import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react'

import { CHAT_UI } from '../../copy'
import { Icon } from '../../icons'

type CopyState = 'idle' | 'copied' | 'failed'
type ViewMode = 'slides' | 'source'

const SLIDE_SEPARATOR_RE = /^\s*<!--\s*slide\s*-->\s*$/i
const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/

async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText !== undefined) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // 忽略剪贴板权限异常，由调用方展示失败态。
  }
  return false
}

/**
 * 按 `<!-- slide -->` 将 carousel 围栏内容拆分为多个 Markdown 幻灯片。
 * 忽略嵌套代码块（``` / ~~~）内部的 `<!-- slide -->`，避免示例源码被误切分。
 */
export function parseCarouselSlides(raw: string): string[] {
  const lines = raw.replace(/\r\n?/g, '\n').split('\n')
  const slides: string[] = []
  let buffer: string[] = []
  let fence: { char: '`' | '~'; length: number } | null = null

  const flush = (): void => {
    const content = buffer.join('\n').trim()
    if (content !== '') slides.push(content)
    buffer = []
  }

  for (const line of lines) {
    if (fence !== null) {
      buffer.push(line)
      const closeMatch = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)
      if (
        closeMatch?.[1] !== undefined &&
        closeMatch[1][0] === fence.char &&
        closeMatch[1].length >= fence.length
      ) {
        fence = null
      }
      continue
    }

    if (SLIDE_SEPARATOR_RE.test(line)) {
      flush()
      continue
    }

    const openMatch = FENCE_OPEN_RE.exec(line)
    if (openMatch?.[1] !== undefined) {
      const marker = openMatch[1]
      const info = openMatch[2] ?? ''
      const char = marker[0] as '`' | '~'
      // CommonMark：反引号围栏的 info string 不能包含反引号。
      if (char === '~' || !info.includes('`')) {
        fence = { char, length: marker.length }
      }
    }

    buffer.push(line)
  }

  flush()
  return slides
}

/**
 * 若单页幻灯片仅包含一张独立 Markdown 图片（`![alt](url)` 或带可选标题），
 * 提取非空 `alt` 作为底部说明文字展示；混合图文或代码块幻灯片返回 null。
 */
export function extractStandaloneImageCaption(slide: string): string | null {
  const trimmed = slide.trim()
  if (!trimmed.startsWith('![')) return null

  let i = 2
  let bracketDepth = 1
  let alt = ''
  while (i < trimmed.length && bracketDepth > 0) {
    const ch = trimmed[i]!
    if (ch === '\\' && i + 1 < trimmed.length) {
      alt += trimmed[i + 1]!
      i += 2
      continue
    }
    if (ch === '[') {
      bracketDepth += 1
      alt += ch
      i += 1
      continue
    }
    if (ch === ']') {
      bracketDepth -= 1
      if (bracketDepth > 0) alt += ch
      i += 1
      continue
    }
    alt += ch
    i += 1
  }

  if (bracketDepth !== 0 || trimmed[i] !== '(') return null
  i += 1

  while (i < trimmed.length && (trimmed[i] === ' ' || trimmed[i] === '\t')) i += 1
  if (i >= trimmed.length) return null

  if (trimmed[i] === '<') {
    i += 1
    let closedAngle = false
    while (i < trimmed.length) {
      const ch = trimmed[i]!
      if (ch === '\n') return null
      if (ch === '\\' && i + 1 < trimmed.length) {
        i += 2
        continue
      }
      if (ch === '>') {
        closedAngle = true
        i += 1
        break
      }
      i += 1
    }
    if (!closedAngle) return null
  } else {
    let parenDepth = 0
    const destStart = i
    while (i < trimmed.length) {
      const ch = trimmed[i]!
      if (ch === '\\' && i + 1 < trimmed.length) {
        i += 2
        continue
      }
      if (ch === ' ' || ch === '\t' || ch === '\n') break
      if (ch === '(') {
        parenDepth += 1
        i += 1
        continue
      }
      if (ch === ')') {
        if (parenDepth === 0) break
        parenDepth -= 1
        i += 1
        continue
      }
      i += 1
    }
    if (i === destStart || parenDepth !== 0) return null
  }

  while (i < trimmed.length && /\s/.test(trimmed[i]!)) i += 1

  // 可选图片标题："..." / '...' / (...)
  if (i < trimmed.length && (trimmed[i] === '"' || trimmed[i] === "'" || trimmed[i] === '(')) {
    const open = trimmed[i]!
    const close = open === '(' ? ')' : open
    i += 1
    let closedTitle = false
    while (i < trimmed.length) {
      const ch = trimmed[i]!
      if (ch === '\\' && i + 1 < trimmed.length) {
        i += 2
        continue
      }
      if (ch === close) {
        closedTitle = true
        i += 1
        break
      }
      i += 1
    }
    if (!closedTitle) return null
    while (i < trimmed.length && /\s/.test(trimmed[i]!)) i += 1
  }

  if (trimmed[i] !== ')' || i !== trimmed.length - 1) return null
  const caption = alt.trim()
  return caption === '' ? null : caption
}

/**
 * Markdown `carousel` 围栏块渲染器：
 * - 按 `<!-- slide -->` 分页渲染图片、代码块、公式、Mermaid 与任意 Markdown 幻灯片；
 * - 支持上下页切换、页码圆点直达、键盘左右方向键、预览/源码切换与一键复制；
 * - 所有幻灯片保持挂载，切换无图片重加载闪烁，且导出 PDF 时可完整展开全部页面。
 */
export function CarouselBlock({
  code,
  renderSlide,
}: {
  code: string
  renderSlide: (markdown: string, index: number) => ReactNode
}): ReactNode {
  const body = code.endsWith('\n') ? code.slice(0, -1) : code
  const slides = useMemo(() => parseCarouselSlides(body), [body])
  const captions = useMemo(() => slides.map(extractStandaloneImageCaption), [slides])

  const [activeIndex, setActiveIndex] = useState(0)
  const [mode, setMode] = useState<ViewMode>('slides')
  const [copyState, setCopyState] = useState<CopyState>('idle')
  const copyTimer = useRef<number | undefined>(undefined)

  useEffect(
    () => () => {
      if (copyTimer.current !== undefined) window.clearTimeout(copyTimer.current)
    },
    [],
  )

  const total = slides.length
  const safeIndex = total > 0 ? Math.min(activeIndex, total - 1) : 0
  const showSlides = mode === 'slides' && total > 0

  function goPrev(): void {
    setActiveIndex(current => Math.max(0, Math.min(current, total - 1) - 1))
  }

  function goNext(): void {
    setActiveIndex(current => Math.min(total - 1, Math.min(current, total - 1) + 1))
  }

  function onKeyDown(event: ReactKeyboardEvent<HTMLDivElement>): void {
    if (!showSlides || total <= 1) return
    if (event.altKey || event.ctrlKey || event.metaKey) return
    if (event.target instanceof HTMLElement) {
      const tag = event.target.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || event.target.isContentEditable) {
        return
      }
    }
    if (event.key === 'ArrowLeft') {
      event.preventDefault()
      goPrev()
    } else if (event.key === 'ArrowRight') {
      event.preventDefault()
      goNext()
    }
  }

  async function onCopy(): Promise<void> {
    const ok = await copyText(body)
    setCopyState(ok ? 'copied' : 'failed')
    if (copyTimer.current !== undefined) window.clearTimeout(copyTimer.current)
    copyTimer.current = window.setTimeout(() => setCopyState('idle'), 1500)
  }

  const copyLabel =
    copyState === 'copied'
      ? CHAT_UI.codeCopied
      : copyState === 'failed'
        ? CHAT_UI.codeCopyFailed
        : CHAT_UI.codeCopy

  return (
    <div
      className="ccode ccarousel"
      role="region"
      aria-roledescription="carousel"
      aria-label={CHAT_UI.carouselRegion}
      data-carousel-mode={showSlides ? 'slides' : 'source'}
      tabIndex={showSlides && total > 1 ? 0 : undefined}
      onKeyDown={onKeyDown}
    >
      <div className="ccode-h ccarousel-h">
        <span className="ccode-lang">carousel</span>
        {total > 0 ? (
          <span className="ccarousel-count" aria-live="polite">
            {safeIndex + 1} / {total}
          </span>
        ) : null}
        <span className="ccode-grow" />
        <div className="ccarousel-actions">
          {total > 0 ? (
            <button
              type="button"
              className="btn sm ccode-copy"
              onClick={() => setMode(current => (current === 'slides' ? 'source' : 'slides'))}
            >
              <Icon name={mode === 'slides' ? 'code' : 'eye'} />
              {mode === 'slides' ? CHAT_UI.carouselSource : CHAT_UI.carouselPreview}
            </button>
          ) : null}
          <button
            type="button"
            className={`btn sm ccode-copy${copyState === 'copied' ? ' ok' : ''}`}
            onClick={() => void onCopy()}
          >
            <Icon name="copy" />
            {copyLabel}
          </button>
        </div>
      </div>

      {showSlides ? (
        <div className="ccarousel-body">
          <div className="ccarousel-slides">
            {slides.map((slide, index) => {
              const isActive = index === safeIndex
              const caption = captions[index] ?? null
              return (
                <div
                  key={index}
                  className={`ccarousel-slide${isActive ? ' active' : ''}${caption !== null ? ' image-only' : ''}`}
                  hidden={!isActive}
                  data-slide-index={index + 1}
                  data-slide-label={`${index + 1} / ${total}`}
                >
                  <div className="ccarousel-slide-content">{renderSlide(slide, index)}</div>
                  {caption !== null ? <div className="ccarousel-caption">{caption}</div> : null}
                </div>
              )
            })}
          </div>

          {total > 1 ? (
            <div className="ccarousel-foot">
              <button
                type="button"
                className="btn sm ccode-copy ccarousel-nav"
                aria-label={CHAT_UI.carouselPrev}
                disabled={safeIndex <= 0}
                onClick={goPrev}
              >
                <Icon name="collapse" />
                <span>{CHAT_UI.carouselPrev}</span>
              </button>
              <div className="ccarousel-dots" role="group" aria-label={CHAT_UI.carouselRegion}>
                {slides.map((_slide, index) => {
                  const isActive = index === safeIndex
                  const label = CHAT_UI.carouselGoto(index + 1, total)
                  return (
                    <button
                      key={index}
                      type="button"
                      className={`ccarousel-dot${isActive ? ' active' : ''}`}
                      aria-label={label}
                      aria-pressed={isActive}
                      title={captions[index] ?? label}
                      onClick={() => setActiveIndex(index)}
                    />
                  )
                })}
              </div>
              <button
                type="button"
                className="btn sm ccode-copy ccarousel-nav"
                aria-label={CHAT_UI.carouselNext}
                disabled={safeIndex >= total - 1}
                onClick={goNext}
              >
                <span>{CHAT_UI.carouselNext}</span>
                <Icon name="chev" />
              </button>
            </div>
          ) : null}
        </div>
      ) : (
        <pre>
          <code>{body}</code>
        </pre>
      )}
    </div>
  )
}

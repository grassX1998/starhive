import type { ReactNode } from 'react'

function renderInline(text: string): ReactNode[] {
  const parts: ReactNode[] = []
  const pattern = /(\*\*[^*]+\*\*|`[^`]+`)/g
  let lastIndex = 0
  let match: RegExpExecArray | null
  let key = 0
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parts.push(text.slice(lastIndex, match.index))
    }
    const token = match[0]
    if (token.startsWith('**') && token.endsWith('**')) {
      parts.push(<strong key={key++}>{token.slice(2, -2)}</strong>)
    } else if (token.startsWith('`') && token.endsWith('`')) {
      parts.push(<code key={key++}>{token.slice(1, -1)}</code>)
    } else {
      parts.push(token)
    }
    lastIndex = match.index + token.length
  }
  if (lastIndex < text.length) {
    parts.push(text.slice(lastIndex))
  }
  return parts
}

/**
 * 轻量、无 HTML 注入的 Changelog Markdown 渲染器（支持标题、列表、段落、粗体与行内代码）。
 */
export function ReleaseChangelogBody({ body }: { body: string }): ReactNode {
  const trimmed = body.trim()
  if (trimmed === '') {
    return <p className="muted small">此版本未提供更新说明。</p>
  }

  const lines = trimmed.split(/\r?\n/)
  const blocks: ReactNode[] = []
  let listItems: string[] = []
  let key = 0

  const flushList = (): void => {
    if (listItems.length === 0) return
    blocks.push(
      <ul key={key++}>
        {listItems.map((item, idx) => (
          <li key={idx}>{renderInline(item)}</li>
        ))}
      </ul>,
    )
    listItems = []
  }

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (line === '') {
      flushList()
      continue
    }
    const heading = /^#{1,6}\s+(.+)$/.exec(line)
    if (heading !== null) {
      flushList()
      blocks.push(<h4 key={key++}>{renderInline(heading[1] ?? '')}</h4>)
      continue
    }
    const bullet = /^[-*+]\s+(.+)$/.exec(line)
    if (bullet !== null) {
      listItems.push(bullet[1] ?? '')
      continue
    }
    flushList()
    blocks.push(<p key={key++}>{renderInline(line)}</p>)
  }
  flushList()

  return <div className="rel-changelog-body">{blocks}</div>
}

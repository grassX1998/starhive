/**
 * M4 rule-based memory extraction (docs/21 §4.6; docs/16 §1.5).
 *
 * Marker grammar (one candidate per marker/line):
 * - `[[memory:<kind>[:<scope>[:<scopeId>]][#key=<key>]]] <content>`
 * - `记忆：<content>` / `偏好：…` / `规则：…` / `约束：…` (kind shorthand,
 *   defaults to `scope=user`).
 *
 * This is deliberately deterministic. The real LLM extraction is a
 * `flow(kind=memory_maint)` `llm_task` (wired in `index.ts` and exposed via
 * `publishMaintenance`); the rule extractor is the M4 baseline and the parser
 * used to validate its output.
 *
 * Sensitive values are erased before hashing/storing (docs/16 §1.9: memory must
 * not read credentials; anything credential-shaped is redacted).
 *
 * @module @starhive/control/memory/extraction
 */
import { createHash } from 'node:crypto'
import {
  MEMORY_KINDS,
  MEMORY_SCOPES,
  type MemoryKind,
  type MemoryScope,
  type MemorySourceRef,
} from '@starhive/contracts'
import type { MemoryTranscriptEvent, RawMemoryCandidate } from './types.js'

const KIND_LABEL: Readonly<Record<string, MemoryKind>> = {
  记忆: 'fact',
  偏好: 'preference',
  规则: 'rule',
  约束: 'behavior_constraint',
}

const INLINE_MARKER =
  /\[\[memory:(fact|preference|rule|behavior_constraint)(?::([a-z_]+))?(?::([A-Za-z0-9._-]+))?(?:#key=([A-Za-z0-9._-]+))?\]\]\s*([^\r\n]+)/g

const PREFIX_LINE = /^\s*(记忆|偏好|规则|约束)[:：]\s*(.+)$/

const REDACTION_RULES: ReadonlyArray<readonly [RegExp, string | ((...args: string[]) => string)]> = [
  [/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, '[REDACTED]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED]'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, '[REDACTED]'],
  [/\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi, 'Bearer [REDACTED]'],
  [
    /\b(password|passwd|token|secret|api[_-]?key)\s*[:=]\s*["']?[^\s"']{6,}/gi,
    (...args: string[]) => `${args[1] ?? 'secret'}=[REDACTED]`,
  ],
]

/** Erase credential-shaped substrings; never log the original. */
export function redactSecrets(text: string): string {
  let redacted = text
  for (const [pattern, replacement] of REDACTION_RULES) {
    redacted = redacted.replace(pattern, replacement as never)
  }
  return redacted
}

/** NFC, trim and collapse internal whitespace (hash-stable). */
export function normalizeContent(content: string): string {
  return content.normalize('NFC').trim().replace(/\s+/g, ' ')
}

export function hashContent(content: string): string {
  return createHash('sha256').update(normalizeContent(content), 'utf8').digest('hex')
}

/** Explicit `#key=` wins; otherwise scope+kind+normalized content is the key. */
export function conflictKeyFor(input: {
  scope: MemoryScope
  scopeId?: string
  kind: MemoryKind
  content: string
  explicit?: string
}): string {
  if (input.explicit !== undefined) return `key:${input.explicit}`
  const seed = [input.scope, input.scopeId ?? '', input.kind, normalizeContent(input.content)].join('|')
  return `auto:${createHash('sha256').update(seed, 'utf8').digest('hex')}`
}

function isMemoryScope(value: string): value is MemoryScope {
  return (MEMORY_SCOPES as readonly string[]).includes(value)
}

function isMemoryKind(value: string): value is MemoryKind {
  return (MEMORY_KINDS as readonly string[]).includes(value)
}

/**
 * Collect human-readable text from one DSH event. Mirrors the shapes observed
 * in `dsh-session` (`data.text`, `data.content`, `{type:'text',text}` blocks).
 */
export function eventTexts(event: MemoryTranscriptEvent): string[] {
  const found = new Set<string>()
  const seen = new Set<unknown>()
  const visit = (value: unknown): void => {
    if (typeof value === 'string') {
      if (value.trim().length > 0) found.add(value)
      return
    }
    if (value === null || typeof value !== 'object' || seen.has(value)) return
    seen.add(value)
    if (Array.isArray(value)) {
      for (const item of value) visit(item)
      return
    }
    const record = value as Record<string, unknown>
    for (const key of ['text', 'content', 'message', 'data', 'parts', 'blocks'] as const) {
      visit(record[key])
    }
  }
  if (event.text !== undefined) visit(event.text)
  visit(event.data)
  return [...found]
}

interface MarkerCandidate {
  readonly kind: MemoryKind
  readonly scope?: MemoryScope
  readonly scopeId?: string
  readonly explicitKey?: string
  readonly content: string
}

function parseInlineMarkers(text: string): MarkerCandidate[] {
  const candidates: MarkerCandidate[] = []
  INLINE_MARKER.lastIndex = 0
  for (let match = INLINE_MARKER.exec(text); match !== null; match = INLINE_MARKER.exec(text)) {
    const kind = match[1]
    if (kind === undefined || !isMemoryKind(kind)) continue
    const scopeToken = match[2]
    const scopeId = match[3]
    const content = match[5]
    if (content === undefined) continue
    if (scopeToken !== undefined && !isMemoryScope(scopeToken)) continue
    const scope = scopeToken === undefined ? undefined : scopeToken
    if ((scope === 'scenario' || scope === 'project' || scope === 'agent') && scopeId === undefined) {
      // A scoped candidate without an id is not safe to auto-file.
      continue
    }
    const explicitKey = match[4]
    candidates.push({
      kind,
      ...(scope === undefined ? {} : { scope }),
      ...(scopeId === undefined ? {} : { scopeId }),
      ...(explicitKey === undefined ? {} : { explicitKey }),
      content,
    })
  }
  return candidates
}

function parsePrefixLines(text: string): MarkerCandidate[] {
  const candidates: MarkerCandidate[] = []
  for (const line of text.split(/\r?\n/)) {
    if (line.includes('[[memory:')) continue
    const match = PREFIX_LINE.exec(line)
    if (match === null) continue
    const label = match[1]
    const content = match[2]
    if (label === undefined || content === undefined) continue
    const kind = KIND_LABEL[label]
    if (kind === undefined) continue
    candidates.push({ kind, content })
  }
  return candidates
}

/**
 * Extract raw candidates from a transcript slice. `defaults` lets a caller pin
 * scope for markers that omit one (e.g. a project archive).
 */
export function extractRuleCandidates(
  events: readonly MemoryTranscriptEvent[],
  conversationId: string,
  defaults: {
    readonly scope?: MemoryScope
    readonly scopeId?: string
    readonly kind?: MemoryKind
    readonly nativeSessionId?: string
  } = {},
): RawMemoryCandidate[] {
  const output: RawMemoryCandidate[] = []
  for (const event of events) {
    for (const text of eventTexts(event)) {
      const markers = [...parseInlineMarkers(text), ...parsePrefixLines(text)]
      for (const marker of markers) {
        const scope = marker.scope ?? defaults.scope ?? 'user'
        const scopeId = marker.scopeId ?? (scope === defaults.scope ? defaults.scopeId : undefined)
        if ((scope === 'scenario' || scope === 'project' || scope === 'agent') && scopeId === undefined) {
          continue
        }
        const kind = marker.kind ?? defaults.kind ?? 'fact'
        const content = redactSecrets(marker.content).trim()
        if (content.length === 0) continue
        const source: MemorySourceRef = {
          kind: 'conversation',
          conversationId: conversationId as MemorySourceRef['conversationId'],
          ...(defaults.nativeSessionId === undefined
            ? {}
            : { nativeSessionId: defaults.nativeSessionId }),
          fromSeq: event.seq,
          toSeq: event.seq,
        }
        output.push({
          scope,
          ...(scopeId === undefined || scope === 'user' || scope === 'shared' ? {} : { scopeId }),
          kind,
          content,
          source,
          conflictKey: conflictKeyFor({
            scope,
            ...(scopeId === undefined ? {} : { scopeId }),
            kind,
            content,
            ...(marker.explicitKey === undefined ? {} : { explicit: marker.explicitKey }),
          }),
          fromSeq: event.seq,
          toSeq: event.seq,
        })
      }
    }
  }
  return output
}

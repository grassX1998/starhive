import { execFile } from 'node:child_process'
import { open, readFile } from 'node:fs/promises'
import { basename } from 'node:path'
import { promisify } from 'node:util'

import type {
  ChatAttachment,
  ChatImageMimeType,
  HostAgentStateBoard,
  HostAgentTranscriptEntry,
} from '@starhive/protocol'

import type { SupportedHostLlmProtocol } from '../agentConfig/hostLlmRoute.js'
import { prepareChatAttachments } from '../chat/attachments.js'
import type { LlmDocumentBlock, LlmImageBlock, WireAttachmentRef } from './types.js'

const execFileAsync = promisify(execFile)

/** 纯文本/代码附件单文件内联上限（24 KiB）。 */
export const HOST_INLINE_TEXT_FILE_MAX_BYTES = 24 * 1024
/** 单轮对话所有文本附件合计内联上限（64 KiB）。 */
export const HOST_INLINE_TEXT_TURN_MAX_BYTES = 64 * 1024
/** Anthropic 原生 PDF document 块上限（10 MiB）。 */
export const HOST_ANTHROPIC_PDF_MAX_BYTES = 10 * 1024 * 1024
const PDF_EXTRACT_TIMEOUT_MS = 5_000
const PDF_EXTRACT_MAX_BUFFER = 256 * 1024
const PDF_FALLBACK_SCAN_MAX_BYTES = 2 * 1024 * 1024

const TEXT_MIME_EXACT = new Set([
  'application/json',
  'application/x-ndjson',
  'application/yaml',
  'application/x-yaml',
  'application/xml',
  'application/javascript',
  'application/typescript',
  'application/x-sh',
  'application/sql',
  'application/toml',
  'image/svg+xml',
])

function compactLine(text: string, maxLen = 140): string {
  const oneLine = text
    .replace(/[*`#_~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return oneLine.length <= maxLen ? oneLine : `${oneLine.slice(0, maxLen - 1)}…`
}

/** 为广播 `turn_end.replyPreview` 与 `summary.lastAssistantReply` 生成轻量截断预览（≤ 240 字符）。 */
export function buildHostReplyPreviewText(text: string, maxLen = 240): string {
  const compact = compactLine(text, maxLen)
  if (compact.length > 0) return compact
  const raw = text.replace(/\s+/g, ' ').trim()
  return raw.length <= maxLen ? raw : `${raw.slice(0, maxLen - 1)}…`
}

function formatHumanSize(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return 'unknown'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
}

/** 为侧栏 Host 队列生成一行高信息密度预览（待拍板 > 待确认回复 > 最新错误/助手回复）。 */
export function buildHostPreviewText(
  board: HostAgentStateBoard,
  tailEntry: HostAgentTranscriptEntry | undefined,
): string | undefined {
  const decision = board.pendingDecisions[0]
  if (decision !== undefined) {
    const prefix =
    decision.kind === 'approval'
      ? '待审批'
      : decision.kind === 'promotion'
        ? '待晋升工作区'
        : '待回答'
    const detail = decision.command ?? decision.target ?? decision.summary
    return compactLine(`${prefix}（${decision.taskTitle}）：${detail}`)
  }
  const conf = board.pendingTaskConfirmations?.find(c => c.state === 'pending')
  if (conf !== undefined) {
    return compactLine(`待确认（${conf.taskRef.title}）：${conf.summary}`)
  }
  if (tailEntry?.kind === 'error') {
    return compactLine(tailEntry.message)
  }
  if (tailEntry?.kind === 'assistant' && tailEntry.text.trim().length > 0) {
    return compactLine(tailEntry.text)
  }
  return undefined
}

/**
 * 校验 Host Agent 用户消息附件：放行 `kind === 'image'` 与 `kind === 'attachment'`，
 * 复用 chat/attachments 的路径展开、敏感目录拦截、总数量 <= 8、单文件 <= 25 MiB、总计 <= 50 MiB 与魔数校验。
 */
export async function validateHostAttachments(
  attachments: readonly ChatAttachment[] | undefined,
): Promise<ChatAttachment[] | undefined> {
  if (attachments === undefined || attachments.length === 0) return undefined
  const supported = attachments.filter(item => item.kind === 'image' || item.kind === 'attachment')
  if (supported.length !== attachments.length) {
    throw new Error('Host Agent 仅支持图片与通用文件附件')
  }
  return prepareChatAttachments(supported)
}

function isTextCandidateMime(mimeType: string): boolean {
  const normalized = mimeType.toLowerCase().split(';')[0]?.trim() ?? ''
  if (normalized.startsWith('text/')) return true
  if (TEXT_MIME_EXACT.has(normalized)) return true
  if (normalized.endsWith('+json') || normalized.endsWith('+xml')) return true
  return false
}

/** 严格解码 UTF-8，若在多字节序列中间被截断则最多回退 3 字节；含 NUL 或非法 UTF-8 返回 null。 */
function decodeStrictUtf8(buf: Uint8Array, mayBeTruncated: boolean): string | null {
  if (buf.includes(0)) return null
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const maxTrim = mayBeTruncated ? Math.min(3, buf.length) : 0
  for (let trim = 0; trim <= maxTrim; trim += 1) {
    try {
      return decoder.decode(trim === 0 ? buf : buf.subarray(0, buf.length - trim))
    } catch {
      // 截断边界回退重试
    }
  }
  return null
}

/** 截断字符串至指定 UTF-8 字节预算内，避免切坏多字节/代理对。 */
function sliceUtf8ToBytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, 'utf8')
  if (buf.byteLength <= maxBytes) return { text, truncated: false }
  const decoded = decodeStrictUtf8(buf.subarray(0, maxBytes), true)
  return { text: decoded ?? '', truncated: true }
}

/** 纯 JS 轻量 PDF 文本抽取降级（提取未压缩字面量字符串，容错不抛异常）。 */
function extractPdfLiteralTextFallback(buf: Buffer): string {
  const latin = buf.toString('latin1')
  const pieces: string[] = []
  const re = /\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*(?:Tj|')/g
  let match: RegExpExecArray | null
  while ((match = re.exec(latin)) !== null) {
    const raw = match[1]
    if (!raw) continue
    const unescaped = raw
      .replace(/\\n/g, '\n')
      .replace(/\\r/g, '\r')
      .replace(/\\t/g, '\t')
      .replace(/\\\(/g, '(')
      .replace(/\\\)/g, ')')
      .replace(/\\\\/g, '\\')
    const cleaned = unescaped.replace(/[^\x09\x0a\x0d\x20-\x7e]/g, '').trim()
    if (cleaned.length > 0) pieces.push(cleaned)
    if (pieces.length >= 400) break
  }
  return pieces.join(' ').replace(/\s+/g, ' ').trim()
}

async function defaultExtractPdfText(filePath: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      'pdftotext',
      ['-enc', 'UTF-8', '-nopgbrk', filePath, '-'],
      { timeout: PDF_EXTRACT_TIMEOUT_MS, maxBuffer: PDF_EXTRACT_MAX_BUFFER },
    )
    const trimmed = stdout.trim()
    if (trimmed.length > 0) return trimmed
  } catch {
    // pdftotext 不可用或执行失败，降级到纯 JS 轻量抽取
  }
  try {
    const handle = await open(filePath, 'r')
    try {
      const stats = await handle.stat()
      const scanLen = Math.min(stats.size, PDF_FALLBACK_SCAN_MAX_BYTES)
      if (scanLen <= 0) return null
      const buf = Buffer.alloc(scanLen)
      const { bytesRead } = await handle.read(buf, 0, scanLen, 0)
      const text = extractPdfLiteralTextFallback(buf.subarray(0, bytesRead))
      return text.length > 0 ? text : null
    } finally {
      await handle.close()
    }
  } catch {
    return null
  }
}

export interface LoadHostAttachmentsOptions {
  /** 覆盖 PDF 文本抽取实现（便于单测确定性验证 OpenAI 降级分支）。 */
  extractPdfText?: (filePath: string) => Promise<string | null>
}

export interface LoadedHostAttachments {
  images: LlmImageBlock[]
  documents: LlmDocumentBlock[]
  contextNotes: string[]
  wireAttachmentRefs: WireAttachmentRef[]
}

/**
 * Host Agent 分级消费附件加载器：
 * - 图片：加载 `LlmImageBlock` + 路径元信息（便于透传下游 Task）；
 * - 纯文本/代码/JSON/CSV/Markdown/日志/SVG：校验 UTF-8 无 NUL，按单文件 <=24 KiB、单轮合计 <=64 KiB 内联；
 * - PDF：`anthropic-messages` 且 <=10 MiB 原生 `document` 块；否则轻量文本抽取按预算内联或降级为路径提示；
 * - 其他二进制（Office/音视频/压缩包等）：严禁内联二进制块，仅注入元信息与绝对路径引导派发下游 Task。
 */
export async function loadHostAttachmentsForTurn(
  attachments: readonly ChatAttachment[] | undefined,
  routeProtocol: SupportedHostLlmProtocol = 'openai-chat',
  options?: LoadHostAttachmentsOptions,
): Promise<LoadedHostAttachments> {
  const images: LlmImageBlock[] = []
  const documents: LlmDocumentBlock[] = []
  const contextNotes: string[] = []
  const wireAttachmentRefs: WireAttachmentRef[] = []
  if (attachments === undefined || attachments.length === 0) {
    return { images, documents, contextNotes, wireAttachmentRefs }
  }

  let remainingTurnTextBytes = HOST_INLINE_TEXT_TURN_MAX_BYTES
  const pdfExtractor = options?.extractPdfText ?? defaultExtractPdfText

  for (const item of attachments) {
    if (item.kind === 'image') {
      const mimeType: ChatImageMimeType = item.mimeType ?? 'image/png'
      const displayName = item.name?.trim() || basename(item.path)
      try {
        const raw = await readFile(item.path)
        images.push({ mimeType, base64Data: raw.toString('base64') })
        wireAttachmentRefs.push({
          kind: 'image',
          path: item.path,
          mimeType,
          name: displayName,
          sizeBytes: raw.byteLength,
        })
        contextNotes.push(`[已上传图片: ${displayName} | ${item.path}]`)
      } catch {
        contextNotes.push(`[图片不可读：${item.path}]`)
      }
      continue
    }

    if (item.kind !== 'attachment') continue

    const displayName = item.name?.trim() || basename(item.path)
    const mimeType = item.mimeType ?? 'application/octet-stream'

    let fileSize: number
    try {
      const handle = await open(item.path, 'r')
      try {
        const stats = await handle.stat()
        fileSize = stats.size
      } finally {
        await handle.close()
      }
    } catch {
      contextNotes.push(`[附件不可读：${displayName} | ${item.path}]`)
      continue
    }
    const sizeLabel = formatHumanSize(fileSize)

    // 1. PDF 分级处理
    if (mimeType.toLowerCase() === 'application/pdf') {
      if (routeProtocol === 'anthropic-messages' && fileSize <= HOST_ANTHROPIC_PDF_MAX_BYTES) {
        try {
          const raw = await readFile(item.path)
          documents.push({
            mimeType: 'application/pdf',
            base64Data: raw.toString('base64'),
            name: displayName,
          })
          wireAttachmentRefs.push({
            kind: 'attachment',
            path: item.path,
            mimeType: 'application/pdf',
            name: displayName,
            sizeBytes: raw.byteLength,
          })
          contextNotes.push(`[已上传PDF: ${displayName} | ${sizeLabel} | ${item.path}]`)
          continue
        } catch {
          // 读取失败则继续走路径降级
        }
      }

      const extracted = await pdfExtractor(item.path).catch(() => null)
      const budget = Math.min(HOST_INLINE_TEXT_FILE_MAX_BYTES, remainingTurnTextBytes)
      if (extracted !== null && extracted.trim().length > 0 && budget > 0) {
        const sliced = sliceUtf8ToBytes(extracted, budget)
        remainingTurnTextBytes = Math.max(0, remainingTurnTextBytes - Buffer.byteLength(sliced.text, 'utf8'))
        const truncNote = sliced.truncated ? '\n…[PDF 文本摘要已按预算截断，完整内容请派发 Task 读取原文件]' : ''
        contextNotes.push(
          `[已上传文件(PDF文本抽取): ${displayName} | application/pdf | ${sizeLabel} | ${item.path}]\n\`\`\`text\n${sliced.text}${truncNote}\n\`\`\``,
        )
      } else {
        const reason =
          fileSize > HOST_ANTHROPIC_PDF_MAX_BYTES
            ? '体积超过 10 MiB 直读上限且未能抽取文本'
            : '当前路由不支持原生 PDF 块且未能直接抽取文本'
        contextNotes.push(
          `[已上传文件: ${displayName} | application/pdf | ${sizeLabel} | ${item.path}]（${reason}，如需深度分析请通过 create_task / send_to_task 透传给下游 Task 处理）`,
        )
      }
      continue
    }

    // 2. 纯文本 / 代码 / JSON / CSV / Markdown / 日志 / SVG 分级内联
    if (isTextCandidateMime(mimeType)) {
      const budget = Math.min(HOST_INLINE_TEXT_FILE_MAX_BYTES, remainingTurnTextBytes)
      if (budget <= 0) {
        contextNotes.push(
          `[已上传文件: ${displayName} | ${mimeType} | ${sizeLabel} | ${item.path}]（已达本轮 64 KiB 文本内联上限，如需读取请派发下游 Task 处理）`,
        )
        continue
      }
      try {
        const handle = await open(item.path, 'r')
        try {
          const readLen = Math.min(fileSize, budget)
          const buf = Buffer.alloc(readLen)
          const { bytesRead } = await handle.read(buf, 0, readLen, 0)
          const slicedBuf = buf.subarray(0, bytesRead)
          const truncated = fileSize > bytesRead
          const decoded = decodeStrictUtf8(slicedBuf, truncated)
          if (decoded !== null) {
            remainingTurnTextBytes = Math.max(0, remainingTurnTextBytes - Buffer.byteLength(decoded, 'utf8'))
            const truncNote = truncated
              ? `\n…[已截断：仅内联前 ${formatHumanSize(Buffer.byteLength(decoded, 'utf8'))} / 总计 ${sizeLabel}，完整文件见路径]`
              : ''
            contextNotes.push(
              `[已上传文本文件: ${displayName} | ${mimeType} | ${sizeLabel} | ${item.path}]\n\`\`\`\n${decoded}${truncNote}\n\`\`\``,
            )
            continue
          }
        } finally {
          await handle.close()
        }
      } catch {
        contextNotes.push(`[附件不可读：${displayName} | ${item.path}]`)
        continue
      }
    }

    // 3. 二进制 / Office / 音视频 / 压缩包 / 非法 UTF-8 降级为路径+元信息
    contextNotes.push(
      `[已上传文件: ${displayName} | ${mimeType} | ${sizeLabel} | ${item.path}]（二进制文件，如需分析或处理请通过 create_task / send_to_task 透传给下游 Task）`,
    )
  }

  return { images, documents, contextNotes, wireAttachmentRefs }
}

/**
 * 兼容封装：读取图片附件为 LLM 可消费的 base64 块；读取失败的图片降级为文本提示。
 */
export async function loadHostImageBlocks(
  attachments: readonly ChatAttachment[] | undefined,
): Promise<{ blocks: LlmImageBlock[]; missingNotes: string[] }> {
  const onlyImages = attachments?.filter(item => item.kind === 'image')
  if (onlyImages === undefined || onlyImages.length === 0) {
    return { blocks: [], missingNotes: [] }
  }
  const loaded = await loadHostAttachmentsForTurn(onlyImages, 'openai-chat')
  return {
    blocks: loaded.images,
    missingNotes: loaded.contextNotes.filter(note => note.startsWith('[图片不可读：')),
  }
}

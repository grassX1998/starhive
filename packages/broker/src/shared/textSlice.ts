export const DEFAULT_TASK_DETAIL_TEXT_MAX_CHARS = 6_000
export const DEFAULT_TASK_DETAIL_SLICE_MAX_CHARS = 10_000
export const MAX_TASK_DETAIL_TEXT_SLICE_CHARS = 11_000

export interface TaskDetailTextOptions {
  textOffset?: number
  textMaxChars?: number
}

export interface TaskDetailTextMeta {
  totalChars: number
  returnedChars: number
  truncated: boolean
  mode: 'full' | 'head_tail' | 'slice'
  offset?: number
  nextOffset?: number
  remainingChars?: number
  nextParallelOffsets?: number[]
  omittedChars?: number
}

export interface HeadTailFormatResult {
  text: string
  truncated: boolean
  omittedChars: number
  headChars: number
  tailChars: number
}

export interface TaskDetailTextResult {
  text: string
  meta: TaskDetailTextMeta
}

export interface AssistantStateLike {
  turnState: string
  draftText: string
  messages: ReadonlyArray<{ role: string; text: string }>
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

/** 安全正向裁剪字符串，避免切断末尾 UTF-16 代理对。 */
export function safeSliceHead(text: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  if (text.length <= maxChars) return text
  const cut = text.slice(0, maxChars)
  if (isHighSurrogate(cut.charCodeAt(cut.length - 1))) {
    return cut.slice(0, -1)
  }
  return cut
}

/** 安全逆向裁剪字符串，避免切断开头 UTF-16 代理对。 */
export function safeSliceTail(text: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  if (text.length <= maxChars) return text
  const start = text.length - maxChars
  if (isLowSurrogate(text.charCodeAt(start))) {
    return text.slice(start + 1)
  }
  return text.slice(start)
}

/**
 * 提取会话最新有效 assistant 回复：
 * - 若任务处于 running 且 draftText 非空白，优先返回流式草稿；
 * - 否则逆向查找最近一条非空白 assistant 消息，避免被末尾空白消息遮蔽。
 */
export function extractLatestAssistantText(state: AssistantStateLike | null): string | undefined {
  if (state === null) return undefined
  if (state.turnState === 'running' && state.draftText.trim().length > 0) {
    return state.draftText
  }
  for (let i = state.messages.length - 1; i >= 0; i -= 1) {
    const msg = state.messages[i]
    if (msg?.role === 'assistant' && msg.text.trim().length > 0) {
      return msg.text
    }
  }
  return undefined
}

/**
 * 头尾保留裁剪（UTF-16 代理对安全）：
 * - 长度 `<= maxChars` 时原样返回（`truncated=false`）；
 * - 超过 `maxChars` 时保留真实开头与收尾，中间插入省略字数标注（可选附带 `textOffset` 翻页提示），
 *   且输出总长度严格不超过 `maxChars`。
 */
export function formatHeadTailText(
  text: string,
  maxChars: number,
  options?: { headRatio?: number; includeOffsetHint?: boolean },
): HeadTailFormatResult {
  const limit = Math.max(0, Math.floor(maxChars))
  if (text.length <= limit) {
    return {
      text,
      truncated: false,
      omittedChars: 0,
      headChars: text.length,
      tailChars: 0,
    }
  }
  const includeOffsetHint = options?.includeOffsetHint === true
  const makeMarker = (omitted: number, nextOffset: number): string =>
    includeOffsetHint
      ? `\n…[中间省略 ${omitted} 字；可传 textOffset=${nextOffset}&textMaxChars=${MAX_TASK_DETAIL_TEXT_SLICE_CHARS} 继续读取，多段可在同一步并行分页拉取]…\n`
      : `\n…[中间省略 ${omitted} 字]…\n`

  const maxMarkerLen = makeMarker(text.length, text.length).length
  const contentBudget = limit - maxMarkerLen
  if (contentBudget <= 2) {
    const cut = safeSliceHead(text, limit)
    return {
      text: cut,
      truncated: true,
      omittedChars: Math.max(0, text.length - cut.length),
      headChars: cut.length,
      tailChars: 0,
    }
  }

  const headRatio = options?.headRatio ?? 0.5
  const targetHead = Math.max(1, Math.floor(contentBudget * headRatio))
  const targetTail = Math.max(1, contentBudget - targetHead)
  const headPart = safeSliceHead(text, targetHead)
  const tailPart = safeSliceTail(text, targetTail)
  const omittedChars = Math.max(0, text.length - headPart.length - tailPart.length)
  const marker = makeMarker(omittedChars, headPart.length)
  return {
    text: `${headPart}${marker}${tailPart}`,
    truncated: true,
    omittedChars,
    headChars: headPart.length,
    tailChars: tailPart.length,
  }
}

/** 规范化并 clamp 任务详情切片参数（缺省返回 undefined 以保持跨节点 RPC 缺省兼容）。 */
export function normalizeTaskDetailTextOptions(
  options?: TaskDetailTextOptions,
): TaskDetailTextOptions | undefined {
  if (options === undefined) return undefined
  const textOffset =
    typeof options.textOffset === 'number' && Number.isFinite(options.textOffset)
      ? Math.max(0, Math.floor(options.textOffset))
      : undefined
  const textMaxChars =
    typeof options.textMaxChars === 'number' && Number.isFinite(options.textMaxChars)
      ? Math.min(MAX_TASK_DETAIL_TEXT_SLICE_CHARS, Math.max(1, Math.floor(options.textMaxChars)))
      : undefined
  if (textOffset === undefined && textMaxChars === undefined) return undefined
  return {
    ...(textOffset !== undefined ? { textOffset } : {}),
    ...(textMaxChars !== undefined ? { textMaxChars } : {}),
  }
}

/**
 * 格式化 `get_task_detail` 的 `lastAssistantText`：
 * - 默认模式（未传 `textOffset` / `textMaxChars`）：`<= 6,000` 字原样返回；超长采用头尾保留并附 `textOffset` 提示；
 * - 分页切片模式（显式传 `textOffset` 或 `textMaxChars`）：按 `[offset, offset + clampedMaxChars)` 无损切片，
 *   自动避开 UTF-16 代理对边界；`textOffset >= totalChars` 返回空串且 `truncated=false`。
 */
export function formatTaskDetailAssistantText(
  rawText: string,
  options?: TaskDetailTextOptions,
): TaskDetailTextResult {
  const normalized = normalizeTaskDetailTextOptions(options)
  const totalChars = rawText.length

  if (normalized === undefined) {
    const res = formatHeadTailText(rawText, DEFAULT_TASK_DETAIL_TEXT_MAX_CHARS, {
      includeOffsetHint: true,
    })
    return {
      text: res.text,
      meta: {
        totalChars,
        returnedChars: res.text.length,
        truncated: res.truncated,
        mode: res.truncated ? 'head_tail' : 'full',
        ...(res.truncated ? { omittedChars: res.omittedChars, nextOffset: res.headChars } : {}),
      },
    }
  }

  let start = normalized.textOffset ?? 0
  const maxChars = normalized.textMaxChars ?? DEFAULT_TASK_DETAIL_SLICE_MAX_CHARS
  if (start >= totalChars) {
    return {
      text: '',
      meta: {
        totalChars,
        returnedChars: 0,
        truncated: false,
        mode: 'slice',
        offset: start,
      },
    }
  }

  if (start > 0 && isLowSurrogate(rawText.charCodeAt(start)) && isHighSurrogate(rawText.charCodeAt(start - 1))) {
    start += 1
    if (start >= totalChars) {
      return {
        text: '',
        meta: {
          totalChars,
          returnedChars: 0,
          truncated: false,
          mode: 'slice',
          offset: start,
        },
      }
    }
  }

  let end = Math.min(totalChars, start + maxChars)
  if (end < totalChars && isHighSurrogate(rawText.charCodeAt(end - 1))) {
    if (end - 1 > start) {
      end -= 1
    } else {
      end = Math.min(totalChars, start + 2)
    }
  }

  const slice = rawText.slice(start, end)
  const truncated = end < totalChars
  const nextParallelOffsets: number[] = []
  if (truncated) {
    for (let next = end; next < totalChars && nextParallelOffsets.length < 4; next += maxChars) {
      nextParallelOffsets.push(next)
    }
  }
  return {
    text: slice,
    meta: {
      totalChars,
      returnedChars: slice.length,
      truncated,
      mode: 'slice',
      offset: start,
      ...(truncated
        ? {
            nextOffset: end,
            remainingChars: totalChars - end,
            nextParallelOffsets,
          }
        : {}),
    },
  }
}

/** 判定是否为 `textOffset > 0` 的续页切片请求。 */
export function isTaskDetailContinuationSlice(options?: TaskDetailTextOptions): boolean {
  const normalized = normalizeTaskDetailTextOptions(options)
  return normalized?.textOffset !== undefined && normalized.textOffset > 0
}

/** 续页（`textOffset > 0`）轻量载荷投影：仅保留定位字段与切片正文，且将 `lastAssistantTextMeta` 置于正文之前。 */
export function projectTaskDetailSlicePayload(
  raw: Record<string, unknown>,
  options?: TaskDetailTextOptions,
): Record<string, unknown> {
  if (!isTaskDetailContinuationSlice(options)) return raw
  return {
    ...(raw.chatId !== undefined ? { chatId: raw.chatId } : {}),
    ...(raw.title !== undefined ? { title: raw.title } : {}),
    ...(raw.turnState !== undefined ? { turnState: raw.turnState } : {}),
    ...(raw.deviceId !== undefined ? { deviceId: raw.deviceId } : {}),
    ...(raw.deviceHostname !== undefined ? { deviceHostname: raw.deviceHostname } : {}),
    ...(raw.isRemote !== undefined ? { isRemote: raw.isRemote } : {}),
    ...(raw.lastAssistantTextMeta !== undefined
      ? { lastAssistantTextMeta: raw.lastAssistantTextMeta }
      : {}),
    ...(raw.lastAssistantText !== undefined ? { lastAssistantText: raw.lastAssistantText } : {}),
  }
}

/** 合并并去重 get_task_detail 载荷中重复出现的 `remoteStatus.delivery` 与顶层 `delivery` 字段。 */
export function dedupeTaskDetailDelivery(
  raw: Record<string, unknown>,
): Record<string, unknown> {
  const remoteObj =
    raw.remoteStatus !== null &&
    typeof raw.remoteStatus === 'object' &&
    !Array.isArray(raw.remoteStatus)
      ? (raw.remoteStatus as Record<string, unknown>)
      : null
  if (remoteObj === null || !('delivery' in remoteObj)) return raw
  const { delivery: remoteDelivery, ...restRemote } = remoteObj
  return {
    ...raw,
    remoteStatus: restRemote,
    delivery: raw.delivery !== undefined && raw.delivery !== null ? raw.delivery : (remoteDelivery ?? null),
  }
}

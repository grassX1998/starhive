import { z } from 'zod'
import { filePathSchema, isAbsolutePath } from '../common.js'
import { MAX_CHAT_ATTACHMENT_BYTES, MAX_CHAT_TEXT_CHARS } from '../constants.js'

/**
 * 附件类型。
 * - `image` 需双方协商 `chat.images.v1`：未协商的对端只认识 file/selection，
 *   发送端须用 downgradeChatEventImages 降级后再发。
 * - `attachment` 需双方协商 `chat.attachments.v1`：通用文件附件（PDF/文档/压缩包/SVG 等）。
 */
export const CHAT_ATTACHMENT_KINDS = ['file', 'selection', 'image', 'attachment'] as const

export const chatAttachmentKindSchema = z.enum(CHAT_ATTACHMENT_KINDS)

/** 图片附件允许的 MIME（四个引擎的公共子集；严禁将 image/svg+xml 归入原生图片）。 */
export const CHAT_IMAGE_MIME_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const

export const chatImageMimeTypeSchema = z.enum(CHAT_IMAGE_MIME_TYPES)

export type ChatImageMimeType = z.infer<typeof chatImageMimeTypeSchema>

/** 通用附件允许的合法 MIME 字符串格式（RFC 6838 type/subtype）。 */
export const GENERIC_MIME_TYPE_RE =
  /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,127}$/i

export function isValidMimeType(value: string): boolean {
  return GENERIC_MIME_TYPE_RE.test(value)
}

function isAbsOrHomePath(path: string): boolean {
  return isAbsolutePath(path) || path.startsWith('~/') || path.startsWith('~\\')
}

const uploadedPathSchema = filePathSchema.refine(isAbsOrHomePath, {
  message: 'attachment path must be absolute or start with ~/',
})

const optionalAttachmentMeta = {
  /** 可选展示文件名（如原始上传文件名，≤ 255 字符）。 */
  name: z.string().min(1).max(255).optional(),
  /** 可选原始文件字节数（非负整数，≤ MAX_CHAT_ATTACHMENT_BYTES）。 */
  sizeBytes: z.number().int().nonnegative().max(MAX_CHAT_ATTACHMENT_BYTES).optional(),
}

const contextAttachmentShape = {
  path: filePathSchema,
  startLine: z.number().int().positive().optional(),
  endLine: z.number().int().positive().optional(),
  /** 选区或文件内容摘要；完整内容由 agent-host 按 path 自行读取。 */
  text: z.string().max(MAX_CHAT_TEXT_CHARS).optional(),
  mimeType: z.undefined().optional(),
  ...optionalAttachmentMeta,
}

const chatFileAttachmentSchema = z
  .object({ kind: z.literal('file'), ...contextAttachmentShape })
  .strict()

const chatSelectionAttachmentSchema = z
  .object({ kind: z.literal('selection'), ...contextAttachmentShape })
  .strict()

const chatImageAttachmentSchema = z
  .object({
    kind: z.literal('image'),
    path: uploadedPathSchema,
    mimeType: chatImageMimeTypeSchema,
    startLine: z.undefined().optional(),
    endLine: z.undefined().optional(),
    text: z.undefined().optional(),
    ...optionalAttachmentMeta,
  })
  .strict()

const chatGenericAttachmentSchema = z
  .object({
    kind: z.literal('attachment'),
    path: uploadedPathSchema,
    mimeType: z
      .string()
      .min(3)
      .max(200)
      .refine(isValidMimeType, { message: 'invalid mimeType' })
      .optional(),
    startLine: z.undefined().optional(),
    endLine: z.undefined().optional(),
    text: z.undefined().optional(),
    ...optionalAttachmentMeta,
  })
  .strict()

/**
 * 随消息附带的上下文引用（文件、代码选区、图片或通用文件附件）。
 *
 * 图片与通用附件均不内联：Web 先经 fs.write* 把字节上传到设备，再以
 * `{kind:'image' | 'attachment', path, mimeType?, name?, sizeBytes?}` 引用，
 * 避免 base64 撑爆 1 MiB 帧、jsonl 日志与快照。path 为设备上的绝对路径或 `~/` 开头。
 */
export const chatAttachmentSchema = z.discriminatedUnion('kind', [
  chatFileAttachmentSchema,
  chatSelectionAttachmentSchema,
  chatImageAttachmentSchema,
  chatGenericAttachmentSchema,
])

export type ChatAttachment = z.infer<typeof chatAttachmentSchema>

/** 是否为通用文件附件（kind === 'attachment'）。 */
export function isGenericAttachment(attachment: ChatAttachment): boolean {
  return attachment.kind === 'attachment'
}

/** 是否含图片附件。 */
export function hasImageAttachment(attachments: readonly ChatAttachment[] | undefined): boolean {
  return attachments?.some(attachment => attachment.kind === 'image') ?? false
}

/** 是否含通用文件附件（kind === 'attachment'）。 */
export function hasGenericAttachment(attachments: readonly ChatAttachment[] | undefined): boolean {
  return attachments?.some(isGenericAttachment) ?? false
}

/** 是否含上传型附件（image 或 attachment）。 */
export function hasUploadedAttachment(attachments: readonly ChatAttachment[] | undefined): boolean {
  return (
    attachments?.some(
      attachment => attachment.kind === 'image' || attachment.kind === 'attachment',
    ) ?? false
  )
}

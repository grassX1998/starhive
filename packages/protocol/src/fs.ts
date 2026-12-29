import { z } from 'zod'

import {
  base64DataSchema,
  chunkedDataResponseSchema,
  filePathSchema,
  nonEmptyStringSchema,
  opaqueIdSchema,
  sha256HexSchema,
} from './common.js'
import {
  FS_CHUNK_BYTES,
  MAX_BASE64_CHUNK_CHARS,
  MAX_CHAT_ATTACHMENT_BYTES,
  MAX_EDITABLE_FILE_BYTES,
  MAX_FS_WATCHES_PER_DEVICE,
} from './constants.js'

/** 毫秒时间戳（Unix epoch）。 */
export const mtimeMsSchema = z.number().int().nonnegative()

/** 文件权限位（含 setuid/setgid/sticky）。 */
export const fileModeSchema = z.number().int().min(0).max(0o7777)

export const FS_ENTRY_TYPES = ['file', 'dir', 'symlink'] as const

export const fsEntryTypeSchema = z.enum(FS_ENTRY_TYPES)

export const fsEntrySchema = z
  .object({
    name: nonEmptyStringSchema,
    type: fsEntryTypeSchema,
    size: z.number().int().nonnegative(),
    mtimeMs: mtimeMsSchema,
  })
  .strict()

export const fsListBodySchema = z.object({ path: filePathSchema }).strict()

export const fsListResponseSchema = z.object({ entries: z.array(fsEntrySchema) }).strict()

export const fsStatBodySchema = z.object({ path: filePathSchema }).strict()

export const fsStatResponseSchema = z
  .object({
    type: fsEntryTypeSchema,
    size: z.number().int().nonnegative(),
    mtimeMs: mtimeMsSchema,
    mode: fileModeSchema,
    /** 首块含 NUL 或疑似二进制；二进制与超限文件只读。 */
    isBinary: z.boolean(),
    /** 仅当 size <= MAX_EDITABLE_FILE_BYTES 时计算，否则省略。 */
    sha256: sha256HexSchema.optional(),
  })
  .strict()

/**
 * 分块读取。offset 省略按 0；length 省略由 broker 取至多 FS_CHUNK_BYTES。
 * data 为原始字节的标准 base64，编码后长度由 schema 限制在帧预算内。
 */
export const fsReadBodySchema = z
  .object({
    path: filePathSchema,
    offset: z.number().int().nonnegative().optional(),
    length: z.number().int().positive().max(FS_CHUNK_BYTES).optional(),
  })
  .strict()

export const fsReadResponseSchema = chunkedDataResponseSchema

/** fs.writeBegin 写入用途：editor 限 8 MiB，attachment 允许最高 25 MiB 且受目标缓存目录边界限制。 */
export const FS_WRITE_PURPOSES = ['editor', 'attachment'] as const

export const fsWritePurposeSchema = z.enum(FS_WRITE_PURPOSES)

export type FsWritePurpose = z.infer<typeof fsWritePurposeSchema>

/** 不含跨字段大小校验的对象形状，供 UI 侧追加 deviceId 后再套 validateFsWriteBeginBody。 */
export const fsWriteBeginBodyObjectSchema = z
  .object({
    path: filePathSchema,
    baseSha256: sha256HexSchema.nullable(),
    size: z.number().int().nonnegative().max(MAX_CHAT_ATTACHMENT_BYTES),
    purpose: fsWritePurposeSchema.optional(),
  })
  .strict()

export function validateFsWriteBeginBody(
  body: { size: number; purpose?: FsWritePurpose | undefined },
  ctx: z.RefinementCtx,
): void {
  const purpose = body.purpose ?? 'editor'
  const limit = purpose === 'attachment' ? MAX_CHAT_ATTACHMENT_BYTES : MAX_EDITABLE_FILE_BYTES
  if (body.size > limit) {
    ctx.addIssue({
      code: 'custom',
      path: ['size'],
      message: `size must not exceed ${limit} bytes for purpose ${purpose}`,
    })
  }
}

/** 新建的保存上传：baseSha256 为 null 表示新建文件。 */
export const fsWriteBeginBodySchema = fsWriteBeginBodyObjectSchema.superRefine(
  validateFsWriteBeginBody,
)

export const fsWriteBeginResponseSchema = z.object({ uploadId: opaqueIdSchema }).strict()

/** 分块上传：offset 为原始字节偏移，data 为 base64（不允许空块）。 */
export const fsWriteChunkBodySchema = z
  .object({
    uploadId: opaqueIdSchema,
    offset: z.number().int().nonnegative(),
    data: base64DataSchema.refine(value => value.length > 0, 'chunk must not be empty'),
  })
  .strict()

/**
 * 提交：broker 复核当前文件 sha256 与 writeBegin.baseSha256 一致后才原子替换。
 * 不一致返回 CONFLICT（不覆盖），Web 拉远端内容进入冲突对比。
 */
export const fsWriteCommitBodySchema = z.object({ uploadId: opaqueIdSchema }).strict()

export const fsWriteCommitResponseSchema = z
  .object({
    sha256: sha256HexSchema,
    mtimeMs: mtimeMsSchema,
  })
  .strict()

export const fsWriteAbortBodySchema = z.object({ uploadId: opaqueIdSchema }).strict()

export const fsMkdirBodySchema = z
  .object({
    path: filePathSchema,
    recursive: z.boolean().optional(),
  })
  .strict()

export const fsRenameBodySchema = z
  .object({
    from: filePathSchema,
    to: filePathSchema,
  })
  .strict()

export const fsDeleteBodySchema = z
  .object({
    path: filePathSchema,
    recursive: z.boolean().optional(),
  })
  .strict()

/** fs.watch 首版只监听已打开的文件；每设备上限 MAX_FS_WATCHES_PER_DEVICE。 */
export const fsWatchBodySchema = z.object({ path: filePathSchema }).strict()

export const fsWatchResponseSchema = z.object({ watchId: opaqueIdSchema }).strict()

export const fsUnwatchBodySchema = z.object({ watchId: opaqueIdSchema }).strict()

export const FS_CHANGE_KINDS = ['modified', 'created', 'deleted', 'renamed'] as const

export const fsChangeKindSchema = z.enum(FS_CHANGE_KINDS)

/** 文件变化事件（150ms 防抖后由 broker 推送）。 */
export const fsChangedBodySchema = z
  .object({
    watchId: opaqueIdSchema,
    path: filePathSchema,
    kind: fsChangeKindSchema,
  })
  .strict()

/** 供实现方断言：base64 分块字符上限由常量统一给出。 */
export const FS_CHUNK_BASE64_CHARS = MAX_BASE64_CHUNK_CHARS

/** 供实现方断言：单设备 watch 上限。 */
export const FS_WATCH_LIMIT = MAX_FS_WATCHES_PER_DEVICE

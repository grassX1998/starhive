import { describe, expect, it } from 'vitest'

import {
  BROKER_FEATURES,
  CHAT_ATTACHMENT_DIR,
  CHAT_ATTACHMENT_KINDS,
  HANDSHAKE_ONLY_FEATURES,
  MAX_CHAT_ATTACHMENTS_PER_MESSAGE,
  MAX_CHAT_ATTACHMENTS_TOTAL_BYTES,
  MAX_CHAT_ATTACHMENT_BYTES,
  MAX_CHAT_IMAGE_BYTES,
  chatAttachmentSchema,
  chatSendBodySchema,
  chatSendV3BodySchema,
  chatSendV3PromptInputSchema,
  hasChatAttachmentsV1,
  hasGenericAttachment,
  hasUploadedAttachment,
  hostAgentSendBodySchema,
  isGenericAttachment,
  taskInitialInputSchema,
  toAnnouncedFeatures,
  uiChatSendBodySchema,
} from './index.js'

const chatId = 'a1b2c3d4e5f6'
const pdfAttachment = {
  kind: 'attachment' as const,
  path: '/home/user/.cache/starhive/chat-attachments/s1/report.pdf',
  mimeType: 'application/pdf',
  name: 'report.pdf',
  sizeBytes: 1024,
}
const svgAttachment = {
  kind: 'attachment' as const,
  path: '~/.cache/starhive/chat-attachments/s1/logo.svg',
  mimeType: 'image/svg+xml',
  name: 'logo.svg',
  sizeBytes: 512,
}
const pngImage = {
  kind: 'image' as const,
  path: '/home/user/.cache/starhive/chat-images/shot.png',
  mimeType: 'image/png' as const,
}

describe('通用文件附件协议（chat.attachments.v1）', () => {
  it('导出预期常量与握手专用特性标记', () => {
    expect(MAX_CHAT_ATTACHMENT_BYTES).toBe(25 * 1024 * 1024)
    expect(MAX_CHAT_ATTACHMENTS_TOTAL_BYTES).toBe(50 * 1024 * 1024)
    expect(MAX_CHAT_ATTACHMENTS_PER_MESSAGE).toBe(8)
    expect(MAX_CHAT_IMAGE_BYTES).toBe((5 * 1024 * 1024 * 3) / 4)
    expect(CHAT_ATTACHMENT_DIR).toBe('.cache/starhive/chat-attachments')
    expect(CHAT_ATTACHMENT_KINDS).toContain('attachment')
    expect(BROKER_FEATURES).toContain('chat.attachments.v1')
    expect(HANDSHAKE_ONLY_FEATURES).toContain('chat.attachments.v1')
    expect(toAnnouncedFeatures([...BROKER_FEATURES])).not.toContain('chat.attachments.v1')
    expect(hasChatAttachmentsV1(['chat.images.v1'])).toBe(false)
    expect(hasChatAttachmentsV1(['chat.attachments.v1'])).toBe(true)
  })

  it('校验 chatAttachmentSchema 的 kind=attachment 与 kind=image 隔离契约', () => {
    expect(chatAttachmentSchema.safeParse(pdfAttachment).success).toBe(true)
    expect(chatAttachmentSchema.safeParse(svgAttachment).success).toBe(true)
    expect(
      chatAttachmentSchema.safeParse({
        kind: 'attachment',
        path: '/tmp/no-mime.bin',
        sizeBytes: MAX_CHAT_ATTACHMENT_BYTES,
      }).success,
    ).toBe(true)

    // image/svg+xml 绝不能作为 kind='image' 通过
    expect(
      chatAttachmentSchema.safeParse({
        kind: 'image',
        path: '/tmp/logo.svg',
        mimeType: 'image/svg+xml',
      }).success,
    ).toBe(false)

    // attachment 禁止相对路径、非法 MIME、行号、text、超限 sizeBytes 与超长 name
    const invalidAttachments = [
      { ...pdfAttachment, path: 'relative/report.pdf' },
      { ...pdfAttachment, mimeType: 'not-a-mime' },
      { ...pdfAttachment, mimeType: 'text/plain; charset=utf-8' },
      { ...pdfAttachment, startLine: 1 },
      { ...pdfAttachment, endLine: 2 },
      { ...pdfAttachment, text: 'inline' },
      { ...pdfAttachment, sizeBytes: -1 },
      { ...pdfAttachment, sizeBytes: MAX_CHAT_ATTACHMENT_BYTES + 1 },
      { ...pdfAttachment, name: '' },
      { ...pdfAttachment, name: 'a'.repeat(256) },
    ]
    for (const item of invalidAttachments) {
      expect(chatAttachmentSchema.safeParse(item).success).toBe(false)
    }

    expect(isGenericAttachment(pdfAttachment)).toBe(true)
    expect(isGenericAttachment(pngImage)).toBe(false)
    expect(hasGenericAttachment([pngImage])).toBe(false)
    expect(hasGenericAttachment([pngImage, pdfAttachment])).toBe(true)
    expect(hasUploadedAttachment([{ kind: 'file', path: 'a.ts' }])).toBe(false)
    expect(hasUploadedAttachment([pdfAttachment])).toBe(true)
    expect(hasUploadedAttachment([pngImage])).toBe(true)
  })

  it('统一校验 chat.send (v2/v3)、task.create initialInput 与 hostAgent.send', () => {
    // 仅携带 attachment 时允许空文本
    expect(chatSendBodySchema.safeParse({ chatId, text: '', attachments: [pdfAttachment] }).success).toBe(true)
    expect(
      uiChatSendBodySchema.safeParse({
        deviceId: 'dev-1',
        chatId,
        text: '',
        attachments: [pdfAttachment],
      }).success,
    ).toBe(true)
    expect(
      chatSendV3PromptInputSchema.safeParse({
        kind: 'prompt',
        text: '',
        attachments: [pdfAttachment],
      }).success,
    ).toBe(true)
    expect(
      chatSendV3BodySchema.safeParse({
        chatId,
        clientMessageId: 'msg-1',
        input: { kind: 'prompt', text: '', attachments: [svgAttachment] },
      }).success,
    ).toBe(true)
    expect(
      taskInitialInputSchema.safeParse({
        clientMessageId: 'msg-2',
        text: '',
        attachments: [pdfAttachment],
      }).success,
    ).toBe(true)
    expect(
      hostAgentSendBodySchema.safeParse({
        scope: { kind: 'device' },
        text: '   ',
        attachments: [pdfAttachment],
      }).success,
    ).toBe(true)

    // 补齐 v3 prompt 与 taskInitialInput：无上传型附件时 text 不得为空
    expect(chatSendV3PromptInputSchema.safeParse({ kind: 'prompt', text: '' }).success).toBe(false)
    expect(
      chatSendV3BodySchema.safeParse({
        chatId,
        clientMessageId: 'msg-empty',
        input: { kind: 'prompt', text: '', attachments: [{ kind: 'file', path: 'a.ts' }] },
      }).success,
    ).toBe(false)
    expect(
      taskInitialInputSchema.safeParse({
        clientMessageId: 'msg-empty-task',
        text: '',
      }).success,
    ).toBe(false)

    // image + attachment 混合总数上限为 8
    const eightMixed = [
      ...Array.from({ length: 4 }, () => pngImage),
      ...Array.from({ length: 4 }, () => pdfAttachment),
    ]
    const nineMixed = [...eightMixed, svgAttachment]
    expect(chatSendBodySchema.safeParse({ chatId, text: 'ok', attachments: eightMixed }).success).toBe(true)
    expect(chatSendBodySchema.safeParse({ chatId, text: 'no', attachments: nineMixed }).success).toBe(false)
    expect(
      chatSendV3PromptInputSchema.safeParse({ kind: 'prompt', text: 'no', attachments: nineMixed })
        .success,
    ).toBe(false)
    expect(
      taskInitialInputSchema.safeParse({
        clientMessageId: 'msg-9',
        text: 'no',
        attachments: nineMixed,
      }).success,
    ).toBe(false)
    expect(
      hostAgentSendBodySchema.safeParse({
        scope: { kind: 'device' },
        text: 'no',
        attachments: nineMixed,
      }).success,
    ).toBe(false)
  })
})

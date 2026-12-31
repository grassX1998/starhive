import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { ChatAttachment } from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import {
  HOST_ANTHROPIC_PDF_MAX_BYTES,
  HOST_INLINE_TEXT_FILE_MAX_BYTES,
  loadHostAttachmentsForTurn,
  validateHostAttachments,
} from './attachments.js'
import { HostCheckpointStore } from './checkpointStore.js'
import { DOCUMENT_TOKENS_ESTIMATE, IMAGE_TOKENS_ESTIMATE, estimateLlmMessageTokens } from './contextBudget.js'
import { streamHostLlm } from './llmClient.js'
import { buildDrainedSteerResult } from './managerHelpers.js'
import { FailedHostTurnStore } from './turnRetry.js'
import type { LlmMessage } from './types.js'
import {
  estimateStoredWireTurnTokens,
  materializeWireTurns,
  toStoredWireMessages,
  type HostWireTurnRecord,
} from './wireJournal.js'

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
const PDF_BYTES = Buffer.from('%PDF-1.4\n1 0 obj <<>> endobj\nBT (Hello Starhive PDF) Tj ET\n%%EOF\n', 'latin1')
const ZIP_BYTES = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00])

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-host-att-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('HostAgent 分级附件消费与 PDF 支持', () => {
  it('validateHostAttachments 放行图片与通用文件并补齐元信息', async () => {
    const dir = makeTempDir()
    const pngPath = join(dir, 'shot.png')
    const txtPath = join(dir, 'notes.md')
    writeFileSync(pngPath, PNG_BYTES)
    writeFileSync(txtPath, '# hello\nworld', 'utf8')

    const validated = await validateHostAttachments([
      { kind: 'image', path: pngPath, mimeType: 'image/png', name: 'shot.png' },
      { kind: 'attachment', path: txtPath, name: 'notes.md' },
    ])
    expect(validated).toHaveLength(2)
    expect(validated?.[0]).toMatchObject({ kind: 'image', mimeType: 'image/png', sizeBytes: PNG_BYTES.length })
    expect(validated?.[1]).toMatchObject({ kind: 'attachment', mimeType: 'text/markdown', name: 'notes.md' })
  })

  it('按分级预算消费图片、UTF-8 文本（24 KiB/文件、64 KiB/轮）与二进制文件', async () => {
    const dir = makeTempDir()
    const pngPath = join(dir, 'ui.png')
    const bigText1 = join(dir, 'a.log')
    const bigText2 = join(dir, 'b.log')
    const bigText3 = join(dir, 'c.log')
    const bigText4 = join(dir, 'd.log')
    const zipPath = join(dir, 'archive.zip')
    const nulTextPath = join(dir, 'fake.txt')

    writeFileSync(pngPath, PNG_BYTES)
    writeFileSync(bigText1, 'A'.repeat(HOST_INLINE_TEXT_FILE_MAX_BYTES + 2048), 'utf8')
    writeFileSync(bigText2, 'B'.repeat(HOST_INLINE_TEXT_FILE_MAX_BYTES), 'utf8')
    writeFileSync(bigText3, 'C'.repeat(HOST_INLINE_TEXT_FILE_MAX_BYTES), 'utf8')
    writeFileSync(bigText4, 'D'.repeat(2048), 'utf8')
    writeFileSync(zipPath, ZIP_BYTES)
    writeFileSync(nulTextPath, Buffer.from([0x61, 0x62, 0x00, 0x63]))

    const loaded = await loadHostAttachmentsForTurn(
      [
        { kind: 'image', path: pngPath, mimeType: 'image/png', name: 'ui.png' },
        { kind: 'attachment', path: bigText1, mimeType: 'text/plain', name: 'a.log' },
        { kind: 'attachment', path: bigText2, mimeType: 'text/plain', name: 'b.log' },
        { kind: 'attachment', path: bigText3, mimeType: 'text/plain', name: 'c.log' },
        { kind: 'attachment', path: bigText4, mimeType: 'text/plain', name: 'd.log' },
        { kind: 'attachment', path: zipPath, mimeType: 'application/zip', name: 'archive.zip' },
        { kind: 'attachment', path: nulTextPath, mimeType: 'text/plain', name: 'fake.txt' },
      ],
      'openai-chat',
    )

    expect(loaded.images).toHaveLength(1)
    expect(loaded.documents).toHaveLength(0)
    expect(loaded.wireAttachmentRefs).toHaveLength(1)

    const joined = loaded.contextNotes.join('\n')
    expect(joined).toContain(`[已上传图片: ui.png | ${pngPath}]`)
    // a.log 超过 24 KiB 被截断
    expect(joined).toContain('a.log')
    expect(joined).toContain('已截断')
    // a(24K) + b(24K) + c(16K) = 64K 耗尽预算，d.log 降级为路径提示
    expect(joined).toContain('d.log')
    expect(joined).toContain('已达本轮 64 KiB 文本内联上限')
    // zip 与含 NUL 的 fake.txt 均降级为二进制路径提示
    expect(joined).toContain(`[已上传文件: archive.zip | application/zip`)
    expect(joined).toContain(`[已上传文件: fake.txt | text/plain`)
    expect(joined).toContain('二进制文件')
  })

  it('PDF 在 anthropic-messages <=10 MiB 生成原生 document 块，在 openai-chat 或超限时降级抽取/路径', async () => {
    const dir = makeTempDir()
    const pdfPath = join(dir, 'spec.pdf')
    writeFileSync(pdfPath, PDF_BYTES)

    // 1. Anthropic <= 10 MiB 原生 document 块
    const anthropicLoaded = await loadHostAttachmentsForTurn(
      [{ kind: 'attachment', path: pdfPath, mimeType: 'application/pdf', name: 'spec.pdf' }],
      'anthropic-messages',
    )
    expect(anthropicLoaded.documents).toHaveLength(1)
    expect(anthropicLoaded.documents[0]).toMatchObject({
      mimeType: 'application/pdf',
      base64Data: PDF_BYTES.toString('base64'),
    })
    expect(anthropicLoaded.wireAttachmentRefs).toHaveLength(1)
    expect(estimateLlmMessageTokens({ role: 'user', content: 'read', documents: anthropicLoaded.documents }))
      .toBeGreaterThanOrEqual(DOCUMENT_TOKENS_ESTIMATE)

    // 2. 验证 llmClient 序列化为 Anthropic native document block
    let capturedBody: Record<string, unknown> | undefined
    const fakeFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      const sse = [
        'event: message_start',
        'data: {"type":"message_start","message":{"usage":{"input_tokens":10}}}',
        '',
        'event: content_block_start',
        'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":"ok"}}',
        '',
        'event: message_delta',
        'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}',
        '',
        'event: message_stop',
        'data: {"type":"message_stop"}',
        '',
      ].join('\n')
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    })
    const route: ResolvedHostLlmRoute = {
      providerId: 'p1',
      providerName: 'Anthropic',
      model: 'claude-3-7-sonnet',
      protocol: 'anthropic-messages',
      endpointUrl: 'https://api.anthropic.com/v1/messages',
      apiKey: 'sk-test',
    }
    await streamHostLlm(
      route,
      {
        systemPrefix: 'sys',
        messages: [{ role: 'user', content: '看 PDF', documents: anthropicLoaded.documents }],
        tools: [],
      },
      fakeFetch as unknown as typeof fetch,
    )
    const sentMessages = capturedBody?.messages as Array<{ content: Array<Record<string, unknown>> }>
    expect(sentMessages[0]?.content[0]).toEqual({
      type: 'document',
      source: {
        type: 'base64',
        media_type: 'application/pdf',
        data: PDF_BYTES.toString('base64'),
      },
    })

    // 3. OpenAI 路由走文本抽取降级
    const openaiExtracted = await loadHostAttachmentsForTurn(
      [{ kind: 'attachment', path: pdfPath, mimeType: 'application/pdf', name: 'spec.pdf' }],
      'openai-chat',
      { extractPdfText: async () => 'Extracted PDF Summary Line' },
    )
    expect(openaiExtracted.documents).toHaveLength(0)
    expect(openaiExtracted.contextNotes.join('\n')).toContain('Extracted PDF Summary Line')

    // 4. OpenAI 抽取失败降级为路径提示
    const openaiFallback = await loadHostAttachmentsForTurn(
      [{ kind: 'attachment', path: pdfPath, mimeType: 'application/pdf', name: 'spec.pdf' }],
      'openai-chat',
      { extractPdfText: async () => null },
    )
    expect(openaiFallback.documents).toHaveLength(0)
    expect(openaiFallback.contextNotes.join('\n')).toContain('create_task / send_to_task')

    // 5. Anthropic > 10 MiB 降级（不加载为 document 块）
    const hugePdfPath = join(dir, 'huge.pdf')
    writeFileSync(hugePdfPath, Buffer.concat([PDF_BYTES, Buffer.alloc(HOST_ANTHROPIC_PDF_MAX_BYTES + 16)]))
    const hugeLoaded = await loadHostAttachmentsForTurn(
      [{ kind: 'attachment', path: hugePdfPath, mimeType: 'application/pdf', name: 'huge.pdf' }],
      'anthropic-messages',
      { extractPdfText: async () => null },
    )
    expect(hugeLoaded.documents).toHaveLength(0)
    expect(hugeLoaded.contextNotes.join('\n')).toContain('超过 10 MiB')
  })
})

describe('WireJournal 轻量化 steer refs 与 Checkpoint/Retry 附件持久化', () => {
  it('steer 消息携带图片与 PDF 时落盘为轻量 attachmentRefs（绝不写 base64 inlineImages）并可无损还原', async () => {
    const dir = makeTempDir()
    const pngPath = join(dir, 'steer.png')
    const pdfPath = join(dir, 'steer.pdf')
    writeFileSync(pngPath, PNG_BYTES)
    writeFileSync(pdfPath, PDF_BYTES)

    const steerDrained = await buildDrainedSteerResult(
      {
        entries: [
          {
            text: '顺便看下这两份材料',
            attachments: [
              { kind: 'image', path: pngPath, mimeType: 'image/png', name: 'steer.png' },
              { kind: 'attachment', path: pdfPath, mimeType: 'application/pdf', name: 'steer.pdf' },
            ],
          },
        ],
        segmented: true,
      },
      'anthropic-messages',
    )

    const messages: LlmMessage[] = [
      { role: 'user', content: '首条消息' },
      { role: 'assistant', text: '处理中', toolCalls: [] },
      {
        role: 'user',
        content: steerDrained.texts[0]!,
        ...(steerDrained.imagesByIndex?.get(0) ? { images: steerDrained.imagesByIndex.get(0)! } : {}),
        ...(steerDrained.documentsByIndex?.get(0) ? { documents: steerDrained.documentsByIndex.get(0)! } : {}),
        ...(steerDrained.attachmentRefsByIndex?.get(0)
          ? { wireAttachmentRefs: steerDrained.attachmentRefsByIndex.get(0)! }
          : {}),
      },
      { role: 'assistant', text: '收到', toolCalls: [] },
    ]

    const stored = toStoredWireMessages(messages)
    const steerStored = stored[2]!
    expect(steerStored.role).toBe('user')
    if (steerStored.role === 'user') {
      expect(steerStored.inlineImages).toBeUndefined()
      expect(steerStored.attachmentRefs).toHaveLength(2)
      expect(JSON.stringify(steerStored)).not.toContain(PNG_BYTES.toString('base64'))
      expect(JSON.stringify(steerStored)).not.toContain(PDF_BYTES.toString('base64'))
    }

    const record: HostWireTurnRecord = {
      turnSeq: 1,
      endSeq: 2,
      epoch: 1,
      at: '2026-12-29T00:00:00.000Z',
      isBaseline: true,
      messages: stored,
      boardSnapshot: {
        pendingDecisions: [],
        totalPendingDecisions: 0,
        pendingConfirmations: [],
        lowPriorityPlanApprovals: 0,
        activeTasks: [],
        totalActiveTasks: 0,
        pendingTriggers: [],
        abnormalDevices: [],
      },
    }
    expect(estimateStoredWireTurnTokens(record)).toBeGreaterThanOrEqual(
      IMAGE_TOKENS_ESTIMATE + DOCUMENT_TOKENS_ESTIMATE,
    )

    const materializedAnthropic = await materializeWireTurns([record], 'anthropic-messages')
    expect(materializedAnthropic.totalImages).toBe(1)
    expect(materializedAnthropic.totalDocuments).toBe(1)
    const restoredSteer = materializedAnthropic.turns[0]!.messages[2]!
    expect(restoredSteer.role === 'user' && restoredSteer.images?.length).toBe(1)
    expect(restoredSteer.role === 'user' && restoredSteer.documents?.length).toBe(1)

    // 兼容读取旧 imageRefs
    const legacyRecord: HostWireTurnRecord = {
      ...record,
      messages: [
        { role: 'user', content: 'old', imageRefs: [{ path: pngPath, mimeType: 'image/png' }] },
      ],
    }
    const materializedLegacy = await materializeWireTurns([legacyRecord], 'openai-chat')
    expect(materializedLegacy.totalImages).toBe(1)
    expect(materializedLegacy.totalDocuments).toBe(0)
  })

  it('HostCheckpointStore 与 FailedHostTurnStore 完整持久化并恢复 attachments', () => {
    const root = makeTempDir()
    const attachments: ChatAttachment[] = [
      { kind: 'attachment', path: '/tmp/report.pdf', mimeType: 'application/pdf', name: 'report.pdf', sizeBytes: 123 },
    ]

    const cpStore = new HostCheckpointStore(root)
    cpStore.enqueuePendingTurn(
      {
        hostId: 'device:self',
        scope: { kind: 'device' },
        origin: 'user',
        currentSeq: 5,
        payloadText: '分析报告',
        attachments,
        enqueuedAt: '2026-12-29T00:00:00.000Z',
      },
      '2026-12-29T00:00:00.000Z',
    )
    cpStore.setInterruptedTurn(
      {
        hostId: 'device:self',
        scope: { kind: 'device' },
        origin: 'user',
        currentSeq: 6,
        payloadText: '中断轮次',
        attachments,
        startedAt: '2026-12-29T00:00:00.000Z',
        interruptedAt: '2026-12-29T00:01:00.000Z',
        reason: 'broker_restarting',
        stepsCompleted: 1,
        partialText: '',
        toolCalls: [],
        hasExecutedMutation: false,
        resumeAttempt: 0,
      },
      '2026-12-29T00:01:00.000Z',
    )
    const recovered = cpStore.read('device:self')
    expect(recovered?.pendingTurns[0]?.attachments).toEqual(attachments)
    expect(recovered?.interruptedTurn?.attachments).toEqual(attachments)

    const failedStore = new FailedHostTurnStore(() => root)
    failedStore.write('device:self', {
      origin: 'user',
      payloadText: '',
      attachments,
      triggerSeq: 7,
      errorSeq: 8,
      sideEffects: false,
      at: '2026-12-29T00:02:00.000Z',
    })
    expect(failedStore.read('device:self')?.attachments).toEqual(attachments)
  })
})

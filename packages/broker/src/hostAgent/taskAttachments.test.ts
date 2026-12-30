import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  CHAT_ATTACHMENT_DIR,
  FS_CHUNK_BYTES,
  type BrokerReqBody,
  type BrokerReqOp,
} from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { HostRemotePeerPool } from './remoteClusterTypes.js'
import {
  forwardAttachmentsToRemoteDevice,
  parseToolAttachmentsInput,
  validateHostForwardedAttachments,
} from './taskAttachments.js'

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])

const tempDirs: string[] = []
function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-task-att-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('HostAgent Task 附件校验与跨设备流式同步', () => {
  it('parseToolAttachmentsInput 支持路径字符串与对象数组并拒绝非法输入', () => {
    const parsed = parseToolAttachmentsInput([
      '/tmp/a.pdf',
      { path: '/tmp/b.png', kind: 'image', name: 'b.png' },
    ])
    expect(parsed).toEqual({
      ok: true,
      value: [
        { kind: 'attachment', path: '/tmp/a.pdf' },
        { kind: 'image', path: '/tmp/b.png', mimeType: 'image/png', name: 'b.png' },
      ],
    })
    expect(parseToolAttachmentsInput('not-array').ok).toBe(false)
    expect(parseToolAttachmentsInput(['']).ok).toBe(false)
  })

  it('validateHostForwardedAttachments 放行受控附件目录并严格拦截敏感路径与 symlink 逃逸', async () => {
    const home = makeTempHome()
    const attDir = join(home, CHAT_ATTACHMENT_DIR)
    const stateDir = join(home, '.local', 'share', 'starhive-broker2', 'state')
    mkdirSync(attDir, { recursive: true })
    mkdirSync(stateDir, { recursive: true })

    const pngPath = join(attDir, 'shot.png')
    const pdfPath = join(attDir, 'doc.pdf')
    const secretPath = join(stateDir, 'secret.key')
    const escapeLink = join(attDir, 'escape.txt')
    writeFileSync(pngPath, PNG_BYTES)
    writeFileSync(pdfPath, Buffer.from('%PDF-1.4\n%%EOF\n'))
    writeFileSync(secretPath, 'top-secret')
    symlinkSync(secretPath, escapeLink)

    const valid = await validateHostForwardedAttachments(
      [
        { kind: 'attachment', path: pngPath },
        { kind: 'attachment', path: pdfPath },
      ],
      { home },
    )
    expect(valid).toHaveLength(2)
    // 原生小体积 PNG 自动识别提升为 kind: 'image'
    expect(valid?.[0]).toMatchObject({ kind: 'image', mimeType: 'image/png', path: pngPath })
    expect(valid?.[1]).toMatchObject({ kind: 'attachment', mimeType: 'application/pdf', path: pdfPath })

    // 拦截 state 目录文件
    await expect(
      validateHostForwardedAttachments([{ kind: 'attachment', path: secretPath }], { home }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })

    // 拦截 symlink 逃逸
    await expect(
      validateHostForwardedAttachments([{ kind: 'attachment', path: escapeLink }], { home }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
  })

  it('forwardAttachmentsToRemoteDevice 经 /ws/peer 按 512 KiB 流式分块同步至 forwarded 目录并替换路径', async () => {
    const home = makeTempHome()
    const attDir = join(home, CHAT_ATTACHMENT_DIR)
    mkdirSync(attDir, { recursive: true })

    // 构造超过 512 KiB 的文件以验证多分块流式写入
    const largeBuf = Buffer.alloc(FS_CHUNK_BYTES + 1024, 0x42)
    const largePath = join(attDir, 'report data.txt')
    writeFileSync(largePath, largeBuf)

    const calls: Array<{ op: BrokerReqOp; body: unknown }> = []
    const chunks: Buffer[] = []
    const pool: HostRemotePeerPool = {
      listSummaries: () => [],
      getSummary: () => undefined,
      isOnline: () => true,
      hasFeature: () => true,
      ensureConnected: async () => true,
      request: vi.fn(async <T extends BrokerReqOp>(_dev: string, op: T, body: BrokerReqBody<T>) => {
        calls.push({ op, body })
        if (op === 'fs.writeBegin') {
          return { uploadId: 'u-remote-1' } as never
        }
        if (op === 'fs.writeChunk') {
          const b = body as BrokerReqBody<'fs.writeChunk'>
          chunks.push(Buffer.from(b.data, 'base64'))
          return undefined as never
        }
        return {} as never
      }),
    }

    const forwarded = await forwardAttachmentsToRemoteDevice(
      pool,
      'dev-remote',
      [{ kind: 'attachment', path: largePath, name: 'report data.txt' }],
      { home, batchId: 'batch123' },
    )

    expect(forwarded).toHaveLength(1)
    expect(forwarded[0]?.path).toBe(`~/${CHAT_ATTACHMENT_DIR}/forwarded/batch123/1-report_data.txt`)
    expect(calls.map(c => c.op)).toEqual([
      'fs.mkdir',
      'fs.writeBegin',
      'fs.writeChunk',
      'fs.writeChunk',
      'fs.writeCommit',
    ])
    expect(calls[1]?.body).toMatchObject({
      path: `~/${CHAT_ATTACHMENT_DIR}/forwarded/batch123/1-report_data.txt`,
      size: largeBuf.byteLength,
      baseSha256: null,
      purpose: 'attachment',
    })
    expect(Buffer.concat(chunks)).toEqual(largeBuf)
  })

  it('跨设备同步中途失败时调用 fs.writeAbort 清理远端临时上传', async () => {
    const home = makeTempHome()
    const attDir = join(home, CHAT_ATTACHMENT_DIR)
    mkdirSync(attDir, { recursive: true })
    const filePath = join(attDir, 'a.txt')
    writeFileSync(filePath, 'hello')

    const aborted: string[] = []
    const pool: HostRemotePeerPool = {
      listSummaries: () => [],
      getSummary: () => undefined,
      isOnline: () => true,
      hasFeature: () => true,
      ensureConnected: async () => true,
      request: vi.fn(async <T extends BrokerReqOp>(_dev: string, op: T, body: BrokerReqBody<T>) => {
        if (op === 'fs.writeBegin') return { uploadId: 'u-fail-1' } as never
        if (op === 'fs.writeChunk') throw new Error('peer disconnected')
        if (op === 'fs.writeAbort') {
          aborted.push((body as BrokerReqBody<'fs.writeAbort'>).uploadId)
        }
        return {} as never
      }),
    }

    await expect(
      forwardAttachmentsToRemoteDevice(pool, 'dev-remote', [{ kind: 'attachment', path: filePath }], { home }),
    ).rejects.toThrow('peer disconnected')
    expect(aborted).toEqual(['u-fail-1'])
  })
})

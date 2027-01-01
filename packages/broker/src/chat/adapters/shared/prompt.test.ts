import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { ChatAttachment } from '@starhive/protocol'
import { afterEach, describe, expect, it } from 'vitest'

import { formatPrompt, readImageBlocks } from './prompt.js'

const temps: string[] = []

afterEach(async () => {
  while (temps.length > 0) {
    await rm(temps.pop()!, { recursive: true, force: true })
  }
})

describe('shared/prompt', () => {
  it('formatPrompt 统一注入通用附件结构化元信息与路径，并忽略 image 防止重复拼装', () => {
    const attachments: ChatAttachment[] = [
      { kind: 'image', path: '/tmp/shot.png', mimeType: 'image/png', sizeBytes: 1200 },
      { kind: 'selection', path: '/w/src/a.ts', startLine: 10, endLine: 12, text: 'const x = 1' },
      {
        kind: 'attachment',
        path: '/home/u/.cache/starhive/chat-attachments/s1/report.pdf',
        name: 'report.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 2 * 1024 * 1024,
      },
      {
        kind: 'attachment',
        path: '/home/u/.cache/starhive/chat-attachments/s1/notes.txt',
        mimeType: 'text/plain',
        sizeBytes: 1536,
      },
    ]

    const agyText = formatPrompt('请分析附件', attachments, 'agy')
    expect(agyText).toContain('附加的上下文：\n- /w/src/a.ts:10-12')
    expect(agyText).toContain(
      '附加的用户上传文件（已落盘，可直接读取或使用工具处理）：\n' +
        '- report.pdf | application/pdf | 2 MiB | /home/u/.cache/starhive/chat-attachments/s1/report.pdf\n' +
        '- notes.txt | text/plain | 1.5 KiB | /home/u/.cache/starhive/chat-attachments/s1/notes.txt',
    )
    expect(agyText).not.toContain('/tmp/shot.png')

    const opencodeText = formatPrompt('请分析附件', attachments, 'opencode')
    expect(opencodeText).toContain('--- 附件：/w/src/a.ts（第 10-12 行） ---\nconst x = 1')
    expect(opencodeText).toContain(
      '附加的用户上传文件（已落盘，可直接读取或使用工具处理）：\n' +
        '- report.pdf | application/pdf | 2 MiB | /home/u/.cache/starhive/chat-attachments/s1/report.pdf\n' +
        '- notes.txt | text/plain | 1.5 KiB | /home/u/.cache/starhive/chat-attachments/s1/notes.txt',
    )
    expect(opencodeText).not.toContain('/tmp/shot.png')
  })

  it('formatPrompt 支持空正文纯通用附件、字节大小与缺省元信息兜底', () => {
    const onlyGeneric: ChatAttachment[] = [
      { kind: 'attachment', path: '/cache/a.bin', sizeBytes: 512 },
      { kind: 'attachment', path: '/cache/b.dat' },
    ]
    const out = formatPrompt('', onlyGeneric, 'agy')
    expect(out).toBe(
      '附加的用户上传文件（已落盘，可直接读取或使用工具处理）：\n' +
        '- a.bin | application/octet-stream | 512 B | /cache/a.bin\n' +
        '- b.dat | application/octet-stream | 未知大小 | /cache/b.dat',
    )
    expect(
      formatPrompt('仅图片', [{ kind: 'image', path: '/tmp/a.png', mimeType: 'image/png' }], 'agy'),
    ).toBe('仅图片')
  })

  it('readImageBlocks 仅读取 kind === image 的 ACP base64 块，绝不读取通用附件', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'starhive-prompt-test-'))
    temps.push(dir)
    const imgPath = join(dir, 'ok.png')
    const raw = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])
    await writeFile(imgPath, raw)

    const blocks = await readImageBlocks([
      { kind: 'image', path: imgPath, mimeType: 'image/png' },
      {
        kind: 'attachment',
        path: join(dir, 'nonexistent-large.pdf'),
        name: 'large.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 10 * 1024 * 1024,
      },
      { kind: 'file', path: join(dir, 'also-missing.ts') },
    ])
    expect(blocks).toEqual([
      { type: 'image', mimeType: 'image/png', data: raw.toString('base64') },
    ])
  })
})

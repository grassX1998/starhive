import { mkdir, mkdtemp, open, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  CHAT_ATTACHMENT_DIR,
  MAX_CHAT_ATTACHMENT_BYTES,
  type ChatAttachment,
} from '@starhive/protocol'
import { afterEach, describe, expect, it } from 'vitest'

import {
  DEFAULT_ATTACHMENT_TTL_MS,
  cleanupScopeAttachments,
  runAttachmentGc,
} from './attachmentGc.js'
import { prepareChatAttachments } from './attachments.js'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'starhive-att-test-'))
  tempDirs.push(dir)
  return dir
}

async function writeSizedFile(filePath: string, size: number, header?: Buffer): Promise<void> {
  const handle = await open(filePath, 'w')
  try {
    if (header !== undefined && header.length > 0) {
      await handle.write(header, 0, header.length, 0)
    }
    await handle.truncate(size)
  } finally {
    await handle.close()
  }
}

const PNG_HEAD = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('prepareChatAttachments', () => {
  it('校验通用附件、推断 MIME、补齐 sizeBytes/name，并确保 SVG 绝不归类为 image', async () => {
    const home = await makeTempDir()
    const cacheDir = join(home, CHAT_ATTACHMENT_DIR, 'chat1')
    await mkdir(cacheDir, { recursive: true })

    const pdfPath = join(cacheDir, 'spec.pdf')
    await writeFile(pdfPath, Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.from('body')]))

    const svgPath = join(cacheDir, 'icon.svg')
    await writeFile(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8')

    const docxPath = join(cacheDir, 'notes.docx')
    await writeFile(docxPath, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]))

    const pngPath = join(cacheDir, 'shot.png')
    await writeFile(pngPath, PNG_HEAD)

    const prepared = await prepareChatAttachments(
      [
        { kind: 'attachment', path: `~/.cache/starhive/chat-attachments/chat1/spec.pdf` },
        { kind: 'attachment', path: svgPath, name: 'brand.svg' },
        { kind: 'attachment', path: docxPath },
        { kind: 'image', path: pngPath, mimeType: 'image/jpeg' },
        { kind: 'file', path: 'src/app.ts' },
      ],
      { home },
    )

    expect(prepared[0]).toMatchObject({
      kind: 'attachment',
      path: pdfPath,
      mimeType: 'application/pdf',
      name: 'spec.pdf',
      sizeBytes: 13,
    })
    expect(prepared[1]).toMatchObject({
      kind: 'attachment',
      path: svgPath,
      mimeType: 'image/svg+xml',
      name: 'brand.svg',
    })
    expect(prepared[2]).toMatchObject({
      kind: 'attachment',
      path: docxPath,
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      name: 'notes.docx',
      sizeBytes: 6,
    })
    expect(prepared[3]).toMatchObject({
      kind: 'image',
      path: pngPath,
      mimeType: 'image/png',
      sizeBytes: PNG_HEAD.length,
    })
    expect(prepared[4]).toEqual({ kind: 'file', path: 'src/app.ts' })

    // 伪装成 image 的 SVG 必须被拒绝
    await expect(
      prepareChatAttachments([{ kind: 'image', path: svgPath, mimeType: 'image/png' }], { home }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
  })

  it('严格拦截 <root>/state/ 路径与指向 state 的符号链接', async () => {
    const home = await makeTempDir()
    const root = join(home, 'broker-root')
    const stateDir = join(root, 'state')
    const cacheDir = join(home, CHAT_ATTACHMENT_DIR, 'chat1')
    await mkdir(stateDir, { recursive: true })
    await mkdir(cacheDir, { recursive: true })

    const secretFile = join(stateDir, 'device.key')
    await writeFile(secretFile, 'top-secret', 'utf8')
    const symlinkToSecret = join(cacheDir, 'harmless.txt')
    await symlink(secretFile, symlinkToSecret)

    await expect(
      prepareChatAttachments([{ kind: 'attachment', path: secretFile }], {
        home,
        deniedRoots: [stateDir],
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })

    await expect(
      prepareChatAttachments([{ kind: 'attachment', path: symlinkToSecret }], {
        home,
        deniedRoots: [stateDir],
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
  })

  it('强制 25 MiB 单文件上限、50 MiB 总字节上限与 8 个数量上限', async () => {
    const home = await makeTempDir()
    const cacheDir = join(home, CHAT_ATTACHMENT_DIR, 'limits')
    await mkdir(cacheDir, { recursive: true })

    const ok25m = join(cacheDir, 'ok-25m.pdf')
    await writeSizedFile(ok25m, MAX_CHAT_ATTACHMENT_BYTES, Buffer.from('%PDF-1.4'))
    const over25m = join(cacheDir, 'over-25m.pdf')
    await writeSizedFile(over25m, MAX_CHAT_ATTACHMENT_BYTES + 1, Buffer.from('%PDF-1.4'))

    // 单个 25 MiB 与两个 25 MiB（总计 50 MiB）通过
    const two50m = await prepareChatAttachments(
      [
        { kind: 'attachment', path: ok25m },
        { kind: 'attachment', path: ok25m },
      ],
      { home },
    )
    expect(two50m).toHaveLength(2)

    // 单个超过 25 MiB 拒绝
    await expect(
      prepareChatAttachments([{ kind: 'attachment', path: over25m }], { home }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })

    // 3 个 20 MiB（60 MiB > 50 MiB）拒绝
    const f20m = join(cacheDir, 'f20m.bin')
    await writeSizedFile(f20m, 20 * 1024 * 1024, Buffer.from([0x01, 0x02]))
    await expect(
      prepareChatAttachments(
        [
          { kind: 'attachment', path: f20m },
          { kind: 'attachment', path: f20m },
          { kind: 'attachment', path: f20m },
        ],
        { home },
      ),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })

    // 9 个小附件拒绝
    const small = join(cacheDir, 's.txt')
    await writeFile(small, 'ok')
    const nine: ChatAttachment[] = Array.from({ length: 9 }, () => ({
      kind: 'attachment',
      path: small,
    }))
    await expect(prepareChatAttachments(nine, { home })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    })
  })
})

describe('AttachmentGc（TTL / LRU / 会话联动清理 / symlink 防护）', () => {
  it('按 14 天 TTL 淘汰过期文件、按 LRU 配额淘汰最旧文件并跳过符号链接', async () => {
    const home = await makeTempDir()
    const baseDir = join(home, CHAT_ATTACHMENT_DIR)
    const outsideDir = await makeTempDir()
    const outsideTarget = join(outsideDir, 'keep-me.txt')
    await writeFile(outsideTarget, 'precious-data')

    const sOld = join(baseDir, 'scope-old')
    const sNew = join(baseDir, 'scope-new')
    await mkdir(sOld, { recursive: true })
    await mkdir(sNew, { recursive: true })

    const nowMs = Date.UTC(2026, 11, 29, 12, 0, 0)
    const expiredFile = join(sOld, 'expired.bin')
    await writeFile(expiredFile, Buffer.alloc(100, 1))
    const expiredSec = (nowMs - DEFAULT_ATTACHMENT_TTL_MS - 60_000) / 1000
    await utimes(expiredFile, expiredSec, expiredSec)

    const lruOld = join(sNew, 'lru-old.bin')
    await writeFile(lruOld, Buffer.alloc(60, 2))
    const t1 = (nowMs - 3_600_000) / 1000
    await utimes(lruOld, t1, t1)

    const lruNew = join(sNew, 'lru-new.bin')
    await writeFile(lruNew, Buffer.alloc(60, 3))
    const t2 = (nowMs - 60_000) / 1000
    await utimes(lruNew, t2, t2)

    // 放入指向外部文件与外部目录的 symlink
    await symlink(outsideTarget, join(sNew, 'link-file.txt'))
    await symlink(outsideDir, join(baseDir, 'link-dir'))

    const res = await runAttachmentGc({
      home,
      nowMs,
      maxBytes: 80,
    })

    expect(res.scannedFiles).toBe(3)
    expect(res.expiredDeleted).toBe(1)
    expect(res.lruDeleted).toBe(1)
    expect(res.freedBytes).toBe(160)
    expect(res.remainingBytes).toBe(60)

    await expect(stat(expiredFile)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(stat(lruOld)).rejects.toMatchObject({ code: 'ENOENT' })
    expect((await stat(lruNew)).isFile()).toBe(true)
    // 外部目标文件绝不被误删
    expect(await readFile(outsideTarget, 'utf8')).toBe('precious-data')
  })

  it('cleanupScopeAttachments 联动清理对应会话目录并防御路径穿越与 symlink', async () => {
    const home = await makeTempDir()
    const baseDir = join(home, CHAT_ATTACHMENT_DIR)
    const outsideDir = await makeTempDir()
    const outsideFile = join(outsideDir, 'outside.txt')
    await writeFile(outsideFile, 'safe')

    const scopeA = join(baseDir, 'chatA')
    const scopeB = join(baseDir, 'chatB')
    await mkdir(scopeA, { recursive: true })
    await mkdir(scopeB, { recursive: true })
    await writeFile(join(scopeA, 'a.pdf'), 'pdf-bytes')
    await symlink(outsideFile, join(scopeA, 'escape.txt'))
    await writeFile(join(scopeB, 'b.pdf'), 'keep-b')
    await symlink(outsideDir, join(baseDir, 'symScope'))

    // 路径穿越被拒绝
    expect(await cleanupScopeAttachments('../outside', { home })).toEqual({
      deletedFiles: 0,
      freedBytes: 0,
    })
    // symlink scope 目录被跳过
    expect(await cleanupScopeAttachments('symScope', { home })).toEqual({
      deletedFiles: 0,
      freedBytes: 0,
    })

    // 正常清理 chatA，不影响 chatB 与外部目标
    const res = await cleanupScopeAttachments('chatA', { home })
    expect(res.deletedFiles).toBe(1)
    expect(res.freedBytes).toBe(9)
    await expect(stat(join(scopeA, 'a.pdf'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(join(scopeB, 'b.pdf'), 'utf8')).toBe('keep-b')
    expect(await readFile(outsideFile, 'utf8')).toBe('safe')
  })
})

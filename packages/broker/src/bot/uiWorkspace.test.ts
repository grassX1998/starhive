import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  BOT_UI_MAX_BUNDLE_FILE_BYTES,
  BOT_UI_MAX_BUNDLE_FILES,
  BOT_UI_MAX_DATA_FILE_BYTES,
} from '@starhive/protocol'

import { BotUiWorkspace, safeBotDirName } from './uiWorkspace.js'

describe('BotUiWorkspace', () => {
  let root: string
  let homeDir: string
  let workspace: BotUiWorkspace

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'starhive-bot-ui-ws-'))
    homeDir = join(root, 'home')
    mkdirSync(join(root, 'state'), { recursive: true })
    mkdirSync(homeDir, { recursive: true })
    workspace = new BotUiWorkspace({ brokerRoot: root, homeDir })
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('sanitizes bot:host:<deviceId> into cross-platform NTFS-safe directory isolated from state/', () => {
    const hostBotId = 'bot:host:dev-win-01'
    const dirName = safeBotDirName(hostBotId)
    expect(dirName).not.toContain(':')
    expect(dirName).toMatch(/^bot_host_dev-win-01-[0-9a-f]{8}$/)

    const wsDir = workspace.dirFor(hostBotId)
    expect(wsDir).toBe(join(root, 'bot-workspaces', dirName))
    expect(wsDir.startsWith(join(root, 'state'))).toBe(false)
  })

  it('initializes git repo, snapshots writes, tracks lastKnownGoodCommit, and rolls back with new audit commit', async () => {
    const botId = 'bot:host:dev-01'
    const m1 = await workspace.writePagesManifest(botId, {
      schemaVersion: 1,
      pages: [{ id: 'dashboard', title: '仪表盘', entry: 'index.html', order: 0 }],
    })
    const p1 = await workspace.writePageFiles(botId, 'dashboard', {
      'index.html': '<h1>v1</h1>',
      'app.js': 'console.log("v1")',
    })
    await workspace.writeDataFile(botId, 'metrics.json', JSON.stringify({ count: 1 }))

    // 第二版更新
    await workspace.writePageFiles(botId, 'dashboard', {
      'index.html': '<h1>v2</h1>',
      'extra.css': 'body { color: red; }',
    })
    await workspace.writeDataFile(botId, 'metrics.json', JSON.stringify({ count: 2 }))

    const histBefore = await workspace.history(botId, 20)
    expect(histBefore.entries.length).toBeGreaterThanOrEqual(5)
    expect(histBefore.lastKnownGoodCommit).toBeTruthy()
    expect(existsSync(join(root, 'state', 'bot-workspaces'))).toBe(false)

    // 回滚到 v1 页面提交 p1.commit，生成新提交保留完整审计历史
    const rolled = await workspace.rollback(botId, { commit: p1.commit })
    expect(rolled.targetCommit).toBe(p1.commit)
    expect(rolled.commit).not.toBe(p1.commit)

    const bundleAfter = await workspace.readPageBundle(botId, 'dashboard')
    expect(bundleAfter.bundle.files.find(f => f.path === 'index.html')?.content).toBe('<h1>v1</h1>')
    expect(bundleAfter.bundle.files.some(f => f.path === 'extra.css')).toBe(false)
    for (const file of bundleAfter.bundle.files) {
      expect(file.mimeType).not.toMatch(/;\s+/)
    }

    const histAfter = await workspace.history(botId, 20)
    expect(histAfter.entries.length).toBe(histBefore.entries.length + 1)
    expect(histAfter.entries[0]?.commit).toBe(rolled.commit)
    expect(histAfter.entries[0]?.message).toContain('rollback')

    // 支持 toLastKnownGood 回滚
    const rolledGood = await workspace.rollback(botId, { toLastKnownGood: true })
    expect(rolledGood.targetCommit).toBe(rolled.commit)
    expect(m1.commit).toBeTruthy()
  })

  it('deletes page from manifest and disk with snapshot commit', async () => {
    const botId = 'bot:scn_ops'
    await workspace.writePagesManifest(botId, {
      schemaVersion: 1,
      pages: [{ id: 'alerts', title: '告警', entry: 'index.html', order: 0 }],
    })
    await workspace.writePageFiles(botId, 'alerts', { 'index.html': '<p>alerts</p>' })

    const delRes = await workspace.deletePage(botId, 'alerts')
    expect(delRes.deleted).toBe(true)
    expect(delRes.commit).toBeTruthy()

    const listed = await workspace.listPages(botId)
    expect(listed.pages).toEqual([])
    await expect(workspace.readPageBundle(botId, 'alerts')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })
  })

  it('blocks path traversal and symlink escapes into broker state/', async () => {
    const botId = 'bot:scn_sec'
    await workspace.writePagesManifest(botId, {
      schemaVersion: 1,
      pages: [{ id: 'panel', title: '面板', entry: 'index.html', order: 0 }],
    })
    await workspace.writePageFiles(botId, 'panel', { 'index.html': '<p>ok</p>' })

    const secretFile = join(root, 'state', 'secret.json')
    writeFileSync(secretFile, '{"token":"top-secret"}', 'utf8')

    // 路径穿越被拒
    await expect(workspace.readData(botId, '../state/secret.json')).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    })

    // data/ 符号链接逃逸到 state/ 被拒
    const wsDir = workspace.dirFor(botId)
    symlinkSync(secretFile, join(wsDir, 'data', 'leak.json'))
    await expect(workspace.readData(botId, 'leak.json')).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    })

    // ui/<pageId>/ 符号链接逃逸到 state/ 被拒
    symlinkSync(secretFile, join(wsDir, 'ui', 'panel', 'leak.json'))
    await expect(workspace.readPageBundle(botId, 'panel')).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    })
  })

  it('enforces bundle file count, file size, total size, and data extension/size budgets', async () => {
    const botId = 'bot:scn_budget'

    // 单文件 > 2 MiB 被拒
    await expect(
      workspace.writePageFiles(botId, 'big', {
        'index.html': Buffer.alloc(BOT_UI_MAX_BUNDLE_FILE_BYTES + 1, 'a'),
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })

    // 超过 32 文件被拒
    const tooManyFiles: Record<string, string> = {}
    for (let i = 0; i <= BOT_UI_MAX_BUNDLE_FILES; i += 1) {
      tooManyFiles[`f${i}.txt`] = 'x'
    }
    await expect(workspace.writePageFiles(botId, 'many', tooManyFiles)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    })

    // 单页总计 > 8 MiB 被拒（5 个 1.8 MiB 文件 = 9 MiB）
    const totalOverflow: Record<string, Buffer> = {}
    for (let i = 0; i < 5; i += 1) {
      totalOverflow[`chunk-${i}.txt`] = Buffer.alloc(1_800_000, 'b')
    }
    await expect(workspace.writePageFiles(botId, 'heavy', totalOverflow)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    })

    // data/ 非白名单扩展名被拒
    await expect(workspace.writeDataFile(botId, 'script.sh', 'echo hi')).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    })

    // data/ 超过 1 MiB 被拒
    await expect(
      workspace.writeDataFile(botId, 'huge.txt', 'a'.repeat(BOT_UI_MAX_DATA_FILE_BYTES + 1)),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })

    // 合法 data/ 读写通过
    await workspace.writeDataFile(botId, 'notes.md', '# Hello')
    const read = await workspace.readData(botId, 'notes.md')
    expect(read.ext).toBe('.md')
    expect(read.content).toBe('# Hello')
  })

  it('returns single-payload content without json for ~900 KB escaped JSON and rejects invalid JSON', async () => {
    const botId = 'bot:scn_large_json'
    const items = Array.from({ length: 14_000 }, (_, i) => ({
      id: i,
      text: `row-${i} "quoted" \\path\\to\\file\nline2`,
    }))
    const raw = JSON.stringify({ count: items.length, items })
    const rawBytes = Buffer.byteLength(raw, 'utf8')
    expect(rawBytes).toBeGreaterThan(850 * 1024)
    expect(rawBytes).toBeLessThan(BOT_UI_MAX_DATA_FILE_BYTES)

    await workspace.writeDataFile(botId, 'large.json', raw)
    const read = await workspace.readData(botId, 'large.json')
    expect(read.ext).toBe('.json')
    expect('json' in read).toBe(false)
    expect(read.content).toBe(raw)
    expect(read.sizeBytes).toBe(rawBytes)
    expect((JSON.parse(read.content) as { count: number }).count).toBe(items.length)

    // 损坏的 .json 文件仍被服务端拦截为 BAD_REQUEST
    const wsDir = workspace.dirFor(botId)
    writeFileSync(join(wsDir, 'data', 'broken.json'), '{"bad": ', 'utf8')
    await expect(workspace.readData(botId, 'broken.json')).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    })
  })

  it('bundles .pdf and common binary assets with base64 encoding and accurate MIME types', async () => {
    const botId = 'bot:scn_pdf_mime'
    await workspace.writePagesManifest(botId, {
      schemaVersion: 1,
      pages: [{ id: 'handbook', title: '手册', entry: 'index.html', order: 0 }],
    })
    const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF\n', 'utf8')
    const zipBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x01])
    const binBytes = Buffer.from([0xde, 0xad, 0xbe, 0xef])
    await workspace.writePageFiles(botId, 'handbook', {
      'index.html': '<a href="./guide.pdf">手册</a>',
      'guide.pdf': pdfBytes,
      'assets/archive.zip': zipBytes,
      'assets/audio.mp3': Buffer.from([0x49, 0x44, 0x33]),
      'assets/raw.bin': binBytes,
    })

    const { bundle } = await workspace.readPageBundle(botId, 'handbook')
    const pdfFile = bundle.files.find(f => f.path === 'guide.pdf')
    expect(pdfFile).toMatchObject({
      path: 'guide.pdf',
      mimeType: 'application/pdf',
      encoding: 'base64',
      sizeBytes: pdfBytes.byteLength,
    })
    expect(Buffer.from(pdfFile!.content, 'base64').equals(pdfBytes)).toBe(true)

    expect(bundle.files.find(f => f.path === 'assets/archive.zip')).toMatchObject({
      mimeType: 'application/zip',
      encoding: 'base64',
    })
    expect(bundle.files.find(f => f.path === 'assets/audio.mp3')).toMatchObject({
      mimeType: 'audio/mpeg',
      encoding: 'base64',
    })
    expect(bundle.files.find(f => f.path === 'assets/raw.bin')).toMatchObject({
      mimeType: 'application/octet-stream',
      encoding: 'base64',
    })
  })
})

import { createHash } from 'node:crypto'
import {
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  BOT_IDEA_IMAGE_DIR,
  CHAT_ATTACHMENT_DIR,
  FS_CHUNK_BYTES,
  MAX_CHAT_ATTACHMENT_BYTES,
  MAX_EDITABLE_FILE_BYTES,
  type BrokerEvtBody,
} from '@starhive/protocol'
import { afterEach, describe, expect, it } from 'vitest'

import { FsError, createFsManager, type FsManager, type FsManagerOptions } from './fs.js'
import { createFsUploadController, createFsWatchController } from './fsWatcherAndUploads.js'
import { silentLogger } from './log.js'
import { delay, waitFor } from './test-helpers.js'

const dirs: string[] = []

async function newDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'starhive-broker-fs-'))
  dirs.push(dir)
  return dir
}

function sha256(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

function b64(data: Buffer | string): string {
  return Buffer.from(data).toString('base64')
}

interface Harness {
  manager: FsManager
  events: BrokerEvtBody<'fs.changed'>[]
}

function createHarness(home: string, overrides: Partial<FsManagerOptions> = {}): Harness {
  const events: BrokerEvtBody<'fs.changed'>[] = []
  const manager = createFsManager({
    home,
    send: event => events.push(event),
    logger: silentLogger,
    watchDebounceMs: 20,
    ...overrides,
  })
  return { manager, events }
}

async function tempFiles(dir: string): Promise<string[]> {
  return (await readdir(dir)).filter(name => name.startsWith('.starhive-upload-'))
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

describe('fs.list / fs.stat', () => {
  it('目录优先、字典序，并识别 symlink', async () => {
    const dir = await newDir()
    await mkdir(join(dir, 'zdir'))
    await mkdir(join(dir, 'adir'))
    await writeFile(join(dir, 'b.txt'), 'b')
    await writeFile(join(dir, 'a.txt'), 'a')
    await symlink('a.txt', join(dir, 'link'))

    const { manager } = createHarness(dir)
    const { entries } = await manager.list({ path: dir })
    expect(entries.map(entry => `${entry.type}:${entry.name}`)).toEqual([
      'dir:adir',
      'dir:zdir',
      'file:a.txt',
      'file:b.txt',
      'symlink:link',
    ])
    expect(entries.find(entry => entry.name === 'link')?.size).toBe('a.txt'.length)
  })

  it('stat 返回权限位、sha256、大小与二进制标记', async () => {
    const dir = await newDir()
    const textPath = join(dir, 'text.txt')
    const binaryPath = join(dir, 'binary.bin')
    await writeFile(textPath, 'hello', { mode: 0o754 })
    await writeFile(binaryPath, Buffer.from([0x61, 0x00, 0x62]))

    const { manager } = createHarness(dir)
    const text = await manager.stat({ path: textPath })
    expect(text.type).toBe('file')
    expect(text.size).toBe(5)
    expect(text.mode & 0o777).toBe(0o754)
    expect(text.isBinary).toBe(false)
    expect(text.sha256).toBe(sha256('hello'))

    const binary = await manager.stat({ path: binaryPath })
    expect(binary.isBinary).toBe(true)
  })

  it('超过可编辑上限的常规文件不计算 sha256', async () => {
    const dir = await newDir()
    const path = join(dir, 'large.bin')
    const handle = await open(path, 'w')
    try {
      await handle.truncate(MAX_EDITABLE_FILE_BYTES + 1)
    } finally {
      await handle.close()
    }

    const { manager } = createHarness(dir)
    const info = await manager.stat({ path })
    expect(info.size).toBe(MAX_EDITABLE_FILE_BYTES + 1)
    expect(info.sha256).toBeUndefined()
  })

  it('不存在的路径返回 NOT_FOUND', async () => {
    const dir = await newDir()
    const { manager } = createHarness(dir)
    await expect(manager.list({ path: join(dir, 'missing') })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })
  })
})

describe('fs.read', () => {
  it('默认按 FS_CHUNK_BYTES 分块，offset/length 与 eof 正确', async () => {
    const dir = await newDir()
    const path = join(dir, 'data.bin')
    const content = Buffer.alloc(FS_CHUNK_BYTES + 1024)
    for (let index = 0; index < content.length; index += 1) content[index] = index % 251
    await writeFile(path, content)

    const { manager } = createHarness(dir)
    const first = await manager.read({ path })
    expect(first.totalSize).toBe(content.length)
    expect(first.eof).toBe(false)
    expect(Buffer.from(first.data, 'base64').equals(content.subarray(0, FS_CHUNK_BYTES))).toBe(true)

    const second = await manager.read({ path, offset: FS_CHUNK_BYTES })
    expect(second.eof).toBe(true)
    expect(Buffer.from(second.data, 'base64').equals(content.subarray(FS_CHUNK_BYTES))).toBe(true)

    const middle = await manager.read({ path, offset: 100, length: 50 })
    expect(Buffer.from(middle.data, 'base64').equals(content.subarray(100, 150))).toBe(true)
    expect(middle.eof).toBe(false)
  })

  it('offset 越过文件尾返回空块且 eof', async () => {
    const dir = await newDir()
    const path = join(dir, 'tiny.txt')
    await writeFile(path, 'abc')
    const { manager } = createHarness(dir)
    const chunk = await manager.read({ path, offset: 100 })
    expect(chunk).toEqual({ data: '', eof: true, totalSize: 3 })
  })
})

describe('fs.write* 原子保存', () => {
  it('新建文件：begin → chunk → commit 写入内容并返回 sha256/mtime', async () => {
    const dir = await newDir()
    const path = join(dir, 'new.txt')
    const { manager } = createHarness(dir)

    const { uploadId } = await manager.writeBegin({ path, baseSha256: null, size: 5 })
    expect(await tempFiles(dir)).toHaveLength(1)
    await manager.writeChunk({ uploadId, offset: 0, data: b64('hello') })
    const result = await manager.writeCommit({ uploadId })

    expect(await readFile(path, 'utf8')).toBe('hello')
    expect(result.sha256).toBe(sha256('hello'))
    expect(result.mtimeMs).toBeGreaterThan(0)
    expect(await tempFiles(dir)).toHaveLength(0)
  })

  it('baseSha256 不匹配时返回 CONFLICT、保留原文件并删除临时文件', async () => {
    const dir = await newDir()
    const path = join(dir, 'conflict.txt')
    await writeFile(path, 'old')
    const { manager } = createHarness(dir)

    const baseSha256 = sha256('old')
    const { uploadId } = await manager.writeBegin({ path, baseSha256, size: 3 })
    await manager.writeChunk({ uploadId, offset: 0, data: b64('new') })
    await writeFile(path, 'edited-by-someone-else')

    await expect(manager.writeCommit({ uploadId })).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(await readFile(path, 'utf8')).toBe('edited-by-someone-else')
    expect(await tempFiles(dir)).toHaveLength(0)
    expect(manager.activeUploads()).toBe(0)
  })

  it('baseSha256 为 null 但目标已存在时返回 CONFLICT', async () => {
    const dir = await newDir()
    const path = join(dir, 'exists.txt')
    await writeFile(path, 'existing')
    const { manager } = createHarness(dir)

    const { uploadId } = await manager.writeBegin({ path, baseSha256: null, size: 1 })
    await manager.writeChunk({ uploadId, offset: 0, data: b64('x') })
    await expect(manager.writeCommit({ uploadId })).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(await readFile(path, 'utf8')).toBe('existing')
  })

  it('保存成功且保留已有文件的权限位（模拟生产 UMask=0077）', async () => {
    const dir = await newDir()
    const path = join(dir, 'script.sh')
    await writeFile(path, '#!/bin/sh\n', { mode: 0o755 })

    const previousUmask = process.umask(0o077)
    try {
      const { manager } = createHarness(dir)
      const { uploadId } = await manager.writeBegin({
        path,
        baseSha256: sha256('#!/bin/sh\n'),
        size: 4,
      })
      await manager.writeChunk({ uploadId, offset: 0, data: b64('echo') })
      await manager.writeCommit({ uploadId })
      expect((await readFile(path, 'utf8'))).toBe('echo')
      expect((await stat(path)).mode & 0o777).toBe(0o755)
    } finally {
      process.umask(previousUmask)
    }
  })

  it('chunk 顺序错误与超出声明大小被拒绝', async () => {
    const dir = await newDir()
    const path = join(dir, 'a.txt')
    const { manager } = createHarness(dir)
    const { uploadId } = await manager.writeBegin({ path, baseSha256: null, size: 2 })

    await expect(
      manager.writeChunk({ uploadId, offset: 1, data: b64('a') }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    await manager.writeChunk({ uploadId, offset: 0, data: b64('ab') })
    await expect(
      manager.writeChunk({ uploadId, offset: 2, data: b64('c') }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    await manager.writeAbort({ uploadId })
  })

  it('并发上传上限与 TTL 清理', async () => {
    const dir = await newDir()
    const { manager } = createHarness(dir, { maxUploads: 1, uploadTtlMs: 40 })
    const first = await manager.writeBegin({
      path: join(dir, 'one.txt'),
      baseSha256: null,
      size: 1,
    })
    await expect(
      manager.writeBegin({ path: join(dir, 'two.txt'), baseSha256: null, size: 1 }),
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })

    await waitFor(
      async () => ((await tempFiles(dir)).length === 0 ? true : undefined),
      2_000,
      'upload temp expiry',
    )
    await expect(
      manager.writeChunk({ uploadId: first.uploadId, offset: 0, data: b64('x') }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('purpose=attachment 允许最高 25 MiB 且严格限制在受控附件缓存目录内', async () => {
    const home = await newDir()
    const attachDir = join(home, CHAT_ATTACHMENT_DIR, 'chat-1')
    const ideaDir = join(home, BOT_IDEA_IMAGE_DIR, 'bot-1')
    const stateDir = join(home, '.local', 'share', 'starhive-broker2', 'state')
    await mkdir(attachDir, { recursive: true })
    await mkdir(ideaDir, { recursive: true })
    await mkdir(stateDir, { recursive: true })
    const { manager } = createHarness(home)

    // editor 模式仍受 8 MiB 限制
    await expect(
      manager.writeBegin({
        path: join(attachDir, 'too-big-editor.txt'),
        baseSha256: null,
        size: MAX_EDITABLE_FILE_BYTES + 1,
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })

    // attachment 模式在受控缓存目录内允许 > 8 MiB 且 <= 25 MiB
    const bigBegin = await manager.writeBegin({
      path: join(attachDir, 'big.pdf'),
      baseSha256: null,
      size: MAX_CHAT_ATTACHMENT_BYTES,
      purpose: 'attachment',
    })
    await manager.writeAbort({ uploadId: bigBegin.uploadId })

    const ideaBegin = await manager.writeBegin({
      path: join(ideaDir, 'pic.png'),
      baseSha256: null,
      size: MAX_EDITABLE_FILE_BYTES + 1024,
      purpose: 'attachment',
    })
    await manager.writeAbort({ uploadId: ideaBegin.uploadId })

    // attachment 模式超过 25 MiB 拒绝
    await expect(
      manager.writeBegin({
        path: join(attachDir, 'over.bin'),
        baseSha256: null,
        size: MAX_CHAT_ATTACHMENT_BYTES + 1,
        purpose: 'attachment',
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })

    // 严禁借 purpose=attachment 写任意目录、state 目录或经 symlink 逃逸
    await expect(
      manager.writeBegin({
        path: join(home, 'arbitrary.bin'),
        baseSha256: null,
        size: 16,
        purpose: 'attachment',
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })

    await expect(
      manager.writeBegin({
        path: join(stateDir, 'leak.bin'),
        baseSha256: null,
        size: 16,
        purpose: 'attachment',
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })

    const escapeLink = join(attachDir, 'escape-dir')
    await symlink(home, escapeLink)
    await expect(
      manager.writeBegin({
        path: join(escapeLink, 'pwned.bin'),
        baseSha256: null,
        size: 16,
        purpose: 'attachment',
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
  })

  it('writeBegin 后目标文件被替换为指向 deniedRoots 的 symlink：拒绝提交且不修改敏感文件并清理临时文件', async () => {
    const home = await newDir()
    const workDir = join(home, 'work')
    const stateDir = join(home, '.local', 'share', 'starhive-broker2', 'state')
    await mkdir(workDir, { recursive: true })
    await mkdir(stateDir, { recursive: true })

    const targetPath = join(workDir, 'note.txt')
    const secretFile = join(stateDir, 'identity.json')
    await writeFile(targetPath, 'original')
    await writeFile(secretFile, '{"secret":"keep"}')

    const { manager } = createHarness(home)
    const { uploadId } = await manager.writeBegin({
      path: targetPath,
      baseSha256: sha256('original'),
      size: 7,
    })
    await manager.writeChunk({ uploadId, offset: 0, data: b64('hacked!') })

    // 模拟 TOCTOU：在 writeBegin 与 writeCommit 之间把目标文件替换为指向敏感文件的 symlink
    await rm(targetPath)
    await symlink(secretFile, targetPath)

    await expect(manager.writeCommit({ uploadId })).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(await readFile(secretFile, 'utf8')).toBe('{"secret":"keep"}')
    expect(await tempFiles(workDir)).toEqual([])
    expect(manager.activeUploads()).toBe(0)
  })

  it('writeBegin 后父目录被替换为指向 deniedRoots 或其他目录的 symlink：拒绝提交且不落盘', async () => {
    const home = await newDir()
    const workDir = join(home, 'work')
    const backupDir = join(home, 'work-moved')
    const otherDir = join(home, 'other')
    const stateDir = join(home, '.local', 'share', 'starhive-broker2', 'state')
    await mkdir(workDir, { recursive: true })
    await mkdir(otherDir, { recursive: true })
    await mkdir(stateDir, { recursive: true })

    const targetPath = join(workDir, 'injected.txt')
    const { manager } = createHarness(home)

    // 场景 1：父目录被替换为指向 deniedRoots 的 symlink
    const first = await manager.writeBegin({ path: targetPath, baseSha256: null, size: 7 })
    await manager.writeChunk({ uploadId: first.uploadId, offset: 0, data: b64('payload') })
    await rename(workDir, backupDir)
    await symlink(stateDir, workDir)

    await expect(manager.writeCommit({ uploadId: first.uploadId })).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    })
    await expect(stat(join(stateDir, 'injected.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(manager.activeUploads()).toBe(0)

    // 场景 2：父目录被替换为指向另一个非敏感目录的 symlink（命中 dirRealpath 变更校验）
    await rm(workDir)
    await rename(backupDir, workDir)
    const second = await manager.writeBegin({ path: targetPath, baseSha256: null, size: 7 })
    await manager.writeChunk({ uploadId: second.uploadId, offset: 0, data: b64('payload') })
    await rename(workDir, backupDir)
    await symlink(otherDir, workDir)

    await expect(manager.writeCommit({ uploadId: second.uploadId })).rejects.toMatchObject({
      code: 'CONFLICT',
    })
    await expect(stat(join(otherDir, 'injected.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(manager.activeUploads()).toBe(0)
  })
})

describe('fs.mkdir / fs.rename / fs.delete', () => {
  it('递归建目录、重命名、递归删除', async () => {
    const dir = await newDir()
    const { manager } = createHarness(dir)
    const nested = join(dir, 'a', 'b', 'c')

    await expect(manager.mkdir({ path: nested })).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await manager.mkdir({ path: nested, recursive: true })
    await writeFile(join(nested, 'file.txt'), 'x')

    const renamed = join(dir, 'moved')
    await manager.rename({ from: join(dir, 'a'), to: renamed })
    expect((await readdir(renamed)).includes('b')).toBe(true)

    await expect(manager.delete({ path: renamed })).rejects.toMatchObject({ code: 'CONFLICT' })
    await manager.delete({ path: renamed, recursive: true })
    await expect(stat(renamed)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

describe('fs.watch', () => {
  it('文件修改经防抖后推送 modified，unwatch 后不再推送', async () => {
    const dir = await newDir()
    const path = join(dir, 'watched.txt')
    await writeFile(path, 'one')
    const { manager, events } = createHarness(dir)

    const { watchId } = await manager.watch({ path })
    await writeFile(path, 'two')
    await delay(5)
    await writeFile(path, 'three')

    const event = await waitFor(() => events[0], 2_000, 'fs.changed')
    expect(event).toMatchObject({ watchId, path, kind: 'modified' })
    expect(events.length).toBe(1)

    expect(manager.unwatch(watchId)).toBe(true)
    await writeFile(path, 'four')
    await delay(150)
    expect(events).toHaveLength(1)
  })

  it('文件被 rename 覆盖后仍能收到后续外部修改', async () => {
    const dir = await newDir()
    const path = join(dir, 'atomic.txt')
    await writeFile(path, 'one')
    const { manager, events } = createHarness(dir)
    const { watchId } = await manager.watch({ path })

    // 编辑器保存：同目录临时文件 + rename 覆盖目标，不能因此丢掉 watcher。
    const temp = join(dir, '.starhive-upload-test.tmp')
    await writeFile(temp, 'two')
    await rename(temp, path)
    await waitFor(() => events.length > 0, 2_000, 'rename 覆盖事件')
    events.length = 0

    await writeFile(path, 'three')
    const event = await waitFor(() => events[0], 2_000, '覆盖后的外部修改')
    expect(event).toMatchObject({ watchId, path })
    expect(['modified', 'renamed']).toContain(event.kind)
  })

  it('目录 watch 兼容：新建文件报告 created', async () => {
    const dir = await newDir()
    const watchedDir = join(dir, 'dir')
    await mkdir(watchedDir)
    const { manager, events } = createHarness(dir)
    await manager.watch({ path: watchedDir })

    const created = join(watchedDir, 'new.txt')
    await writeFile(created, 'x')
    const event = await waitFor(() => events[0], 2_000, 'fs.changed created')
    expect(event).toMatchObject({ path: created, kind: 'created' })
  })

  it('达到上限返回明确错误，reset 关闭全部 watch', async () => {
    const dir = await newDir()
    const first = join(dir, 'first.txt')
    const second = join(dir, 'second.txt')
    await writeFile(first, 'a')
    await writeFile(second, 'b')
    const { manager, events } = createHarness(dir, { maxWatches: 1 })
    await manager.watch({ path: first })
    await expect(manager.watch({ path: second })).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    expect(manager.activeWatches()).toBe(1)

    await manager.reset()
    expect(manager.activeWatches()).toBe(0)
    await writeFile(first, 'changed')
    await delay(120)
    expect(events).toHaveLength(0)
  })
})

describe('fs.reset 清理未提交上传', () => {
  it('关闭句柄并删除临时文件，之后 uploadId 失效', async () => {
    const dir = await newDir()
    const path = join(dir, 'pending.txt')
    const { manager } = createHarness(dir)
    const { uploadId } = await manager.writeBegin({ path, baseSha256: null, size: 3 })
    await manager.writeChunk({ uploadId, offset: 0, data: b64('abc') })
    expect(await tempFiles(dir)).toHaveLength(1)

    await manager.reset()
    expect(await tempFiles(dir)).toHaveLength(0)
    expect(manager.activeUploads()).toBe(0)
    await expect(manager.writeCommit({ uploadId })).rejects.toBeInstanceOf(FsError)
    await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('aborts in-flight watch/writeBegin on concurrent reset without leaking handles or temp files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'starhive-fs-race-'))
    try {
      const targetFile = join(dir, 'sample.txt')
      await writeFile(targetFile, 'hello', 'utf8')

      let releaseWatchGate!: () => void
      const watchGate = new Promise<void>(resolve => {
        releaseWatchGate = resolve
      })
      const watchCtrl = createFsWatchController({
        resolvePath: p => p,
        assertPathAllowed: async () => {
          await watchGate
        },
        send: () => {},
        watchDebounceMs: 20,
        maxWatches: 8,
        logger: silentLogger,
      })

      const watchPromise = watchCtrl.watch({ path: targetFile })
      watchCtrl.reset()
      releaseWatchGate()
      await expect(watchPromise).rejects.toThrow(/会话已关闭/)
      expect(watchCtrl.activeCount()).toBe(0)

      let releaseUploadGate!: () => void
      const uploadGate = new Promise<void>(resolve => {
        releaseUploadGate = resolve
      })
      const uploadCtrl = createFsUploadController({
        resolvePath: p => p,
        assertPathAllowed: async () => {
          await uploadGate
        },
        uploadTtlMs: 5_000,
        maxUploads: 4,
        logger: silentLogger,
      })
      const uploadPromise = uploadCtrl.writeBegin({
        path: join(dir, 'new.txt'),
        size: 5,
        baseSha256: null,
      })
      await uploadCtrl.reset()
      releaseUploadGate()
      await expect(uploadPromise).rejects.toThrow(/会话已关闭/)
      expect(uploadCtrl.activeCount()).toBe(0)
      expect((await readdir(dir)).filter(f => f.startsWith('.starhive-upload-'))).toEqual([])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('enforces maxUploads under concurrent writeBegin without leaking temp files or reservations', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'starhive-fs-maxuploads-'))
    const maxUploads = 3
    let releaseGate!: () => void
    const gate = new Promise<void>(resolve => {
      releaseGate = resolve
    })
    const uploadCtrl = createFsUploadController({
      resolvePath: p => p,
      assertPathAllowed: async () => {
        await gate
      },
      uploadTtlMs: 5_000,
      maxUploads,
      logger: silentLogger,
    })
    try {
      const promises = Array.from({ length: maxUploads + 4 }, (_, i) =>
        uploadCtrl.writeBegin({
          path: join(dir, `file-${i}.txt`),
          size: 4,
          baseSha256: null,
        }),
      )
      releaseGate()
      const results = await Promise.allSettled(promises)
      const succeeded = results.filter(
        (r): r is PromiseFulfilledResult<{ uploadId: string }> => r.status === 'fulfilled',
      )
      const rejected = results.filter(
        (r): r is PromiseRejectedResult => r.status === 'rejected',
      )

      expect(succeeded).toHaveLength(maxUploads)
      expect(rejected).toHaveLength(4)
      for (const r of rejected) {
        expect(r.reason).toBeInstanceOf(FsError)
        expect((r.reason as FsError).code).toBe('SERVICE_UNAVAILABLE')
      }
      expect(uploadCtrl.activeCount()).toBe(maxUploads)
      expect((await readdir(dir)).filter(f => f.startsWith('.starhive-upload-'))).toHaveLength(
        maxUploads,
      )

      // 释放其中一个上传后，计数准确回落，允许新的 writeBegin 成功
      await uploadCtrl.writeAbort({ uploadId: succeeded[0]!.value.uploadId })
      const extra = await uploadCtrl.writeBegin({
        path: join(dir, 'extra.txt'),
        size: 4,
        baseSha256: null,
      })
      expect(extra.uploadId).toMatch(/^u-/)
      expect(uploadCtrl.activeCount()).toBe(maxUploads)

      await uploadCtrl.reset()
      expect(uploadCtrl.activeCount()).toBe(0)
      expect((await readdir(dir)).filter(f => f.startsWith('.starhive-upload-'))).toEqual([])
    } finally {
      await uploadCtrl.reset()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('同 uploadId 同 offset 并发 writeChunk 拒绝重叠写入且不损坏校验和', async () => {
    const dir = await newDir()
    const target = join(dir, 'concurrent.txt')
    const { manager } = createHarness(dir)
    const { uploadId } = await manager.writeBegin({
      path: target,
      size: 10,
      baseSha256: null,
    })

    const results = await Promise.allSettled([
      manager.writeChunk({ uploadId, offset: 0, data: b64('hello') }),
      manager.writeChunk({ uploadId, offset: 0, data: b64('hello') }),
    ])
    const fulfilled = results.filter(r => r.status === 'fulfilled')
    const rejected = results.filter(r => r.status === 'rejected')
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ code: 'CONFLICT' })

    await manager.writeChunk({ uploadId, offset: 5, data: b64('world') })
    const committed = await manager.writeCommit({ uploadId })
    expect(committed.sha256).toBe(sha256('helloworld'))
    expect(await readFile(target, 'utf8')).toBe('helloworld')
  })

  it('同 uploadId 并发 writeCommit 与 TTL/abort 竞态：仅一次提交成功且不触发 hash 重复 digest 或误删临时文件', async () => {
    const dir = await newDir()
    const target = join(dir, 'commit-race.txt')
    const baseContent = 'old-content'
    await writeFile(target, baseContent, 'utf8')
    const { manager } = createHarness(dir, { uploadTtlMs: 80 })
    const { uploadId } = await manager.writeBegin({
      path: target,
      size: 11,
      baseSha256: sha256(baseContent),
    })
    await manager.writeChunk({ uploadId, offset: 0, data: b64('new-content') })

    // 首个 await 前即应独占移出 uploads 并清除 TTL，因此同步 activeUploads() 归零，并发 commit/abort 均报 NOT_FOUND。
    const firstCommit = manager.writeCommit({ uploadId })
    expect(manager.activeUploads()).toBe(0)
    const [res1, res2, abortRes] = await Promise.allSettled([
      firstCommit,
      manager.writeCommit({ uploadId }),
      manager.writeAbort({ uploadId }),
    ])

    expect(res1.status).toBe('fulfilled')
    if (res1.status === 'fulfilled') {
      expect(res1.value.sha256).toBe(sha256('new-content'))
    }
    expect(res2.status).toBe('rejected')
    expect((res2 as PromiseRejectedResult).reason).toMatchObject({ code: 'NOT_FOUND' })
    expect(abortRes.status).toBe('rejected')
    expect((abortRes as PromiseRejectedResult).reason).toMatchObject({ code: 'NOT_FOUND' })
    expect(await readFile(target, 'utf8')).toBe('new-content')
    expect(await tempFiles(dir)).toEqual([])
  })

  it('目录 watch 在异步初始化（含 readdir）期间遇 reset 立即中止且不泄漏 watcher', async () => {
    const dir = await newDir()
    const watchedDir = join(dir, 'watched-dir')
    await mkdir(watchedDir, { recursive: true })
    await writeFile(join(watchedDir, 'seed.txt'), 'seed', 'utf8')

    let releaseGate!: () => void
    const gate = new Promise<void>(resolve => {
      releaseGate = resolve
    })
    const watchCtrl = createFsWatchController({
      resolvePath: p => p,
      assertPathAllowed: async () => {
        await gate
      },
      send: () => {},
      watchDebounceMs: 20,
      maxWatches: 4,
      logger: silentLogger,
    })

    const watchPromise = watchCtrl.watch({ path: watchedDir })
    // 放行 assertPathAllowed 后立即在同一轮事件循环触发 reset，覆盖 lstat/readdir 期间竞态。
    releaseGate()
    await Promise.resolve()
    watchCtrl.reset()

    await expect(watchPromise).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
    expect(watchCtrl.activeCount()).toBe(0)
  })
})

describe('fs.rename / fs.delete 阻断敏感目录祖先逃逸', () => {
  it('禁止 rename 或 delete 包含 deniedRoots 的祖先目录及指向祖先的 symlink', async () => {
    const home = await newDir()
    const brokerRoot = join(home, '.local', 'share', 'starhive-broker2')
    const stateDir = join(brokerRoot, 'state')
    const secretFile = join(stateDir, 'identity.json')
    await mkdir(stateDir, { recursive: true })
    await writeFile(secretFile, '{"secret":true}')

    const siblingDir = join(brokerRoot, 'releases')
    await mkdir(siblingDir, { recursive: true })
    const ancestorLink = join(home, 'broker-link')
    await symlink(brokerRoot, ancestorLink)

    const { manager } = createHarness(home)

    for (const target of [brokerRoot, join(home, '.local', 'share'), join(home, '.local'), ancestorLink]) {
      await expect(
        manager.rename({ from: target, to: join(home, 'moved-away') }),
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
      await expect(
        manager.delete({ path: target, recursive: true }),
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    }

    // 敏感文件完好无损
    expect(await readFile(secretFile, 'utf8')).toBe('{"secret":true}')

    // 非祖先的兄弟目录仍允许正常 rename 与 delete
    const renamedSibling = join(brokerRoot, 'releases-old')
    await manager.rename({ from: siblingDir, to: renamedSibling })
    await manager.delete({ path: renamedSibling, recursive: true })
    await expect(stat(renamedSibling)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

describe('fs 只读放行 <stateDir>/chats/<chatId>/plan 安全边界', () => {
  it('允许对默认与自定义 stateDir 下的 plan 目录及子文件执行 stat / read / list / watch，同时拒绝所有写/删/重命名操作', async () => {
    const home = await newDir()
    const customBrokerRoot = await newDir()
    const defaultStateDir = join(home, '.local', 'share', 'starhive-broker2', 'state')
    const customStateDir = join(customBrokerRoot, 'state')

    for (const [stateDir, deniedRoots] of [
      [defaultStateDir, undefined],
      [customStateDir, [customStateDir]],
    ] as const) {
      const chatDir = join(stateDir, 'chats', 'chwzhshbw6mb')
      const planDir = join(chatDir, 'plan')
      const nestedDir = join(planDir, 'sub')
      const planFile = join(planDir, 'plan.md')
      const nestedFile = join(nestedDir, 'notes.md')
      await mkdir(nestedDir, { recursive: true })
      await writeFile(planFile, '# 方案文档\n')
      await writeFile(nestedFile, '细节补充')

      const { manager, events } = createHarness(
        home,
        deniedRoots !== undefined ? { deniedRoots } : {},
      )
      try {
        const listed = await manager.list({ path: planDir })
        expect(listed.entries.map(e => e.name)).toEqual(['sub', 'plan.md'])

        const st = await manager.stat({ path: planFile })
        expect(st.type).toBe('file')
        expect(st.size).toBe(Buffer.byteLength('# 方案文档\n'))

        const content = await manager.read({ path: planFile })
        expect(Buffer.from(content.data, 'base64').toString('utf8')).toBe('# 方案文档\n')

        const nestedContent = await manager.read({ path: nestedFile })
        expect(Buffer.from(nestedContent.data, 'base64').toString('utf8')).toBe('细节补充')

        const { watchId } = await manager.watch({ path: planFile })
        await writeFile(planFile, '# 方案文档 v2\n')
        const changed = await waitFor(() => events[0], 2_000, 'plan.md watch event')
        expect(changed).toMatchObject({ watchId, path: planFile, kind: 'modified' })
        expect(manager.unwatch(watchId)).toBe(true)

        // 写/删/重命名操作全部严格拒绝
        await expect(
          manager.writeBegin({ path: planFile, baseSha256: null, size: 4 }),
        ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
        await expect(
          manager.writeBegin({ path: join(planDir, 'new.md'), baseSha256: null, size: 4 }),
        ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
        await expect(
          manager.mkdir({ path: join(planDir, 'extra') }),
        ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
        await expect(
          manager.rename({ from: planFile, to: join(home, 'stolen-plan.md') }),
        ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
        await expect(
          manager.rename({ from: join(home, 'outside.md'), to: join(planDir, 'injected.md') }),
        ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
        await expect(
          manager.delete({ path: planFile }),
        ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
        await expect(
          manager.delete({ path: planDir, recursive: true }),
        ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
      } finally {
        await manager.reset()
      }
    }
  })

  it('严格拦截路径穿越、符号链接逃逸以及 stateDir 内其他敏感文件与非 state 敏感根目录', async () => {
    const home = await newDir()
    const stateDir = join(home, '.local', 'share', 'starhive-broker2', 'state')
    const chatDir = join(stateDir, 'chats', 'chat01')
    const planDir = join(chatDir, 'plan')
    const hostAgentsDir = join(stateDir, 'host-agents')
    const botsDir = join(stateDir, 'bots')
    const workspaceDir = join(stateDir, 'workspace')
    const netPlanDir = join(home, '.local', 'share', 'starhive-net', 'chats', 'chat01', 'plan')

    await mkdir(planDir, { recursive: true })
    await mkdir(hostAgentsDir, { recursive: true })
    await mkdir(botsDir, { recursive: true })
    await mkdir(workspaceDir, { recursive: true })
    await mkdir(netPlanDir, { recursive: true })

    const metaFile = join(chatDir, 'meta.json')
    const eventsFile = join(chatDir, 'events.jsonl')
    const hostSecret = join(hostAgentsDir, 'secret.json')
    const botSecret = join(botsDir, 'token.json')
    const wsFile = join(workspaceDir, 'note.txt')
    const netPlanFile = join(netPlanDir, 'plan.md')
    await writeFile(metaFile, '{"chatId":"chat01"}')
    await writeFile(eventsFile, '{}\n')
    await writeFile(hostSecret, '{"token":"secret"}')
    await writeFile(botSecret, '{"token":"bot"}')
    await writeFile(wsFile, 'ws')
    await writeFile(netPlanFile, 'should-not-read')

    // 1. plan 目录内的文件/目录 symlink 逃逸
    const escapeFileLink = join(planDir, 'escape-meta.md')
    const escapeDirLink = join(planDir, 'escape-host')
    await symlink(metaFile, escapeFileLink)
    await symlink(hostAgentsDir, escapeDirLink)

    // 2. plan 目录本身是 symlink 指向敏感目录
    const symlinkPlanChat = join(stateDir, 'chats', 'chat02')
    await mkdir(symlinkPlanChat, { recursive: true })
    const symlinkPlanDir = join(symlinkPlanChat, 'plan')
    await symlink(hostAgentsDir, symlinkPlanDir)

    // 3. 中间段 <chatId> 是指向 stateDir 内其他目录的 symlink（即使目标下存在名为 plan 的目录）
    await mkdir(join(hostAgentsDir, 'plan'), { recursive: true })
    await writeFile(join(hostAgentsDir, 'plan', 'secret.md'), 'top-secret')
    await symlink(hostAgentsDir, join(stateDir, 'chats', 'chat03'))

    const { manager } = createHarness(home)
    const forbiddenTargets = [
      // 同 chat 其他敏感文件与目录
      chatDir,
      metaFile,
      eventsFile,
      // state 下其他敏感目录
      hostSecret,
      botSecret,
      wsFile,
      // 路径穿越
      join(planDir, '..', 'meta.json'),
      join(planDir, 'sub', '..', '..', 'events.jsonl'),
      // symlink 逃逸（文件、目录、不存在子路径）
      escapeFileLink,
      escapeDirLink,
      join(escapeDirLink, 'secret.json'),
      join(escapeDirLink, 'nonexistent.md'),
      // plan 目录或中间段 <chatId> 被替换为 symlink
      join(symlinkPlanDir, 'secret.json'),
      join(stateDir, 'chats', 'chat03', 'plan', 'secret.md'),
      // 非 broker state 敏感根目录（starhive-net）
      netPlanFile,
    ]

    for (const target of forbiddenTargets) {
      await expect(manager.stat({ path: target })).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
      await expect(manager.read({ path: target })).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
      await expect(manager.watch({ path: target })).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    }
    await expect(manager.list({ path: chatDir })).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    await expect(manager.list({ path: escapeDirLink })).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    await expect(manager.list({ path: symlinkPlanDir })).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
  })
})

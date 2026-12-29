import { describe, expect, it } from 'vitest'

import {
  FS_CHUNK_BYTES,
  MAX_BASE64_CHUNK_CHARS,
  MAX_CHAT_ATTACHMENT_BYTES,
  MAX_EDITABLE_FILE_BYTES,
  MAX_FS_WATCHES_PER_DEVICE,
  fsReadBodySchema,
  fsReadResponseSchema,
  fsWatchBodySchema,
  fsWriteBeginBodySchema,
  uiFsWriteBeginBodySchema,
  parseBrokerFrame,
  parseBrokerResponse,
  parseUiFrame,
  parseUiResponse,
  type BrokerEvtOp,
  type BrokerReqOp,
  type UiEvtOp,
  type UiReqOp,
} from './index.js'

const sha = 'b'.repeat(64)
const mtimeMs = 1_700_000_000_000

interface ReqCase {
  op: BrokerReqOp
  body: unknown
  response: unknown
  invalid: unknown
}

const fsReqCases: ReqCase[] = [
  {
    op: 'fs.list',
    body: { path: '/home/user/project' },
    response: {
      entries: [
        { name: 'src', type: 'dir', size: 0, mtimeMs },
        { name: 'README.md', type: 'file', size: 120, mtimeMs },
        { name: 'link', type: 'symlink', size: 8, mtimeMs },
      ],
    },
    invalid: { path: '' },
  },
  {
    op: 'fs.stat',
    body: { path: '/home/user/project/README.md' },
    response: { type: 'file', size: 120, mtimeMs, mode: 0o644, isBinary: false, sha256: sha },
    invalid: { path: '/home/user/a', isBinary: 'no' },
  },
  {
    op: 'fs.read',
    body: { path: '/home/user/a.txt', offset: 0, length: 1024 },
    response: { data: 'aGVsbG8=', eof: false, totalSize: 120 },
    invalid: { path: '/home/user/a.txt', offset: -1 },
  },
  {
    op: 'fs.writeBegin',
    body: { path: '/home/user/a.txt', baseSha256: null, size: 120 },
    response: { uploadId: 'up-1' },
    invalid: { path: '/home/user/a.txt', baseSha256: 'nope', size: 1 },
  },
  {
    op: 'fs.writeChunk',
    body: { uploadId: 'up-1', offset: 0, data: 'aGVsbG8=' },
    response: {},
    invalid: { uploadId: 'up-1', offset: 0, data: 'not base64!' },
  },
  {
    op: 'fs.writeCommit',
    body: { uploadId: 'up-1' },
    response: { sha256: sha, mtimeMs },
    invalid: { uploadId: '' },
  },
  {
    op: 'fs.writeAbort',
    body: { uploadId: 'up-1' },
    response: {},
    invalid: { uploadId: 5 },
  },
  {
    op: 'fs.mkdir',
    body: { path: '/home/user/new-dir', recursive: true },
    response: {},
    invalid: { path: '/home/user/new-dir', recursive: 'yes' },
  },
  {
    op: 'fs.rename',
    body: { from: '/home/user/a.txt', to: '/home/user/b.txt' },
    response: {},
    invalid: { from: '/home/user/a.txt', to: '' },
  },
  {
    op: 'fs.delete',
    body: { path: '/home/user/b.txt', recursive: false },
    response: {},
    invalid: { path: '/home/user/b.txt', recursive: 1 },
  },
  {
    op: 'fs.watch',
    body: { path: '/home/user/a.txt' },
    response: { watchId: 'w-1' },
    invalid: { path: '' },
  },
  {
    op: 'fs.unwatch',
    body: { watchId: 'w-1' },
    response: {},
    invalid: { watchId: '' },
  },
]

interface EvtCase {
  op: BrokerEvtOp
  body: unknown
  invalid: unknown
}

const fsEvtCases: EvtCase[] = [
  {
    op: 'fs.changed',
    body: { watchId: 'w-1', path: '/home/user/a.txt', kind: 'modified' },
    invalid: { watchId: 'w-1', path: '/home/user/a.txt', kind: 'touched' },
  },
]

const reqFrame = (op: string, body: unknown, id: string | number = 1): unknown => ({ t: 'req', id, op, body })
const evtFrame = (op: string, body: unknown): unknown => ({ t: 'evt', op, body })
const resFrame = (id: string | number, body: unknown): unknown => ({ t: 'res', id, ok: true, body })
const withDevice = (body: unknown): Record<string, unknown> => ({
  deviceId: 'dev-1',
  ...(body as Record<string, unknown>),
})

describe.each(fsReqCases)('broker req $op', testCase => {
  it('接受合法请求与响应', () => {
    expect(parseBrokerFrame(JSON.stringify(reqFrame(testCase.op, testCase.body))).ok).toBe(true)
    const res = parseBrokerResponse(testCase.op, JSON.stringify(resFrame(9, testCase.response)))
    expect(res.ok).toBe(true)
  })

  it('拒绝非法 body 与多余字段', () => {
    expect(parseBrokerFrame(JSON.stringify(reqFrame(testCase.op, testCase.invalid))).ok).toBe(false)
    const extra = { ...(testCase.body as Record<string, unknown>), __extra: true }
    expect(parseBrokerFrame(JSON.stringify(reqFrame(testCase.op, extra))).ok).toBe(false)
  })
})

describe.each(fsReqCases)('ui req $op', testCase => {
  const uiOp = testCase.op as UiReqOp
  it('UI body 必须带 deviceId 且响应同构', () => {
    expect(parseUiFrame(JSON.stringify(reqFrame(uiOp, withDevice(testCase.body)))).ok).toBe(true)
    const res = parseUiResponse(uiOp, JSON.stringify(resFrame(9, testCase.response)))
    expect(res.ok).toBe(true)
    expect(parseUiFrame(JSON.stringify(reqFrame(uiOp, testCase.body))).ok).toBe(false)
    expect(
      parseUiFrame(JSON.stringify(reqFrame(uiOp, withDevice(testCase.invalid)))).ok,
    ).toBe(false)
  })
})

describe.each(fsEvtCases)('fs 事件 $op', testCase => {
  it('broker 事件与 UI 事件', () => {
    expect(parseBrokerFrame(JSON.stringify(evtFrame(testCase.op, testCase.body))).ok).toBe(true)
    expect(
      parseUiFrame(JSON.stringify(evtFrame(testCase.op as UiEvtOp, withDevice(testCase.body)))).ok,
    ).toBe(true)
    expect(parseBrokerFrame(JSON.stringify(evtFrame(testCase.op, testCase.invalid))).ok).toBe(false)
    expect(
      parseUiFrame(JSON.stringify(evtFrame(testCase.op as UiEvtOp, withDevice(testCase.invalid)))).ok,
    ).toBe(false)
  })
})

describe('fs 分块与上限', () => {
  it('base64 边界：恰好一个分块可接受，超出或非法编码被拒绝', () => {
    const atLimit = 'A'.repeat(MAX_BASE64_CHUNK_CHARS)
    expect(atLimit.length).toBe(MAX_BASE64_CHUNK_CHARS)
    expect(fsReadResponseSchema.safeParse({ data: atLimit, eof: false, totalSize: 1 }).success).toBe(
      true,
    )
    expect(
      fsReadResponseSchema.safeParse({ data: `${atLimit}AAAA`, eof: false, totalSize: 1 }).success,
    ).toBe(false)
    expect(fsReadResponseSchema.safeParse({ data: 'abc', eof: false, totalSize: 1 }).success).toBe(
      false,
    )
    expect(fsReadResponseSchema.safeParse({ data: '!!!!', eof: false, totalSize: 1 }).success).toBe(
      false,
    )
    expect(fsReadResponseSchema.safeParse({ data: '', eof: true, totalSize: 0 }).success).toBe(true)
    expect(fsReadResponseSchema.safeParse({ data: '++//', eof: false, totalSize: 3 }).success).toBe(
      true,
    )
    expect(fsReadResponseSchema.safeParse({ data: 'ab-c', eof: false, totalSize: 3 }).success).toBe(
      false,
    )
  })

  it('fs.read.length 不超过 FS_CHUNK_BYTES', () => {
    expect(fsReadBodySchema.safeParse({ path: '/a', length: FS_CHUNK_BYTES }).success).toBe(true)
    expect(fsReadBodySchema.safeParse({ path: '/a', length: FS_CHUNK_BYTES + 1 }).success).toBe(false)
    expect(fsReadBodySchema.safeParse({ path: '/a' }).success).toBe(true)
  })

  it('写入大小上限与空分块（editor 8 MiB / attachment 25 MiB）', () => {
    expect(
      fsWriteBeginBodySchema.safeParse({
        path: '/a',
        baseSha256: null,
        size: MAX_EDITABLE_FILE_BYTES,
      }).success,
    ).toBe(true)
    expect(
      fsWriteBeginBodySchema.safeParse({
        path: '/a',
        baseSha256: null,
        size: MAX_EDITABLE_FILE_BYTES + 1,
      }).success,
    ).toBe(false)
    expect(
      fsWriteBeginBodySchema.safeParse({
        path: '/a',
        baseSha256: null,
        size: MAX_EDITABLE_FILE_BYTES + 1,
        purpose: 'editor',
      }).success,
    ).toBe(false)
    expect(
      fsWriteBeginBodySchema.safeParse({
        path: '~/.cache/starhive/chat-attachments/s1/big.pdf',
        baseSha256: null,
        size: MAX_CHAT_ATTACHMENT_BYTES,
        purpose: 'attachment',
      }).success,
    ).toBe(true)
    expect(
      fsWriteBeginBodySchema.safeParse({
        path: '~/.cache/starhive/chat-attachments/s1/huge.pdf',
        baseSha256: null,
        size: MAX_CHAT_ATTACHMENT_BYTES + 1,
        purpose: 'attachment',
      }).success,
    ).toBe(false)
    expect(
      uiFsWriteBeginBodySchema.safeParse({
        deviceId: 'dev-1',
        path: '~/.cache/starhive/chat-attachments/s1/big.pdf',
        baseSha256: null,
        size: MAX_CHAT_ATTACHMENT_BYTES,
        purpose: 'attachment',
      }).success,
    ).toBe(true)
    expect(
      uiFsWriteBeginBodySchema.safeParse({
        deviceId: 'dev-1',
        path: '/a',
        baseSha256: null,
        size: MAX_EDITABLE_FILE_BYTES + 1,
      }).success,
    ).toBe(false)
    const chunk = (data: string): unknown => ({ uploadId: 'u', offset: 0, data })
    expect(parseBrokerFrame(JSON.stringify(reqFrame('fs.writeChunk', chunk('')))).ok).toBe(false)
  })

  it('路径与 watch 上限常量', () => {
    expect(fsWatchBodySchema.safeParse({ path: 'x'.repeat(4096) }).success).toBe(true)
    expect(fsWatchBodySchema.safeParse({ path: 'x'.repeat(4097) }).success).toBe(false)
    expect(MAX_FS_WATCHES_PER_DEVICE).toBe(64)
  })
})

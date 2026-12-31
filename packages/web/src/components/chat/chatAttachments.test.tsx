import {
  FS_CHUNK_BYTES,
  MAX_CHAT_ATTACHMENT_BYTES,
  MAX_CHAT_ATTACHMENTS_PER_MESSAGE,
  MAX_CHAT_ATTACHMENTS_TOTAL_BYTES,
  type ChatAttachment,
} from '@starhive/protocol'
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { FsGitClient } from '../../conn/fsGitClient'
import type { ConnChannelHost } from '../../conn/types'
import type { UiConnection } from '../../conn/UiConnection'
import {
  chatAttachmentPath,
  filesFromClipboard,
  formatAttachmentSize,
  isSafeRasterImageFile,
  isTextPreviewableAttachment,
  isUploadedAttachmentStoragePath,
  sanitizeAttachmentFilename,
  useChatAttachments,
} from './chatAttachments'
import { FileAttachmentCard } from './FileAttachmentCard'
import { UserMessage } from './UserMessage'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('FsGitClient.uploadAttachmentFile', () => {
  it('streams chunks via Blob.slice with purpose=attachment and reports progress without calling whole-file arrayBuffer', async () => {
    const requests: Array<{ type: string; body: Record<string, unknown> }> = []
    const host: ConnChannelHost = {
      request: vi.fn(async (type: string, body: Record<string, unknown>) => {
        requests.push({ type, body })
        if (type === 'fs.writeBegin') return { uploadId: 'up-1' }
        if (type === 'fs.writeCommit') return { sha256: 'abc', mtimeMs: 123 }
        return {}
      }) as unknown as ConnChannelHost['request'],
      isOpen: () => true,
      connGen: () => 1,
      emit: vi.fn(),
    }

    const totalSize = FS_CHUNK_BYTES + 1024
    const payload = new Uint8Array(totalSize)
    payload.fill(0x41)
    const blob = new Blob([payload], { type: 'application/pdf' })
    const wholeArrayBufferSpy = vi.spyOn(blob, 'arrayBuffer')
    const sliceSpy = vi.spyOn(blob, 'slice')

    const progress: Array<[number, number]> = []
    const client = new FsGitClient(host)
    const res = await client.uploadAttachmentFile(
      'dev-1',
      '/home/u/.cache/starhive/chat-attachments/c1/doc.pdf',
      blob,
      (loaded, total) => progress.push([loaded, total]),
    )

    expect(res).toEqual({ sha256: 'abc', mtimeMs: 123 })
    expect(wholeArrayBufferSpy).not.toHaveBeenCalled()
    expect(sliceSpy).toHaveBeenCalledTimes(2)
    expect(sliceSpy).toHaveBeenNthCalledWith(1, 0, FS_CHUNK_BYTES)
    expect(sliceSpy).toHaveBeenNthCalledWith(2, FS_CHUNK_BYTES, totalSize)
    expect(requests[0]).toEqual({
      type: 'fs.writeBegin',
      body: {
        deviceId: 'dev-1',
        path: '/home/u/.cache/starhive/chat-attachments/c1/doc.pdf',
        baseSha256: null,
        size: totalSize,
        purpose: 'attachment',
      },
    })
    expect(requests.filter(r => r.type === 'fs.writeChunk')).toHaveLength(2)
    expect(requests[requests.length - 1]?.type).toBe('fs.writeCommit')
    expect(progress).toEqual([
      [FS_CHUNK_BYTES, totalSize],
      [totalSize, totalSize],
    ])
  })

  it('rejects files exceeding 25 MiB and aborts on chunk error', async () => {
    const req = vi.fn(async (type: string) => {
      if (type === 'fs.writeBegin') return { uploadId: 'up-err' }
      if (type === 'fs.writeChunk') throw new Error('disk full')
      return {}
    })
    const host: ConnChannelHost = {
      request: req as unknown as ConnChannelHost['request'],
      isOpen: () => true,
      connGen: () => 1,
      emit: vi.fn(),
    }
    const client = new FsGitClient(host)

    const oversized = { size: MAX_CHAT_ATTACHMENT_BYTES + 1, slice: vi.fn() } as unknown as Blob
    await expect(client.uploadAttachmentFile('dev-1', '/tmp/big.bin', oversized)).rejects.toThrow(
      'file is too large to upload',
    )
    expect(req).not.toHaveBeenCalled()

    const small = new Blob(['hello'], { type: 'text/plain' })
    await expect(client.uploadAttachmentFile('dev-1', '/tmp/a.txt', small)).rejects.toThrow('disk full')
    expect(req).toHaveBeenCalledWith('fs.writeAbort', { deviceId: 'dev-1', uploadId: 'up-err' })
  })
})

describe('chatAttachments helpers & useChatAttachments', () => {
  it('classifies SVG as general attachment (not safe raster image) and sanitizes filenames', () => {
    expect(isSafeRasterImageFile({ type: 'image/png' })).toBe(true)
    expect(isSafeRasterImageFile({ type: 'image/webp' })).toBe(true)
    expect(isSafeRasterImageFile({ type: 'image/svg+xml' })).toBe(false)
    expect(isSafeRasterImageFile({ type: 'application/pdf' })).toBe(false)
    expect(isSafeRasterImageFile({ type: '' })).toBe(false)

    expect(sanitizeAttachmentFilename('../../evil/path/report (1).pdf')).toBe('report_1_.pdf')
    expect(sanitizeAttachmentFilename('Makefile')).toBe('Makefile')
    expect(formatAttachmentSize(512)).toBe('512 B')
    expect(formatAttachmentSize(2048)).toBe('2.0 KB')
    expect(formatAttachmentSize(3 * 1024 * 1024)).toBe('3.0 MB')
    expect(isTextPreviewableAttachment('/tmp/icon.svg', 'image/svg+xml')).toBe(true)
    expect(isTextPreviewableAttachment('/tmp/page.html', 'text/html')).toBe(true)
    expect(isTextPreviewableAttachment('/tmp/spec.pdf', 'application/pdf')).toBe(false)
    expect(isUploadedAttachmentStoragePath('/home/u/.cache/starhive/chat-attachments/c1/a.html')).toBe(true)
    expect(chatAttachmentPath('/home/u', 'chat-1', 'spec.pdf', 1000, 'abcd')).toBe(
      '/home/u/.cache/starhive/chat-attachments/chat-1/rs-abcd-spec.pdf',
    )
  })

  it('filesFromClipboard preserves non-empty text paste and extracts general files when text is empty', () => {
    const pdf = new File(['%PDF'], 'spec.pdf', { type: 'application/pdf' })
    const withText = {
      getData: (t: string) => (t === 'text/plain' ? 'hello' : ''),
      items: [{ kind: 'file', type: 'application/pdf', getAsFile: () => pdf }],
      files: [pdf],
    } as unknown as DataTransfer
    expect(filesFromClipboard(withText)).toEqual([])

    const fileOnly = {
      getData: () => '',
      items: [{ kind: 'file', type: 'application/pdf', getAsFile: () => pdf }],
      files: [pdf],
    } as unknown as DataTransfer
    expect(filesFromClipboard(fileOnly)).toEqual([pdf])
  })

  it('uploads SVG and PDF as kind=attachment via uploadAttachmentFile and enforces size/count limits', async () => {
    const makeDirectory = vi.fn(async () => undefined)
    const uploadAttachmentFile = vi.fn(
      async (
        _dev: string,
        _path: string,
        file: Blob,
        onProgress?: (loaded: number, total: number) => void,
      ) => {
        onProgress?.(file.size, file.size)
        return { sha256: 'sha', mtimeMs: 1 }
      },
    )
    const connection = {
      makeDirectory,
      uploadAttachmentFile,
      writeFileBytes: vi.fn(),
    } as unknown as UiConnection
    const onNotice = vi.fn()

    const { result } = renderHook(() =>
      useChatAttachments({
        connection,
        deviceId: 'dev-1',
        chatId: 'chat-42',
        home: '/home/u',
        onNotice,
      }),
    )

    const svg = new File(['<svg><script>alert(1)</script></svg>'], 'xss.svg', {
      type: 'image/svg+xml',
    })
    const pdf = new File(['%PDF-1.7'], 'report.pdf', { type: 'application/pdf' })
    const huge = { name: 'huge.bin', size: MAX_CHAT_ATTACHMENT_BYTES + 1, type: 'application/octet-stream' } as File

    act(() => {
      result.current.add([svg, pdf, huge])
    })

    expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('25 MiB'))
    await waitFor(() => {
      expect(result.current.uploading).toBe(false)
      expect(result.current.attachments).toHaveLength(2)
    })

    expect(result.current.items[0]?.kind).toBe('attachment')
    expect(result.current.items[0]?.previewUrl).toBeUndefined()
    expect(result.current.attachments[0]).toMatchObject({
      kind: 'attachment',
      name: 'xss.svg',
      mimeType: 'image/svg+xml',
    })
    expect(result.current.attachments[0]?.path).toContain('/home/u/.cache/starhive/chat-attachments/chat-42/')
    expect(result.current.attachments[1]).toMatchObject({
      kind: 'attachment',
      name: 'report.pdf',
      mimeType: 'application/pdf',
    })
    expect(uploadAttachmentFile).toHaveBeenCalledTimes(2)

    // Cumulative 50 MiB check + max 8 count check
    const twentyMiB1 = { name: 'a.bin', size: 20 * 1024 * 1024, type: 'application/octet-stream' } as File
    const twentyMiB2 = { name: 'b.bin', size: 20 * 1024 * 1024, type: 'application/octet-stream' } as File
    const twentyMiB3 = { name: 'c.bin', size: 20 * 1024 * 1024, type: 'application/octet-stream' } as File
    expect(twentyMiB1.size + twentyMiB2.size + twentyMiB3.size).toBeGreaterThan(MAX_CHAT_ATTACHMENTS_TOTAL_BYTES)
    act(() => {
      result.current.add([twentyMiB1, twentyMiB2, twentyMiB3])
    })
    expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('50 MiB'))

    // Exceed max 8 attachments
    const extras = Array.from({ length: MAX_CHAT_ATTACHMENTS_PER_MESSAGE }, (_, i) =>
      new File(['x'], `f${i}.txt`, { type: 'text/plain' }),
    )
    act(() => {
      result.current.add(extras)
    })
    expect(onNotice).toHaveBeenCalledWith(expect.stringContaining(`${MAX_CHAT_ATTACHMENTS_PER_MESSAGE}`))
  })
})

describe('FileAttachmentCard & UserMessage anti-XSS', () => {
  it('opens text/SVG in pure-text preview and triggers safe download for PDF', async () => {
    const onOpenFile = vi.fn()
    const onDownload = vi.fn()

    const { rerender } = render(
      <FileAttachmentCard
        name="diagram.svg"
        path="/home/u/.cache/starhive/chat-attachments/c1/diagram.svg"
        sizeBytes={1024}
        mimeType="image/svg+xml"
        onOpenFile={onOpenFile}
        onDownload={onDownload}
      />,
    )

    fireEvent.click(screen.getByText('diagram.svg'))
    expect(onOpenFile).toHaveBeenCalledWith('/home/u/.cache/starhive/chat-attachments/c1/diagram.svg')
    fireEvent.click(screen.getByRole('button', { name: '下载 diagram.svg' }))
    expect(onDownload).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'diagram.svg', path: '/home/u/.cache/starhive/chat-attachments/c1/diagram.svg' }),
    )
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '下载 diagram.svg' })).not.toBeDisabled()
    })

    rerender(
      <FileAttachmentCard
        name="spec.pdf"
        path="/home/u/.cache/starhive/chat-attachments/c1/spec.pdf"
        sizeBytes={4096}
        mimeType="application/pdf"
        onOpenFile={onOpenFile}
        onDownload={onDownload}
      />,
    )
    fireEvent.click(screen.getByText('spec.pdf'))
    expect(onDownload).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'spec.pdf', path: '/home/u/.cache/starhive/chat-attachments/c1/spec.pdf' }),
    )
  })

  it('UserMessage never renders <a href={blobUrl} target="_blank"> and renders attachment cards', async () => {
    const attachments: ChatAttachment[] = [
      { kind: 'image', path: '/home/u/.cache/starhive/chat-images/c1/a.png', mimeType: 'image/png' },
      {
        kind: 'attachment',
        path: '/home/u/.cache/starhive/chat-attachments/c1/notes.pdf',
        name: 'notes.pdf',
        sizeBytes: 2048,
        mimeType: 'application/pdf',
      },
    ]
    const onDownloadAttachment = vi.fn()
    const { container } = render(
      <UserMessage
        item={{ id: 'm1', kind: 'user', text: '看附件', attachments }}
        v3={false}
        loadImage={async () => 'blob:http://127.0.0.1/fake-img'}
        onDownloadAttachment={onDownloadAttachment}
      />,
    )

    await waitFor(() => {
      expect(container.querySelector('img[src="blob:http://127.0.0.1/fake-img"]')).not.toBeNull()
    })
    expect(container.querySelector('a.cimage')).toBeNull()
    expect(container.querySelector('a[target="_blank"]')).toBeNull()

    fireEvent.click(screen.getByText('notes.pdf'))
    expect(onDownloadAttachment).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'notes.pdf',
        path: '/home/u/.cache/starhive/chat-attachments/c1/notes.pdf',
      }),
    )
  })
})

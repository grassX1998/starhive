import { afterEach, describe, expect, it, vi } from 'vitest'

import { ConnectionError } from '../../conn/types'
import {
  DirectoryDownloadUnsupportedError,
  FileTooLargeToDownloadError,
  MAX_DOWNLOAD_FILE_BYTES,
  downloadRemoteFile,
  encodeBytesToBase64,
  inferDownloadMimeType,
  triggerBrowserDownload,
  type RemoteFileDownloadClient,
} from './fileDownload'

describe('downloadRemoteFile', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  function spyBrowserDownload() {
    let createdBlob: Blob | null = null
    const origCreate = URL.createObjectURL
    const origRevoke = URL.revokeObjectURL
    const createObjectURL = vi.fn((obj: Blob | MediaSource) => {
      createdBlob = obj as Blob
      return 'blob:mock-download-url'
    })
    const revokeObjectURL = vi.fn(() => undefined)
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: createObjectURL,
    })
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: revokeObjectURL,
    })
    const clicked: Array<{ href: string; download: string }> = []
    const origCreateElement = document.createElement.bind(document)
    vi.spyOn(document, 'createElement').mockImplementation((tagName: string) => {
      const el = origCreateElement(tagName)
      if (tagName.toLowerCase() === 'a') {
        const anchor = el as HTMLAnchorElement
        vi.spyOn(anchor, 'click').mockImplementation(() => {
          clicked.push({ href: anchor.href, download: anchor.download })
        })
      }
      return el
    })
    return {
      createObjectURL,
      revokeObjectURL,
      clicked,
      getBlob: () => createdBlob,
      restore: () => {
        Object.defineProperty(URL, 'createObjectURL', {
          configurable: true,
          writable: true,
          value: origCreate,
        })
        Object.defineProperty(URL, 'revokeObjectURL', {
          configurable: true,
          writable: true,
          value: origRevoke,
        })
      },
    }
  }

  it('通过 readFileChunks 分块拉取原始字节并触发附件下载与延迟释放 URL', async () => {
    vi.useFakeTimers()
    const spy = spyBrowserDownload()
    try {
      const part1 = new Uint8Array([0x00, 0x01, 0x02])
      const part2 = new Uint8Array([0xfe, 0xff])
      const client: RemoteFileDownloadClient = {
        statFile: vi.fn(async () => ({
          type: 'file' as const,
          size: 5,
          mtimeMs: 1,
          mode: 0o644,
          isBinary: true,
        })),
        readFileChunks: vi.fn(async () => [part1, part2]),
      }

      const name = await downloadRemoteFile(client, 'dev-1', '/repo/dist/app.bin')
      expect(name).toBe('app.bin')
      expect(client.readFileChunks).toHaveBeenCalledWith('dev-1', '/repo/dist/app.bin', MAX_DOWNLOAD_FILE_BYTES)
      expect(spy.clicked).toEqual([{ href: 'blob:mock-download-url', download: 'app.bin' }])

      const blob = spy.getBlob()
      expect(blob).not.toBeNull()
      expect(blob?.type).toBe('application/octet-stream')
      expect(blob?.size).toBe(5)
      expect(spy.revokeObjectURL).not.toHaveBeenCalled()

      vi.advanceTimersByTime(30_000)
      expect(spy.revokeObjectURL).toHaveBeenCalledWith('blob:mock-download-url')
    } finally {
      spy.restore()
    }
  })

  it('无 readFileChunks 时回退使用 readFileBytes', async () => {
    const spy = spyBrowserDownload()
    try {
      const bytes = new TextEncoder().encode('hello world')
      const client: RemoteFileDownloadClient = {
        statFile: vi.fn(async () => ({
          type: 'file' as const,
          size: bytes.byteLength,
          mtimeMs: 1,
          mode: 0o644,
          isBinary: false,
        })),
        readFileBytes: vi.fn(async () => bytes),
      }

      const name = await downloadRemoteFile(client, 'dev-1', '/repo/README.md')
      expect(name).toBe('README.md')
      expect(client.readFileBytes).toHaveBeenCalledWith('dev-1', '/repo/README.md', MAX_DOWNLOAD_FILE_BYTES)
      expect(spy.clicked).toEqual([{ href: 'blob:mock-download-url', download: 'README.md' }])
      expect(spy.getBlob()?.size).toBe(bytes.byteLength)
    } finally {
      spy.restore()
    }
  })

  it('目录路径直接拒绝，不发起读块请求', async () => {
    const readFileChunks = vi.fn()
    const client: RemoteFileDownloadClient = {
      statFile: vi.fn(async () => ({
        type: 'dir' as const,
        size: 4096,
        mtimeMs: 1,
        mode: 0o755,
        isBinary: false,
      })),
      readFileChunks,
    }

    await expect(downloadRemoteFile(client, 'dev-1', '/repo/src')).rejects.toBeInstanceOf(
      DirectoryDownloadUnsupportedError,
    )
    expect(readFileChunks).not.toHaveBeenCalled()
  })

  it('常规文件超过上限时在 stat 阶段即拒绝，避免无谓读取', async () => {
    const readFileChunks = vi.fn()
    const client: RemoteFileDownloadClient = {
      statFile: vi.fn(async () => ({
        type: 'file' as const,
        size: 1024,
        mtimeMs: 1,
        mode: 0o644,
        isBinary: true,
      })),
      readFileChunks,
    }

    await expect(downloadRemoteFile(client, 'dev-1', '/repo/huge.bin', 512)).rejects.toBeInstanceOf(
      FileTooLargeToDownloadError,
    )
    expect(readFileChunks).not.toHaveBeenCalled()
  })

  it('符号链接指向大文件时，读块返回超限错误会转换为 FileTooLargeToDownloadError', async () => {
    const client: RemoteFileDownloadClient = {
      statFile: vi.fn(async () => ({
        type: 'symlink' as const,
        size: 12,
        mtimeMs: 1,
        mode: 0o777,
        isBinary: false,
      })),
      readFileChunks: vi.fn(async () => {
        throw new ConnectionError('BAD_REQUEST', 'file is too large to read')
      }),
    }

    await expect(downloadRemoteFile(client, 'dev-1', '/repo/link.bin', 512)).rejects.toBeInstanceOf(
      FileTooLargeToDownloadError,
    )
  })

  it('Android 原生壳层支持 saveLocalFile 时，triggerBrowserDownload 与 downloadRemoteFile 路由至原生保存并跳过 blob 锚点下载', async () => {
    const saveLocalFile = vi.fn(async () => ({
      saved: true,
      filename: 'handbook.pdf',
      location: 'Downloads/Starhive',
    }))
    const origAndroid = window.__STARHIVE_ANDROID__
    window.__STARHIVE_ANDROID__ = {
      platform: 'android',
      getBackendInfo: vi.fn(),
      scanQrCode: vi.fn(),
      probeTailnet: vi.fn(),
      openExternal: vi.fn(),
      checkForUpdates: vi.fn(),
      installUpdate: vi.fn(),
      saveLocalFile,
    }
    const spy = spyBrowserDownload()
    try {
      const pdfBytes = new TextEncoder().encode('%PDF-1.4\n%%EOF')
      triggerBrowserDownload([pdfBytes], '../handbook.pdf')
      expect(saveLocalFile).toHaveBeenCalledTimes(1)
      expect(saveLocalFile).toHaveBeenCalledWith({
        base64: encodeBytesToBase64(pdfBytes),
        filename: 'handbook.pdf',
        mimeType: 'application/pdf',
      })
      expect(spy.createObjectURL).not.toHaveBeenCalled()
      expect(spy.clicked).toHaveLength(0)

      // 远端附件下载（Chat / Idea FileAttachmentCard 链路）同样走原生 saveLocalFile
      const client: RemoteFileDownloadClient = {
        statFile: vi.fn(async () => ({
          type: 'file' as const,
          size: pdfBytes.byteLength,
          mtimeMs: 1,
          mode: 0o644,
          isBinary: true,
        })),
        readFileChunks: vi.fn(async () => [pdfBytes]),
      }
      const savedName = await downloadRemoteFile(client, 'dev-1', '/tmp/spec.pdf', undefined, 'spec.pdf', 'application/pdf')
      expect(savedName).toBe('handbook.pdf')
      expect(saveLocalFile).toHaveBeenCalledTimes(2)
      expect(saveLocalFile).toHaveBeenLastCalledWith({
        base64: encodeBytesToBase64(pdfBytes),
        filename: 'spec.pdf',
        mimeType: 'application/pdf',
      })
      expect(inferDownloadMimeType('notes.md')).toBe('text/markdown')
      expect(inferDownloadMimeType('unknown.xyz')).toBe('application/octet-stream')
    } finally {
      window.__STARHIVE_ANDROID__ = origAndroid
      spy.restore()
    }
  })

  it('Android 旧壳层未暴露 saveLocalFile 时安全回退到标准浏览器 Blob 下载', () => {
    const origAndroid = window.__STARHIVE_ANDROID__
    window.__STARHIVE_ANDROID__ = {
      platform: 'android',
      getBackendInfo: vi.fn(),
      scanQrCode: vi.fn(),
      probeTailnet: vi.fn(),
      openExternal: vi.fn(),
      checkForUpdates: vi.fn(),
      installUpdate: vi.fn(),
    }
    const spy = spyBrowserDownload()
    try {
      triggerBrowserDownload([new Uint8Array([1, 2, 3])], 'legacy.bin')
      expect(spy.createObjectURL).toHaveBeenCalledTimes(1)
      expect(spy.clicked).toEqual([{ href: 'blob:mock-download-url', download: 'legacy.bin' }])
    } finally {
      window.__STARHIVE_ANDROID__ = origAndroid
      spy.restore()
    }
  })
})

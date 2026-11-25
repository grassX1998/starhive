import { promisify } from 'node:util'
import {
  brotliCompress,
  brotliCompressSync,
  constants as zlibConstants,
  gzip,
  gzipSync,
} from 'node:zlib'

const brotliAsync = promisify(brotliCompress)
const gzipAsync = promisify(gzip)

export const COMPRESS_MIN_BYTES = 1024

export type HttpCompressionEncoding = 'br' | 'gzip'

const COMPRESSIBLE_EXTENSIONS = new Set([
  '.html',
  '.htm',
  '.js',
  '.mjs',
  '.css',
  '.json',
  '.map',
  '.txt',
  '.svg',
  '.wasm',
  '.ttf',
  '.otf',
  '.xml',
])

const BROTLI_OPTIONS = {
  params: {
    [zlibConstants.BROTLI_PARAM_QUALITY]: 4,
    [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
  },
} as const

const GZIP_OPTIONS = {
  level: 6,
} as const

export function isCompressibleExtension(ext: string): boolean {
  return COMPRESSIBLE_EXTENSIONS.has(ext.toLowerCase())
}

export function selectEncoding(
  header: string | string[] | undefined,
): HttpCompressionEncoding | null {
  if (header === undefined) return null
  const raw = Array.isArray(header) ? header.join(',') : header
  if (raw.trim() === '') return null

  let brQ = -1
  let gzipQ = -1
  for (const part of raw.split(',')) {
    const segments = part.trim().split(';')
    const name = segments[0]?.trim().toLowerCase()
    if (name !== 'br' && name !== 'gzip' && name !== '*') continue
    let q = 1
    for (let i = 1; i < segments.length; i += 1) {
      const param = segments[i]?.trim().toLowerCase()
      if (param?.startsWith('q=')) {
        const parsed = Number.parseFloat(param.slice(2))
        q = Number.isFinite(parsed) ? parsed : 0
      }
    }
    if (q <= 0) continue
    if (name === 'br') brQ = Math.max(brQ, q)
    else if (name === 'gzip') gzipQ = Math.max(gzipQ, q)
    else {
      if (brQ < 0) brQ = q * 0.5
      if (gzipQ < 0) gzipQ = q * 0.5
    }
  }

  if (brQ <= 0 && gzipQ <= 0) return null
  return brQ >= gzipQ ? 'br' : 'gzip'
}

export function compressBufferSync(input: Buffer, encoding: HttpCompressionEncoding): Buffer {
  return encoding === 'br'
    ? brotliCompressSync(input, BROTLI_OPTIONS)
    : gzipSync(input, GZIP_OPTIONS)
}

export function compressBuffer(input: Buffer, encoding: HttpCompressionEncoding): Promise<Buffer> {
  return encoding === 'br'
    ? brotliAsync(input, BROTLI_OPTIONS)
    : gzipAsync(input, GZIP_OPTIONS)
}

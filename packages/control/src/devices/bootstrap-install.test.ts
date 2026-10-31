/**
 * WP05 install.sh tests: environment gates, install-slot matrix, download
 * digest/pin checks and the unpack attack matrix. The script runs under a
 * symlinked minimal PATH so missing tools and old tmux are deterministic.
 */
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { canonicalJson } from '@starhive/contracts'
import { gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'

const INSTALL_SH = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../../../scripts/deploy/bootstrap/install.sh',
)
const CA_PEM = '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n'
const CA_SHA = createHash('sha256').update(CA_PEM).digest('hex')
const ZERO = 'b'.repeat(64)

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function makeRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  chmodSync(root, 0o700)
  roots.push(root)
  return root
}

function sha(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

function findCommand(name: string): string | undefined {
  for (const directory of (process.env.PATH ?? '').split(delimiter)) {
    const candidate = join(directory, name)
    try {
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      // keep looking
    }
  }
  return undefined
}

const BASE_COMMANDS = [
  'base64',
  'sha256sum',
  'tar',
  'gzip',
  'stat',
  'df',
  'install',
  'mv',
  'readlink',
  'mktemp',
  'sort',
  'head',
  'id',
  'uname',
  'ldd',
  'date',
  'sleep',
  'chmod',
  'mkdir',
  'rm',
  'cat',
  'tr',
  'cp',
  'touch',
]

interface PathOptions {
  readonly curl?: string | false
  readonly tmux?: string
  readonly id?: string
  readonly ldd?: string
  readonly df?: string
}

function fake(bin: string, name: string, body: string): void {
  const path = join(bin, name)
  writeFileSync(path, body, { mode: 0o755 })
  chmodSync(path, 0o755)
}

function makePath(options: PathOptions = {}): { path: string; bin: string } {
  const bin = makeRoot('starhive-bin-')
  for (const command of BASE_COMMANDS) {
    const source = findCommand(command)
    if (command === 'id' && options.id !== undefined) {
      fake(bin, 'id', options.id)
      continue
    }
    if (command === 'ldd' && options.ldd !== undefined) {
      fake(bin, 'ldd', options.ldd)
      continue
    }
    if (command === 'df' && options.df !== undefined) {
      fake(bin, 'df', options.df)
      continue
    }
    if (source === undefined) throw new Error(`test host lacks ${command}`)
    symlinkSync(source, join(bin, command))
  }
  if (options.tmux !== undefined) {
    fake(bin, 'tmux', options.tmux)
  } else {
    fake(bin, 'tmux', '#!/bin/bash\n[[ "${1:-}" == "-V" ]] && echo "tmux 3.4"\nexit 0\n')
  }
  if (options.curl !== false) {
    fake(
      bin,
      'curl',
      options.curl ??
        `#!/bin/bash
set -u
if [[ " $* " == *" --help "* ]]; then
  echo "--pinnedpubkey --proto --tlsv1.3 --noproxy --max-filesize"
  exit 0
fi
out=""
pin=""
while (($#)); do
  case "$1" in
    --output) out="$2"; shift 2 ;;
    --pinnedpubkey) pin="$2"; shift 2 ;;
    *) shift ;;
  esac
done
if [[ -n "\${FAKE_CURL_EXPECT_PIN:-}" && "$pin" != "sha256//\${FAKE_CURL_EXPECT_PIN}" ]]; then
  exit 60
fi
if [[ -n "\${FAKE_CURL_COPY:-}" ]]; then
  cp -- "$FAKE_CURL_COPY" "$out"
  exit 0
fi
exit 7
`,
    )
  }
  return { path: bin, bin }
}

function descriptor(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    instanceId: 'ci_' + 'a'.repeat(32),
    routeId: 'route_main',
    bootstrapUrl: 'https://127.0.0.1:8843/bootstrap/v1',
    mtlsUrl: 'wss://127.0.0.1:8791/node',
    caPemBase64: Buffer.from(CA_PEM).toString('base64'),
    caPemSha256: CA_SHA,
    bootstrapServerSpkiSha256: ZERO,
    installScriptSha256: 'c'.repeat(64),
    bootstrapArtifactSha256: 'd'.repeat(64),
    bootstrapArtifactSize: 1024,
    platform: { arch: 'x64', minimumGlibc: '2.28' },
    issuedAt: Math.floor(Date.now() / 1_000),
    ...overrides,
  }
}

function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64')
}

interface RunOptions {
  readonly home: string
  readonly descriptor: Record<string, unknown>
  readonly path: string
  readonly args?: readonly string[]
  readonly env?: NodeJS.ProcessEnv
}

function runInstall(options: RunOptions): { status: number; stderr: string; stdout: string } {
  const result = spawnSync(
    '/bin/bash',
    [
      INSTALL_SH,
      '--descriptor-base64',
      encode(options.descriptor),
      ...(options.args ?? []),
    ],
    {
      encoding: 'utf8',
      timeout: 60_000,
      env: {
        HOME: options.home,
        PATH: options.path,
        ...options.env,
      },
    },
  )
  return {
    status: result.status ?? -1,
    stderr: result.stderr ?? '',
    stdout: result.stdout ?? '',
  }
}

function makeHome(): string {
  return makeRoot('starhive-home-')
}

function installRoot(home: string): string {
  return join(home, '.local', 'share', 'starhive-broker')
}

function writeMarker(home: string, instanceId: string): void {
  const root = installRoot(home)
  mkdirSync(root, { recursive: true, mode: 0o700 })
  chmodSync(root, 0o700)
  writeFileSync(join(root, 'install-owner'), `1\n${instanceId}\n`, { mode: 0o600 })
  chmodSync(join(root, 'install-owner'), 0o600)
}

// ---------------------------------------------------------------------------
// Minimal tar writer for hostile fixtures
// ---------------------------------------------------------------------------

function tarHeader(
  name: string,
  options: { mode?: number; size?: number; type?: string; linkname?: string } = {},
): Buffer {
  const header = Buffer.alloc(512)
  header.write(name.slice(0, 100), 0, 100, 'utf8')
  header.write(`${(options.mode ?? 0o644).toString(8).padStart(7, '0')}\0`, 100, 8, 'ascii')
  header.write('0000000\0', 108, 8, 'ascii')
  header.write('0000000\0', 116, 8, 'ascii')
  header.write(`${(options.size ?? 0).toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii')
  header.write('00000000000\0', 136, 12, 'ascii')
  header.write('        ', 148, 8, 'ascii')
  header.write(options.type ?? '0', 156, 1, 'ascii')
  header.write((options.linkname ?? '').slice(0, 100), 157, 100, 'utf8')
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')
  let checksum = 0
  for (const byte of header) checksum += byte
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
  return header
}

interface TarEntry {
  readonly name: string
  readonly data?: Buffer | string
  readonly mode?: number
  readonly type?: string
  readonly linkname?: string
  readonly size?: number
}

function makeTar(entries: readonly TarEntry[]): Buffer {
  const chunks: Buffer[] = []
  for (const entry of entries) {
    const data =
      entry.data === undefined
        ? Buffer.alloc(0)
        : Buffer.isBuffer(entry.data)
          ? entry.data
          : Buffer.from(entry.data)
    const size = entry.size ?? data.length
    chunks.push(
      tarHeader(entry.name, {
        ...(entry.mode === undefined ? {} : { mode: entry.mode }),
        size,
        ...(entry.type === undefined ? {} : { type: entry.type }),
        ...(entry.linkname === undefined ? {} : { linkname: entry.linkname }),
      }),
    )
    if (data.length > 0) {
      chunks.push(data)
      const padding = (512 - (data.length % 512)) % 512
      if (padding > 0) chunks.push(Buffer.alloc(padding))
    }
  }
  chunks.push(Buffer.alloc(1024))
  return Buffer.concat(chunks)
}

function gz(entries: readonly TarEntry[]): Buffer {
  return gzipSync(makeTar(entries))
}

interface GoodArtifact {
  readonly archive: Buffer
  readonly digest: string
  readonly size: number
  readonly nodeDigest: string
}

function goodArtifact(options: { nodeDigestOverride?: string } = {}): GoodArtifact {
  const node = '#!/bin/bash\ntouch -- "${STARHIVE_TEST_MARKER:?}"\nexit 0\n'
  const entry = '#!/bin/bash\nexit 0\n'
  const files = [
    { mode: '0755', path: 'runtime/node/node', sha256: sha(node), size: Buffer.byteLength(node) },
    { mode: '0644', path: 'bootstrap/entry.mjs', sha256: sha(entry), size: Buffer.byteLength(entry) },
  ]
  const manifest = {
    arch: 'x64',
    entry: 'bootstrap/entry.mjs',
    files,
    minimumGlibc: '2.28',
    node: 'runtime/node/node',
    schemaVersion: 1,
  }
  const written = canonicalJson(manifest)
  const archive = gz([
    { name: 'runtime/node/node', data: node, mode: 0o755 },
    { name: 'bootstrap/entry.mjs', data: entry, mode: 0o644 },
    { name: 'manifest.json', data: written, mode: 0o600 },
  ])
  return {
    archive,
    digest: sha(archive),
    size: archive.length,
    nodeDigest: options.nodeDigestOverride ?? sha(node),
  }
}

describe('install.sh environment gates', () => {
  it('refuses root', () => {
    const home = makeHome()
    const path = makePath({ id: '#!/bin/bash\necho 0\n' })
    const result = runInstall({ home, path: path.path, descriptor: descriptor() })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('ROOT_NOT_SUPPORTED')
  })

  it('refuses musl', () => {
    const home = makeHome()
    const path = makePath({ ldd: '#!/bin/bash\necho "musl libc (x86_64)"; echo "Version 1.2.4"\n' })
    const result = runInstall({ home, path: path.path, descriptor: descriptor() })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('UNSUPPORTED_LIBC')
  })

  it('refuses an architecture mismatch', () => {
    const home = makeHome()
    const path = makePath()
    const result = runInstall({
      home,
      path: path.path,
      descriptor: descriptor({ platform: { arch: 'arm64', minimumGlibc: '2.28' } }),
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('UNSUPPORTED_ARCH')
  })

  it('refuses insufficient disk space', () => {
    const home = makeHome()
    const path = makePath({
      df: '#!/bin/bash\necho "Filesystem 1024-blocks Used Available Capacity Mounted on"\necho "fs 1000000 900000 100 90% /"\n',
    })
    const result = runInstall({ home, path: path.path, descriptor: descriptor() })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('INSUFFICIENT_DISK')
  })

  it('refuses when curl is missing', () => {
    const home = makeHome()
    const path = makePath({ curl: false })
    const result = runInstall({ home, path: path.path, descriptor: descriptor() })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('CURL_UNAVAILABLE')
  })

  it('refuses tmux older than 3.2', () => {
    const home = makeHome()
    const path = makePath({
      tmux: '#!/bin/bash\n[[ "${1:-}" == "-V" ]] && echo "tmux 3.1c"\nexit 0\n',
    })
    const result = runInstall({ home, path: path.path, descriptor: descriptor() })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('TMUX_TOO_OLD')
  })

  it('refuses a clock skew larger than one hour', () => {
    const home = makeHome()
    const path = makePath()
    const result = runInstall({
      home,
      path: path.path,
      descriptor: descriptor({ issuedAt: Math.floor(Date.now() / 1_000) - 7_200 }),
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('CLOCK_SKEW_TOO_LARGE')
  })
})

describe('install.sh slot matrix', () => {
  it('initializes an empty slot and writes the owner marker', () => {
    const home = makeHome()
    const path = makePath()
    const result = runInstall({ home, path: path.path, descriptor: descriptor() })
    expect(result.stderr).toContain('BOOTSTRAP_DOWNLOAD_FAILED')
    expect(readFileSync(join(installRoot(home), 'install-owner'), 'utf8')).toBe(
      `1\n${'ci_' + 'a'.repeat(32)}\n`,
    )
  })

  it('resumes the same owner', () => {
    const home = makeHome()
    writeMarker(home, 'ci_' + 'a'.repeat(32))
    const path = makePath()
    const result = runInstall({ home, path: path.path, descriptor: descriptor() })
    expect(result.stderr).toContain('BOOTSTRAP_DOWNLOAD_FAILED')
  })

  it('refuses a different owner', () => {
    const home = makeHome()
    writeMarker(home, 'ci_' + 'b'.repeat(32))
    const path = makePath()
    const result = runInstall({ home, path: path.path, descriptor: descriptor() })
    expect(result.stderr).toContain('INSTALL_SLOT_CONFLICT')
  })

  it('refuses a non-empty directory without a marker', () => {
    const home = makeHome()
    mkdirSync(join(installRoot(home), 'releases'), { recursive: true, mode: 0o700 })
    const path = makePath()
    const result = runInstall({ home, path: path.path, descriptor: descriptor() })
    expect(result.stderr).toContain('INSTALL_SLOT_CONFLICT')
  })

  it('reclaims a stale lock in an otherwise empty slot', () => {
    const home = makeHome()
    const root = installRoot(home)
    mkdirSync(join(root, '.install.lock'), { recursive: true, mode: 0o700 })
    writeFileSync(join(root, '.install.lock', 'pid'), '99999999\n', { mode: 0o600 })
    const path = makePath()
    const result = runInstall({ home, path: path.path, descriptor: descriptor() })
    expect(result.stderr).toContain('BOOTSTRAP_DOWNLOAD_FAILED')
    expect(existsSync(join(root, 'install-owner'))).toBe(true)
  })

  it('runs the WP14 migration preflight without consuming anything', () => {
    const home = makeHome()
    writeMarker(home, 'ci_' + 'a'.repeat(32))
    const state = join(installRoot(home), 'state', 'bootstrap')
    mkdirSync(state, { recursive: true, mode: 0o700 })
    writeFileSync(join(state, 'device.key'), 'key placeholder\n', { mode: 0o600 })
    const path = makePath()
    const result = runInstall({
      home,
      path: path.path,
      descriptor: descriptor(),
      args: ['--migrate-install'],
    })
    expect(result.status).toBe(4)
    expect(result.stderr).toContain('MIGRATION_NOT_IMPLEMENTED')
  })
})

describe('install.sh download and unpack', () => {
  it('verifies and executes a good artifact', () => {
    const home = makeHome()
    const marker = join(home, 'executed')
    const artifact = goodArtifact()
    const path = makePath()
    const result = runInstall({
      home,
      path: path.path,
      descriptor: descriptor({
        bootstrapArtifactSha256: artifact.digest,
        bootstrapArtifactSize: artifact.size,
      }),
      env: { FAKE_CURL_COPY: writeArtifact(home, artifact.archive), STARHIVE_TEST_MARKER: marker },
    })
    expect(result.status, result.stderr).toBe(0)
    expect(existsSync(marker)).toBe(true)
  })

  it('does not execute when the CA digest is wrong', () => {
    const home = makeHome()
    const marker = join(home, 'executed')
    const path = makePath()
    const result = runInstall({
      home,
      path: path.path,
      descriptor: descriptor({ caPemSha256: 'f'.repeat(64) }),
      env: { STARHIVE_TEST_MARKER: marker },
    })
    expect(result.stderr).toContain('BOOTSTRAP_TRUST_MISMATCH')
    expect(existsSync(marker)).toBe(false)
  })

  it('does not execute when the artifact digest is wrong', () => {
    const home = makeHome()
    const marker = join(home, 'executed')
    const artifact = goodArtifact()
    const path = makePath()
    const result = runInstall({
      home,
      path: path.path,
      descriptor: descriptor({
        bootstrapArtifactSha256: 'f'.repeat(64),
        bootstrapArtifactSize: artifact.size,
      }),
      env: { FAKE_CURL_COPY: writeArtifact(home, artifact.archive), STARHIVE_TEST_MARKER: marker },
    })
    expect(result.stderr).toContain('ARTIFACT_DIGEST_MISMATCH')
    expect(existsSync(marker)).toBe(false)
  })

  it('does not execute when the pinned server key does not match', () => {
    const home = makeHome()
    const marker = join(home, 'executed')
    const artifact = goodArtifact()
    const path = makePath()
    const result = runInstall({
      home,
      path: path.path,
      descriptor: descriptor({
        bootstrapArtifactSha256: artifact.digest,
        bootstrapArtifactSize: artifact.size,
      }),
      env: {
        FAKE_CURL_COPY: writeArtifact(home, artifact.archive),
        FAKE_CURL_EXPECT_PIN: Buffer.from('e'.repeat(64), 'hex').toString('base64'),
        STARHIVE_TEST_MARKER: marker,
      },
    })
    expect(result.stderr).toContain('BOOTSTRAP_DOWNLOAD_FAILED')
    expect(existsSync(marker)).toBe(false)
  })

  it.each([
    ['path traversal', [{ name: '../evil', data: 'x' }]],
    ['absolute path', [{ name: '/etc/evil', data: 'x' }]],
    ['symlink escape', [{ name: 'link', type: '2', linkname: '../../etc/passwd' }]],
    ['hardlink escape', [{ name: 'hard', type: '1', linkname: '/etc/passwd' }]],
    ['device node', [{ name: 'dev', type: '3' }]],
    ['setuid bit', [{ name: 'runtime/node/node', data: 'x', mode: 0o4755 }]],
    ['duplicate member', [{ name: 'a', data: '1' }, { name: 'a', data: '2' }]],
    [
      'too many members',
      Array.from({ length: 513 }, (_, index) => ({ name: `f${index}`, data: 'x' })),
    ],
    ['oversized member', [{ name: 'huge', size: 200 * 1024 * 1024 }]],
  ])('rejects an unsafe archive: %s', (_label, entries) => {
    const home = makeHome()
    const marker = join(home, 'executed')
    const archive = gz(entries as TarEntry[])
    const path = makePath()
    const result = runInstall({
      home,
      path: path.path,
      descriptor: descriptor({
        bootstrapArtifactSha256: sha(archive),
        bootstrapArtifactSize: archive.length,
      }),
      env: { FAKE_CURL_COPY: writeArtifact(home, archive), STARHIVE_TEST_MARKER: marker },
    })
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('ARTIFACT_UNSAFE')
    expect(existsSync(marker)).toBe(false)
  })

  it('refuses to execute a node whose manifest digest is wrong', () => {
    const home = makeHome()
    const marker = join(home, 'executed')
    const node = '#!/bin/bash\ntouch -- "${STARHIVE_TEST_MARKER:?}"\nexit 0\n'
    const entry = '#!/bin/bash\nexit 0\n'
    const manifest = {
      arch: 'x64',
      entry: 'bootstrap/entry.mjs',
      files: [
        { mode: '0755', path: 'runtime/node/node', sha256: 'f'.repeat(64), size: Buffer.byteLength(node) },
        { mode: '0644', path: 'bootstrap/entry.mjs', sha256: sha(entry), size: Buffer.byteLength(entry) },
      ],
      minimumGlibc: '2.28',
      node: 'runtime/node/node',
      schemaVersion: 1,
    }
    const archive = gz([
      { name: 'runtime/node/node', data: node, mode: 0o755 },
      { name: 'bootstrap/entry.mjs', data: entry, mode: 0o644 },
      { name: 'manifest.json', data: canonicalJson(manifest), mode: 0o600 },
    ])
    const path = makePath()
    const result = runInstall({
      home,
      path: path.path,
      descriptor: descriptor({
        bootstrapArtifactSha256: sha(archive),
        bootstrapArtifactSize: archive.length,
      }),
      env: { FAKE_CURL_COPY: writeArtifact(home, archive), STARHIVE_TEST_MARKER: marker },
    })
    expect(result.stderr).toContain('ARTIFACT_MANIFEST_INVALID')
    expect(existsSync(marker)).toBe(false)
  })
})

function writeArtifact(home: string, archive: Buffer): string {
  const path = join(home, 'fixture.tar.gz')
  writeFileSync(path, archive, { mode: 0o600 })
  return path
}

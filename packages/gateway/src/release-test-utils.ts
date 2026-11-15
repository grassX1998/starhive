import './ensure-build.js'

import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'

import { DatabaseSync } from 'node:sqlite'
import {
  atomicSymlink,
  currentLink,
  stateDir,
  toLinkTarget,
  txnPath,
} from '@starhive/launcher/txn'
import {
  extractTarGzStrict,
  fingerprintPublicKey,
  generateSigningKey,
  packTarGz,
  sha256Hex,
  signManifest,
} from '@starhive/release'
import type { ArtifactKind, ArtifactManifest } from '@starhive/protocol'

import { api, waitFor, type TestGateway } from './test-utils.js'

export const GATEWAY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const REPO_ROOT = resolve(GATEWAY_ROOT, '..', '..')
export const LAUNCHER_BUNDLE = join(REPO_ROOT, 'packages/launcher/lib/launcher.mjs')
export const BUILD_RELEASE_SCRIPT = join(REPO_ROOT, 'scripts/build-release.mjs')

export interface SigningMaterial {
  keyPath: string
  privateKeyPem: string
  publicKeyPem: string
  fingerprint: string
}

export async function makeSigningKey(dir: string): Promise<SigningMaterial> {
  const keyPath = join(dir, 'release-signing.key')
  const info = await generateSigningKey(keyPath)
  return {
    keyPath,
    privateKeyPem: await readFile(keyPath, 'utf8'),
    publicKeyPem: info.publicKeyPem,
    fingerprint: info.fingerprint,
  }
}

/** 在 root/state/trust.json 写入受信公钥（等价于 `main.mjs trust add`）。 */
export function writeTrust(root: string, publicKeyPem: string, fingerprint: string): void {
  mkdirSync(stateDir(root), { recursive: true, mode: 0o700 })
  writeFileSync(
    join(stateDir(root), 'trust.json'),
    `${JSON.stringify(
      { keys: [{ publicKeyPem, fingerprint, addedAt: new Date().toISOString() }] },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  )
}

export interface TestArtifact {
  name: string
  kind: ArtifactKind
  version: string
  manifest: ArtifactManifest
  manifestBytes: Buffer
  signature: string
  tgz: Buffer
  sha256: string
}

export interface BuildArtifactOptions {
  kind: ArtifactKind
  version: string
  files: Record<string, string | Uint8Array>
  signing: SigningMaterial
  /** 覆盖 manifest 字段（例如 protocol 区间）。 */
  manifest?: Partial<Pick<ArtifactManifest, 'name' | 'protocol' | 'node' | 'platform'>>
}

/** 用 release 库打一个签名制品（tgz 不含 manifest.json）。 */
export async function makeArtifact(options: BuildArtifactOptions): Promise<TestArtifact> {
  const payload = mkdtempSync(join(tmpdir(), 'starhive-artifact-'))
  try {
    for (const [path, content] of Object.entries(options.files)) {
      const target = join(payload, path)
      mkdirSync(dirname(target), { recursive: true })
      await writeFile(target, content)
    }
    const tgz = await packTarGz({ srcDir: payload })
    const sha256 = sha256Hex(tgz)
    const defaultName = {
      gateway: '@starhive/gateway',
      broker: '@starhive/broker',
      runtime: '@starhive/runtime',
      launcher: '@starhive/launcher',
    }[options.kind]
    const manifest: ArtifactManifest = {
      name: options.manifest?.name ?? defaultName,
      version: options.version,
      protocol: options.manifest?.protocol ?? { min: 1, max: 1 },
      sha256,
      node: options.manifest?.node ?? '>=22.22.0',
      platform: options.manifest?.platform ?? `${process.platform}-${process.arch}`,
    }
    const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2))
    const signature = signManifest(manifestBytes, options.signing.privateKeyPem)
    return {
      name: manifest.name,
      kind: options.kind,
      version: options.version,
      manifest,
      manifestBytes,
      signature,
      tgz,
      sha256,
    }
  } finally {
    rmSync(payload, { recursive: true, force: true })
  }
}

export interface UploadOptions {
  /** 覆盖某个字段以测试验签失败。 */
  signature?: string
  tgz?: Uint8Array
  manifestBytes?: Uint8Array
}

export async function uploadArtifact(
  gateway: TestGateway,
  cookie: string,
  artifact: TestArtifact,
  overrides: UploadOptions = {},
): Promise<Response> {
  const tgz = overrides.tgz ?? artifact.tgz
  const manifestBytes = overrides.manifestBytes ?? artifact.manifestBytes
  return api(gateway.gateway, '/api/artifacts', {
    method: 'POST',
    cookie,
    body: {
      tgzBase64: Buffer.from(tgz).toString('base64'),
      manifestBase64: Buffer.from(manifestBytes).toString('base64'),
      signature: overrides.signature ?? artifact.signature,
    },
  })
}

export function statePath(root: string, ...parts: string[]): string {
  return join(stateDir(root), ...parts)
}

/**
 * 手写一个最小 ustar 归档（用于构造 packTarGz 拒绝的恶意条目：symlink / `..`）。
 * 返回 `.tar.gz`。
 */
export function makeRawTarGz(
  entries: { name: string; type: '0' | '2' | '5'; data?: Uint8Array }[],
): Buffer {
  const blocks: Buffer[] = []
  for (const entry of entries) {
    const header = Buffer.alloc(512)
    Buffer.from(entry.name, 'utf8').copy(header, 0, 0, 100)
    writeOctal(header, 100, 8, entry.type === '5' ? 0o755 : 0o644)
    writeOctal(header, 108, 8, 0)
    writeOctal(header, 116, 8, 0)
    const data = entry.data ?? Buffer.alloc(0)
    writeOctal(header, 124, 12, data.byteLength)
    writeOctal(header, 136, 12, 0)
    header.write(entry.type, 156, 'ascii')
    header.write('ustar\0', 257, 'ascii')
    header.write('00', 263, 'ascii')
    let checksum = 0
    for (let index = 0; index < 512; index += 1) {
      checksum += index >= 148 && index < 156 ? 0x20 : (header[index] as number)
    }
    header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii')
    blocks.push(header)
    if (data.byteLength > 0) {
      const padded = Buffer.alloc(Math.ceil(data.byteLength / 512) * 512)
      Buffer.from(data).copy(padded)
      blocks.push(padded)
    }
  }
  blocks.push(Buffer.alloc(1024))
  return zlibGzip(Buffer.concat(blocks))
}

function writeOctal(header: Buffer, offset: number, length: number, value: number): void {
  header.write(`${value.toString(8).padStart(length - 1, '0')}\0`, offset, 'ascii')
}

function zlibGzip(data: Buffer): Buffer {
  return gzipSync(data, { level: 9 })
}

/** 恶意归档 + 正确签名/sha：应在上传阶段被严格解包拒绝。 */
export async function makeMaliciousArtifact(
  signing: SigningMaterial,
  kind: 'gateway' | 'broker',
  entries: Parameters<typeof makeRawTarGz>[0],
): Promise<TestArtifact> {
  const tgz = makeRawTarGz(entries)
  const sha256 = sha256Hex(tgz)
  const manifest: ArtifactManifest = {
    name: kind === 'gateway' ? '@starhive/gateway' : '@starhive/broker',
    version: `evil-${randomBytes(3).toString('hex')}`,
    protocol: { min: 1, max: 1 },
    sha256,
    node: '>=22.22.0',
    platform: `${process.platform}-${process.arch}`,
  }
  const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2))
  return {
    name: manifest.name,
    kind,
    version: manifest.version,
    manifest,
    manifestBytes,
    signature: signManifest(manifestBytes, signing.privateKeyPem),
    tgz,
    sha256,
  }
}

export function listArtifactEntries(root: string): string[] {
  try {
    return readdirSync(join(statePath(root), 'artifacts')) as string[]
  } catch {
    return []
  }
}

export interface LauncherHandle {
  root: string
  port: number
  proc: ChildProcess
  logs: string[]
  stop(): Promise<void>
}

export function freePort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const server = createNetServer()
    server.once('error', rejectPort)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (address === null || typeof address === 'string') {
        server.close()
        rejectPort(new Error('failed to allocate a port'))
        return
      }
      const port = address.port
      server.close(() => resolvePort(port))
    })
  })
}

/** 复制 launcher 单文件并写 current 链接；由真实 launcher 拉起 current/main.mjs。 */
export function prepareLauncherRoot(root: string, initialRelease: string): void {
  mkdirSync(join(root, 'releases'), { recursive: true })
  mkdirSync(stateDir(root), { recursive: true, mode: 0o700 })
  writeFileSync(join(root, 'launcher.mjs'), readFileSync(LAUNCHER_BUNDLE))
  atomicSymlink(toLinkTarget(root, `releases/${initialRelease}`), currentLink(root))
}

export function startLauncher(
  root: string,
  port: number,
  env: Record<string, string> = {},
  options: { confirmMs?: number; termGraceMs?: number } = {},
): LauncherHandle {
  const logs: string[] = []
  const proc = spawn(
    process.execPath,
    [
      join(root, 'launcher.mjs'),
      '--root',
      root,
      '--confirm-ms',
      String(options.confirmMs ?? 3000),
      '--term-grace-ms',
      String(options.termGraceMs ?? 1000),
      '--backoff-ms',
      '100',
      '--backoff-max-ms',
      '400',
      '--hook-timeout-ms',
      '5000',
    ],
    {
      cwd: root,
      env: {
        ...process.env,
        STARHIVE_ROOT: root,
        STARHIVE_PORT: String(port),
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  proc.stdout?.on('data', chunk => logs.push(String(chunk)))
  proc.stderr?.on('data', chunk => logs.push(String(chunk)))
  return {
    root,
    port,
    proc,
    logs,
    async stop() {
      if (proc.exitCode !== null || proc.signalCode !== null) return
      proc.kill('SIGTERM')
      await new Promise<void>(resolveStop => {
        const timer = setTimeout(() => {
          proc.kill('SIGKILL')
          resolveStop()
        }, 5000)
        proc.once('exit', () => {
          clearTimeout(timer)
          resolveStop()
        })
      })
    },
  }
}

/** 从 build-release 产物中读出一个完整制品（含外置 manifest/sig）。 */
export async function loadBuiltArtifact(
  outDir: string,
  kind: 'gateway' | 'broker',
): Promise<TestArtifact> {
  const manifestFile = (await readdir(outDir)).find(
    name => name.startsWith(`starhive-${kind}-`) && name.endsWith('.manifest.json'),
  )
  if (manifestFile === undefined) {
    throw new Error(`no ${kind} manifest in ${outDir}`)
  }
  const base = manifestFile.slice(0, -'.manifest.json'.length)
  const manifestBytes = await readFile(join(outDir, manifestFile))
  const manifest = JSON.parse(manifestBytes.toString('utf8')) as ArtifactManifest
  return {
    name: manifest.name,
    kind,
    version: manifest.version,
    manifest,
    manifestBytes,
    signature: (await readFile(join(outDir, `${base}.manifest.sig`), 'utf8')).trim(),
    tgz: await readFile(join(outDir, `${base}.tgz`)),
    sha256: manifest.sha256,
  }
}

export interface BundleBuild {
  outDir: string
  artifact: TestArtifact
  publicKeyPem: string
  signing: SigningMaterial
}

/**
 * 调真实 `scripts/build-release.mjs --only gateway` 产出 v1 制品 bundle，
 * 返回其 signing key（后续 v2 用同一把私钥签名，信任链一致）。
 */
export async function buildGatewayV1(baseDir: string): Promise<BundleBuild> {
  const outDir = join(baseDir, 'dist')
  const keyDir = join(baseDir, 'keys')
  mkdirSync(outDir, { recursive: true })
  mkdirSync(keyDir, { recursive: true })
  const keyPath = join(keyDir, 'release-signing.key')
  execFileSync(
    process.execPath,
    [
      BUILD_RELEASE_SCRIPT,
      '--out',
      outDir,
      '--key',
      keyPath,
      '--only',
      'gateway',
      '--version-suffix',
      'v1',
    ],
    { cwd: REPO_ROOT, stdio: 'pipe' },
  )
  const artifact = await loadBuiltArtifact(outDir, 'gateway')
  const privateKeyPem = await readFile(keyPath, 'utf8')
  const publicKeyPem = await readFile(join(outDir, 'release-signing.pub.pem'), 'utf8')
  return {
    outDir,
    artifact,
    publicKeyPem,
    signing: {
      keyPath,
      privateKeyPem,
      publicKeyPem,
      fingerprint: fingerprintPublicKey(publicKeyPem),
    },
  }
}

/** 把已签名制品解压成 `<root>/releases/<version>` 并写入 manifest.json。 */
export async function materializeRelease(
  root: string,
  artifact: TestArtifact,
): Promise<string> {
  const dir = join(root, 'releases', artifact.version)
  await extractTarGzStrict({ archive: artifact.tgz, destDir: dir })
  await writeFile(join(dir, 'manifest.json'), artifact.manifestBytes, { mode: 0o600 })
  if (!existsSync(join(dir, 'main.mjs'))) {
    throw new Error(`release ${artifact.version} has no main.mjs`)
  }
  return dir
}

/** 在测试制品基础上生成同内容、不同 version 的 v2 制品。 */
export async function deriveArtifactVersion(
  artifact: TestArtifact,
  signing: SigningMaterial,
  version: string,
): Promise<TestArtifact> {
  const payload = await mkdtemp(join(tmpdir(), 'starhive-derive-'))
  try {
    await extractTarGzStrict({ archive: artifact.tgz, destDir: join(payload, 'release') })
    const tgz = await packTarGz({ srcDir: join(payload, 'release') })
    const sha256 = sha256Hex(tgz)
    const manifest: ArtifactManifest = { ...artifact.manifest, version, sha256 }
    const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2))
    return {
      name: manifest.name,
      kind: artifact.kind,
      version,
      manifest,
      manifestBytes,
      signature: signManifest(manifestBytes, signing.privateKeyPem),
      tgz,
      sha256,
    }
  } finally {
    await rm(payload, { recursive: true, force: true })
  }
}

export async function waitHttp(url: string, timeoutMs = 15000): Promise<void> {
  await waitFor(
    async () => {
      try {
        const response = await fetch(`${url}/api/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: url },
          body: JSON.stringify({ token: 'not-the-token' }),
        })
        return response.status === 401 || response.status === 200 ? true : undefined
      } catch {
        return undefined
      }
    },
    { timeoutMs, intervalMs: 100, label: `gateway ${url} reachable` },
  )
}

export async function fetchUpdate(
  url: string,
  cookie: string,
  updateId: string,
): Promise<any | undefined> {
  try {
    const response = await fetch(`${url}/api/updates/${encodeURIComponent(updateId)}`, {
      headers: { cookie },
    })
    if (response.status !== 200) return undefined
    return ((await response.json()) as { update: unknown }).update
  } catch {
    return undefined
  }
}

export async function waitUpdateStatus(
  url: string,
  cookie: string,
  updateId: string,
  statuses: readonly string[],
  timeoutMs = 20000,
): Promise<any> {
  return waitFor(
    async () => {
      const update = await fetchUpdate(url, cookie, updateId)
      return update !== undefined && statuses.includes(update.status as string) ? update : undefined
    },
    { timeoutMs, intervalMs: 100, label: `update ${updateId} in ${statuses.join('|')}` },
  )
}

export function readTxnFile(root: string): any | undefined {
  try {
    return JSON.parse(readFileSync(txnPath(root), 'utf8'))
  } catch {
    return undefined
  }
}

export function readCurrentTarget(root: string): string {
  return readlinkSync(currentLink(root))
}

export function queryDb<T>(dbPath: string, sql: string): T[] {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    return db.prepare(sql).all() as T[]
  } finally {
    db.close()
  }
}

export function fileSize(path: string): number {
  return statSync(path).size
}

/** 测试用：等待文件出现。 */
export async function waitFile(path: string, timeoutMs = 5000): Promise<void> {
  await waitFor(() => (existsSync(path) ? true : undefined), {
    timeoutMs,
    intervalMs: 50,
    label: `file ${path}`,
  })
}

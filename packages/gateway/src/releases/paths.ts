import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { stateDir } from '@starhive/launcher/txn'
import {
  artifactKindOfName,
  artifactManifestSchema,
  DEFAULT_ARTIFACT_PLATFORM,
  isArtifactPlatform,
  normalizePlatform,
  platformMatches,
  type ArtifactInfo,
  type ArtifactKind,
  type ArtifactManifest,
  type ArtifactPlatform,
  type DevicePlatform,
  type ErrorCode,
} from '@starhive/protocol'
import { verifyManifest } from '@starhive/release'

/** 安装脚本代验数据：生成脚本时现场验签 manifest 得到的版本与 tgz 摘要。 */
export interface VerifiedInstallPin {
  version: string
  sha256: string
}

/** 制品仓库接受 gateway/broker/runtime/launcher 四类安装制品。 */
export const HUB_ARTIFACT_KINDS = ['gateway', 'broker', 'runtime', 'launcher'] as const

export type HubArtifactKind = (typeof HUB_ARTIFACT_KINDS)[number]

export interface StoredArtifact extends ArtifactManifest {
  kind: HubArtifactKind
  signerFingerprint: string
  uploadedAt: string
  sizeBytes: number
  /** 旧布局：`<root>/state/artifacts/<name>-<version>`；非 linux-x64：`<root>/state/artifacts/platforms/<platform>/<name>-<version>`。 */
  dir: string
  tgzPath: string
  manifestPath: string
  signaturePath: string
}

export class ReleasesError extends Error {
  readonly code: ErrorCode

  constructor(code: ErrorCode, message: string) {
    super(message)
    this.name = 'ReleasesError'
    this.code = code
  }
}

/** 对外 DTO（不含本地路径）。 */
export function artifactInfo(artifact: StoredArtifact): ArtifactInfo {
  const kind: ArtifactKind = artifact.kind
  return {
    name: artifact.name,
    kind,
    version: artifact.version,
    protocol: artifact.protocol,
    sha256: artifact.sha256,
    signerFingerprint: artifact.signerFingerprint,
    uploadedAt: artifact.uploadedAt,
    sizeBytes: artifact.sizeBytes,
    platform: artifact.platform,
  }
}

export function artifactsDir(root: string): string {
  return join(stateDir(root), 'artifacts')
}

export function platformArtifactsDir(root: string): string {
  return join(artifactsDir(root), 'platforms')
}

function platformDirName(platform: string): string {
  return platform
}

/** manifest.name 归一化为制品 kind；runtime/launcher 也作为签名制品管理。 */
export function artifactKindOf(name: string): HubArtifactKind | undefined {
  return artifactKindOfName(name)
}

function safeDirectoryName(name: string): string {
  return name.replace(/^@/, '').replace(/[/\\]/g, '-')
}

/** 新制品按 manifest.platform 落盘：linux-x64 保持旧布局，其余进旧 gateway 扫描不到的子目录。 */
export function artifactDirFor(root: string, manifest: ArtifactManifest): string {
  const name = `${safeDirectoryName(manifest.name)}-${manifest.version}`
  if (manifest.platform === DEFAULT_ARTIFACT_PLATFORM) return join(artifactsDir(root), name)
  return join(platformArtifactsDir(root), platformDirName(manifest.platform), name)
}

/** 平台标识会拼进目录名，只接受受控取值。 */
export function assertSafePlatform(platform: string): asserts platform is ArtifactPlatform {
  if (!isArtifactPlatform(platform)) {
    throw new ReleasesError(
      'BAD_REQUEST',
      `unsupported artifact platform: ${JSON.stringify(platform)}`,
    )
  }
}

/** gateway 自升级只看 hub 自身平台。 */
export function hostArtifactPlatform(): DevicePlatform {
  return normalizePlatform(process.platform, process.arch) ?? DEFAULT_ARTIFACT_PLATFORM
}

/** launcher 是纯 JS，制品可为 any；其他制品种类不允许 any。 */
export function artifactMatches(
  kind: HubArtifactKind,
  artifactPlatform: string,
  devicePlatform: string | undefined,
): boolean {
  return platformMatches(artifactPlatform, devicePlatform, { allowAny: kind === 'launcher' })
}

/** 版本号会拼进目录名，必须是单个安全路径段。 */
export function assertSafeVersion(version: string): void {
  if (
    version === '' ||
    version === '.' ||
    version === '..' ||
    /[/\\\0]/.test(version) ||
    version.length > 128
  ) {
    throw new ReleasesError('BAD_REQUEST', `unsafe artifact version: ${JSON.stringify(version)}`)
  }
}

export function readArtifactMeta(dir: string): StoredArtifact | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8')) as unknown
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const meta = parsed as Record<string, unknown>
  const manifest = artifactManifestSchema.safeParse(meta.manifest)
  if (!manifest.success) return undefined
  const kind = artifactKindOf(manifest.data.name)
  if (kind === undefined) return undefined
  return {
    ...manifest.data,
    kind,
    signerFingerprint: String(meta.signerFingerprint ?? ''),
    uploadedAt: String(meta.uploadedAt ?? ''),
    sizeBytes: Number(meta.sizeBytes ?? 0),
    dir,
    tgzPath: join(dir, 'artifact.tgz'),
    manifestPath: join(dir, 'manifest.json'),
    signaturePath: join(dir, 'manifest.sig'),
  }
}

/**
 * 安装脚本代验用只读查询：读取磁盘上的原始 manifest.json + manifest.sig 现场验签，
 * 不信任可变的 meta.json。只有当验签通过的 manifest 与制品元数据完全一致时才返回钉扎值。
 */
export function verifiedArtifactPin(
  artifact: StoredArtifact,
  trustedKeys: readonly string[],
): VerifiedInstallPin | undefined {
  let manifestBytes: Buffer
  let signature: string
  try {
    manifestBytes = readFileSync(artifact.manifestPath)
    signature = readFileSync(artifact.signaturePath, 'utf8')
  } catch {
    return undefined
  }
  const verified = verifyManifest(manifestBytes, signature, trustedKeys)
  if (!verified.ok) return undefined
  const manifest = verified.manifest
  if (
    manifest.name !== artifact.name ||
    manifest.version !== artifact.version ||
    manifest.platform !== artifact.platform ||
    manifest.sha256 !== artifact.sha256
  ) {
    return undefined
  }
  return { version: manifest.version, sha256: manifest.sha256 }
}

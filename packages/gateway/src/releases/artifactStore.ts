import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import {
  ANY_PLATFORM,
  PROTOCOL_VERSION,
  type ArtifactKind,
  type DevicePlatform,
  type UpdateAvailable,
} from '@starhive/protocol'
import { extractTarGzStrict, ReleaseError, verifyArtifact } from '@starhive/release'

import { nowIso, type Clock } from '../types.js'
import {
  ReleasesError,
  artifactDirFor,
  artifactKindOf,
  artifactMatches,
  artifactsDir,
  assertSafePlatform,
  assertSafeVersion,
  platformArtifactsDir,
  readArtifactMeta,
  verifiedArtifactPin,
  type HubArtifactKind,
  type StoredArtifact,
  type VerifiedInstallPin,
} from './paths.js'
import { readTrustedKeys } from './trust.js'

export interface ArtifactStoreDeps {
  root: string
  clock: Clock
}

/**
 * 制品仓库：验签上传、严格解包校验、多平台目录查询与可用更新判定。
 */
export class ArtifactStore {
  constructor(private readonly deps: ArtifactStoreDeps) {}

  private readArtifactsFrom(dir: string): StoredArtifact[] {
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    const artifacts: StoredArtifact[] = []
    for (const entry of entries) {
      if (entry.startsWith('.')) continue
      const meta = readArtifactMeta(join(dir, entry))
      if (meta !== undefined) artifacts.push(meta)
    }
    return artifacts
  }

  /** 旧布局 + 平台子目录两处合并；按 kind+version+platform 区分。 */
  listArtifacts(): StoredArtifact[] {
    const artifacts = this.readArtifactsFrom(artifactsDir(this.deps.root))
    let platforms: string[]
    try {
      platforms = readdirSync(platformArtifactsDir(this.deps.root))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') platforms = []
      else throw error
    }
    for (const platform of platforms) {
      if (platform.startsWith('.')) continue
      artifacts.push(
        ...this.readArtifactsFrom(join(platformArtifactsDir(this.deps.root), platform)),
      )
    }
    return artifacts.sort((a, b) => a.uploadedAt.localeCompare(b.uploadedAt))
  }

  getArtifact(
    kind: HubArtifactKind,
    version: string,
    platform: string | undefined,
  ): StoredArtifact | undefined {
    return this.listArtifacts().find(
      artifact =>
        artifact.kind === kind &&
        artifact.version === version &&
        artifactMatches(kind, artifact.platform, platform),
    )
  }

  /** 某类制品中最近上传的一个（安装脚本下载最新 runtime/launcher/broker 用）。 */
  latestArtifact(kind: HubArtifactKind, platform: string | undefined): StoredArtifact | undefined {
    const artifacts = this.listArtifacts().filter(
      artifact => artifact.kind === kind && artifactMatches(kind, artifact.platform, platform),
    )
    return artifacts.at(-1)
  }

  /**
   * install.sh 的代验数据：取该平台的最新制品，现场验签其原始 manifest。
   * 验签失败或 manifest 与 meta 不一致时返回 undefined（脚本不会给该平台写钉扎值）。
   */
  installPin(kind: HubArtifactKind, platform: DevicePlatform): VerifiedInstallPin | undefined {
    const artifact = this.latestArtifact(kind, platform)
    if (artifact === undefined) return undefined
    const trusted = readTrustedKeys(this.deps.root).map(key => key.publicKeyPem)
    if (trusted.length === 0) return undefined
    return verifiedArtifactPin(artifact, trusted)
  }

  /**
   * 服务端判定的可用更新（architecture.md §6 / README）：
   * - 制品平台适用于该设备（launcher 可匹配 any）；
   * - 协议区间包含当前 `PROTOCOL_VERSION`；
   * - 版本号不同于当前运行版本；
   * - 上传时间严格晚于当前版本对应制品（当前版本不在仓库中视为最早）；
   * - 满足条件的制品中取最近上传的一个；没有则 undefined。
   */
  getUpdateAvailable(
    kind: ArtifactKind,
    currentVersion: string,
    platform: string | undefined,
  ): UpdateAvailable | undefined {
    const artifacts = this.listArtifacts().filter(
      artifact => artifact.kind === kind && artifactMatches(kind, artifact.platform, platform),
    )
    const current = artifacts.find(artifact => artifact.version === currentVersion)
    const baselineUploadedAt = current?.uploadedAt
    let candidate: StoredArtifact | undefined
    for (const artifact of artifacts) {
      if (artifact.version === currentVersion) continue
      if (PROTOCOL_VERSION < artifact.protocol.min || PROTOCOL_VERSION > artifact.protocol.max) {
        continue
      }
      // 当前版本不在仓库中：没有上传时间下界，任何兼容版本都算候选。
      if (baselineUploadedAt !== undefined && artifact.uploadedAt <= baselineUploadedAt) continue
      if (candidate === undefined || artifact.uploadedAt > candidate.uploadedAt) {
        candidate = artifact
      }
    }
    return candidate === undefined ? undefined : { version: candidate.version }
  }

  requireUpgradeArtifact(
    kind: ArtifactKind,
    version: string,
    platform: string | undefined,
  ): StoredArtifact {
    const all = this.listArtifacts().filter(
      artifact => artifact.kind === kind && artifact.version === version,
    )
    if (all.length === 0) {
      throw new ReleasesError('NOT_FOUND', `artifact ${kind}@${version} is not available`)
    }
    const artifact = all.find(item => artifactMatches(kind, item.platform, platform))
    if (artifact === undefined) {
      const platforms = [...new Set(all.map(item => item.platform))].sort().join(', ')
      throw new ReleasesError(
        'CONFLICT',
        `artifact ${kind}@${version} is not available for platform ${platform ?? 'unknown'}; available: ${platforms}`,
      )
    }
    if (PROTOCOL_VERSION < artifact.protocol.min || PROTOCOL_VERSION > artifact.protocol.max) {
      throw new ReleasesError(
        'CONFLICT',
        `artifact ${kind}@${version} supports protocol [${artifact.protocol.min}, ${artifact.protocol.max}], gateway protocol is ${PROTOCOL_VERSION}`,
      )
    }
    return artifact
  }

  async uploadArtifact(input: {
    tgz: Uint8Array
    manifestBytes: Uint8Array
    signature: string
  }): Promise<StoredArtifact> {
    const trustedKeys = readTrustedKeys(this.deps.root)
    const staging = join(artifactsDir(this.deps.root), `.upload-${randomUUID()}`)
    mkdirSync(staging, { recursive: true, mode: 0o700 })
    const tgzPath = join(staging, 'artifact.tgz')
    try {
      await writeFile(tgzPath, input.tgz, { mode: 0o600 })
      const verified = await verifyArtifact({
        tgzPath,
        manifestBytes: input.manifestBytes,
        sig: input.signature,
        trustedKeys: trustedKeys.map(key => key.publicKeyPem),
      })
      if (!verified.ok) {
        throw new ReleasesError(
          'BAD_REQUEST',
          `${verified.error.code}: ${verified.error.message}`,
        )
      }
      const manifest = verified.manifest
      const kind = artifactKindOf(manifest.name)
      if (kind === undefined) {
        throw new ReleasesError(
          'BAD_REQUEST',
          `artifact name ${manifest.name} is not gateway, broker, runtime or launcher`,
        )
      }
      assertSafeVersion(manifest.version)
      assertSafePlatform(manifest.platform)
      if (manifest.platform === ANY_PLATFORM && kind !== 'launcher') {
        throw new ReleasesError(
          'BAD_REQUEST',
          `only launcher artifacts may use platform ${ANY_PLATFORM}; ${kind} must name a device platform`,
        )
      }

      // 严格解包验证：拒绝 symlink/绝对路径/`..`/设备文件；不留半成品。
      const verifyDir = join(staging, 'extract')
      try {
        await extractTarGzStrict({ archive: tgzPath, destDir: verifyDir })
      } catch (error) {
        if (error instanceof ReleaseError) {
          throw new ReleasesError('BAD_REQUEST', `${error.code}: ${error.message}`)
        }
        throw error
      }
      await rm(verifyDir, { recursive: true, force: true })

      const dir = artifactDirFor(this.deps.root, manifest)
      const existing = readArtifactMeta(dir)
      if (existing !== undefined) {
        if (existing.sha256 !== manifest.sha256) {
          throw new ReleasesError(
            'CONFLICT',
            `artifact ${manifest.name}@${manifest.version} (${manifest.platform}) already exists with a different sha256`,
          )
        }
        await rm(staging, { recursive: true, force: true })
        return existing
      }
      if (existsSync(dir)) {
        throw new ReleasesError('CONFLICT', `artifact directory already exists: ${dir}`)
      }

      const sizeBytes = input.tgz.byteLength
      await writeFile(join(staging, 'manifest.json'), input.manifestBytes, { mode: 0o600 })
      await writeFile(join(staging, 'manifest.sig'), `${input.signature.trim()}\n`, { mode: 0o600 })
      const meta = {
        manifest,
        signerFingerprint: verified.signer.fingerprint,
        uploadedAt: nowIso(this.deps.clock),
        sizeBytes,
      }
      await writeFile(join(staging, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`, {
        mode: 0o600,
      })
      const targetDir = dirname(dir)
      await mkdir(targetDir, { recursive: true })
      try {
        await rename(staging, dir)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          throw new ReleasesError('CONFLICT', `artifact directory already exists: ${dir}`)
        }
        throw error
      }
      const stored = readArtifactMeta(dir)
      if (stored === undefined) {
        throw new ReleasesError('INTERNAL', `stored artifact metadata is unreadable: ${dir}`)
      }
      return stored
    } finally {
      await rm(staging, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}

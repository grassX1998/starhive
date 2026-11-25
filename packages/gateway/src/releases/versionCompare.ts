const CORE_PATTERN = /^v?(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/i
const STANDARD_PRERELEASE_PATTERN = /^(alpha|beta|rc|pre|canary|dev)(?:[.-].*|\d.*)?$/i

interface ParsedVersion {
  major: number
  minor: number
  patch: number
  suffix: string | undefined
  isStandardPrerelease: boolean
}

function parseVersion(raw: string): ParsedVersion | undefined {
  const match = CORE_PATTERN.exec(raw.trim())
  if (match === null) return undefined
  const suffix = match[4]
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    suffix,
    isStandardPrerelease: suffix !== undefined && STANDARD_PRERELEASE_PATTERN.test(suffix),
  }
}

function comparePrerelease(a: string, b: string): number {
  const pa = a.split(/[.-]/)
  const pb = b.split(/[.-]/)
  const len = Math.max(pa.length, pb.length)
  for (let i = 0; i < len; i += 1) {
    const sa = pa[i]
    const sb = pb[i]
    if (sa === undefined) return -1
    if (sb === undefined) return 1
    const na = /^\d+$/.test(sa) ? Number(sa) : undefined
    const nb = /^\d+$/.test(sb) ? Number(sb) : undefined
    if (na !== undefined && nb !== undefined) {
      if (na !== nb) return na > nb ? 1 : -1
      continue
    }
    if (na !== undefined) return -1
    if (nb !== undefined) return 1
    const cmp = sa.localeCompare(sb)
    if (cmp !== 0) return cmp
  }
  return 0
}

/**
 * 比较两个制品版本号：
 * - 返回 `> 0` 表示 a 新于 b，`< 0` 表示 a 旧于 b，`0` 表示语义相等；
 * - 返回 `null` 表示无法仅凭版本字符串决定先后（例如同核心版本的 git-sha / 测试后缀
 *   `0.1.0` vs `0.1.0-v2`、`0.1.0-aaa` vs `0.1.0-bbb`），调用方应回退到 `uploadedAt` 比较。
 *
 * 该规则既防止从 GitHub 同步历史旧版本（如 0.1.5）覆盖新版本（0.2.0），
 * 也保持既有基于后缀和上传时间的开发/测试升级语义完全兼容。
 */
export function compareArtifactVersions(a: string, b: string): number | null {
  if (a === b) return 0
  const pa = parseVersion(a)
  const pb = parseVersion(b)
  if (pa === undefined || pb === undefined) return null

  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1

  // 同核心三段：仅对标准 SemVer 预发布（alpha/beta/rc/pre/canary/dev）按预发布语义排序；
  // 其余开发构建/测试后缀（如 0.1.0-v2、0.1.0-80432c9）返回 null 交由上传时间判定。
  const aPure = pa.suffix === undefined
  const bPure = pb.suffix === undefined
  if (aPure && pb.isStandardPrerelease) return 1
  if (bPure && pa.isStandardPrerelease) return -1
  if (pa.isStandardPrerelease && pb.isStandardPrerelease && pa.suffix !== undefined && pb.suffix !== undefined) {
    return comparePrerelease(pa.suffix, pb.suffix)
  }
  return null
}

/** 比较两个已入库制品的新旧（> 0 表示 a 更新）。 */
export function compareStoredArtifacts(
  a: { version: string; uploadedAt: string },
  b: { version: string; uploadedAt: string },
): number {
  const versionOrder = compareArtifactVersions(a.version, b.version)
  if (versionOrder !== null && versionOrder !== 0) return versionOrder
  return a.uploadedAt.localeCompare(b.uploadedAt)
}

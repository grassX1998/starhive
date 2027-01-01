/**
 * 严格 SemVer 2.0.0 解析与比较器（纯函数、无外部依赖）：
 * - 支持可选前导 `v`（如 `v1.2.3`）与标准 `major.minor.patch[-prerelease][+build]`；
 * - 严格拒绝前导零（数值段与纯数字预发布段）、非法字符或缺失段，非法输入 fail-closed 返回 `null` / `false`；
 * - 遵循 SemVer 2.0.0 §11 优先级规则：正式版 > 预发布版、纯数字标识按数值比较且低于字母标识、忽略 build metadata。
 */
export interface ParsedSemver {
  readonly major: number
  readonly minor: number
  readonly patch: number
  readonly prerelease: readonly (number | string)[]
  readonly build: readonly string[]
}

const STRICT_SEMVER_RE =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/

const NUMERIC_IDENT_RE = /^(?:0|[1-9]\d*)$/
const ALL_DIGITS_RE = /^\d+$/

export function parseSemverStrict(raw: string): ParsedSemver | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed === '') return null
  const match = STRICT_SEMVER_RE.exec(trimmed)
  if (match === null) return null

  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null
  }

  const prerelease: Array<number | string> = []
  if (match[4] !== undefined) {
    for (const part of match[4].split('.')) {
      if (ALL_DIGITS_RE.test(part)) {
        // SemVer 2.0.0 §9：纯数字预发布标识不允许前导零（如 01）。
        if (!NUMERIC_IDENT_RE.test(part)) return null
        const num = Number(part)
        if (!Number.isSafeInteger(num)) return null
        prerelease.push(num)
      } else {
        prerelease.push(part)
      }
    }
  }

  const build = match[5] !== undefined ? match[5].split('.') : []
  return { major, minor, patch, prerelease, build }
}

function compareCore(a: ParsedSemver, b: ParsedSemver): -1 | 0 | 1 {
  if (a.major !== b.major) return a.major > b.major ? 1 : -1
  if (a.minor !== b.minor) return a.minor > b.minor ? 1 : -1
  if (a.patch !== b.patch) return a.patch > b.patch ? 1 : -1
  return 0
}

function comparePrerelease(
  a: readonly (number | string)[],
  b: readonly (number | string)[],
): -1 | 0 | 1 {
  if (a.length === 0 && b.length === 0) return 0
  if (a.length === 0) return 1
  if (b.length === 0) return -1

  const len = Math.min(a.length, b.length)
  for (let i = 0; i < len; i += 1) {
    const ai = a[i]!
    const bi = b[i]!
    if (ai === bi) continue
    const aNum = typeof ai === 'number'
    const bNum = typeof bi === 'number'
    if (aNum && bNum) return ai > bi ? 1 : -1
    if (aNum !== bNum) return aNum ? -1 : 1
    return (ai as string) > (bi as string) ? 1 : -1
  }
  if (a.length === b.length) return 0
  return a.length > b.length ? 1 : -1
}

/**
 * 严格按 SemVer 2.0.0 比较两个版本号：
 * - 任一版本不合法时返回 `null`（fail-closed）；
 * - 否则返回 `-1`（a < b）、`0`（a == b，忽略 build metadata）或 `1`（a > b）。
 */
export function compareSemverStrict(a: string, b: string): -1 | 0 | 1 | null {
  const pa = parseSemverStrict(a)
  const pb = parseSemverStrict(b)
  if (pa === null || pb === null) return null
  const core = compareCore(pa, pb)
  if (core !== 0) return core
  return comparePrerelease(pa.prerelease, pb.prerelease)
}

/** 仅当双方均为合法 SemVer 2.0.0 且 `candidate > current` 时返回 `true`，其余一律 fail-closed 返回 `false`。 */
export function isStrictlyNewerSemver(candidate: string, current: string): boolean {
  const cmp = compareSemverStrict(candidate, current)
  return cmp !== null && cmp > 0
}

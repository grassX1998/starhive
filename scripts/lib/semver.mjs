export const CONVENTIONAL_SUBJECT_RE = /^([a-z]+)(?:\(([^)]+)\))?(!)?:\s*(.+)$/i
const STABLE_SEMVER_RE = /^v?([0-9]+)\.([0-9]+)\.([0-9]+)$/
const SEMVER_TAG_RE = /^v?([0-9]+)\.([0-9]+)\.([0-9]+)(?:-(.+))?$/

export function normalizeVersion(raw) {
  return String(raw ?? '').trim().replace(/^v/i, '')
}

export function parseStableSemver(raw) {
  const match = STABLE_SEMVER_RE.exec(String(raw ?? '').trim())
  if (match === null) return undefined
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  }
}

export function parseSemverTag(raw) {
  const match = SEMVER_TAG_RE.exec(String(raw ?? '').trim())
  if (match === null) return undefined
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ?? '',
  }
}

export function compareStableSemver(a, b) {
  if (a.major !== b.major) return a.major - b.major
  if (a.minor !== b.minor) return a.minor - b.minor
  return a.patch - b.patch
}

/** 比较两个带可选 prerelease 的 SemVer（升序；同核心三段时稳定版 > 预发布版）。 */
export function compareSemver(a, b) {
  const core = compareStableSemver(a, b)
  if (core !== 0) return core
  const aPre = a.prerelease ?? ''
  const bPre = b.prerelease ?? ''
  if ((aPre === '') !== (bPre === '')) {
    return aPre === '' ? 1 : -1
  }
  return aPre.localeCompare(bPre)
}

export function formatVersionTag(semver) {
  return `v${semver.major}.${semver.minor}.${semver.patch}`
}

export function findLatestStableTag(tags) {
  let bestTag
  let bestSemver
  for (const raw of tags) {
    const tag = String(raw ?? '').trim()
    if (!tag.startsWith('v')) continue
    const parsed = parseStableSemver(tag)
    if (parsed === undefined) continue
    if (bestSemver === undefined || compareStableSemver(parsed, bestSemver) > 0) {
      bestTag = tag
      bestSemver = parsed
    }
  }
  return bestTag
}

export function selectPreviousTag(tags, currentTag) {
  const normalizedCurrent = normalizeVersion(currentTag)
  const candidates = tags
    .map(line => String(line ?? '').trim())
    .filter(tag => tag !== '' && normalizeVersion(tag) !== normalizedCurrent)

  if (candidates.length === 0) return undefined

  candidates.sort((a, b) => {
    const sa = parseSemverTag(a)
    const sb = parseSemverTag(b)
    if (sa && sb) return compareSemver(sb, sa)
    if (sa) return -1
    if (sb) return 1
    return 0
  })

  return candidates[0]
}

export function isMergeCommitSubject(subject) {
  return /^Merge\s/i.test(String(subject ?? '').trim())
}

export function parseConventionalSubject(subject) {
  const trimmed = String(subject ?? '').trim()
  const match = CONVENTIONAL_SUBJECT_RE.exec(trimmed)
  if (match === null) return undefined
  return {
    type: (match[1] ?? '').toLowerCase(),
    scope: match[2] ?? '',
    breaking: match[3] === '!',
    summary: (match[4] ?? '').trim(),
  }
}

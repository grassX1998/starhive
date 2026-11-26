#!/usr/bin/env node
/**
 * 解析自动发版计划（供 .github/workflows/release.yml 使用）。
 *
 *   node scripts/resolve-next-version.mjs [--to-ref HEAD]
 *                                         [--explicit-tag v0.3.0]
 *                                         [--prerelease true|false]
 *                                         [--force]
 *                                         [--github-output "$GITHUB_OUTPUT"]
 *
 * 规则：
 * 1. 指定 `--explicit-tag`（如推送 v* tag 或 workflow_dispatch 填写 tag）时，校验格式并直接放行。
 * 2. 未指定 `--explicit-tag`（合入 master 自动发版）时：
 *    - 若 toRef 已存在 v* tag，跳过发版（already-tagged）；
 *    - 若 HEAD 提交信息包含 `[skip release]` / `[no release]`（且未传 `--force`），跳过发版；
 *    - 从上一个已合并到 toRef 的稳定 SemVer tag（vX.Y.Z）到 toRef 的非 merge 提交中，
 *      按 Conventional Commits 决定版本递增幅度：
 *      - BREAKING CHANGE / `!`：major >= 1 时升 major，0.x.y 阶段升 minor；
 *      - feat：升 minor；
 *      - fix / perf / refactor / revert / 非 Conventional 提交：升 patch；
 *      - 仅 docs / chore / ci / test / build / style：默认跳过（`--force` 时升 patch）。
 */
import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const USAGE = `Usage: node scripts/resolve-next-version.mjs [options]

  --to-ref <ref>            目标 git ref（默认 HEAD）
  --explicit-tag <tag>      显式指定发布 tag（推送 v* tag 或手动输入）
  --prerelease <bool>       是否标记为 prerelease（true/false，默认 false）
  --force                   自动模式下即使无可发版提交也按 patch 递增（已打 tag 仍跳过）
  --github-output <file>    将结果追加写入 GitHub Actions GITHUB_OUTPUT 文件
  --cwd <dir>               git 仓库目录（默认当前仓库根目录）
  --help, -h                显示帮助
`

const EXPLICIT_TAG_RE = /^v[0-9]+\.[0-9]+\.[0-9]+([-.][0-9A-Za-z._+-]+)?$/
const STABLE_SEMVER_RE = /^v?([0-9]+)\.([0-9]+)\.([0-9]+)$/
const CONVENTIONAL_SUBJECT_RE = /^([a-z]+)(?:\(([^)]+)\))?(!)?:\s*(.+)$/i
const BREAKING_BODY_RE = /(?:^|\r?\n)BREAKING[ -]CHANGE:\s*\S/i
const SKIP_RELEASE_RE = /\[(skip|no)\s+release\]/i

const PATCH_TYPES = new Set(['fix', 'perf', 'refactor', 'revert'])
const NON_RELEASABLE_TYPES = new Set(['docs', 'style', 'test', 'build', 'ci', 'chore'])
const BUMP_RANK = { none: 0, patch: 1, minor: 2, major: 3 }

export function parseStableSemver(raw) {
  const match = STABLE_SEMVER_RE.exec(String(raw ?? '').trim())
  if (match === null) return undefined
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  }
}

export function compareStableSemver(a, b) {
  if (a.major !== b.major) return a.major - b.major
  if (a.minor !== b.minor) return a.minor - b.minor
  return a.patch - b.patch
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

export function hasSkipReleaseMarker(text) {
  return SKIP_RELEASE_RE.test(String(text ?? ''))
}

export function classifyCommitBump(subject, body, currentMajor) {
  const trimmedSubject = String(subject ?? '').trim()
  const trimmedBody = String(body ?? '')
  if (trimmedSubject === '' || /^Merge\s/i.test(trimmedSubject)) {
    return 'none'
  }
  const match = CONVENTIONAL_SUBJECT_RE.exec(trimmedSubject)
  const isBreaking = match?.[3] === '!' || BREAKING_BODY_RE.test(trimmedBody)
  if (isBreaking) {
    return currentMajor >= 1 ? 'major' : 'minor'
  }
  if (match === null) {
    return 'patch'
  }
  const type = (match[1] ?? '').toLowerCase()
  if (type === 'feat') return 'minor'
  if (PATCH_TYPES.has(type)) return 'patch'
  if (NON_RELEASABLE_TYPES.has(type)) return 'none'
  return 'patch'
}

export function bumpSemver(base, bump) {
  if (base === undefined) {
    return { major: 0, minor: 1, patch: 0 }
  }
  if (bump === 'major') {
    return { major: base.major + 1, minor: 0, patch: 0 }
  }
  if (bump === 'minor') {
    return { major: base.major, minor: base.minor + 1, patch: 0 }
  }
  return { major: base.major, minor: base.minor, patch: base.patch + 1 }
}

export function resolveExplicitReleasePlan({ explicitTag, prerelease = false, mergedTags = [] }) {
  const tag = String(explicitTag ?? '').trim()
  if (!EXPLICIT_TAG_RE.test(tag)) {
    throw new Error(`Invalid release tag: ${tag} (expected vX.Y.Z)`)
  }
  const version = tag.slice(1)
  const isPrerelease = Boolean(prerelease) || version.includes('-')
  const previousTag = findLatestStableTag(mergedTags.filter(item => item.trim() !== tag))
  return {
    shouldRelease: true,
    mode: 'explicit',
    tag,
    version,
    prerelease: isPrerelease,
    previousTag: previousTag ?? '',
    bump: 'explicit',
    reason: 'explicit-tag',
  }
}

export function resolveAutoReleasePlan({
  mergedTags = [],
  allTags = mergedTags,
  headTags = [],
  commits = [],
  headCommit = undefined,
  force = false,
  prerelease = false,
}) {
  const existingHeadTag = headTags.find(tag => EXPLICIT_TAG_RE.test(String(tag ?? '').trim()))
  if (existingHeadTag !== undefined) {
    return {
      shouldRelease: false,
      mode: 'auto',
      tag: '',
      version: '',
      prerelease: false,
      previousTag: existingHeadTag.trim(),
      bump: 'none',
      reason: 'already-tagged',
    }
  }

  const previousTag = findLatestStableTag(mergedTags)
  const globalLatestTag = findLatestStableTag(allTags)
  const headText = headCommit ? `${headCommit.subject ?? ''}\n${headCommit.body ?? ''}` : ''
  if (!force && hasSkipReleaseMarker(headText)) {
    return {
      shouldRelease: false,
      mode: 'auto',
      tag: '',
      version: '',
      prerelease: false,
      previousTag: previousTag ?? '',
      bump: 'none',
      reason: 'skip-release-marker',
    }
  }

  const prevSemver = previousTag ? parseStableSemver(previousTag) : undefined
  const globalSemver = globalLatestTag ? parseStableSemver(globalLatestTag) : undefined
  let baseSemver = prevSemver
  if (globalSemver !== undefined && (baseSemver === undefined || compareStableSemver(globalSemver, baseSemver) > 0)) {
    baseSemver = globalSemver
  }
  const currentMajor = baseSemver?.major ?? 0

  let highestBump = 'none'
  for (const commit of commits) {
    const commitBump = classifyCommitBump(commit.subject, commit.body, currentMajor)
    if (BUMP_RANK[commitBump] > BUMP_RANK[highestBump]) {
      highestBump = commitBump
    }
  }

  if (highestBump === 'none' && force) {
    highestBump = 'patch'
  }

  if (highestBump === 'none') {
    return {
      shouldRelease: false,
      mode: 'auto',
      tag: '',
      version: '',
      prerelease: false,
      previousTag: previousTag ?? '',
      bump: 'none',
      reason: 'no-releasable-commits',
    }
  }

  const allTagSet = new Set(allTags.map(item => String(item ?? '').trim()))
  let nextSemver = bumpSemver(baseSemver, highestBump)
  while (allTagSet.has(formatVersionTag(nextSemver))) {
    nextSemver = bumpSemver(nextSemver, 'patch')
  }
  const tag = formatVersionTag(nextSemver)
  const version = tag.slice(1)

  return {
    shouldRelease: true,
    mode: 'auto',
    tag,
    version,
    prerelease: Boolean(prerelease),
    previousTag: previousTag ?? '',
    bump: highestBump,
    reason: force && commits.length === 0 ? 'forced-release' : `auto-${highestBump}`,
  }
}

function runGit(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

function readGitLines(cwd, args) {
  try {
    const raw = runGit(cwd, args)
    if (raw === '') return []
    return raw.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  } catch {
    return []
  }
}

export function readGitCommitsWithBody(cwd, fromRef, toRef = 'HEAD') {
  const range = fromRef ? `${fromRef}..${toRef}` : toRef
  let raw
  try {
    raw = runGit(cwd, ['log', range, '--no-merges', '--pretty=format:%H%x1f%s%x1f%b%x1e'])
  } catch {
    return []
  }
  if (raw === '') return []
  return raw
    .split('\x1e')
    .map(record => record.trim())
    .filter(Boolean)
    .map(record => {
      const [hash = '', subject = '', body = ''] = record.split('\x1f')
      return { hash: hash.trim(), subject: subject.trim(), body: body.trim() }
    })
    .filter(item => item.subject !== '')
}

export function readHeadCommit(cwd, toRef = 'HEAD') {
  let raw
  try {
    raw = runGit(cwd, ['log', '-1', '--pretty=format:%H%x1f%s%x1f%b', toRef])
  } catch {
    return undefined
  }
  if (raw === '') return undefined
  const [hash = '', subject = '', body = ''] = raw.split('\x1f')
  return { hash: hash.trim(), subject: subject.trim(), body: body.trim() }
}

export function resolvePlanFromGit({
  cwd = repoRoot,
  toRef = 'HEAD',
  explicitTag = '',
  prerelease = false,
  force = false,
}) {
  const mergedTags = readGitLines(cwd, ['tag', '--list', 'v*', '--merged', toRef])
  if (explicitTag.trim() !== '') {
    return resolveExplicitReleasePlan({ explicitTag, prerelease, mergedTags })
  }
  const allTags = readGitLines(cwd, ['tag', '--list', 'v*'])
  const headTags = readGitLines(cwd, ['tag', '--points-at', toRef, '--list', 'v*'])
  const previousTag = findLatestStableTag(mergedTags)
  const commits = readGitCommitsWithBody(cwd, previousTag, toRef)
  const headCommit = readHeadCommit(cwd, toRef)
  return resolveAutoReleasePlan({
    mergedTags,
    allTags,
    headTags,
    commits,
    headCommit,
    force,
    prerelease,
  })
}

function parseBool(raw) {
  const normalized = String(raw ?? '').trim().toLowerCase()
  return normalized === 'true' || normalized === '1' || normalized === 'yes'
}

export function parseArgs(argv) {
  const options = {
    toRef: 'HEAD',
    explicitTag: '',
    prerelease: false,
    force: false,
    githubOutput: undefined,
    cwd: repoRoot,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') return undefined
    if (arg === '--force') {
      options.force = true
      continue
    }
    const eq = arg.indexOf('=')
    const name = eq === -1 ? arg : arg.slice(0, eq)
    let value = eq === -1 ? undefined : arg.slice(eq + 1)
    if (value === undefined) {
      i += 1
      value = argv[i]
      if (value === undefined) throw new Error(`missing value for ${name}`)
    }
    switch (name) {
      case '--to-ref':
        options.toRef = value
        break
      case '--explicit-tag':
        options.explicitTag = value
        break
      case '--prerelease':
        options.prerelease = parseBool(value)
        break
      case '--github-output':
        options.githubOutput = value
        break
      case '--cwd':
        options.cwd = resolve(repoRoot, value)
        break
      default:
        throw new Error(`unknown option: ${name}`)
    }
  }
  return options
}

function writeGitHubOutputs(filePath, plan) {
  const lines = [
    `should_release=${plan.shouldRelease ? 'true' : 'false'}`,
    `mode=${plan.mode}`,
    `tag=${plan.tag}`,
    `version=${plan.version}`,
    `prerelease=${plan.prerelease ? 'true' : 'false'}`,
    `previous_tag=${plan.previousTag}`,
    `bump=${plan.bump}`,
    `reason=${plan.reason}`,
  ]
  appendFileSync(filePath, `${lines.join('\n')}\n`, 'utf8')
}

function main() {
  const parsed = parseArgs(process.argv.slice(2))
  if (parsed === undefined) {
    process.stdout.write(USAGE)
    return
  }
  const plan = resolvePlanFromGit(parsed)
  if (parsed.githubOutput) {
    writeGitHubOutputs(parsed.githubOutput, plan)
  }
  process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`)
}

const isMain =
  process.argv[1] !== undefined &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url

if (isMain) {
  try {
    main()
  } catch (error) {
    console.error(`resolve-next-version failed: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}

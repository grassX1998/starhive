#!/usr/bin/env node
/**
 * 提取或生成 GitHub Release Changelog。
 *
 *   node scripts/generate-changelog.mjs --version v0.2.0 [--out notes.md]
 *                                       [--changelog CHANGELOG.md]
 *                                       [--from-ref v0.1.0] [--to-ref HEAD]
 *                                       [--update-changelog]
 *
 * 规则：
 * 1. 优先从 CHANGELOG.md 中提取 `## [0.2.0]` / `## [v0.2.0]` 段落；
 * 2. 若未找到对应版本段落，则按 git 提交记录（上一个 v* tag 到 toRef）按 Conventional Commits
 *    分组生成中文 Release Notes；
 * 3. 指定 `--update-changelog` 时，若 CHANGELOG.md 尚未包含该版本，会把生成的条目写入 `[Unreleased]` 下方。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const USAGE = `Usage: node scripts/generate-changelog.mjs --version <tag-or-ver> [options]

  --version <ver>       目标版本号或 tag（如 v0.2.0 或 0.2.0）
  --changelog <file>    CHANGELOG.md 路径（默认仓库根目录 CHANGELOG.md）
  --from-ref <ref>      git 起点 ref（缺省自动找目标之前最近的 v* tag）
  --to-ref <ref>        git 终点 ref（默认 HEAD）
  --out <file>          将提取/生成的 Release Notes 写入指定文件（缺省输出到 stdout）
  --update-changelog    若 CHANGELOG.md 无该版本，写入新版本段落
  --date <YYYY-MM-DD>   写入 CHANGELOG.md 时的发布日期（默认当天 UTC）
  --help, -h            显示帮助
`

export function normalizeVersion(raw) {
  return String(raw ?? '').trim().replace(/^v/i, '')
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 从 Keep a Changelog 格式文本中提取指定版本段落（不含顶层 `## [...]` 标题行）。
 * 找不到或内容为空时返回 undefined。
 */
export function extractChangelogSection(changelogText, rawVersion) {
  const version = normalizeVersion(rawVersion)
  if (version === '') return undefined
  const headingPattern = new RegExp(
    `^##\\s+\\[?v?${escapeRegExp(version)}\\]?(?:\\s+-\\s+.*)?\\s*$`,
    'i',
  )
  const lines = changelogText.split(/\r?\n/)
  let startIndex = -1
  for (let i = 0; i < lines.length; i += 1) {
    if (headingPattern.test(lines[i] ?? '')) {
      startIndex = i + 1
      break
    }
  }
  if (startIndex === -1) return undefined

  let endIndex = lines.length
  for (let i = startIndex; i < lines.length; i += 1) {
    if (/^##\s+/.test(lines[i] ?? '')) {
      endIndex = i
      break
    }
  }
  const body = lines.slice(startIndex, endIndex).join('\n').trim()
  return body === '' ? undefined : body
}

const COMMIT_GROUPS = [
  { key: 'feat', title: '新特性', types: new Set(['feat']) },
  { key: 'fix', title: '问题修复', types: new Set(['fix']) },
  { key: 'improve', title: '优化与重构', types: new Set(['perf', 'refactor']) },
  { key: 'other', title: '其他变更', types: new Set(['docs', 'chore', 'test', 'ci', 'build', 'style']) },
]

/**
 * 将 `[{hash, subject}]` 按 Conventional Commits 分组渲染为 Markdown。
 */
export function formatCommitsAsChangelog(commits) {
  const buckets = new Map(COMMIT_GROUPS.map(group => [group.key, []]))
  const conventional = /^([a-z]+)(?:\(([^)]+)\))?(!)?:\s*(.+)$/i

  for (const commit of commits) {
    const subject = String(commit.subject ?? '').trim()
    if (subject === '' || /^Merge\s/i.test(subject)) continue
    const shortHash = String(commit.hash ?? '').trim().slice(0, 8)
    const suffix = shortHash === '' ? '' : ` (${shortHash})`
    const match = conventional.exec(subject)
    if (match === null) {
      buckets.get('other').push(`- ${subject}${suffix}`)
      continue
    }
    const type = (match[1] ?? '').toLowerCase()
    const scope = match[2] ? `**${match[2]}**: ` : ''
    const breaking = match[3] === '!' ? '[BREAKING] ' : ''
    const summary = (match[4] ?? '').trim()
    const group = COMMIT_GROUPS.find(item => item.types.has(type)) ?? COMMIT_GROUPS[3]
    buckets.get(group.key).push(`- ${breaking}${scope}${summary}${suffix}`)
  }

  const sections = []
  for (const group of COMMIT_GROUPS) {
    const items = buckets.get(group.key) ?? []
    if (items.length === 0) continue
    sections.push(`### ${group.title}\n${items.join('\n')}`)
  }
  if (sections.length === 0) {
    return '### 变更说明\n- 常规维护与构建更新。'
  }
  return sections.join('\n\n')
}

function runGit(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

function parseSemverTag(raw) {
  const match = /^v?([0-9]+)\.([0-9]+)\.([0-9]+)(?:-(.+))?$/.exec(String(raw ?? '').trim())
  if (match === null) return undefined
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ?? '',
  }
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
    if (sa && sb) {
      if (sa.major !== sb.major) return sb.major - sa.major
      if (sa.minor !== sb.minor) return sb.minor - sa.minor
      if (sa.patch !== sb.patch) return sb.patch - sa.patch
      // 同核心三段时稳定版优先于预发布版
      if ((sa.prerelease === '') !== (sb.prerelease === '')) {
        return sa.prerelease === '' ? -1 : 1
      }
      return sb.prerelease.localeCompare(sa.prerelease)
    }
    if (sa) return -1
    if (sb) return 1
    return 0
  })

  return candidates[0]
}

export function findPreviousTag(cwd, currentTag, toRef = 'HEAD') {
  let raw
  try {
    raw = runGit(cwd, ['tag', '--list', 'v*', '--sort=-creatordate', '--merged', toRef])
  } catch {
    return undefined
  }
  return selectPreviousTag(raw.split(/\r?\n/), currentTag)
}

export function readGitCommits(cwd, fromRef, toRef = 'HEAD') {
  const range = fromRef ? `${fromRef}..${toRef}` : toRef
  let raw
  try {
    raw = runGit(cwd, ['log', range, '--no-merges', '--pretty=format:%H%x1f%s'])
  } catch {
    return []
  }
  if (raw === '') return []
  return raw
    .split(/\r?\n/)
    .map(line => {
      const [hash, subject] = line.split('\x1f')
      return { hash: hash ?? '', subject: subject ?? '' }
    })
    .filter(item => item.subject !== '')
}

/**
 * 将新版本段落插入 CHANGELOG.md（紧跟在 `## [Unreleased]` 段落之后，或顶部第一个 `## ` 之前）。
 */
export function prependChangelogSection(changelogText, rawVersion, date, body) {
  const version = normalizeVersion(rawVersion)
  const section = `## [${version}] - ${date}\n\n${body.trim()}`
  const lines = changelogText.split(/\r?\n/)
  const unreleasedIdx = lines.findIndex(line => /^##\s+\[?Unreleased\]?\s*$/i.test(line))
  if (unreleasedIdx !== -1) {
    let insertAt = lines.length
    for (let i = unreleasedIdx + 1; i < lines.length; i += 1) {
      if (/^##\s+/.test(lines[i] ?? '')) {
        insertAt = i
        break
      }
    }
    const before = lines.slice(0, insertAt).join('\n').trimEnd()
    const after = lines.slice(insertAt).join('\n').trimStart()
    return after === '' ? `${before}\n\n${section}\n` : `${before}\n\n${section}\n\n${after}\n`
  }
  const firstHeading = lines.findIndex(line => /^##\s+/.test(line))
  if (firstHeading !== -1) {
    const before = lines.slice(0, firstHeading).join('\n').trimEnd()
    const after = lines.slice(firstHeading).join('\n').trimStart()
    return `${before}\n\n${section}\n\n${after}\n`
  }
  return `# Changelog\n\n${section}\n`
}

export function parseArgs(argv) {
  const options = {
    version: undefined,
    changelog: joinDefaultChangelog(),
    fromRef: undefined,
    toRef: 'HEAD',
    out: undefined,
    updateChangelog: false,
    date: new Date().toISOString().slice(0, 10),
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') return undefined
    if (arg === '--update-changelog') {
      options.updateChangelog = true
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
      case '--version':
        options.version = value
        break
      case '--changelog':
        options.changelog = resolve(repoRoot, value)
        break
      case '--from-ref':
        options.fromRef = value
        break
      case '--to-ref':
        options.toRef = value
        break
      case '--out':
        options.out = resolve(repoRoot, value)
        break
      case '--date':
        options.date = value
        break
      default:
        throw new Error(`unknown option: ${name}`)
    }
  }
  if (!options.version) throw new Error('--version is required')
  return options
}

function joinDefaultChangelog() {
  return resolve(repoRoot, 'CHANGELOG.md')
}

function main() {
  const parsed = parseArgs(process.argv.slice(2))
  if (parsed === undefined) {
    process.stdout.write(USAGE)
    return
  }
  const version = normalizeVersion(parsed.version)
  const existingText = existsSync(parsed.changelog) ? readFileSync(parsed.changelog, 'utf8') : ''
  let notes = extractChangelogSection(existingText, version)
  let fromChangelog = true
  if (notes === undefined) {
    fromChangelog = false
    const fromRef = parsed.fromRef ?? findPreviousTag(repoRoot, parsed.version, parsed.toRef)
    const commits = readGitCommits(repoRoot, fromRef, parsed.toRef)
    notes = formatCommitsAsChangelog(commits)
  }

  if (parsed.updateChangelog && !fromChangelog) {
    const updated = prependChangelogSection(existingText, version, parsed.date, notes)
    writeFileSync(parsed.changelog, updated, 'utf8')
  }

  const output = `${notes.trim()}\n`
  if (parsed.out !== undefined) {
    writeFileSync(parsed.out, output, 'utf8')
  } else {
    process.stdout.write(output)
  }
}

const isMain =
  process.argv[1] !== undefined &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url

if (isMain) {
  try {
    main()
  } catch (error) {
    console.error(`generate-changelog failed: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}

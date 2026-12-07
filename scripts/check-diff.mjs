#!/usr/bin/env node
/**
 * 轻量变更体量与测试占比软提醒脚本（本地自检 & GitHub PR Summary）。
 * 仅输出观测统计与软告警，始终以 0 退出，不阻断 CI 合入。
 */
import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__|e2e)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i
const PATCH_TEST_NAME_RE = /(?:batch\d*|secondBatch|thirdBatch|fixes)\.(?:test|spec)\.[cm]?[jt]sx?$/i

export function isTestFile(filePath) {
  return TEST_FILE_RE.test(filePath)
}

export function isPatchStyleTestFile(filePath) {
  return isTestFile(filePath) && PATCH_TEST_NAME_RE.test(filePath)
}

/**
 * 解析 `git diff --numstat` 与新增文件列表，生成体量统计与软提醒。
 * @param {string} numstatText
 * @param {string[]} addedFiles
 */
export function analyzeDiffNumstat(numstatText, addedFiles = []) {
  const files = []
  let srcAdd = 0
  let srcDel = 0
  let testAdd = 0
  let testDel = 0

  for (const rawLine of numstatText.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const parts = line.split('\t')
    if (parts.length < 3) continue
    const [aStr, dStr, ...pathParts] = parts
    const filePath = pathParts.join('\t')
    const add = aStr === '-' ? 0 : Number.parseInt(aStr, 10) || 0
    const del = dStr === '-' ? 0 : Number.parseInt(dStr, 10) || 0
    const kind = isTestFile(filePath) ? 'test' : 'src'
    if (kind === 'test') {
      testAdd += add
      testDel += del
    } else {
      srcAdd += add
      srcDel += del
    }
    files.push({ path: filePath, kind, add, del, churn: add + del })
  }

  const totalAdd = srcAdd + testAdd
  const totalDel = srcDel + testDel
  const totalChurn = totalAdd + totalDel
  const srcNet = srcAdd - srcDel
  const testNet = testAdd - testDel
  const testToSrcRatio = srcNet > 0 ? testNet / srcNet : testNet > 0 ? Number.POSITIVE_INFINITY : 0
  const patchTestsAdded = addedFiles.filter(isPatchStyleTestFile)

  const warnings = []
  if (totalChurn > 1000 || files.length > 20) {
    warnings.push(
      `变更体量较大（${files.length} 个文件，+${totalAdd} / -${totalDel}，总变动 ${totalChurn} 行），建议检查是否可拆分为更小的 PR。`,
    )
  }
  if (testNet > 600 && testToSrcRatio > 1.5) {
    const ratioLabel = Number.isFinite(testToSrcRatio) ? `${testToSrcRatio.toFixed(1)}x` : '∞'
    warnings.push(
      `测试净增偏高（测试净增 ${testNet} 行，源码净增 ${srcNet} 行，比值 ${ratioLabel}），建议检查是否存在重复 mock 或过度铺量。`,
    )
  }
  if (patchTestsAdded.length > 0) {
    warnings.push(
      `检测到新增批次/补丁命名测试文件（${patchTestsAdded.join(', ')}），建议归并到对应模块主测试文件。`,
    )
  }

  files.sort((a, b) => b.churn - a.churn)
  return {
    fileCount: files.length,
    srcAdd,
    srcDel,
    testAdd,
    testDel,
    totalAdd,
    totalDel,
    totalChurn,
    srcNet,
    testNet,
    testToSrcRatio,
    patchTestsAdded,
    topFiles: files.slice(0, 5),
    warnings,
  }
}

function runGit(args) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

function hasMergeBase(baseRef) {
  try {
    runGit(['merge-base', baseRef, 'HEAD'])
    return true
  } catch {
    return false
  }
}

export function resolveDiffArgs(baseRef, rangeOnly, mergeBaseExists = true) {
  if (!rangeOnly) {
    return { diffArgs: [baseRef], baseLabel: baseRef }
  }
  if (mergeBaseExists) {
    return { diffArgs: [`${baseRef}...HEAD`], baseLabel: `${baseRef}...HEAD` }
  }
  // 浅克隆（如 GitHub Actions fetch-depth: 1）无共同祖先历史，回退为两点树对比
  return { diffArgs: [baseRef, 'HEAD'], baseLabel: `${baseRef}..HEAD` }
}

function resolveDefaultBase() {
  for (const ref of ['origin/master', 'origin/main', 'master', 'main']) {
    try {
      runGit(['rev-parse', '--verify', ref])
      return ref
    } catch {
      // try next
    }
  }
  return 'HEAD~1'
}

export function formatMarkdownSummary(stats, baseLabel) {
  const ratioText = Number.isFinite(stats.testToSrcRatio)
    ? `${stats.testToSrcRatio.toFixed(2)}x`
    : stats.testNet > 0
      ? '∞'
      : '0.00x'
  const lines = [
    `### 变更体量自检（对比 \`${baseLabel}\`）`,
    '',
    '| 指标 | 数值 |',
    '| :--- | :--- |',
    `| 涉及文件 | ${stats.fileCount} |`,
    `| 总改动 | +${stats.totalAdd} / -${stats.totalDel}（共 ${stats.totalChurn} 行） |`,
    `| 源码改动 | +${stats.srcAdd} / -${stats.srcDel}（净增 ${stats.srcNet}） |`,
    `| 测试改动 | +${stats.testAdd} / -${stats.testDel}（净增 ${stats.testNet}，测试/源码净增比 ${ratioText}） |`,
  ]
  if (stats.topFiles.length > 0) {
    lines.push('', '**变动最大的文件（Top 5）：**')
    for (const f of stats.topFiles) {
      lines.push(`- \`${f.path}\` (+${f.add} / -${f.del})`)
    }
  }
  if (stats.warnings.length > 0) {
    lines.push('', '**软提醒（不阻断合入）：**')
    for (const w of stats.warnings) lines.push(`- ⚠️ ${w}`)
  } else {
    lines.push('', '✅ 变更体量与测试占比处于健康范围。')
  }
  return `${lines.join('\n')}\n`
}

function main() {
  const args = process.argv.slice(2)
  const baseIdx = args.indexOf('--base')
  const baseRef = baseIdx !== -1 && args[baseIdx + 1] ? args[baseIdx + 1] : resolveDefaultBase()
  const rangeOnly = args.includes('--range-only')

  const { diffArgs, baseLabel } = resolveDiffArgs(baseRef, rangeOnly, rangeOnly ? hasMergeBase(baseRef) : true)
  const numstat = runGit(['diff', '--numstat', ...diffArgs])
  const statusOut = runGit(['diff', '--name-status', '--diff-filter=A', ...diffArgs])
  const addedFiles = statusOut
    .split(/\r?\n/)
    .map(l => l.trim().split('\t')[1])
    .filter(Boolean)

  const stats = analyzeDiffNumstat(numstat, addedFiles)
  const summary = formatMarkdownSummary(stats, baseLabel)
  process.stdout.write(summary)

  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n${summary}`)
  }
  if (process.env.GITHUB_ACTIONS === 'true') {
    for (const w of stats.warnings) {
      process.stdout.write(`::warning::${w}\n`)
    }
  }
}

const isEntry = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (isEntry) {
  main()
}

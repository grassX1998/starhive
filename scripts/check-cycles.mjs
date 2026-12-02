#!/usr/bin/env node
/**
 * 静态相对导入循环依赖门禁（零外部依赖，Tarjan SCC）。
 *
 * 扫描 `packages/<pkg>/src` 与 `scripts/` 下的生产源码（跳过测试、fixtures 与 d.ts），
 * 检出任意长度 > 1 的强连通分量（循环依赖环）并以非零码退出。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const IGNORED_DIRS = new Set(['node_modules', 'dist', 'lib', '.git', '.tmp', '.artifacts', '__fixtures__'])
const SOURCE_EXT_RE = /\.(ts|tsx|mjs|js)$/
const TEST_OR_DECL_RE = /\.(test|spec|d)\.[^.]+$/
const IMPORT_RE =
  /(?:^|[\r\n;])\s*(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g

function walkSources(rootDir, scanDirs) {
  const out = []
  const visit = dir => {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (IGNORED_DIRS.has(entry.name)) continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'test' || entry.name === 'contract') continue
        visit(full)
      } else if (SOURCE_EXT_RE.test(entry.name) && !TEST_OR_DECL_RE.test(entry.name)) {
        out.push(relative(rootDir, full).replace(/\\/g, '/'))
      }
    }
  }
  for (const rel of scanDirs) visit(join(rootDir, rel))
  return out.sort()
}

function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/[^\r\n]*/g, '$1')
}

function resolveRelativeTarget(fromRel, spec, fileSet) {
  if (!spec.startsWith('.')) return null
  const base = join(dirname(fromRel), spec).replace(/\\/g, '/')
  const candidates = [
    base,
    base.replace(/\.js$/, '.ts'),
    base.replace(/\.js$/, '.tsx'),
    base.replace(/\.mjs$/, '.mjs'),
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.mjs`,
    `${base}.js`,
    `${base}/index.ts`,
    `${base}/index.tsx`,
    `${base}/index.mjs`,
    `${base}/index.js`,
  ]
  for (const cand of candidates) {
    if (fileSet.has(cand)) return cand
  }
  return null
}

/**
 * 扫描指定根目录中的相对导入强连通分量（循环依赖）。
 * @returns {{ scanned: number, cycles: string[][] }}
 */
export function findCycles(rootDir, scanDirs = ['packages', 'apps', 'scripts']) {
  const files = walkSources(rootDir, scanDirs)
  const fileSet = new Set(files)
  const adj = new Map()

  for (const rel of files) {
    const text = stripComments(readFileSync(join(rootDir, rel), 'utf8'))
    const edges = new Set()
    IMPORT_RE.lastIndex = 0
    let match
    while ((match = IMPORT_RE.exec(text)) !== null) {
      const spec = match[1] ?? match[2]
      if (!spec) continue
      const target = resolveRelativeTarget(rel, spec, fileSet)
      if (target !== null && target !== rel) edges.add(target)
    }
    adj.set(rel, [...edges].sort())
  }

  let nextIndex = 0
  const index = new Map()
  const low = new Map()
  const onStack = new Set()
  const stack = []
  const cycles = []

  const strongConnect = node => {
    index.set(node, nextIndex)
    low.set(node, nextIndex)
    nextIndex += 1
    stack.push(node)
    onStack.add(node)

    for (const neighbor of adj.get(node) ?? []) {
      if (!index.has(neighbor)) {
        strongConnect(neighbor)
        low.set(node, Math.min(low.get(node), low.get(neighbor)))
      } else if (onStack.has(neighbor)) {
        low.set(node, Math.min(low.get(node), index.get(neighbor)))
      }
    }

    if (low.get(node) === index.get(node)) {
      const scc = []
      while (true) {
        const member = stack.pop()
        onStack.delete(member)
        scc.push(member)
        if (member === node) break
      }
      if (scc.length > 1) cycles.push(scc.sort())
    }
  }

  for (const rel of files) {
    if (!index.has(rel)) strongConnect(rel)
  }

  cycles.sort((a, b) => a[0].localeCompare(b[0]))
  return { scanned: files.length, cycles }
}

function main() {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const { scanned, cycles } = findCycles(repoRoot)
  if (cycles.length === 0) {
    process.stdout.write(`Cycle check passed (${scanned} file(s) scanned, 0 cycles).\n`)
    return
  }
  process.stderr.write(`Cycle check failed: found ${cycles.length} circular dependency group(s):\n`)
  for (const group of cycles) {
    process.stderr.write(`  - (${group.length}) ${group.join(' <-> ')}\n`)
  }
  process.exitCode = 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}

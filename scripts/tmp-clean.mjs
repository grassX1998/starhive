#!/usr/bin/env node
/**
 * Explicit-scope, age-gated cleanup for untracked development artifacts.
 *
 * The old `rm -rf .tmp/*` would have deleted active fixtures, the last release,
 * in-flight design documents and recoverable downloads. This script is
 * dry-run by default and only removes entries matching an explicit scope that
 * are older than `--age` days and owned by the current user.
 *
 * Protected names are never removed, regardless of age:
 *   gateway-plan/ device-plan/ m5-glu-&lt;run&gt;/ m5pw-&lt;run&gt;/ evidence/
 *
 * Usage:
 *   node scripts/tmp-clean.mjs [--scope tmp|artifacts|all] [--age DAYS] [--apply]
 * Defaults: --scope all --age 7, dry-run.
 */
import { lstatSync, readdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = resolve(fileURLToPath(import.meta.url), '..', '..')
const TMP = join(REPO, '.tmp')
const ARTIFACTS = join(REPO, '.artifacts')
const PROTECTED = [/^gateway-plan$/, /^device-plan$/, /^evidence$/, /^m5-glu-/, /^m5pw-/]
const ARTIFACT_PATTERNS = [/\.log$/, /^rv3-.*\.json$/, /^rv3-.*\.yml$/]

function parseArgs(argv) {
  const args = { scope: 'all', ageDays: 7, apply: false }
  for (let i = 0; i < argv.length; i += 1) {
    const value = argv[i]
    if (value === '--apply') args.apply = true
    else if (value === '--scope') args.scope = argv[++i]
    else if (value === '--age') args.ageDays = Number(argv[++i])
    else if (value === '--help' || value === '-h') args.help = true
    else throw new Error(`unknown argument: ${value}`)
  }
  if (!['tmp', 'artifacts', 'all'].includes(args.scope)) {
    throw new Error(`--scope must be tmp|artifacts|all, got ${args.scope}`)
  }
  if (!Number.isFinite(args.ageDays) || args.ageDays < 0) {
    throw new Error(`--age must be a non-negative number of days, got ${args.ageDays}`)
  }
  return args
}

function isProtected(name) {
  return PROTECTED.some((pattern) => pattern.test(name))
}

function isOwned(path) {
  try {
    return lstatSync(path).uid === process.getuid?.()
  } catch {
    return false
  }
}

function ageMs(path) {
  return Date.now() - lstatSync(path).mtimeMs
}

function entries(root, filter) {
  let names
  try {
    names = readdirSync(root)
  } catch {
    return []
  }
  return names
    .filter(filter)
    .map((name) => ({ name, path: join(root, name) }))
    .filter((entry) => isOwned(entry.path))
    .sort((a, b) => a.name.localeCompare(b.name))
}

function eligibleTmp(entry, maxAgeMs) {
  if (isProtected(entry.name)) return false
  return ageMs(entry.path) >= maxAgeMs
}

function eligibleArtifact(entry, maxAgeMs) {
  if (!ARTIFACT_PATTERNS.some((pattern) => pattern.test(entry.name))) return false
  return ageMs(entry.path) >= maxAgeMs
}

function describe(path) {
  const stat = lstatSync(path)
  return stat.isDirectory() ? 'dir ' : 'file'
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log('usage: node scripts/tmp-clean.mjs [--scope tmp|artifacts|all] [--age DAYS] [--apply]')
    return
  }
  const maxAgeMs = args.ageDays * 24 * 60 * 60 * 1_000
  const plan = []
  if (args.scope === 'tmp' || args.scope === 'all') {
    for (const entry of entries(TMP, () => true)) {
      if (eligibleTmp(entry, maxAgeMs)) plan.push({ ...entry, scope: 'tmp' })
    }
  }
  if (args.scope === 'artifacts' || args.scope === 'all') {
    for (const entry of entries(ARTIFACTS, () => true)) {
      if (eligibleArtifact(entry, maxAgeMs)) plan.push({ ...entry, scope: 'artifacts' })
    }
  }

  const protectedTmp = entries(TMP, () => true).filter((entry) => isProtected(entry.name))
  console.log(
    `${args.apply ? 'APPLY' : 'DRY-RUN'} scope=${args.scope} age>=${args.ageDays}d ` +
      `candidates=${plan.length}`,
  )
  console.log(`protected: ${protectedTmp.map((entry) => entry.name).join(', ') || '(none present)'}`)
  for (const entry of plan) {
    console.log(`  ${args.apply ? 'remove' : 'would remove'} ${entry.scope}/${entry.name} (${describe(entry.path)})`)
    if (args.apply) rmSync(entry.path, { recursive: true, force: true })
  }
  if (plan.length === 0) console.log('  nothing to clean')
  if (!args.apply) console.log('dry-run only; re-run with --apply to remove the listed entries')
}

main()

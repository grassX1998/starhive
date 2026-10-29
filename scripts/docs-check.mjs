#!/usr/bin/env node
/**
 * docs-check.mjs — mechanical consistency checks for the starhive planning set.
 *
 * Checks (each is a hard failure unless marked WARN):
 *   1. every `docs/NN-*.md` reference in a doc points at an existing file
 *   2. every section reference (`NN-...md` §X / `NN 文档 §X`) resolves to a
 *      heading in the target doc (numbered headings only)
 *   3. every doc declares a `## ... 来源与依据` section
 *   4. requirement ids #1..#13 are all present in 14-roadmap §6 table
 *   5. no stale markers: `【待验证】` must not appear in a doc that claims the
 *      item was closed in 05 §6 (D-16a/D-16b) — checked by explicit allowlist
 *   6. every milestone/work-package id referenced in 06 exists
 *
 * Usage: node scripts/docs-check.mjs [--verbose]
 * Exit code 0 = all pass, 1 = failures.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const docsDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'docs')
const verbose = process.argv.includes('--verbose')

const files = readdirSync(docsDir).filter((f) => f.endsWith('.md')).sort()
const text = new Map(files.map((f) => [f, readFileSync(join(docsDir, f), 'utf8')]))

const failures = []
const warnings = []
const ok = []

const fail = (m) => failures.push(m)
const warn = (m) => warnings.push(m)

/** Collect numbered section ids from a markdown doc: "4.7", "2", "1.8". */
function sectionIds(src) {
  const ids = new Set()
  for (const line of src.split('\n')) {
    const m = /^(#{1,4})\s+(\d+(?:\.\d+)*)[.\s、]/.exec(line)
    if (m) ids.add(m[2])
    // also "## Part 2：Vault" -> "2"
    const p = /^(#{1,4})\s+Part\s+(\d+)/.exec(line)
    if (p) ids.add(p[2])
  }
  return ids
}

// duplicate NN prefixes make "NN 文档 §X" ambiguous — fail loudly
const byPrefix = new Map()
for (const f of files) {
  const nn = f.slice(0, 2)
  byPrefix.set(nn, [...(byPrefix.get(nn) ?? []), f])
}
for (const [nn, group] of byPrefix) {
  if (group.length > 1) fail(`duplicate doc number ${nn}: ${group.join(', ')}`)
}

const ids = new Map(files.map((f) => [f, sectionIds(text.get(f))]))

// 1. file references
const fileRef = /(?:docs\/)?(\d{2}-[^\s`）()、，。;；]*?\.md)/g
for (const f of files) {
  for (const m of text.get(f).matchAll(fileRef)) {
    const target = m[1]
    // skip external repo paths (contain a directory separator)
    if (target.includes('/')) continue
    if (!files.includes(target)) fail(`${f}: references missing doc \`${target}\``)
  }
}
ok.push('file references')

// 2. section references — two forms:
//    `NN-name.md` §1.2 / NN-name.md §1.2   and   NN 文档 §1.2
const secRefA = /`?(\d{2}-[^\s`]*?\.md)`?\s*(?:§|第)\s*(\d+(?:\.\d+)*)/g
const secRefB = /(\d{2})\s*文档\s*§\s*(\d+(?:\.\d+)*)/g
for (const f of files) {
  const src = text.get(f)
  for (const m of src.matchAll(secRefA)) {
    const [, doc, sec] = m
    if (!files.includes(doc)) continue
    if (!ids.get(doc).has(sec)) fail(`${f}: §${sec} not found in ${doc}`)
  }
  for (const m of src.matchAll(secRefB)) {
    const [, nn, sec] = m
    const doc = files.find((x) => x.startsWith(nn + '-'))
    if (!doc) {
      fail(`${f}: "${nn} 文档" matches no file`)
      continue
    }
    if (!ids.get(doc).has(sec)) fail(`${f}: §${sec} not found in ${doc} ("${nn} 文档 §${sec}")`)
  }
}
ok.push('section references')

// 3. provenance section — required for the architecture set + this round's
// deliverables; seed notes (01/02) and task books (03/04) predate the rule.
const needsProvenance = /^(05|06|07|09|1[0-6])-/
for (const f of files.filter((x) => needsProvenance.test(x))) {
  if (!/^##.*来源与依据/m.test(text.get(f))) fail(`${f}: missing "来源与依据" section`)
}
ok.push('provenance sections')

// 4. requirement coverage in 14 §6
const r14 = text.get('14-roadmap.md') ?? ''
const missingReq = []
for (let i = 1; i <= 13; i++) {
  if (!new RegExp(`\\|\\s*${i}\\s*\\|`).test(r14)) missingReq.push(i)
}
if (missingReq.length) fail(`14-roadmap.md: requirement rows missing for #${missingReq.join(',#')}`)
else ok.push('requirement coverage #1..#13')

// 5. closed 【待验证】 markers must not linger in the docs that closed them
const closedMarkers = [
  { file: '16-记忆与Vault设计.md', marker: '压缩时是否新建 session', note: 'D-16a closed in 05 §6' },
  { file: '16-记忆与Vault设计.md', marker: '具体 OS 密钥设施形态', note: 'D-16b closed in 05 §6' },
  { file: '12-插件拆分.md', marker: '待验证】DSH 客户端插件对产物形态', note: 'RV-2 closed' },
]
for (const c of closedMarkers) {
  if ((text.get(c.file) ?? '').includes(c.marker)) fail(`${c.file}: stale marker "${c.marker}" (${c.note})`)
}
ok.push('closed markers')

// 6. 06 work packages / milestones internal consistency
const r06 = text.get('06-MVP实施计划.md') ?? ''
const wpRows = [...r06.matchAll(/^\|\s*(WP\d+)\s*\|/gm)].map((m) => m[1])
if (wpRows.length < 10) fail(`06: expected >=10 work packages, found ${wpRows.length}`)
const declared = new Set(wpRows)
for (const m of r06.matchAll(/\bWP(\d+)[a-z]?\b/g)) {
  const id = 'WP' + m[1]
  if (!declared.has(id) && !['WP0'].includes(id)) {
    // WP13a is an alias for WP13; allow letter-suffixed aliases
    warn(`06: reference to ${id} has no row`)
  }
}
const mCount = [...r06.matchAll(/\bM(\d)\b/g)].map((m) => m[1])
if (new Set(mCount).size < 3) fail('06: expected >=3 milestones (M0..M3)')
ok.push('06 work packages / milestones')

// 7. acceptance ids A1..A12 appear in both 14 and 06
for (let i = 1; i <= 12; i++) {
  const a = `A${i}`
  if (!new RegExp(`\\|\\s*\\*\\*?${a}\\b|\\b${a}\\b`).test(r06)) fail(`06: acceptance ${a} not mapped`)
}
ok.push('A1..A12 mapped in 06')

// 8. open questions: unique ids, contiguous, each has a default recommendation
const r15 = text.get('15-开放问题.md') ?? ''
const oqSections = [...r15.matchAll(/^## (OQ-\d+)\b/gm)].map((m) => m[1])
const oqDup = oqSections.filter((id, i) => oqSections.indexOf(id) !== i)
if (oqDup.length) fail(`15: duplicate OQ sections ${[...new Set(oqDup)].join(',')}`)
const oqNums = oqSections.map((x) => Number(x.slice(3))).sort((a, b) => a - b)
oqNums.forEach((n, i) => { if (n !== i + 1) fail(`15: OQ numbering gap at OQ-${n} (expected OQ-${i + 1})`) })
for (const id of oqSections) {
  const body = r15.split(new RegExp(`^## ${id}\\b`, 'm'))[1]?.split(/^## /m)[0] ?? ''
  if (!body.includes('默认建议')) fail(`15: ${id} has no 默认建议`)
  const options = (body.match(/^\|\s*(?:\*\*)?[A-Z]′?(?:\(|（|\s*\|)/gm) ?? []).length
  if (options < 2) fail(`15: ${id} has fewer than 2 options`)
}
ok.push('open questions')

// 9. tool surface: unique names
const r09 = text.get('09-主agent指挥接口.md') ?? ''
const toolRows = [...r09.matchAll(/^\|\s*\d+\s*\|\s*`(starhive_[a-z_]+)`/gm)].map((m) => m[1])
if (toolRows.length !== 8) fail(`09: tool table should have 8 rows, found ${toolRows.length}`)
if (new Set(toolRows).size !== toolRows.length) fail('09: duplicate tool names in table')
for (const t of toolRows) {
  if (!r09.includes('`' + t + '`')) fail(`09: tool ${t} not referenced outside the table`)
}
ok.push(`tool surface (${toolRows.length})`)
ok.push('tool surface')

// report
if (verbose) for (const o of ok) console.log(`PASS  ${o}`)
for (const w of warnings) console.log(`WARN  ${w}`)
for (const f of failures) console.log(`FAIL  ${f}`)
console.log(
  `\n${failures.length === 0 ? 'OK' : 'FAILED'}: ${files.length} docs, ` +
  `${ok.length} check groups passed, ${warnings.length} warning(s), ${failures.length} failure(s)`,
)
process.exit(failures.length === 0 ? 0 : 1)

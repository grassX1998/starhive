#!/usr/bin/env node
/**
 * docs-check.mjs — mechanical consistency checks for the starhive doc set.
 *
 * The set is split into two layers:
 *
 *   current  docs/*.md                      normative + operational facts
 *   archive  docs/archive/pre-v2/*.md      frozen v1 design/history
 *
 * Current checks (hard failures):
 *   1. every `NN-*.md` reference resolves in current or archive (recursive paths
 *      are accepted; the basename is the identity)
 *   2. every section reference resolves to a numbered heading in the target
 *   3. the archive index lists every archived document
 *   4. document numbers are unique across both layers
 *
 * Archive gate (hard failures, scoped to the frozen set only):
 *   5. provenance (`## … 来源与依据`) for 05/06/07/09/1x
 *   6. requirement ids #1..#13 in 14-roadmap §6
 *   7. closed 【待验证】 markers do not linger
 *   8. 06 work packages / milestones / A1..A12
 *   9. 15 open-question numbering + default recommendation
 *  10. 09 tool table has eight unique names
 *
 * Usage: node scripts/docs-check.mjs [--verbose]
 * Exit code 0 = all pass, 1 = failures.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const docsDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'docs')
const archiveDir = join(docsDir, 'archive', 'pre-v2')
const verbose = process.argv.includes('--verbose')

const failures = []
const warnings = []
const ok = []

const fail = (m) => failures.push(m)
const warn = (m) => warnings.push(m)

const readDocs = (dir) =>
  readdirSync(dir)
    .filter((f) => f.endsWith('.md'))
    .sort()
    .map((f) => ({ name: f, path: join(dir, f), text: readFileSync(join(dir, f), 'utf8') }))

const current = readDocs(docsDir)
const archive = readDocs(archiveDir)
const archiveIndex = archive.find((doc) => doc.name === 'README.md')
const all = [...current, ...archive.filter((doc) => doc.name !== 'README.md')]
const byName = new Map(all.map((doc) => [doc.name, doc]))
const allNames = new Set(all.map((doc) => doc.name))

/** Collect numbered section ids from a markdown doc: "4.7", "2", "1.8". */
function sectionIds(src) {
  const ids = new Set()
  for (const line of src.split('\n')) {
    const m = /^(#{1,4})\s+(\d+(?:\.\d+)*)[.\s、]/.exec(line)
    if (m) ids.add(m[2])
    const p = /^(#{1,4})\s+Part\s+(\d+)/.exec(line)
    if (p) ids.add(p[2])
  }
  return ids
}

const ids = new Map(all.map((doc) => [doc.name, sectionIds(doc.text)]))

// 0. document numbers are unique across both layers
const byPrefix = new Map()
for (const doc of all) {
  const nn = doc.name.slice(0, 2)
  if (!/^\d{2}$/.test(nn)) continue
  byPrefix.set(nn, [...(byPrefix.get(nn) ?? []), doc.name])
}
for (const [nn, group] of byPrefix) {
  if (group.length > 1) fail(`duplicate doc number ${nn}: ${group.join(', ')}`)
}
ok.push('unique doc numbers')

// 1. file references (basename identity; relative/archive paths accepted)
const fileRef = /\d{2}-[^\s`）()、，。;；/\\]*?\.md/g
for (const doc of all) {
  for (const match of doc.text.matchAll(fileRef)) {
    const target = match[0]
    if (!allNames.has(target)) fail(`${doc.name}: references missing doc \`${target}\``)
  }
}
ok.push('file references')

// 2. section references — `NN-name.md` §1.2 / path form, and `NN 文档 §1.2`
const secRefA = /`?(\d{2}-[^\s`]*?\.md)`?\s*(?:§|第)\s*(\d+(?:\.\d+)*)/g
const secRefB = /(\d{2})\s*文档\s*§\s*(\d+(?:\.\d+)*)/g
for (const doc of all) {
  for (const match of doc.text.matchAll(secRefA)) {
    const [, target, sec] = match
    const name = target.slice(target.lastIndexOf('/') + 1)
    if (!allNames.has(name)) continue
    if (!ids.get(name).has(sec)) fail(`${doc.name}: §${sec} not found in ${name}`)
  }
  for (const match of doc.text.matchAll(secRefB)) {
    const [, nn, sec] = match
    const target = all.find((entry) => entry.name.startsWith(`${nn}-`))
    if (target === undefined) {
      fail(`${doc.name}: "${nn} 文档" matches no file`)
      continue
    }
    if (!ids.get(target.name).has(sec)) {
      fail(`${doc.name}: §${sec} not found in ${target.name} ("${nn} 文档 §${sec}")`)
    }
  }
}
ok.push('section references')

// 3. archive index lists every archived document
if (archiveIndex === undefined) {
  fail('docs/archive/pre-v2/README.md is missing')
} else {
  for (const doc of archive) {
    if (doc.name === 'README.md') continue
    if (!archiveIndex.text.includes(doc.name)) {
      fail(`archive index does not list ${doc.name}`)
    }
  }
  ok.push('archive index')
}

// 4. navigation docs must not advertise a moved document as a current file.
// PROGRESS is a historical log: its old paths stay verbatim and resolve through
// the archive, so it is excluded from this navigation check.
for (const doc of current.filter((entry) => entry.name !== 'PROGRESS.md')) {
  for (const match of doc.text.matchAll(/`docs\/(\d{2}-[^\s`]*?\.md)`/g)) {
    const name = match[1].slice(match[1].lastIndexOf('/') + 1)
    if (allNames.has(name) && !current.some((entry) => entry.name === name)) {
      fail(`${doc.name}: treats archived \`${name}\` as a current docs/ path`)
    }
  }
}
ok.push('current paths')

// ---------------------------------------------------------------------------
// archive gate — historical consistency only, never counted as current evidence
// ---------------------------------------------------------------------------

const archived = (name) => archive.find((doc) => doc.name === name)

const needsProvenance = /^(05|06|07|09|1[0-6])-/
for (const doc of archive) {
  if (needsProvenance.test(doc.name) && !/^##.*来源与依据/m.test(doc.text)) {
    fail(`${doc.name}: missing "来源与依据" section`)
  }
}
ok.push('archive provenance sections')

const r14 = archived('14-roadmap.md')?.text ?? ''
const missingReq = []
for (let i = 1; i <= 13; i += 1) {
  if (!new RegExp(`\\|\\s*${i}\\s*\\|`).test(r14)) missingReq.push(i)
}
if (missingReq.length > 0) {
  fail(`14-roadmap.md: requirement rows missing for #${missingReq.join(',#')}`)
} else {
  ok.push('archive requirement coverage #1..#13')
}

const closedMarkers = [
  { file: '16-记忆与Vault设计.md', marker: '压缩时是否新建 session', note: 'D-16a closed in 05 §6' },
  { file: '16-记忆与Vault设计.md', marker: '具体 OS 密钥设施形态', note: 'D-16b closed in 05 §6' },
  { file: '12-插件拆分.md', marker: '待验证】DSH 客户端插件对产物形态', note: 'RV-2 closed' },
]
for (const entry of closedMarkers) {
  if ((archived(entry.file)?.text ?? '').includes(entry.marker)) {
    fail(`${entry.file}: stale marker "${entry.marker}" (${entry.note})`)
  }
}
ok.push('archive closed markers')

const r06 = archived('06-MVP实施计划.md')?.text ?? ''
const wpRows = [...r06.matchAll(/^\|\s*(WP\d+)\s*\|/gm)].map((match) => match[1])
if (wpRows.length < 10) fail(`06: expected >=10 work packages, found ${wpRows.length}`)
const declared = new Set(wpRows)
for (const match of r06.matchAll(/\bWP(\d+)[a-z]?\b/g)) {
  const id = `WP${match[1]}`
  if (!declared.has(id) && id !== 'WP0') warn(`06: reference to ${id} has no row`)
}
const milestoneCount = new Set([...r06.matchAll(/\bM(\d)\b/g)].map((match) => match[1]))
if (milestoneCount.size < 3) fail('06: expected >=3 milestones (M0..M3)')
for (let i = 1; i <= 12; i += 1) {
  const id = `A${i}`
  if (!new RegExp(`\\|\\s*\\*\\*?${id}\\b|\\b${id}\\b`).test(r06)) fail(`06: acceptance ${id} not mapped`)
}
ok.push('archive 06 work packages / acceptance')

const r15 = archived('15-开放问题.md')?.text ?? ''
const oqSections = [...r15.matchAll(/^## (OQ-\d+)\b/gm)].map((match) => match[1])
const oqDup = oqSections.filter((id, index) => oqSections.indexOf(id) !== index)
if (oqDup.length > 0) fail(`15: duplicate OQ sections ${[...new Set(oqDup)].join(',')}`)
const oqNums = oqSections.map((x) => Number(x.slice(3))).sort((a, b) => a - b)
oqNums.forEach((n, i) => {
  if (n !== i + 1) fail(`15: OQ numbering gap at OQ-${n} (expected OQ-${i + 1})`)
})
for (const id of oqSections) {
  const body = r15.split(new RegExp(`^## ${id}\\b`, 'm'))[1]?.split(/^## /m)[0] ?? ''
  if (!body.includes('默认建议')) fail(`15: ${id} has no 默认建议`)
  const options = (body.match(/^\|\s*(?:\*\*)?[A-Z]′?(?:\(|（|\s*\|)/gm) ?? []).length
  if (options < 2) fail(`15: ${id} has fewer than 2 options`)
}
ok.push('archive open questions')

const r09 = archived('09-主agent指挥接口.md')?.text ?? ''
const toolRows = [...r09.matchAll(/^\|\s*\d+\s*\|\s*`(starhive_[a-z_]+)`/gm)].map(
  (match) => match[1],
)
if (toolRows.length !== 8) fail(`09: tool table should have 8 rows, found ${toolRows.length}`)
if (new Set(toolRows).size !== toolRows.length) fail('09: duplicate tool names in table')
for (const tool of toolRows) {
  if (!r09.includes(`\`${tool}\``)) fail(`09: tool ${tool} not referenced outside the table`)
}
ok.push(`archive tool surface (${toolRows.length})`)

// ---------------------------------------------------------------------------
// report
// ---------------------------------------------------------------------------

if (verbose) for (const entry of ok) console.log(`PASS  ${entry}`)
for (const entry of warnings) console.log(`WARN  ${entry}`)
for (const entry of failures) console.log(`FAIL  ${entry}`)
console.log(
  `\n${failures.length === 0 ? 'OK' : 'FAILED'}: ` +
    `${current.length} current docs, ${archive.length} archived, ` +
    `${ok.length} check groups passed, ${warnings.length} warning(s), ${failures.length} failure(s)`,
)
process.exit(failures.length === 0 ? 0 : 1)

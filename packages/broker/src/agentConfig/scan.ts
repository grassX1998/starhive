import { lstat, readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'

import {
  MAX_AGENT_INLINE_CONTENT_BYTES,
  MAX_AGENT_SKILL_FILE_BYTES,
  type AgentText,
  type ImportMcpServer,
  type ImportScan,
  type ImportSkill,
  type ImportSubagent,
} from '@starhive/protocol'

import { safeName, sha256Hex, uniqueSafeNames } from '../shared/naming.js'
import { metaString, parseFrontmatter } from './parsers/frontmatter.js'
import { parseToml } from './parsers/toml.js'
import {
  SECRET_KEY_PATTERN,
  parseCodexMcp,
} from './scanners/mcp.js'

export { parseFrontmatter } from './parsers/frontmatter.js'
export { parseToml } from './parsers/toml.js'

/**
 * Agent 配置导入扫描（Phase C W2）。
 *
 * 只读本机 `~/.codex`：
 * - 绝不执行 codex 命令，绝不修改任何文件（包括引擎日志）。
 * - 密钥字段（TOKEN/KEY/SECRET/AUTH、Authorization 头）只标 `needsSecret`，
 *   不把原值写进结果或日志。
 * - 大正文与附件转成 blob（sha256 内容寻址），由 gateway 经 `agentConfig.scanBlobGet`
 *   分块拉取；`buildImportScanResponse` 再保证完整帧不超过单帧预算。
 */

export interface ScanOptions {
  home: string
}

export interface ScanResult {
  scan: ImportScan
  /** sha256 → 内容（skill 附件与大正文）。 */
  blobs: Map<string, Buffer>
}

interface CollectedSkill {
  name: string
  description: string
  body: string
  files: { path: string; data: Buffer; executable: boolean }[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function readText(path: string): Promise<string | null> {
  try {
    const stats = await lstat(path)
    if (!stats.isFile()) return null
    return await readFile(path, 'utf8')
  } catch {
    return null
  }
}

async function readJson(path: string): Promise<unknown> {
  const text = await readText(path)
  if (text === null) return null
  try {
    return JSON.parse(text) as unknown
  } catch {
    return null
  }
}

async function listDir(path: string): Promise<string[]> {
  try {
    const entries = await readdir(path, { withFileTypes: true })
    return entries.map(entry => entry.name)
  } catch {
    return []
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isDirectory()
  } catch {
    return false
  }
}

async function walkFiles(
  root: string,
  files: { path: string; data: Buffer; executable: boolean }[],
  relParts: string[] = [],
): Promise<void> {
  const dir = join(root, ...relParts)
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    const parts = [...relParts, entry.name]
    const absolute = join(root, ...parts)
    if (entry.isDirectory()) {
      await walkFiles(root, files, parts)
      continue
    }
    if (!entry.isFile()) continue
    let stats
    try {
      stats = await lstat(absolute)
    } catch {
      continue
    }
    if (stats.size > MAX_AGENT_SKILL_FILE_BYTES) continue
    try {
      const data = await readFile(absolute)
      files.push({
        path: parts.join('/'),
        data,
        executable: (stats.mode & 0o111) !== 0,
      })
    } catch {
      // 读不到就跳过，扫描不能因单个文件失败。
    }
  }
}

// ---------------------------------------------------------------------------
// 大正文与附件 → blob
// ---------------------------------------------------------------------------

function blobify(
  text: string,
  blobs: Map<string, Buffer>,
): AgentText {
  const data = Buffer.from(text, 'utf8')
  if (data.byteLength <= MAX_AGENT_INLINE_CONTENT_BYTES) return text
  const sha256 = sha256Hex(data)
  blobs.set(sha256, data)
  return { blob: sha256, size: data.byteLength }
}

function storeBlob(data: Buffer, blobs: Map<string, Buffer>): string {
  const sha256 = sha256Hex(data)
  blobs.set(sha256, data)
  return sha256
}

// ---------------------------------------------------------------------------
// Skills / Agents
// ---------------------------------------------------------------------------

async function collectSkills(root: string, skipHidden: boolean): Promise<CollectedSkill[]> {
  const names = await listDir(root)
  const skills: CollectedSkill[] = []
  for (const name of names.sort()) {
    if (skipHidden && name.startsWith('.')) continue
    const dir = join(root, name)
    if (!(await isDirectory(dir))) continue
    const text = await readText(join(dir, 'SKILL.md'))
    if (text === null) continue
    const { meta, body } = parseFrontmatter(text)
    const files: CollectedSkill['files'] = []
    await walkFiles(dir, files)
    const skillName = metaString(meta, 'name') ?? name
    skills.push({
      name: skillName,
      description: metaString(meta, 'description') ?? '',
      body: body.trimEnd(),
      files: files.filter(file => file.path !== 'SKILL.md'),
    })
  }
  return skills
}

interface CollectedAgent {
  name: string
  description: string
  prompt: string
  model?: string
  modelByEngine?: Record<string, string>
  tools: 'all' | string[]
}

async function collectCodexAgents(root: string): Promise<CollectedAgent[]> {
  const names = await listDir(root)
  const agents: CollectedAgent[] = []
  for (const name of names.sort()) {
    if (!name.endsWith('.toml')) continue
    const text = await readText(join(root, name))
    if (text === null) continue
    const parsed = parseToml(text)
    const agentName = typeof parsed.name === 'string' ? parsed.name : name.slice(0, -5)
    agents.push({
      name: agentName,
      description: typeof parsed.description === 'string' ? parsed.description : '',
      prompt: typeof parsed.developer_instructions === 'string' ? parsed.developer_instructions : '',
      ...(typeof parsed.model === 'string' ? { model: parsed.model } : {}),
      tools: 'all',
    })
  }
  return agents
}

// ---------------------------------------------------------------------------
// 扫描
// ---------------------------------------------------------------------------

interface ModelCandidate {
  name?: string
  baseUrl?: string
  needsSecret: boolean
  defaultModels?: Record<string, string>
}

function toImportModel(candidate: ModelCandidate | undefined): ImportScan['model'] {
  if (candidate === undefined || candidate.baseUrl === undefined) return undefined
  return {
    ...(candidate.name !== undefined ? { name: candidate.name } : {}),
    baseUrl: candidate.baseUrl,
    needsSecret: candidate.needsSecret,
    ...(candidate.defaultModels !== undefined &&
    Object.keys(candidate.defaultModels).length > 0
      ? { defaultModels: candidate.defaultModels }
      : {}),
  }
}

function collectSkipped(
  lists: string[][],
): { name: string; skipped: true }[] {
  const seen = new Set<string>()
  const result: { name: string; skipped: true }[] = []
  for (const list of lists) {
    for (const name of list) {
      const trimmed = name.trim()
      if (trimmed === '') continue
      const key = trimmed.slice(0, 256)
      if (seen.has(key)) continue
      seen.add(key)
      result.push({ name: key, skipped: true })
    }
  }
  return result
}

async function scanCodex(home: string): Promise<{
  instructions?: string
  model?: ModelCandidate
  skills: CollectedSkill[]
  agents: CollectedAgent[]
  mcp: ImportMcpServer[]
  plugins: string[]
  hooks: string[]
}> {
  const dir = join(home, '.codex')
  const instructions =
    (await readText(join(dir, 'AGENTS.md'))) ?? (await readText(join(dir, 'instructions.md')))
  const configText = await readText(join(dir, 'config.toml'))
  const config = configText !== null ? parseToml(configText) : {}

  const model: ModelCandidate = { needsSecret: false }
  const providerName = typeof config.model_provider === 'string' ? config.model_provider : undefined
  if (isRecord(config.model_providers) && providerName !== undefined) {
    const provider = config.model_providers[providerName]
    if (isRecord(provider)) {
      if (typeof provider.base_url === 'string') model.baseUrl = provider.base_url
      if (typeof provider.env_key === 'string') model.needsSecret = true
      if (typeof provider.name === 'string') model.name = provider.name
    }
  }
  if (typeof config.model === 'string') {
    model.defaultModels = { ...(model.defaultModels ?? {}), codex: config.model }
  }

  const mcp: ImportMcpServer[] = []
  if (isRecord(config.mcp_servers)) {
    for (const [name, entry] of Object.entries(config.mcp_servers)) {
      if (!isRecord(entry)) continue
      const parsed = parseCodexMcp(name, entry)
      if (parsed !== null) mcp.push(parsed)
    }
  }

  const skills = await collectSkills(join(dir, 'skills'), true)
  const agents = await collectCodexAgents(join(dir, 'agents'))
  const plugins = isRecord(config.plugins) ? Object.keys(config.plugins) : []
  const hooks = isRecord(config.hooks) ? Object.keys(config.hooks) : []

  return {
    ...(instructions !== null && instructions.trim() !== '' ? { instructions } : {}),
    ...(model.baseUrl !== undefined ? { model } : {}),
    skills,
    agents,
    mcp,
    plugins,
    hooks,
  }
}

function toImportSkills(
  source: string,
  skills: readonly CollectedSkill[],
  blobs: Map<string, Buffer>,
): ImportSkill[] {
  const names = uniqueSafeNames(skills.map(skill => `${source}-${skill.name}`))
  return skills.map((skill, index) => ({
    id: names[index] ?? `${source}-skill`,
    name: skill.name,
    description: skill.description,
    body: blobify(skill.body, blobs),
    files: skill.files.map(file => ({
      path: file.path,
      size: file.data.byteLength,
      sha256: storeBlob(file.data, blobs),
      executable: file.executable,
    })),
  }))
}

function toImportAgents(
  source: string,
  agents: readonly CollectedAgent[],
  blobs: Map<string, Buffer>,
): ImportSubagent[] {
  const names = uniqueSafeNames(agents.map(agent => `${source}-${agent.name}`))
  return agents.map((agent, index) => ({
    id: names[index] ?? `${source}-agent`,
    name: agent.name,
    description: agent.description,
    prompt: blobify(agent.prompt, blobs),
    ...(agent.model !== undefined ? { model: agent.model } : {}),
    ...(agent.modelByEngine !== undefined ? { modelByEngine: agent.modelByEngine } : {}),
    tools: agent.tools,
  }))
}

function pickModel(candidates: (ModelCandidate | undefined)[]): ImportScan['model'] {
  for (const candidate of candidates) {
    const model = toImportModel(candidate)
    if (model !== undefined) return model
  }
  return undefined
}

function buildInstructions(
  codex: string | undefined,
  blobs: Map<string, Buffer>,
): ImportScan['instructions'] {
  if (codex === undefined) return undefined
  return {
    text: blobify(codex, blobs),
  }
}

/** 只读扫描本机配置；不执行命令、不修改文件、不返回密钥原文。 */
export async function scanLocalConfigs(options: ScanOptions): Promise<ScanResult> {
  const home = options.home
  const blobs = new Map<string, Buffer>()
  const codex = await scanCodex(home)

  const model = pickModel([codex.model])
  const instructions = buildInstructions(codex.instructions, blobs)

  const scan: ImportScan = {
    scanId: 'pending',
    ...(model !== undefined ? { model } : {}),
    ...(instructions !== undefined ? { instructions } : {}),
    skills: toImportSkills('codex', codex.skills, blobs),
    mcp: [...codex.mcp],
    agents: toImportAgents('codex', codex.agents, blobs),
    plugins: collectSkipped([codex.plugins]),
    hooks: collectSkipped([codex.hooks]),
  }
  return { scan, blobs }
}


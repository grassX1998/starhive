import { execFile } from 'node:child_process'
import { join } from 'node:path'

import {
  AGY_AGENT_PLUGIN,
  SYSTEM_SKILLS,
  resolveAgyMcpServers,
  yamlQuotedString,
  type EffectiveAgentConfig,
  type EngineAuthStatus,
  type Skill,
  type SystemSkillDefinition,
} from '@starhive/protocol'

import {
  AGY_FORCE_FILE_STORAGE_ENV,
  AGY_MAC_KEYCHAIN_SERVICES,
  hasAgyOauthTokenFile,
  isMacLaunchdEnv,
} from '../shared/agyAuth.js'
import { safeName, uniqueSafeNames } from '../shared/naming.js'
import { createAgyAdapter } from '../chat/adapters/agy.js'
import {
  buildAcpMcpServers,
  type AcpMcpServerEntry,
} from '../chat/adapters/shared/acp/acpMcp.js'
import { collectMcpSecretEnv, collectSkillEnv, readJsonObject } from './shared/helpers.js'
import {
  engineInstructionsFromBlobs,
  joinInstructions,
  skillFiles,
  skillMarkdown,
  textOf,
  withSystemSkillInstructions,
} from './shared/instructionsAndSkills.js'
import type {
  BrokerAgentPlugin,
  RenderContext,
  RenderedEngine,
  RenderedFile,
  SecretValueLookup,
} from './types.js'

export { buildAcpMcpServers, type AcpMcpServerEntry }

/** Antigravity `.agents/skills` frontmatter+path 声明字节预算上限（对齐 still.fail `AGY_SKILL_BUDGET = 20000`）。 */
export const AGY_SKILL_BUDGET_BYTES = 20_000

const AGY_SKILLS_ROOT = '.agents/skills'

interface AgySkillBudgetItem {
  kind: 'system' | 'user'
  safeName: string
  displayName: string
  description: string
  relativePath: string
  declarationBytes: number
  skill?: Skill
  systemSkill?: SystemSkillDefinition
}

export interface AgySkillBudgetSelection {
  included: AgySkillBudgetItem[]
  omitted: AgySkillBudgetItem[]
  usedBytes: number
  budgetBytes: number
}

function skillDeclarationBytes(
  skill: Pick<Skill, 'name' | 'description'>,
  relativePath: string,
): number {
  const frontmatter = `---\nname: ${yamlQuotedString(skill.name)}\ndescription: ${yamlQuotedString(skill.description)}\n---`
  return Buffer.byteLength(`${frontmatter}\n${relativePath}`, 'utf8')
}

/**
 * 按优先级对 Antigravity Skills 执行 20KB frontmatter+path 声明预算裁剪：
 * - 优先级：内置平台 Skills（未被用户同名覆盖）优先，其次按配置顺序保留用户启用的 Skills；
 * - 超出预算的低优先级 Skills 不写入 `.agents/skills`，并在 `systemPrompt.append` 追加按需读取提示。
 */
export function selectAgySkillsWithinBudget(
  config: EffectiveAgentConfig,
  budgetBytes: number = AGY_SKILL_BUDGET_BYTES,
  systemSkills: readonly SystemSkillDefinition[] = SYSTEM_SKILLS,
): AgySkillBudgetSelection {
  const enabledSkills = config.skills.filter(skill => skill.engines.agy?.enabled === true)
  const userSafeNames = uniqueSafeNames(enabledSkills.map(skill => skill.name))
  const userNameSet = new Set(userSafeNames.map(name => name.toLowerCase()))

  const candidates: AgySkillBudgetItem[] = []
  for (const sys of systemSkills) {
    const name = safeName(sys.name)
    if (userNameSet.has(name.toLowerCase())) continue
    const relativePath = `${AGY_SKILLS_ROOT}/${name}/SKILL.md`
    candidates.push({
      kind: 'system',
      safeName: name,
      displayName: sys.name,
      description: sys.description,
      relativePath,
      declarationBytes: skillDeclarationBytes(sys, relativePath),
      systemSkill: sys,
    })
  }
  enabledSkills.forEach((skill, index) => {
    const name = userSafeNames[index] ?? safeName(skill.name)
    const relativePath = `${AGY_SKILLS_ROOT}/${name}/SKILL.md`
    candidates.push({
      kind: 'user',
      safeName: name,
      displayName: skill.name,
      description: skill.description,
      relativePath,
      declarationBytes: skillDeclarationBytes(skill, relativePath),
      skill,
    })
  })

  const included: AgySkillBudgetItem[] = []
  const omitted: AgySkillBudgetItem[] = []
  let usedBytes = 0
  for (const item of candidates) {
    if (usedBytes + item.declarationBytes <= budgetBytes) {
      included.push(item)
      usedBytes += item.declarationBytes
    } else {
      omitted.push(item)
    }
  }
  return { included, omitted, usedBytes, budgetBytes }
}

function formatAgyOmittedSkillsHint(omitted: readonly AgySkillBudgetItem[]): string {
  if (omitted.length === 0) return ''
  const preview = omitted
    .slice(0, 20)
    .map(item => `\`${item.displayName}\``)
    .join('、')
  const suffix = omitted.length > 20 ? ` 等共 ${omitted.length} 项` : ''
  return (
    `## Skills 声明预算提示\n` +
    `以下 Skills 因超出 Antigravity ${AGY_SKILL_BUDGET_BYTES} 字节声明预算未预加载至 \`.agents/skills\`：${preview}${suffix}。` +
    `如任务需要相关能力，请按需检索工作区/项目文档或向用户确认后读取。`
  )
}

function buildAgyEnv(
  config: EffectiveAgentConfig,
  secrets: SecretValueLookup,
): { env: Record<string, string>; model?: string } {
  const env: Record<string, string> = {}
  collectMcpSecretEnv(resolveAgyMcpServers(config), secrets, env)
  collectSkillEnv(config.skills, 'agy', secrets, env)
  if (isMacLaunchdEnv() && process.env[AGY_FORCE_FILE_STORAGE_ENV] === undefined) {
    env[AGY_FORCE_FILE_STORAGE_ENV] = '1'
  }
  return {
    env,
    ...(config.engines.agy.defaultModel !== undefined ? { model: config.engines.agy.defaultModel } : {}),
  }
}

/**
 * Antigravity 的统一指令合成：
 * 统一 AGENTS.md 管线（通用正文 + 设备追加 + 内置 Skills 引导 + 超预算 Skills 按需读取提示）。
 */
function renderAgyInstructions(
  config: EffectiveAgentConfig,
  blobs: ReadonlyMap<string, Buffer>,
): string {
  const base = withSystemSkillInstructions(engineInstructionsFromBlobs(config, 'agy', blobs), 'agy')
  const { omitted } = selectAgySkillsWithinBudget(config)
  return joinInstructions([base, formatAgyOmittedSkillsHint(omitted)])
}

/**
 * 渲染 Antigravity 隔离配置目录（`<rev>/agy/`）：
 * - `.agents/skills/<name>/SKILL.md`（按 20KB 预算裁剪后的内置与用户 Skills，通过 `--add-dir` 原生发现）
 *
 * 注意：不在 `<rev>/agy/` 下写入 `AGENTS.md`——该目录会通过 `--add-dir` 挂载给 `agy acp`，
 * 若同时存在 `AGENTS.md` 与 rev 根 `agy-instructions.md`（ACP `systemPrompt.append` 通道），
 * 会导致同一份全局指令被注入两次。
 */
function renderAgyConfig(context: RenderContext): RenderedEngine {
  const { config, blobs, secrets } = context
  const base = buildAgyEnv(config, secrets)
  const files: RenderedFile[] = []
  const { included } = selectAgySkillsWithinBudget(config)

  for (const item of included) {
    if (item.kind === 'system' && item.systemSkill !== undefined) {
      files.push({
        path: item.relativePath,
        data: Buffer.from(skillMarkdown(item.systemSkill, item.systemSkill.body), 'utf8'),
        executable: false,
      })
    } else if (item.kind === 'user' && item.skill !== undefined) {
      files.push({
        path: item.relativePath,
        data: Buffer.from(skillMarkdown(item.skill, textOf(item.skill.body, blobs)), 'utf8'),
        executable: false,
      })
      for (const file of skillFiles(item.skill, blobs)) {
        files.push({
          path: `${AGY_SKILLS_ROOT}/${item.safeName}/${file.path}`,
          data: file.data,
          executable: file.executable,
        })
      }
    }
  }

  return {
    engine: 'agy',
    files,
    env: { ...base.env },
  }
}

export interface ProbeAgyAuthDeps {
  platform?: NodeJS.Platform
  hasMacKeychain?: () => Promise<boolean>
}

function hasMacKeychainService(service: string): Promise<boolean> {
  return new Promise(resolve => {
    execFile(
      'security',
      ['find-generic-password', '-s', service],
      { timeout: 1500 },
      error => resolve(error === null),
    )
  })
}

async function hasMacAgyKeychain(): Promise<boolean> {
  if (process.platform !== 'darwin') return false
  for (const service of AGY_MAC_KEYCHAIN_SERVICES) {
    if (await hasMacKeychainService(service)) return true
  }
  return false
}

export async function probeAgyAuth(
  home: string,
  env?: NodeJS.ProcessEnv,
  deps: ProbeAgyAuthDeps = {},
): Promise<EngineAuthStatus> {
  const oauth = await readJsonObject(join(home, '.gemini', 'oauth_creds.json'))
  const accounts = await readJsonObject(join(home, '.gemini', 'google_accounts.json'))
  const active =
    accounts !== null && typeof accounts.active === 'string' && accounts.active.trim().length > 0
      ? accounts.active.trim().slice(0, 120)
      : undefined
  if (oauth !== null && Object.keys(oauth).length > 0) {
    return {
      loggedIn: true,
      account: active ?? 'Google 订阅',
      source: 'host-oauth',
    }
  }
  if (await hasAgyOauthTokenFile(home)) {
    return {
      loggedIn: true,
      account: active ?? 'Google 订阅',
      source: 'host-oauth',
    }
  }
  if (active !== undefined) {
    return {
      loggedIn: true,
      account: active,
      source: 'host-oauth',
    }
  }
  const platform = deps.platform ?? process.platform
  const effectiveEnv = env ?? process.env
  if (platform === 'darwin' && !isMacLaunchdEnv(effectiveEnv, platform)) {
    const checkKeychain = deps.hasMacKeychain ?? hasMacAgyKeychain
    if (await checkKeychain()) {
      return {
        loggedIn: true,
        account: '本机钥匙串',
        source: 'keychain',
      }
    }
  }
  return { loggedIn: false }
}

export const agyBrokerPlugin: BrokerAgentPlugin<'agy'> = {
  descriptor: AGY_AGENT_PLUGIN,
  buildEnv: buildAgyEnv,
  renderConfig: renderAgyConfig,
  renderRuntimeInstructions: renderAgyInstructions,
  probeLocalAuth: (home, env) => probeAgyAuth(home, env),
  createChatAdapter: () => createAgyAdapter(),
}

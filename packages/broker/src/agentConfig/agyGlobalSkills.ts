import { randomBytes } from 'node:crypto'
import { lstat, mkdir, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { SYSTEM_SKILLS } from '@starhive/protocol'

import { silentLogger, type Logger } from '../log.js'

/**
 * 本机独立 `agy` CLI Skills 注册同步器：
 *
 * 1. 在 `<stateDir>/current-agy-skills` 原子维护指向 `<stateDir>/<rev>/agy/.agents/skills` 的软链；
 * 2. 在 `~/.gemini/config/starhive-skills.json` 写入 Starhive 托管 Skills 清单，并通过 `exclude`
 *    过滤掉 Starhive 会话专用的内置 Skills（如 `starhive-plan`、`starhive-cross-task`、
 *    `starhive-task-delivery` 及 `^starhive-`），避免脱离 Starhive 的独立 `agy` CLI 误加载；
 *    当 `agy` 全局禁用时写入空 `entries: []` 实现干净下线；
 * 3. 安全合并 `~/.gemini/config/skills.json` 的 `inherits` 数组：保留用户已有全部字段与条目；
 *    若用户文件存在 JSON 语法异常或非预期结构，则记录告警日志并原样跳过，绝不覆写破坏。
 */

export const CURRENT_AGY_SKILLS_LINK = 'current-agy-skills'
export const STARHIVE_AGY_SKILLS_JSON = 'starhive-skills.json'
export const AGY_GLOBAL_SKILLS_JSON = 'skills.json'

export interface SyncAgyGlobalSkillsOptions {
  /** `<broker-root>/state/agent-config` 目录。 */
  stateDir: string
  /** 当前生效配置 rev。 */
  rev: number
  /** 用户主目录；缺省时仅更新 `current-agy-skills` 软链，不触碰 `~/.gemini/config`。 */
  home?: string
  /** `agy` 在本设备上是否启用（来自 `isSystemEngineEnabled(config, 'agy')`）。 */
  agyEnabled: boolean
  logger?: Logger
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function builtinSkillExcludePatterns(): string[] {
  const patterns = new Set<string>(SYSTEM_SKILLS.map(skill => `^${escapeRegex(skill.id)}$`))
  patterns.add('^starhive-')
  return [...patterns]
}

async function atomicSymlink(target: string, linkPath: string): Promise<void> {
  const tmpLink = `${linkPath}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`
  try {
    await symlink(target, tmpLink, process.platform === 'win32' ? 'junction' : 'dir')
    // 若旧路径是普通目录（异常残留）或在 Windows 上为既有 junction，先移除再替换。
    const existing = await lstat(linkPath).catch(() => null)
    if (
      existing !== null &&
      (process.platform === 'win32' || (existing.isDirectory() && !existing.isSymbolicLink()))
    ) {
      await rm(linkPath, { recursive: true, force: true })
    }
    await rename(tmpLink, linkPath)
  } catch (error) {
    await rm(tmpLink, { recursive: true, force: true }).catch(() => undefined)
    throw error
  }
}

async function atomicWriteJson(filePath: string, payload: unknown): Promise<void> {
  const tmp = `${filePath}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`
  const text = `${JSON.stringify(payload, null, 2)}\n`
  try {
    await writeFile(tmp, text, { mode: 0o644 })
    await rename(tmp, filePath)
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined)
    throw error
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasInheritPath(inherits: readonly unknown[], targetPath: string): boolean {
  return inherits.some(item => isPlainObject(item) && item.path === targetPath)
}

export async function syncAgyGlobalSkills(options: SyncAgyGlobalSkillsOptions): Promise<void> {
  const logger = options.logger ?? silentLogger
  const skillsTarget = join(options.stateDir, String(options.rev), 'agy', '.agents', 'skills')
  const currentLink = join(options.stateDir, CURRENT_AGY_SKILLS_LINK)

  const targetExists = await stat(skillsTarget).then(
    info => info.isDirectory(),
    () => false,
  )
  if (targetExists) {
    await mkdir(options.stateDir, { recursive: true, mode: 0o700 })
    await atomicSymlink(skillsTarget, currentLink)
  } else {
    // 当前版本无 Skills 目录时清理旧软链，避免指向已回收版本形成悬链。
    await rm(currentLink, { recursive: true, force: true }).catch(() => undefined)
  }

  if (options.home === undefined || options.home.trim() === '') return

  const geminiConfigDir = join(options.home, '.gemini', 'config')
  await mkdir(geminiConfigDir, { recursive: true, mode: 0o755 })

  const starhiveJsonPath = join(geminiConfigDir, STARHIVE_AGY_SKILLS_JSON)
  const starhivePayload =
    options.agyEnabled && targetExists
      ? {
          entries: [
            {
              path: currentLink,
              exclude: builtinSkillExcludePatterns(),
            },
          ],
        }
      : { entries: [] }

  await atomicWriteJson(starhiveJsonPath, starhivePayload)

  const userSkillsJsonPath = join(geminiConfigDir, AGY_GLOBAL_SKILLS_JSON)
  let raw: string | null = null
  try {
    raw = await readFile(userSkillsJsonPath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      logger.warn(`cannot read ${userSkillsJsonPath}: ${String(error)}`)
      return
    }
  }

  if (raw === null) {
    await atomicWriteJson(userSkillsJsonPath, {
      inherits: [{ path: starhiveJsonPath }],
    })
    return
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  } catch (error) {
    logger.warn(
      `skipping ${userSkillsJsonPath} update due to invalid JSON: ${(error as Error).message}`,
    )
    return
  }

  if (!isPlainObject(parsed)) {
    logger.warn(`skipping ${userSkillsJsonPath} update: root value must be a JSON object`)
    return
  }

  if (parsed.inherits !== undefined && !Array.isArray(parsed.inherits)) {
    logger.warn(`skipping ${userSkillsJsonPath} update: "inherits" field is not an array`)
    return
  }

  const currentInherits: unknown[] = Array.isArray(parsed.inherits) ? [...parsed.inherits] : []
  if (hasInheritPath(currentInherits, starhiveJsonPath)) {
    return
  }

  const nextUserConfig: Record<string, unknown> = {
    ...parsed,
    inherits: [...currentInherits, { path: starhiveJsonPath }],
  }
  await atomicWriteJson(userSkillsJsonPath, nextUserConfig)
}

/**
 * 供 `scripts/check-skills-budget.mjs` 与 `scripts/eval-system-skills.mjs` 共用的轻量加载与计量工具。
 *
 * 特点：
 * - 通过 Node 22 原生 `module.registerHooks` 将相对 `.js` 映射至 `.ts`，无需预构建 `packages/protocol/lib`；
 * - Token 估算口径与 `packages/broker/src/hostAgent/contextPruner.ts` 的 `estimateTokens` 保持一致。
 */
import { existsSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

let tsHookRegistered = false

function ensureTsResolveHook() {
  if (tsHookRegistered) return
  tsHookRegistered = true
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        specifier.endsWith('.js') &&
        (specifier.startsWith('./') || specifier.startsWith('../')) &&
        context.parentURL?.startsWith('file:')
      ) {
        const parentDir = dirname(fileURLToPath(context.parentURL))
        const tsPath = resolve(parentDir, `${specifier.slice(0, -3)}.ts`)
        if (existsSync(tsPath)) {
          return nextResolve(pathToFileURL(tsPath).href, context)
        }
      }
      return nextResolve(specifier, context)
    },
  })
}

/**
 * 中英混合 Token 估算（与 broker `estimateTokens` 同口径：保守偏高、确定性、零外部依赖）。
 * @param {string} text
 * @returns {number}
 */
export function estimateTokens(text) {
  if (!text || text.length === 0) return 0
  let cjkCount = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0x2e80 && code <= 0x9fff) cjkCount += 1
  }
  const asciiCount = text.length - cjkCount
  return Math.ceil(cjkCount * 0.75 + asciiCount * 0.3) + 4
}

/**
 * 统计非空文本的有效行数。
 * @param {string} text
 * @returns {number}
 */
export function countLines(text) {
  const trimmed = text.trim()
  if (trimmed.length === 0) return 0
  return trimmed.split('\n').length
}

/**
 * 直接从源码加载 `@starhive/protocol` 的 `SYSTEM_SKILLS`、`AGENT_PLUGINS` 与相关函数。
 * @param {string} [rootDir]
 */
export async function loadProtocolSystemSkills(rootDir = REPO_ROOT) {
  ensureTsResolveHook()
  const skillsUrl = pathToFileURL(
    resolve(rootDir, 'packages/protocol/src/systemSkills/index.ts'),
  ).href
  const pluginsUrl = pathToFileURL(
    resolve(rootDir, 'packages/protocol/src/agentPlugins/index.ts'),
  ).href
  const [skillsMod, pluginsMod] = await Promise.all([import(skillsUrl), import(pluginsUrl)])
  return {
    SYSTEM_SKILLS: skillsMod.SYSTEM_SKILLS,
    renderSystemSkillBrief: skillsMod.renderSystemSkillBrief,
    AGENT_PLUGINS: pluginsMod.AGENT_PLUGINS,
  }
}

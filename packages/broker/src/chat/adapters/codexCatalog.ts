import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * Codex 自定义模型目录（model_catalog_json）。
 *
 * Codex 0.162.1 要求目录条目的字段与其内置 schema 完全一致（缺字段即拒绝启动，例如
 * `experimental_supported_tools`），且 `model_messages.instructions_template` 是 Codex 的
 * 基础系统提示词。手写条目既容易缺字段，也会丢掉官方提示词。因此改为：用锁定版本自己的
 * `codex debug models` 导出内置目录（隔离 CODEX_HOME，不读任何用户/托管配置），取第一条
 * 可见的推荐模型作为模板，只把 slug / display_name 换成 magpie 别名，再原子写入配置目录。
 */

const DEBUG_MODELS_TIMEOUT_MS = 20_000
const MAX_CATALOG_BYTES = 16 * 1024 * 1024

type CatalogEntry = Record<string, unknown> & { slug?: unknown; priority?: unknown; visibility?: unknown }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 从 `codex debug models` 的输出里挑模板：优先可见（visibility=list）且 priority 最小的条目。 */
export function pickCatalogTemplate(raw: unknown): CatalogEntry | undefined {
  const models = isRecord(raw) && Array.isArray(raw.models) ? raw.models : Array.isArray(raw) ? raw : []
  const entries = models.filter(isRecord) as CatalogEntry[]
  const visible = entries.filter(entry => entry.visibility === 'list')
  const pool = visible.length > 0 ? visible : entries
  return [...pool].sort((left, right) => {
    const a = typeof left.priority === 'number' ? left.priority : Number.MAX_SAFE_INTEGER
    const b = typeof right.priority === 'number' ? right.priority : Number.MAX_SAFE_INTEGER
    return a - b
  })[0]
}

/** 以模板为基础生成只含一个 magpie 模型的目录。 */
export function buildCatalogFromTemplate(template: CatalogEntry, model: string): Record<string, unknown> {
  return {
    models: [
      {
        ...template,
        slug: model,
        display_name: model,
        visibility: 'list',
      },
    ],
  }
}

function runDebugModels(binPath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    void (async () => {
      const home = await mkdtemp(join(tmpdir(), 'sh-codex-catalog-'))
      execFile(
        binPath,
        ['debug', 'models'],
        {
          // 隔离：不继承用户 CODEX_HOME / 代理 / 密钥，只做本地导出。
          env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, CODEX_HOME: home },
          timeout: DEBUG_MODELS_TIMEOUT_MS,
          maxBuffer: MAX_CATALOG_BYTES,
          killSignal: 'SIGKILL',
        },
        (error, stdout) => {
          void rm(home, { recursive: true, force: true }).catch(() => undefined)
          if (error !== null) {
            reject(error)
            return
          }
          resolve(stdout)
        },
      )
    })().catch(reject)
  })
}

/**
 * 确保 `<configDir>/model-catalog.json` 是与已安装 Codex 版本匹配的有效目录。
 * 失败时返回错误信息（调用方据此上报引擎错误），不抛出。
 */
export async function ensureCodexModelCatalog(input: {
  binPath: string
  configDir: string
  model: string
}): Promise<{ ok: true } | { ok: false; message: string }> {
  const target = join(input.configDir, 'model-catalog.json')
  let template: CatalogEntry | undefined
  try {
    const raw = JSON.parse(await runDebugModels(input.binPath)) as unknown
    template = pickCatalogTemplate(raw)
  } catch (error) {
    return { ok: false, message: `无法导出 Codex 内置模型目录：${(error as Error).message}` }
  }
  if (template === undefined) {
    return { ok: false, message: 'Codex 内置模型目录为空，无法生成模型配置' }
  }
  const content = `${JSON.stringify(buildCatalogFromTemplate(template, input.model), null, 2)}\n`
  try {
    const existing = await readFile(target, 'utf8').catch(() => undefined)
    if (existing === content) return { ok: true }
    const tmp = `${target}.tmp-${process.pid}-${Date.now()}`
    await writeFile(tmp, content, { mode: 0o600 })
    await rename(tmp, target)
    return { ok: true }
  } catch (error) {
    return { ok: false, message: `写入 Codex 模型目录失败：${(error as Error).message}` }
  }
}

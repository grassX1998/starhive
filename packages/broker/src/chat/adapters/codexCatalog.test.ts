import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { buildCatalogFromTemplate, ensureCodexModelCatalog, pickCatalogTemplate } from './codex/catalog.js'

const dirs: string[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'codex-catalog-'))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

const BUILTIN = {
  models: [
    { slug: 'hidden-best', priority: 0, visibility: 'hide', experimental_supported_tools: [] },
    {
      slug: 'gpt-x-astra',
      priority: 2,
      visibility: 'list',
      experimental_supported_tools: ['clock'],
      apply_patch_tool_type: 'freeform',
      model_messages: { instructions_template: 'You are Codex.' },
    },
    { slug: 'gpt-x-sol', priority: 1, visibility: 'list', experimental_supported_tools: [] },
  ],
}

async function fakeCodex(dir: string, output: string, exitCode = 0): Promise<string> {
  const bin = join(dir, 'codex')
  await writeFile(
    bin,
    `#!/usr/bin/env node
if (process.argv[2] === 'debug' && process.argv[3] === 'models') {
  if (process.env.CODEX_HOME === undefined || process.env.MAGPIE_API_KEY !== undefined) {
    process.stderr.write('env not isolated')
    process.exit(9)
  }
  process.stdout.write(${JSON.stringify(output)})
  process.exit(${exitCode})
}
process.exit(2)
`,
  )
  await chmod(bin, 0o755)
  return bin
}

describe('Codex 模型目录', () => {
  it('选择可见且 priority 最小的内置条目作为模板', () => {
    expect(pickCatalogTemplate(BUILTIN)?.slug).toBe('gpt-x-sol')
    expect(pickCatalogTemplate({ models: [] })).toBeUndefined()
  })

  it('模板全部字段保留，只替换 slug 与显示名', () => {
    const template = BUILTIN.models[1] as Record<string, unknown>
    const catalog = buildCatalogFromTemplate(template, 'group/main') as {
      models: Record<string, unknown>[]
    }
    expect(catalog.models).toHaveLength(1)
    expect(catalog.models[0]).toMatchObject({
      slug: 'group/main',
      display_name: 'group/main',
      experimental_supported_tools: ['clock'],
      apply_patch_tool_type: 'freeform',
      model_messages: { instructions_template: 'You are Codex.' },
    })
  })

  it('用锁定版本的 debug models（隔离环境）生成并原子写入目录', async () => {
    const dir = await tempDir()
    const configDir = await tempDir()
    const bin = await fakeCodex(dir, JSON.stringify(BUILTIN))
    const previousKey = process.env.MAGPIE_API_KEY
    process.env.MAGPIE_API_KEY = 'should-not-leak-into-debug-models'
    try {
      const result = await ensureCodexModelCatalog({ binPath: bin, configDir, model: 'group/main' })
      expect(result).toEqual({ ok: true })
    } finally {
      if (previousKey === undefined) delete process.env.MAGPIE_API_KEY
      else process.env.MAGPIE_API_KEY = previousKey
    }
    const written = JSON.parse(await readFile(join(configDir, 'model-catalog.json'), 'utf8')) as {
      models: { slug: string; priority: number }[]
    }
    expect(written.models).toHaveLength(1)
    expect(written.models[0]).toMatchObject({ slug: 'group/main', priority: 1 })
  })

  it('导出失败或目录为空时返回可读错误', async () => {
    const dir = await tempDir()
    const configDir = await tempDir()
    const failing = await fakeCodex(dir, '', 3)
    const failed = await ensureCodexModelCatalog({ binPath: failing, configDir, model: 'group/main' })
    expect(failed.ok).toBe(false)

    const emptyDir = await tempDir()
    const empty = await fakeCodex(emptyDir, JSON.stringify({ models: [] }))
    const result = await ensureCodexModelCatalog({ binPath: empty, configDir, model: 'group/main' })
    expect(result).toEqual({ ok: false, message: 'Codex 内置模型目录为空，无法生成模型配置' })
  })
})

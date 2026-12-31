import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { CHAT_ATTACHMENT_DIR, resolveAgentConfig, type AgentConfig } from '@starhive/protocol'
import { afterEach, describe, expect, it } from 'vitest'

import {
  AGY_SKILL_BUDGET_BYTES,
  agyBrokerPlugin,
  selectAgySkillsWithinBudget,
} from '../../../../agentPlugins/agy.js'
import { AGY_FORCE_FILE_STORAGE_ENV } from '../../../../shared/agyAuth.js'
import {
  AGY_DISABLE_AUTO_UPDATE_ENV,
  AGY_DISABLE_AUTO_UPDATE_VALUE,
  AGY_HEADLESS_SSH_CLIENT,
  AGY_SCRUBBED_HOST_ENV_KEYS,
  buildAgyRuntimeEnv,
  cleanupAgyLogFile,
  diagnoseAgyStartupLog,
  parseAgyAgentVersion,
  readAgyLogTail,
  scrubAgyHostEnv,
  supportsAgyLazyMcp,
} from '../../agy/diagnostics.js'
import { buildAgyLaunchArgs } from '../../agy/helpers.js'
import {
  clearAcpModelCatalogCache,
  parseAcpSessionModels,
  preservePriorModels,
  resolveCachedAcpModels,
  splitAcpModelEffort,
} from './acpCatalog.js'

const tempDirs: string[] = []

afterEach(async () => {
  clearAcpModelCatalogCache()
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

describe('Phase 3: shared ACP & agy hardening', () => {
  it('scrubAgyHostEnv 与 buildAgyRuntimeEnv 剥离全部 8 个宿主机变量并注入固定加固变量', async () => {
    const home = await makeTempDir('agy-env-')
    const dirtyBase: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      HOME: home,
      KEEP_ME: 'ok',
    }
    for (const key of AGY_SCRUBBED_HOST_ENV_KEYS) {
      dirtyBase[key] = `host-${key}`
    }

    const scrubbed = scrubAgyHostEnv(dirtyBase)
    for (const key of AGY_SCRUBBED_HOST_ENV_KEYS) {
      expect(scrubbed[key]).toBeUndefined()
    }
    expect(scrubbed.KEEP_ME).toBe('ok')

    const { env } = await buildAgyRuntimeEnv({
      baseEnv: dirtyBase,
      runtimeEnv: { CUSTOM_SKILL_VAR: '1' },
      planEnv: { STARHIVE_PLAN_DIR: '/tmp/plan' },
      fallbackHome: home,
      platform: 'linux',
    })
    for (const key of AGY_SCRUBBED_HOST_ENV_KEYS) {
      expect(env[key]).toBeUndefined()
    }
    expect(env[AGY_DISABLE_AUTO_UPDATE_ENV]).toBe(AGY_DISABLE_AUTO_UPDATE_VALUE)
    expect(env.SSH_CLIENT).toBe(AGY_HEADLESS_SSH_CLIENT)
    expect(env[AGY_FORCE_FILE_STORAGE_ENV]).toBe('1')
    expect(env.CUSTOM_SKILL_VAR).toBe('1')
    expect(env.STARHIVE_PLAN_DIR).toBe('/tmp/plan')
  })

  it('buildAgyLaunchArgs 包含 --disable-telemetry、configDir、附件目录与单进程 --log-file', async () => {
    const home = await makeTempDir('agy-args-')
    const configDir = join(home, 'cfg')
    const logPath = join(home, 'acp.log')
    const args = await buildAgyLaunchArgs(configDir, home, { logFilePath: logPath })

    expect(args).toEqual([
      'acp',
      '--disable-telemetry',
      '--add-dir',
      resolve(configDir),
      '--add-dir',
      resolve(home, CHAT_ATTACHMENT_DIR),
      '--log-file',
      logPath,
    ])
  })

  it('readAgyLogTail 读取尾部 64KB 并精准识别 3 类启动故障（不误判用户自配 MCP 失败）', async () => {
    const dir = await makeTempDir('agy-diag-')
    const logPath = join(dir, 'acp.log')
    const padding = 'x'.repeat(80 * 1024)
    const tailLine = '\nERROR Failed to poll ListExperiments: permission denied\n'
    await writeFile(logPath, padding + tailLine, 'utf8')

    const tail = await readAgyLogTail(logPath)
    expect(Buffer.byteLength(tail, 'utf8')).toBeLessThanOrEqual(64 * 1024)
    expect(diagnoseAgyStartupLog(tail)).toMatchObject({
      code: 'agy_diag_list_experiments',
      kind: 'auth',
    })

    expect(
      diagnoseAgyStartupLog('WARN Failed to write server states, eagerly loading all tools'),
    ).toMatchObject({
      code: 'agy_diag_server_states',
      kind: 'engine',
    })

    expect(
      diagnoseAgyStartupLog('ERROR Post https://cloudcode-pa.googleapis.com/v1: dial tcp 1.2.3.4:443: i/o timeout'),
    ).toMatchObject({
      code: 'agy_diag_googleapis_dial',
      kind: 'network',
    })

    // 用户自配 MCP 连接失败绝不能被误判为 googleapis.com 模型服务不可达
    expect(
      diagnoseAgyStartupLog('ERROR mcp server custom-jira failed: dial tcp 10.0.0.5:8080: connection refused'),
    ).toBeNull()

    await cleanupAgyLogFile(logPath)
    expect(await readAgyLogTail(logPath)).toBe('')
  })

  it.each([
    ['1.5.25', false],
    ['1.5.26', true],
    ['v1.5.26-rc.1', true],
    ['1.6.0', true],
    ['2.0.0', true],
    ['0.9.99', false],
    ['invalid', false],
    [undefined, false],
  ] as const)('supportsAgyLazyMcp(%s) === %s', (version, expected) => {
    expect(supportsAgyLazyMcp(version)).toBe(expected)
    if (version !== undefined) {
      expect(parseAgyAgentVersion({ agentInfo: { name: 'agy', version } })).toBe(version)
    }
  })

  it('acpCatalog 解析 effort 与模型列表，并在探活空目录时通过 preservePriorModels 保留缓存', () => {
    expect(splitAcpModelEffort('gemini-4-neon-xhigh')).toEqual({
      baseModel: 'gemini-4-neon',
      effort: 'xhigh',
    })
    expect(splitAcpModelEffort('orchestrator')).toEqual({
      baseModel: 'orchestrator',
      effort: undefined,
    })

    const first = parseAcpSessionModels({
      models: {
        currentModelId: 'gemini-4-neon-high',
        availableModels: [
          { modelId: 'gemini-4-neon-high', name: 'Neon High' },
          { modelId: 'gemini-4-neon-low', name: 'Neon Low' },
        ],
      },
    })
    expect(first.currentModel).toBe('gemini-4-neon-high')
    expect(first.models[0]).toMatchObject({ id: 'gemini-4-neon-high', default: true })

    const cachedFirst = resolveCachedAcpModels('agy:test-bin', first)
    expect(cachedFirst.preservedFromCache).toBe(false)

    const emptyNext = parseAcpSessionModels({ models: { availableModels: [] } })
    const preserved = resolveCachedAcpModels('agy:test-bin', emptyNext)
    expect(preserved.preservedFromCache).toBe(true)
    expect(preserved.models.map(m => m.id)).toEqual(['gemini-4-neon-high', 'gemini-4-neon-low'])
    expect(preservePriorModels(emptyNext, undefined).models).toEqual([])
  })

  it('agy 渲染 .agents/skills 严格执行 20KB 预算裁剪并在 systemPrompt.append 追加按需读取提示', () => {
    const longDesc = '技能说明'.repeat(180) // ~2160 bytes per skill
    const skills = Array.from({ length: 15 }, (_, index) => ({
      id: `skill-${index}`,
      name: `custom-skill-${index}`,
      description: `${longDesc}-${index}`,
      body: `Body for skill ${index}`,
      files: [],
      engines: { agy: { enabled: true } },
    }))
    const rawConfig: AgentConfig = {
      rev: 1,
      updatedAt: '2026-12-29T00:00:00.000Z',
      providers: [],
      engines: {
        agy: { enabled: true, authMode: 'subscription' },
        codex: { enabled: false, authMode: 'subscription' },
        dsh: { enabled: false, authMode: 'subscription' },
      },
      engineUpdate: { autoUpdate: true },
      instructions: { text: 'Base instructions' },
      skills,
      mcp: [],
      deviceOverrides: {},
    }
    const config = resolveAgentConfig(rawConfig, 'dev-1')

    const selection = selectAgySkillsWithinBudget(config)
    expect(selection.usedBytes).toBeLessThanOrEqual(AGY_SKILL_BUDGET_BYTES)
    expect(selection.omitted.length).toBeGreaterThan(0)

    const rendered = agyBrokerPlugin.renderConfig!({
      config,
      blobs: new Map(),
      secrets: () => undefined,
      configDir: '/tmp/agy-cfg',
    })
    const renderedSkillPaths = rendered.files.map(f => f.path)
    for (const omitted of selection.omitted) {
      expect(renderedSkillPaths).not.toContain(omitted.relativePath)
    }

    const instructions = agyBrokerPlugin.renderRuntimeInstructions!(config, new Map())
    expect(instructions).toContain('Skills 声明预算提示')
    expect(instructions).toContain(selection.omitted[0]!.displayName)
  })
})

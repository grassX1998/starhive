import { chmod, mkdir, writeFile } from 'node:fs/promises'
import {
  dirname,
  isAbsolute as isAbsolutePath,
  relative as relativePath,
  resolve as resolvePath,
  sep as pathSep,
} from 'node:path'

import type { ChatEngine, EffectiveAgentConfig, EngineName } from '@starhive/protocol'

import {
  BROKER_AGENT_PLUGINS,
  agyBrokerPlugin,
  buildAcpMcpServers,
  claudeBrokerPlugin,
  codexBrokerPlugin,
  dshBrokerPlugin,
  getBrokerAgentPlugin,
  opencodeBrokerPlugin,
  providerEnvKey,
  resolveEngineProvider,
  secretEnvName,
  type AcpMcpServerEntry,
  type RenderContext,
  type RenderedEngine,
  type RenderedFile,
  type ResolvedEngineProvider,
  type SecretValueLookup,
} from '../agentPlugins/index.js'

export { renderTaskScopedSkillBriefs } from '../agentPlugins/shared/instructionsAndSkills.js'
export { safeName, uniqueSafeNames } from '../shared/naming.js'
export {
  buildAcpMcpServers,
  providerEnvKey,
  resolveEngineProvider,
  secretEnvName,
  type AcpMcpServerEntry,
  type RenderContext,
  type RenderedEngine,
  type RenderedFile,
  type ResolvedEngineProvider,
  type SecretValueLookup,
}

/**
 * Agent 配置渲染调度层：
 * 具体渲染实现已按垂直插件拆入 `packages/broker/src/agentPlugins/`，
 * 本文件保留对外统一入口与向后兼容导出。
 */

/**
 * Agent 配置渲染产物格式版本。
 * 凡任意引擎渲染产物结构发生变更（如 v2 DSH overlay patch 数组格式），须递增此常量，
 * 使节点升级后对同 `rev` 自动失效旧 `.fingerprint` 并触发重渲染。
 */
export const AGENT_CONFIG_RENDER_SCHEMA_VERSION = 2

export function buildEngineEnv(
  config: EffectiveAgentConfig,
  engine: ChatEngine,
  secrets: SecretValueLookup,
): { env: Record<string, string>; model?: string } {
  return getBrokerAgentPlugin(engine).buildEnv(config, secrets)
}

export function renderSystemInstructions(
  config: EffectiveAgentConfig,
  blobs: ReadonlyMap<string, Buffer>,
  configDir?: string,
): string {
  return agyBrokerPlugin.renderRuntimeInstructions!(config, blobs, configDir)
}

export function renderClaude(context: RenderContext): RenderedEngine {
  return claudeBrokerPlugin.renderConfig!(context)
}

export function renderCodex(context: RenderContext): RenderedEngine {
  return codexBrokerPlugin.renderConfig!(context)
}

export function renderOpencode(context: RenderContext): RenderedEngine {
  return opencodeBrokerPlugin.renderConfig!(context)
}

export function renderAgy(context: RenderContext): RenderedEngine {
  return agyBrokerPlugin.renderConfig!(context)
}

export function renderDsh(context: RenderContext): RenderedEngine {
  return dshBrokerPlugin.renderConfig!(context)
}

export function renderEngine(context: RenderContext, engine: EngineName): RenderedEngine {
  const plugin = getBrokerAgentPlugin(engine)
  if (plugin.renderConfig === undefined) {
    throw new Error(`agent plugin ${engine} does not implement renderConfig`)
  }
  return plugin.renderConfig(context)
}

export function renderAllEngines(context: RenderContext): RenderedEngine[] {
  return BROKER_AGENT_PLUGINS.filter(plugin => plugin.renderConfig !== undefined).map(plugin =>
    plugin.renderConfig!(context),
  )
}

export interface SegmentPathOps {
  resolve: (...paths: string[]) => string
  relative: (from: string, to: string) => string
  isAbsolute: (path: string) => boolean
  sep: string
}

const DEFAULT_PATH_OPS: SegmentPathOps = {
  resolve: resolvePath,
  relative: relativePath,
  isAbsolute: isAbsolutePath,
  sep: pathSep,
}

export function safeSegmentPath(
  root: string,
  relative: string,
  pathOps: SegmentPathOps = DEFAULT_PATH_OPS,
): string {
  if (relative === '' || relative.startsWith('/') || relative.includes('\\') || relative.includes('\0')) {
    throw new Error(`unsafe rendered path: ${relative}`)
  }
  const segments = relative.split('/')
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..' || /^[A-Za-z]:/.test(segment)) {
      throw new Error(`unsafe rendered path: ${relative}`)
    }
  }
  const resolvedRoot = pathOps.resolve(root)
  const target = pathOps.resolve(resolvedRoot, ...segments)
  const rel = pathOps.relative(resolvedRoot, target)
  if (rel === '' || rel === '..' || rel.startsWith(`..${pathOps.sep}`) || pathOps.isAbsolute(rel)) {
    throw new Error(`rendered path escapes config dir: ${relative}`)
  }
  return target
}

/** 将引擎渲染产物写入目标隔离目录，校验相对路径并显式设置可执行位（规避 umask）。 */
export async function writeRenderedFiles(root: string, rendered: RenderedEngine): Promise<void> {
  for (const file of rendered.files) {
    const target = safeSegmentPath(root, file.path)
    await mkdir(dirname(target), { recursive: true, mode: 0o755 })
    await writeFile(target, file.data, { mode: file.executable ? 0o755 : 0o644 })
    if (file.executable) {
      await chmod(target, 0o755)
    }
  }
}

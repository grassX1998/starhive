import {
  DEFAULT_ENGINE,
  ENGINE_NAMES,
  engineStatusOf,
  type DeviceSummary,
  type EngineName,
} from '@starhive/protocol'

/**
 * 构建工具 Schema 中 `engine` 参数的动态描述，避免硬编码默认引擎诱导 LLM 显式传参覆盖 Bot 默认值。
 */
export function formatEngineParamDescription(effectiveDefaultEngine: EngineName = DEFAULT_ENGINE): string {
  return `可选执行引擎；省略时自动使用当前 Bot 默认引擎（当前为 ${effectiveDefaultEngine}），仅当用户明确要求更换引擎时才传入。`
}

/**
 * Fail-Fast 校验目标节点是否已就绪指定引擎：
 * - 若目标节点 `summary.engines[engine]` 状态为 `missing` 或 `failed`，禁止静默回退，
 *   直接抛出清晰错误并列出该节点当前已就绪的引擎列表（动态派生自节点快照）。
 * - 若 `summary` 或 `summary.engines` 缺失（如旧版本或未携带引擎快照），放行由目标节点执行。
 */
export function assertTargetDeviceEngineReady(
  summary: DeviceSummary | undefined,
  engine: EngineName,
  fallbackHostLabel?: string,
): void {
  const engines = summary?.engines
  if (engines === undefined) return
  const entry = engineStatusOf(engines, engine)
  if (entry === undefined) return
  if (entry.status !== 'missing' && entry.status !== 'failed') return

  const readyEngines = ENGINE_NAMES.filter(name => engineStatusOf(engines, name)?.status === 'ready')
  const hostLabel = summary?.hostname || fallbackHostLabel || summary?.deviceId || '目标节点'
  const readyText = readyEngines.length > 0 ? readyEngines.join(', ') : '无'
  throw new Error(
    `目标节点 ${hostLabel} 未就绪引擎 ${engine}（状态：${entry.status}；该节点已就绪：${readyText}），请更换引擎或在设置中安装`,
  )
}

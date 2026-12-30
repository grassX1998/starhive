import type { ReactNode } from 'react'

import {
  hostAgentDefaultModelOptions,
  providersOf,
  withHostAgentDefaultModel,
  withHostAgentDreamModel,
} from '../../../state/agent'
import type { AgentPanelContext } from './shared'

export interface HostAgentDefaultModelCardProps {
  ctx: AgentPanelContext
}

function parseSelection(raw: string): { providerId?: string; model?: string } | undefined {
  if (raw === '') return undefined
  const sep = raw.indexOf('::')
  const providerId = sep >= 0 ? raw.slice(0, sep) : ''
  const model = sep >= 0 ? raw.slice(sep + 2) : raw
  return {
    ...(providerId !== '' ? { providerId } : {}),
    ...(model !== '' ? { model } : {}),
  }
}

function formatSelectionValue(sel: { providerId?: string; model?: string } | undefined): string {
  if (sel?.providerId !== undefined && sel.model !== undefined) {
    return `${sel.providerId}::${sel.model}`
  }
  if (sel?.model !== undefined) return `::${sel.model}`
  return ''
}

/** Bot & 记忆整理（Dreaming）统一模型路由卡（合并原两处分散入口，统一走草稿保存）。 */
export function HostAgentDefaultModelCard(props: HostAgentDefaultModelCardProps): ReactNode {
  const { ctx } = props
  const options = hostAgentDefaultModelOptions(ctx.config)
  const providers = providersOf(ctx.config)

  const defaultSel = ctx.config.hostAgent?.defaultModel
  const defaultValue = formatSelectionValue(defaultSel)
  const defaultOutside =
    defaultValue !== '' && !options.some(opt => `${opt.providerId}::${opt.model}` === defaultValue)
  const defaultProvider =
    defaultSel?.providerId !== undefined
      ? providers.find(item => item.id === defaultSel.providerId)
      : undefined
  const defaultMissingKey =
    defaultProvider !== undefined &&
    ctx.secrets[defaultProvider.keySecret.secretId]?.set !== true

  const dreamSel = ctx.config.hostAgent?.dreamModel
  const dreamValue = formatSelectionValue(dreamSel)
  const dreamOutside =
    dreamValue !== '' && !options.some(opt => `${opt.providerId}::${opt.model}` === dreamValue)

  const renderOptions = (
    outside: boolean,
    value: string,
    sel: { providerId?: string; model?: string } | undefined,
  ): ReactNode => (
    <>
      {outside ? (
        <option value={value}>
          {sel?.providerId !== undefined
            ? `${sel.providerId} · ${sel.model ?? ''}（未在当前目录）`
            : `${sel?.model ?? ''}（未在当前目录）`}
        </option>
      ) : null}
      {options.map(opt => {
        const label =
          opt.label !== undefined && opt.label.trim() !== '' && opt.label !== opt.model
            ? `${opt.providerName} · ${opt.label} (${opt.model})`
            : `${opt.providerName} · ${opt.model}`
        return (
          <option key={`${opt.providerId}::${opt.model}`} value={`${opt.providerId}::${opt.model}`}>
            {label}
          </option>
        )
      })}
    </>
  )

  return (
    <div className="grp" data-testid="bot-model-routing-card">
      <div className="gi">
        <div className="l">
          Bot / Host Agent 默认模型
          <small>
            所有采用「自动路由」的 Bot 与 Host Agent 默认使用此模型；不影响 Codex / DSH 编程引擎配置。
            {defaultMissingKey ? '（注意：所选模型服务尚未填写 API Key）' : ''}
          </small>
        </div>
        <select
          className="sel"
          style={{ width: 260 }}
          aria-label="Host Agent 默认模型"
          data-testid="host-agent-default-model-select"
          value={defaultValue}
          disabled={!ctx.canWrite}
          onChange={event =>
            ctx.patch(draft => withHostAgentDefaultModel(draft, parseSelection(event.target.value)))
          }
        >
          <option value="">自动路由（跟随默认模型服务）</option>
          {renderOptions(defaultOutside, defaultValue, defaultSel)}
        </select>
      </div>

      <div className="gi">
        <div className="l">
          后台记忆整理（Dreaming）模型
          <small>
            可选低成本模型覆盖项。留空时复用 Bot / Host Agent 自身模型路由，在设备空闲期静默整理分层记忆。
          </small>
        </div>
        <select
          className="sel"
          style={{ width: 260 }}
          aria-label="后台记忆整理模型覆盖"
          data-testid="dream-model-select"
          value={dreamValue}
          disabled={!ctx.canWrite}
          onChange={event =>
            ctx.patch(draft => withHostAgentDreamModel(draft, parseSelection(event.target.value)))
          }
        >
          <option value="">复用 Bot 自身模型路由（默认）</option>
          {renderOptions(dreamOutside, dreamValue, dreamSel)}
        </select>
      </div>
    </div>
  )
}

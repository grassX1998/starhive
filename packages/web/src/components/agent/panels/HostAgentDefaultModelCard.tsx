import type { ReactNode } from 'react'

import {
  hostAgentDefaultModelOptions,
  providersOf,
  withHostAgentDefaultModel,
} from '../../../state/agent'
import type { AgentPanelContext } from './shared'

export interface HostAgentDefaultModelCardProps {
  ctx: AgentPanelContext
}

export function HostAgentDefaultModelCard(props: HostAgentDefaultModelCardProps): ReactNode {
  const { ctx } = props
  const options = hostAgentDefaultModelOptions(ctx.config)
  const providers = providersOf(ctx.config)
  const current = ctx.config.hostAgent?.defaultModel
  const currentValue =
    current?.providerId !== undefined && current?.model !== undefined
      ? `${current.providerId}::${current.model}`
      : current?.model !== undefined
        ? `::${current.model}`
        : ''

  const matchedOption = options.find(
    opt => `${opt.providerId}::${opt.model}` === currentValue,
  )
  const outsideList = currentValue !== '' && matchedOption === undefined

  const selectedProvider =
    current?.providerId !== undefined
      ? providers.find(item => item.id === current.providerId)
      : undefined
  const missingKey =
    selectedProvider !== undefined &&
    ctx.secrets[selectedProvider.keySecret.secretId]?.set !== true

  return (
    <div className="grp">
      <div className="gi">
        <div className="l">
          Host Agent 默认模型
          <small>
            所有采用「自动路由」的设备与项目 Host Agent 默认使用此模型；不影响 Codex /
            OpenCode / DSH / OmO 对话引擎的默认模型。单个 Host Agent 仍可在对话底部按需单独覆盖。
            {missingKey ? '（注意：所选 Provider 尚未填写 API Key）' : ''}
          </small>
        </div>
        <select
          className="sel"
          style={{ width: 260 }}
          aria-label="Host Agent 默认模型"
          value={currentValue}
          disabled={!ctx.canWrite}
          onChange={event => {
            const raw = event.target.value
            if (raw === '') {
              ctx.patch(draft => withHostAgentDefaultModel(draft, undefined))
              return
            }
            const sep = raw.indexOf('::')
            const providerId = sep >= 0 ? raw.slice(0, sep) : ''
            const model = sep >= 0 ? raw.slice(sep + 2) : raw
            ctx.patch(draft =>
              withHostAgentDefaultModel(draft, {
                ...(providerId !== '' ? { providerId } : {}),
                ...(model !== '' ? { model } : {}),
              }),
            )
          }}
        >
          <option value="">自动路由（跟随默认 Provider）</option>
          {outsideList ? (
            <option value={currentValue}>
              {current?.providerId !== undefined
                ? `${current.providerId} · ${current.model ?? ''}（未在当前目录）`
                : `${current?.model ?? ''}（未在当前目录）`}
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
        </select>
      </div>
    </div>
  )
}

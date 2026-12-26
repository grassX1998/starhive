import {
  AGENT_PLUGINS,
  getAgentPlugin,
  isDefaultAutoUpdateEngine,
  type EngineAutoUpdateStatusResponse,
  type EngineName,
  type EngineNpmDistTag,
} from '@starhive/protocol'
import type { ReactNode } from 'react'

import { Icon } from '../../../icons'
import { SegControl } from '../AgentConfigFields'
import {
  engineAutoUpdateSummary,
  withEngineAutoUpdateGlobal,
  withEngineAutoUpdatePluginChoice,
  withEngineAutoUpdatePluginDistTag,
  type PluginAutoUpdateChoice,
} from '../../../state/agent'
import type { AgentPanelContext } from './shared'

export interface AgentAutoUpdateCardProps {
  ctx: AgentPanelContext
  status: EngineAutoUpdateStatusResponse | undefined
  running: boolean
  onRunNow: (engine?: EngineName) => void
}

const INTERVAL_OPTIONS: ReadonlyArray<{ value: number; label: string }> = [
  { value: 60, label: '每 1 小时' },
  { value: 360, label: '每 6 小时' },
  { value: 1440, label: '每 24 小时' },
]

function formatAutoStatusLabel(
  status: 'idle' | 'updated' | 'up-to-date' | 'skipped' | 'failed',
): string {
  if (status === 'updated') return '已触发热更新'
  if (status === 'up-to-date') return '已是最新'
  if (status === 'failed') return '检查/更新失败'
  if (status === 'skipped') return '已跳过'
  return '待检查'
}

export function AgentAutoUpdateCard(props: AgentAutoUpdateCardProps): ReactNode {
  const { ctx, status, running, onRunNow } = props
  const summary = engineAutoUpdateSummary(ctx.config)
  const enabledPluginsCount = AGENT_PLUGINS.filter(p => summary.effectiveFor(p.id)).length
  const defaultEngineLabels = summary.defaultEngines
    .map(id => getAgentPlugin(id).shortLabel)
    .join(' / ')
  const statusByEngine = new Map(status?.items.map(item => [item.engine, item]) ?? [])

  return (
    <div className="grp">
      <div className="gi">
        <div className="l">
          Agent 版本自动热更新并下发
          <small>
            开启后默认勾选 {defaultEngineLabels}（每 6 小时检查），其他引擎可按需勾选；平滑热下发至在线及新上线设备，进行中的对话不受影响。
          </small>
        </div>
        <SegControl
          value={summary.globalEnabled ? 'on' : 'off'}
          options={[
            ['on', '开启'],
            ['off', '关闭'],
          ]}
          disabled={!ctx.canWrite}
          label="全局默认自动热更新"
          onChange={choice =>
            ctx.patch(draft =>
              withEngineAutoUpdateGlobal(draft, { enabled: choice === 'on' }),
            )
          }
        />
      </div>

      <div className="gi">
        <div className="l">
          检查周期与即时触发
          <small>
            已开启自动热更新插件：{enabledPluginsCount}/{AGENT_PLUGINS.length}
            {status?.lastCheckedAt !== undefined
              ? ` · 上次检查：${new Date(status.lastCheckedAt).toLocaleString()}`
              : ' · 尚未自动检查'}
          </small>
        </div>
        <select
          className="sel"
          style={{ width: 130 }}
          aria-label="自动热更新检查周期"
          value={String(summary.checkIntervalMin)}
          disabled={!ctx.canWrite}
          onChange={event => {
            const nextMin = Number(event.target.value)
            if (Number.isFinite(nextMin) && nextMin >= 15) {
              ctx.patch(draft =>
                withEngineAutoUpdateGlobal(draft, { checkIntervalMin: nextMin }),
              )
            }
          }}
        >
          {INTERVAL_OPTIONS.map(opt => (
            <option key={opt.value} value={String(opt.value)}>
              {opt.label}
            </option>
          ))}
        </select>
        {ctx.canWrite && ctx.api.runEngineAutoUpdate !== undefined ? (
          <button
            type="button"
            className="btn sm pri"
            disabled={running}
            onClick={() => onRunNow()}
          >
            <Icon name="refresh" />
            {running ? '正在热更新检查…' : '立即检查并热更新'}
          </button>
        ) : null}
      </div>

      <div className="gi auth-fields-gi">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, width: '100%' }}>
          {AGENT_PLUGINS.map(plugin => {
            const effective = summary.effectiveFor(plugin.id)
            const isDefault = isDefaultAutoUpdateEngine(plugin.id)
            const npmSpec = plugin.lifecycle.npmPackage
            const distTag = summary.distTagFor(plugin.id)
            const item = statusByEngine.get(plugin.id)
            const itemStatus = item?.status ?? 'idle'
            const tone =
              itemStatus === 'updated'
                ? 'run'
                : itemStatus === 'up-to-date'
                  ? 'ok'
                  : itemStatus === 'failed'
                    ? 'fail'
                    : 'na'
            const detail =
              item?.status === 'updated' && item.toVersion !== undefined
                ? `${item.fromVersion ?? ''} → ${item.toVersion}`
                : item?.reason ?? formatAutoStatusLabel(itemStatus)

            return (
              <div
                key={plugin.id}
                data-testid={`autoupdate-engine-row-${plugin.id}`}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  flexWrap: 'wrap',
                  padding: '4px 0',
                }}
              >
                <label
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    minWidth: 165,
                    cursor: ctx.canWrite ? 'pointer' : 'default',
                  }}
                >
                  <input
                    type="checkbox"
                    aria-label={`${plugin.label} 自动热更新`}
                    checked={effective}
                    disabled={!ctx.canWrite}
                    onChange={() => {
                      const nextEnabled = !effective
                      const defaultIfInherit = summary.globalEnabled && isDefault
                      const nextChoice: PluginAutoUpdateChoice =
                        nextEnabled === defaultIfInherit
                          ? 'inherit'
                          : nextEnabled
                            ? 'on'
                            : 'off'
                      ctx.patch(draft =>
                        withEngineAutoUpdatePluginChoice(draft, plugin.id, nextChoice),
                      )
                    }}
                  />
                  <Icon name={plugin.id} />
                  <span>{plugin.label}</span>
                  {isDefault ? <span className="ovtag">默认</span> : null}
                </label>

                {npmSpec !== undefined && npmSpec.distTags.length > 1 && distTag !== undefined ? (
                  <select
                    className="sel"
                    style={{ width: 96, height: 26, fontSize: 12 }}
                    aria-label={`${plugin.label} 自动更新通道`}
                    value={distTag}
                    disabled={!ctx.canWrite}
                    onChange={event => {
                      const nextTag = event.target.value as EngineNpmDistTag
                      ctx.patch(draft =>
                        withEngineAutoUpdatePluginDistTag(draft, plugin.id, nextTag),
                      )
                    }}
                  >
                    {npmSpec.distTags.map(tag => (
                      <option key={tag} value={tag}>
                        {tag}
                      </option>
                    ))}
                  </select>
                ) : null}

                <span className={`pill ${tone}`} title={detail}>
                  {formatAutoStatusLabel(itemStatus)}
                  {item?.status === 'updated' && item.toVersion !== undefined
                    ? ` v${item.toVersion}`
                    : ''}
                  {item?.dispatchedDevices !== undefined && item.dispatchedDevices > 0
                    ? `（${item.dispatchedDevices} 台）`
                    : ''}
                </span>

                <span className="grow" />

                {ctx.canWrite && ctx.api.runEngineAutoUpdate !== undefined ? (
                  <button
                    type="button"
                    className="btn sm ghost"
                    disabled={running}
                    aria-label={`立即检查 ${plugin.label} 更新`}
                    onClick={() => onRunNow(plugin.id)}
                  >
                    <Icon name="refresh" />
                    立即检查
                  </button>
                ) : null}
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}

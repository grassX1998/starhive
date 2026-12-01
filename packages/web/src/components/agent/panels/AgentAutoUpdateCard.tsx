import {
  AGENT_PLUGINS,
  type EngineAutoUpdateStatusResponse,
  type EngineName,
} from '@starhive/protocol'
import type { ReactNode } from 'react'

import { Icon } from '../../../icons'
import { SegControl } from '../AgentConfigFields'
import {
  engineAutoUpdateSummary,
  withEngineAutoUpdateGlobal,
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

  return (
    <div className="grp">
      <div className="gi">
        <div className="l">
          Agent 版本自动热更新并下发
          <small>
            开启后 Hub 定时检查新版本并解析三平台校验锁表，平滑热下发至在线及新上线设备；进行中的对话不受影响，新对话自动生效。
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

      {status !== undefined && status.items.some(item => item.status !== 'idle') ? (
        <div className="gi auth-fields-gi">
          <div className="cap-strip">
            {status.items.map(item => {
              const plugin = AGENT_PLUGINS.find(p => p.id === item.engine)
              const tone =
                item.status === 'updated'
                  ? 'run'
                  : item.status === 'up-to-date'
                    ? 'ok'
                    : item.status === 'failed'
                      ? 'fail'
                      : 'na'
              const detail =
                item.status === 'updated' && item.toVersion !== undefined
                  ? `${item.fromVersion ?? ''} → ${item.toVersion}`
                  : item.reason ?? formatAutoStatusLabel(item.status)
              return (
                <span key={item.engine} className={`pill ${tone}`} title={detail}>
                  <Icon name={item.engine} />
                  {plugin?.label ?? item.engine}：{formatAutoStatusLabel(item.status)}
                  {item.dispatchedDevices !== undefined && item.dispatchedDevices > 0
                    ? `（${item.dispatchedDevices} 台）`
                    : ''}
                </span>
              )
            })}
          </div>
        </div>
      ) : null}
    </div>
  )
}

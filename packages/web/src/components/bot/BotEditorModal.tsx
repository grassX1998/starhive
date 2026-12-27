import {
  DEFAULT_BOT_ATTENTION_POLICY,
  DEFAULT_ENGINE,
  type BotDefinition,
  type BotUpsertInput,
  type DeviceSummary,
  type EngineName,
  type EventTurnAutonomyMode,
  type Project,
  type TelemetryDomain,
} from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import { Button } from '../../ui'
import { getWebAgentPlugin, WEB_AGENT_PLUGINS } from '../agent/plugins/registry'
import { Modal } from '../Modal'

export interface BotEditorModalProps {
  /** 传入则为编辑现有 Scenario Bot，不传则为新建。 */
  editing?: BotDefinition
  allBots?: readonly BotDefinition[]
  devices: readonly DeviceSummary[]
  projects?: readonly Project[]
  onSubmit: (input: BotUpsertInput) => Promise<void>
  onArchive?: (botId: string) => Promise<void>
  onClose: () => void
}

const TELEMETRY_SUBSCRIPTION_OPTIONS: ReadonlyArray<{
  value: TelemetryDomain
  label: string
  hint: string
}> = [
  {
    value: 'platform_engine',
    label: '平台与引擎 (platform_engine)',
    hint: '引擎适配异常、重试风暴、缓存零命中等平台级信号',
  },
  {
    value: 'infra_ops',
    label: '基础设施运维 (infra_ops)',
    hint: '节点异常重启、基础设施巡检超时与健康告警',
  },
  {
    value: 'project_domain',
    label: '业务项目域 (project_domain)',
    hint: '项目级高频纠偏、协作体验与业务流程异常',
  },
]

/**
 * Scenario Bot 创建 / 编辑浮层：
 * - 配置名称、图标、职责描述、运行设备（支持任意入域节点与宿主迁移）、遥测订阅、通知策略与专属指令。
 */
export function BotEditorModal(props: BotEditorModalProps): ReactNode {
  const { editing, devices, onClose } = props
  const defaultHostId =
    editing?.hostDeviceId ??
    devices.find(d => d.status === 'online')?.deviceId ??
    devices[0]?.deviceId ??
    ''

  const [name, setName] = useState(editing?.name ?? '')
  const [avatar, setAvatar] = useState(editing?.avatar ?? '🧭')
  const [description, setDescription] = useState(editing?.description ?? '')
  const [personaPrompt, setPersonaPrompt] = useState(editing?.personaPrompt ?? '')
  const [hostDeviceId, setHostDeviceId] = useState(defaultHostId)
  const [defaultEngine, setDefaultEngine] = useState<EngineName | ''>(
    editing?.defaultEngine ?? '',
  )
  const [eventAutonomy, setEventAutonomy] = useState<EventTurnAutonomyMode>(
    editing?.attentionPolicy.eventAutonomy ?? 'l0',
  )
  const [telemetrySubscriptions, setTelemetrySubscriptions] = useState<TelemetryDomain[]>(
    () => editing?.telemetrySubscriptions ?? [],
  )
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const isHostMigrating = editing !== undefined && hostDeviceId !== editing.hostDeviceId

  const toggleTelemetryDomain = (domain: TelemetryDomain): void => {
    setTelemetrySubscriptions(prev =>
      prev.includes(domain) ? prev.filter(d => d !== domain) : [...prev, domain],
    )
  }

  const handleSubmit = async (): Promise<void> => {
    const trimmedName = name.trim()
    if (!trimmedName) {
      setError('请填写 Scenario Bot 名称')
      return
    }
    if (!hostDeviceId) {
      setError('请选择宿主设备')
      return
    }
    setSaving(true)
    setError(null)
    try {
      await props.onSubmit({
        ...(editing !== undefined ? { id: editing.id } : {}),
        kind: 'scenario',
        name: trimmedName,
        ...(avatar.trim().length > 0 ? { avatar: avatar.trim() } : {}),
        description: description.trim(),
        personaPrompt: personaPrompt.trim(),
        hostDeviceId,
        ...(defaultEngine !== ''
          ? { defaultEngine }
          : editing !== undefined
            ? { defaultEngine: null }
            : {}),
        attentionPolicy: {
          ...(editing?.attentionPolicy ?? DEFAULT_BOT_ATTENTION_POLICY),
          eventAutonomy,
        },
        ...(editing !== undefined || telemetrySubscriptions.length > 0
          ? { telemetrySubscriptions }
          : {}),
      })
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const handleArchive = async (): Promise<void> => {
    if (editing === undefined || props.onArchive === undefined) return
    setSaving(true)
    setError(null)
    try {
      await props.onArchive(editing.id)
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      label={editing !== undefined ? `编辑 Scenario Bot · ${editing.name}` : '新建 Scenario Bot'}
      onClose={onClose}
    >
      <div
        style={{
          padding: '14px 18px 10px',
          borderBottom: '1px solid var(--line, rgba(127,127,127,0.18))',
          background: 'var(--card)',
        }}
      >
        <h3 style={{ margin: 0, fontSize: 15 }}>
          {editing !== undefined ? `编辑 Scenario Bot · ${editing.name}` : '新建 Scenario Bot'}
        </h3>
      </div>
      <div
        data-testid="bot-editor-modal"
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 12,
          maxHeight: '68vh',
          overflowY: 'auto',
          padding: '14px 18px',
          background: 'var(--card)',
        }}
      >
        {error !== null ? (
          <div style={{ color: 'var(--danger, #f87171)', fontSize: 12 }}>{error}</div>
        ) : null}

        <div style={{ display: 'flex', gap: 8 }}>
          <label style={{ width: 72, display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
            <span>图标</span>
            <input
              value={avatar}
              onChange={e => setAvatar(e.target.value)}
              maxLength={8}
              style={{ textAlign: 'center', padding: '6px 8px' }}
              data-testid="bot-editor-avatar"
            />
          </label>
          <label style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
            <span>名称 *</span>
            <input
              value={name}
              onChange={e => setName(e.target.value)}
              placeholder="例如：Proxy Ops / NAS 管家 / 研发总控"
              style={{ padding: '6px 8px' }}
              data-testid="bot-editor-name"
            />
          </label>
        </div>

        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
          <span>场景职责描述</span>
          <input
            value={description}
            onChange={e => setDescription(e.target.value)}
            placeholder="一句话描述该 Bot 负责的业务场景"
            style={{ padding: '6px 8px' }}
            data-testid="bot-editor-description"
          />
        </label>

        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
          <span>运行设备 *</span>
          <select
            value={hostDeviceId}
            onChange={e => setHostDeviceId(e.target.value)}
            style={{ padding: '6px 8px' }}
            data-testid="bot-editor-host-select"
          >
            {devices.map(dev => (
              <option key={dev.deviceId} value={dev.deviceId}>
                {dev.hostname} · {dev.status === 'online' ? '在线' : '离线'}
              </option>
            ))}
          </select>
        </label>

        {isHostMigrating ? (
          <div
            data-testid="bot-editor-migration-hint"
            style={{
              padding: '8px 10px',
              borderRadius: 6,
              background: 'rgba(59, 130, 246, 0.12)',
              fontSize: 12,
            }}
          >
            设备迁移提示：保存后该助手将切换至新设备运行，已同步的长期记忆将自动在新设备续接。
          </div>
        ) : null}

        <div
          style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12 }}
          data-testid="bot-editor-telemetry-subscriptions"
        >
          <span>遥测领域订阅（可选）</span>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {TELEMETRY_SUBSCRIPTION_OPTIONS.map(opt => (
              <label
                key={opt.value}
                style={{ display: 'flex', alignItems: 'flex-start', gap: 6, cursor: 'pointer' }}
              >
                <input
                  type="checkbox"
                  checked={telemetrySubscriptions.includes(opt.value)}
                  onChange={() => toggleTelemetryDomain(opt.value)}
                  data-testid={`bot-editor-telemetry-${opt.value}`}
                  style={{ marginTop: 2 }}
                />
                <span style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
                  <span>{opt.label}</span>
                  <small style={{ opacity: 0.7 }}>{opt.hint}</small>
                </span>
              </label>
            ))}
          </div>
        </div>

        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
          <span>默认执行引擎</span>
          <select
            value={defaultEngine}
            onChange={e => setDefaultEngine(e.target.value as EngineName | '')}
            style={{ padding: '6px 8px' }}
            data-testid="bot-editor-default-engine"
          >
            <option value="">
              跟随全局默认（{getWebAgentPlugin(DEFAULT_ENGINE).descriptor.label}）
            </option>
            {WEB_AGENT_PLUGINS.map(plugin => (
              <option key={plugin.descriptor.id} value={plugin.descriptor.id}>
                {plugin.descriptor.label}
              </option>
            ))}
          </select>
        </label>

        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
          <span>后台事件自动核查（L0 只读）</span>
          <select
            value={eventAutonomy}
            onChange={e => setEventAutonomy(e.target.value === 'off' ? 'off' : 'l0')}
            style={{ padding: '6px 8px' }}
            data-testid="bot-editor-event-autonomy"
          >
            <option value="l0">开启（仅 L0 只读核查与追问，默认）</option>
            <option value="off">关闭（全部事件降级为待拍板）</option>
          </select>
        </label>

        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
          <span>场景专属指令（可选）</span>
          <textarea
            value={personaPrompt}
            onChange={e => setPersonaPrompt(e.target.value)}
            rows={4}
            placeholder="例如：优先关注 TLS 证书有效期、容器内存占用与代理延迟异常…"
            style={{ padding: '6px 8px', resize: 'vertical' }}
            data-testid="bot-editor-persona"
          />
        </label>
      </div>
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          width: '100%',
          gap: 8,
          padding: '10px 18px 14px',
          borderTop: '1px solid var(--line, rgba(127,127,127,0.18))',
          background: 'var(--card)',
        }}
      >
        <div>
          {editing !== undefined && props.onArchive !== undefined ? (
            <Button
              disabled={saving}
              onClick={() => void handleArchive()}
              data-testid="bot-editor-archive-btn"
            >
              归档此 Bot
            </Button>
          ) : null}
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <Button disabled={saving} onClick={onClose}>
            取消
          </Button>
          <Button
            variant="primary"
            disabled={saving}
            onClick={() => void handleSubmit()}
            data-testid="bot-editor-submit-btn"
          >
            {saving ? '保存中…' : editing !== undefined ? '保存变更' : '创建 Bot'}
          </Button>
        </div>
      </div>
    </Modal>
  )
}

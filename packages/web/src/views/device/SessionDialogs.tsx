/**
 * Managed-session dialogs (WP13 split from DeviceRegion).
 *
 * @module @starhive/web/views/device/SessionDialogs
 */
import { useState } from 'react'
import type { AgentSessionView } from '../../api/types'
import { Modal } from './Modal'

export function CreateAgentDialog({
  onClose,
  onCreate,
}: {
  onClose: () => void
  onCreate: (kind: 'claude' | 'codex') => Promise<string | null>
}) {
  const [kind, setKind] = useState<'claude' | 'codex'>('claude')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  return (
    <Modal
      title="新建会话"
      onClose={onClose}
      testId="create"
      footer={
        <>
          <button type="button" className="sh-button" onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="sh-button sh-button-primary"
            data-device-create-submit
            disabled={busy}
            onClick={() => {
              setBusy(true)
              setError(null)
              void onCreate(kind).then((failure) => {
                setBusy(false)
                if (failure === null) onClose()
                else setError(failure)
              })
            }}
          >
            {busy ? '受理中…' : '创建'}
          </button>
        </>
      }
    >
      <fieldset className="sh-device-kind">
        <legend>模板（首版只有两种）</legend>
        {(['claude', 'codex'] as const).map((option) => (
          <label key={option}>
            <input
              type="radio"
              name="device-agent-kind"
              value={option}
              checked={kind === option}
              onChange={() => setKind(option)}
            />
            {option === 'claude' ? 'Claude Code' : 'Codex CLI'}
          </label>
        ))}
      </fieldset>
      <p className="sh-device-note">
        创建是 durable operation：受理或 ack 不等于成功；只有远端会话事实返回后才新增 tab。
        关闭本对话框不会取消操作。
      </p>
      {error !== null ? (
        <p className="sh-device-error" data-device-create-error>
          {error}
        </p>
      ) : null}
    </Modal>
  )
}

export function RenameDialog({
  agent,
  onClose,
  onRename,
}: {
  agent: AgentSessionView
  onClose: () => void
  onRename: (agent: AgentSessionView, displayName: string) => Promise<string | null>
}) {
  const [value, setValue] = useState(agent.displayName)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  return (
    <Modal
      title="重命名展示别名"
      onClose={onClose}
      testId="rename"
      footer={
        <>
          <button type="button" className="sh-button" onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="sh-button sh-button-primary"
            disabled={busy || value.trim().length === 0}
            onClick={() => {
              setBusy(true)
              void onRename(agent, value.trim()).then((failure) => {
                setBusy(false)
                if (failure === null) onClose()
                else setError(failure)
              })
            }}
          >
            保存别名
          </button>
        </>
      }
    >
      <label className="sh-field">
        <span>展示别名（只改 control 元数据，不是 tmux rename）</span>
        <input
          data-device-rename-input
          value={value}
          maxLength={128}
          onChange={(event) => setValue(event.target.value)}
        />
      </label>
      {error !== null ? <p className="sh-device-error">{error}</p> : null}
    </Modal>
  )
}

export function TerminateDialog({
  agent,
  onClose,
  onTerminate,
}: {
  agent: AgentSessionView
  onClose: () => void
  onTerminate: (agent: AgentSessionView) => Promise<string | null>
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  return (
    <Modal
      title="终止受管会话"
      onClose={onClose}
      testId="terminate"
      footer={
        <>
          <button type="button" className="sh-button" onClick={onClose}>
            取消（保持进程）
          </button>
          <button
            type="button"
            className="sh-button"
            data-device-terminate-confirm
            disabled={busy}
            onClick={() => {
              setBusy(true)
              setError(null)
              void onTerminate(agent).then((failure) => {
                setBusy(false)
                if (failure === null) onClose()
                else setError(failure)
              })
            }}
          >
            {busy ? '提交中…' : '确认终止进程'}
          </button>
        </>
      }
    >
      <p className="sh-device-note">
        会话 <strong>{agent.displayName}</strong>（{agent.agentKind} · generation {agent.generation}）
        将被终止，进程退出后不能恢复。关闭视图（×）只会 detach，不终止进程。
      </p>
      <p className="sh-device-mono">
        instanceId {agent.instanceId ?? '—'} · stream {agent.streamId}
      </p>
      <p className="sh-device-note">
        提交前会刷新会话列表；instanceId 未知时返回 AGENT_INSTANCE_UNKNOWN，不会盲发。
      </p>
      {error !== null ? (
        <p className="sh-device-error" data-device-terminate-error>
          {error}
        </p>
      ) : null}
    </Modal>
  )
}

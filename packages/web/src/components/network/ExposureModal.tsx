import type {
  TailnetExposure,
  TailnetNodeView,
  TailnetPolicyModel,
  TailnetProtocol,
} from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import { Icon } from '../../icons'
import { Modal } from '../Modal'
import { formatSourceLabel, isValidPortSpec } from './networkHelpers'

export interface ExposureModalProps {
  node: TailnetNodeView
  model: TailnetPolicyModel
  nodes: readonly TailnetNodeView[]
  initial: TailnetExposure | null
  onClose: () => void
  onSave: (exposure: TailnetExposure) => void
}

export function ExposureModal(props: ExposureModalProps): ReactNode {
  const { node, model, nodes, initial } = props
  const [name, setName] = useState(initial?.name ?? '')
  const [ports, setPorts] = useState(initial?.ports ?? '')
  const [proto, setProto] = useState<TailnetProtocol>(initial?.proto ?? 'tcp')
  const [note, setNote] = useState(initial?.note ?? '')
  const [sources, setSources] = useState<string[]>(() =>
    initial !== null
      ? [...initial.sources]
      : model.customTags[0] !== undefined
        ? [model.customTags[0].name]
        : ['tag:starhive-device'],
  )
  const [error, setError] = useState<string | null>(null)

  const candidates = [
    'tag:starhive-device',
    'tag:starhive-admin',
    ...model.customTags.map(t => t.name),
    ...nodes
      .filter(n => n.nodeId !== node.nodeId && (n.kind === 'device' || n.kind === 'hub'))
      .map(n => `node:${n.nodeId}`),
  ]

  const toggleSource = (token: string): void => {
    setSources(prev =>
      prev.includes(token) ? prev.filter(item => item !== token) : [...prev, token],
    )
  }

  const handleSubmit = (): void => {
    const trimmedName = name.trim()
    const trimmedPorts = ports.trim()
    if (trimmedName === '') {
      setError('请填写服务名称')
      return
    }
    if (!isValidPortSpec(trimmedPorts)) {
      setError('端口格式无效，支持单端口（8000）、端口段（3000-3010）或逗号列表（80,443）')
      return
    }
    if (sources.length === 0) {
      setError('请至少选择一个允许访问的域内来源')
      return
    }
    const id =
      initial?.id ?? `exp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
    props.onSave({
      id,
      name: trimmedName,
      ports: trimmedPorts,
      proto,
      sources,
      enabled: initial?.enabled ?? true,
      ...(note.trim() !== '' ? { note: note.trim() } : {}),
    })
  }

  return (
    <Modal
      label={initial !== null ? `编辑「${node.hostname}」暴露接口` : `为「${node.hostname}」新增域内暴露接口`}
      className="npv-expose-dlg"
      onClose={props.onClose}
    >
      <div className="dh">
        <h2>
          {initial !== null
            ? `编辑「${node.hostname}」接口`
            : `为「${node.hostname}」新增域内暴露接口`}
        </h2>
        <button type="button" className="ib" onClick={props.onClose} aria-label="关闭">
          <Icon name="x" />
        </button>
      </div>
      <div className="db">
        <div className="note info" style={{ marginBottom: 12 }}>
          <Icon name="info" />
          <div>
            仅允许已入域的 Tailnet 节点按下方策略直连此端口。服务本身需监听在{' '}
            <b className="mono">{node.primaryIp ?? '本机 Tailnet IP'}</b> 或{' '}
            <b className="mono">0.0.0.0</b>。
          </div>
        </div>
        {error !== null ? (
          <div className="note err" role="alert" style={{ marginBottom: 12 }}>
            <Icon name="warn" />
            <div>{error}</div>
          </div>
        ) : null}
        <div className="npv-form-grid">
          <div className="npv-field full">
            <label htmlFor="npv-exp-name">服务名称</label>
            <input
              id="npv-exp-name"
              type="text"
              value={name}
              placeholder="例如：vLLM 推理接口 / PostgreSQL / 开发预览"
              onChange={e => setName(e.target.value)}
            />
          </div>
          <div className="npv-field">
            <label htmlFor="npv-exp-ports">端口</label>
            <input
              id="npv-exp-ports"
              type="text"
              className="mono"
              value={ports}
              placeholder="8000 或 3000-3010"
              onChange={e => setPorts(e.target.value)}
            />
          </div>
          <div className="npv-field">
            <label htmlFor="npv-exp-proto">协议</label>
            <select
              id="npv-exp-proto"
              value={proto}
              onChange={e => setProto(e.target.value as TailnetProtocol)}
            >
              <option value="tcp">TCP（默认，推荐）</option>
              <option value="udp">UDP</option>
              <option value="any">TCP + UDP</option>
            </select>
          </div>
          <div className="npv-field full">
            <label>允许访问来源（仅限域内）</label>
            <div
              className="npv-chips"
              style={{
                padding: 8,
                border: '1px solid var(--line)',
                borderRadius: 7,
                background: 'var(--sub)',
              }}
            >
              {candidates.map(token => {
                const active = sources.includes(token)
                return (
                  <button
                    key={token}
                    type="button"
                    className={`npv-chip npv-chip-btn${active ? ' role' : ''}`}
                    onClick={() => toggleSource(token)}
                  >
                    {active ? '✓ ' : '+ '}
                    {formatSourceLabel(token, model, nodes)}
                  </button>
                )
              })}
            </div>
          </div>
          <div className="npv-field full">
            <label htmlFor="npv-exp-note">备注（可选）</label>
            <input
              id="npv-exp-note"
              type="text"
              value={note}
              placeholder="说明用途，方便日后审计"
              onChange={e => setNote(e.target.value)}
            />
          </div>
        </div>
      </div>
      <div className="df">
        <button type="button" className="btn" onClick={props.onClose}>
          取消
        </button>
        <button type="button" className="btn pri" onClick={handleSubmit}>
          加入草稿
        </button>
      </div>
    </Modal>
  )
}

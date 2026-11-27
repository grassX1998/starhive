import {
  TAILNET_SYSTEM_TAGS,
  TAILNET_TAG_REGEX,
  type TailnetBaselineRule,
  type TailnetGlobalRule,
  type TailnetNodeView,
  type TailnetPolicyModel,
  type TailnetProtocol,
} from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import {
  formatSourceLabel,
  getNodePolicy,
  isValidPortSpec,
} from './networkHelpers'

export function TagsPane(props: {
  model: TailnetPolicyModel
  nodes: readonly TailnetNodeView[]
  readOnly: boolean
  onChangeModel: (next: TailnetPolicyModel) => void
  onToast: (msg: string) => void
}): ReactNode {
  const { model, nodes, readOnly } = props
  const [slug, setSlug] = useState('')
  const [label, setLabel] = useState('')
  const [description, setDescription] = useState('')

  const handleAdd = (): void => {
    const cleanSlug = slug
      .trim()
      .toLowerCase()
      .replace(/^tag:/, '')
      .replace(/[^a-z0-9_-]/g, '-')
    const fullName = `tag:${cleanSlug}`
    if (!TAILNET_TAG_REGEX.test(fullName)) {
      props.onToast('标签标识需为小写字母开头的英文/数字/短横线（如 role-gpu）')
      return
    }
    if ((TAILNET_SYSTEM_TAGS as readonly string[]).includes(fullName)) {
      props.onToast('不能重定义系统保留标签')
      return
    }
    if (model.customTags.some(t => t.name === fullName)) {
      props.onToast(`标签 ${fullName} 已存在`)
      return
    }
    const cleanLabel = label.trim() || cleanSlug
    props.onChangeModel({
      ...model,
      customTags: [
        ...model.customTags,
        {
          name: fullName,
          label: cleanLabel,
          ...(description.trim() !== '' ? { description: description.trim() } : {}),
        },
      ],
    })
    setSlug('')
    setLabel('')
    setDescription('')
  }

  const handleDelete = (tagName: string): void => {
    const nextNodePolicies = { ...model.nodePolicies }
    for (const [nodeId, cfg] of Object.entries(nextNodePolicies)) {
      nextNodePolicies[nodeId] = {
        ...cfg,
        customTags: cfg.customTags.filter(t => t !== tagName),
      }
    }
    props.onChangeModel({
      ...model,
      customTags: model.customTags.filter(t => t.name !== tagName),
      nodePolicies: nextNodePolicies,
    })
  }

  const sysTagCounts = new Map<string, number>()
  for (const node of nodes) {
    for (const tag of node.sysTags) {
      sysTagCounts.set(tag, (sysTagCounts.get(tag) ?? 0) + 1)
    }
  }

  return (
    <div className="npv-scroll">
      <h2 style={{ margin: '0 0 4px', fontSize: 16 }}>角色标签</h2>
      <p className="small muted" style={{ margin: '0 0 14px' }}>
        用业务角色给入域设备分组，自动注册进 Headscale <code className="mono">tagOwners</code>
        ；系统身份标签只读锁定不可删除。
      </p>

      {!readOnly ? (
        <div className="npv-card">
          <div className="npv-card-h">
            <h3>新建业务角色标签</h3>
          </div>
          <div className="npv-card-b">
            <div
              className="npv-form-grid"
              style={{ gridTemplateColumns: '1fr 1fr 1.4fr auto', alignItems: 'end' }}
            >
              <div className="npv-field">
                <label htmlFor="npv-tag-slug">标签标识（不含 tag:）</label>
                <input
                  id="npv-tag-slug"
                  type="text"
                  className="mono"
                  value={slug}
                  placeholder="role-gpu"
                  onChange={e => setSlug(e.target.value)}
                />
              </div>
              <div className="npv-field">
                <label htmlFor="npv-tag-label">显示名称</label>
                <input
                  id="npv-tag-label"
                  type="text"
                  value={label}
                  placeholder="GPU 算力节点"
                  onChange={e => setLabel(e.target.value)}
                />
              </div>
              <div className="npv-field">
                <label htmlFor="npv-tag-desc">说明（可选）</label>
                <input
                  id="npv-tag-desc"
                  type="text"
                  value={description}
                  placeholder="用途备注"
                  onChange={e => setDescription(e.target.value)}
                />
              </div>
              <button type="button" className="btn pri" onClick={handleAdd}>
                添加
              </button>
            </div>
          </div>
        </div>
      ) : null}

      <div className="npv-card">
        <div className="npv-card-h">
          <h3>业务角色标签（可编辑）</h3>
        </div>
        {model.customTags.length === 0 ? (
          <div className="npv-card-b muted small">暂无自定义业务角色标签</div>
        ) : (
          <table className="npv-tbl">
            <thead>
              <tr>
                <th>名称 / Tag</th>
                <th>说明</th>
                <th>成员设备</th>
                <th style={{ textAlign: 'right' }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {model.customTags.map(tag => {
                const members = nodes.filter(n =>
                  getNodePolicy(model, n.nodeId).customTags.includes(tag.name),
                )
                return (
                  <tr key={tag.name}>
                    <td>
                      <b>{tag.label}</b>
                      <div className="mono small muted">{tag.name}</div>
                    </td>
                    <td className="muted">{tag.description ?? '—'}</td>
                    <td>
                      <div className="npv-chips">
                        {members.length === 0 ? (
                          <span className="small muted">暂无设备</span>
                        ) : (
                          members.map(m => (
                            <span key={m.nodeId} className="npv-chip">
                              {m.hostname}
                            </span>
                          ))
                        )}
                      </div>
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      <button
                        type="button"
                        className="btn danger sm"
                        disabled={readOnly}
                        onClick={() => handleDelete(tag.name)}
                      >
                        删除
                      </button>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
      </div>

      <div className="npv-card">
        <div className="npv-card-h">
          <h3>🔒 系统身份标签（只读锁定）</h3>
          <span className="npv-badge">防自锁基线</span>
        </div>
        <table className="npv-tbl">
          <thead>
            <tr>
              <th>Tag</th>
              <th>用途</th>
              <th>当前节点数</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td className="mono">tag:starhive-hub</td>
              <td className="muted">组网协调节点（兼容标签，与工作区设备对等）</td>
              <td>{sysTagCounts.get('tag:starhive-hub') ?? 0}</td>
            </tr>
            <tr>
              <td className="mono">tag:starhive-device</td>
              <td className="muted">已入域 Starhive Broker 设备</td>
              <td>{sysTagCounts.get('tag:starhive-device') ?? 0}</td>
            </tr>
            <tr>
              <td className="mono">tag:starhive-admin</td>
              <td className="muted">只入网管理员终端</td>
              <td>{sysTagCounts.get('tag:starhive-admin') ?? 0}</td>
            </tr>
            <tr>
              <td className="mono">tag:starhive-relay</td>
              <td className="muted">DERP 中继节点（已收敛最小权限）</td>
              <td>{sysTagCounts.get('tag:starhive-relay') ?? 0}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  )
}

export function RulesPane(props: {
  model: TailnetPolicyModel
  nodes: readonly TailnetNodeView[]
  baselineRules: readonly TailnetBaselineRule[]
  readOnly: boolean
  onChangeModel: (next: TailnetPolicyModel) => void
  onToast: (msg: string) => void
}): ReactNode {
  const { model, nodes, baselineRules, readOnly } = props
  const [name, setName] = useState('')
  const [src, setSrc] = useState(model.customTags[0]?.name ?? 'tag:starhive-device')
  const [dst, setDst] = useState(model.customTags[1]?.name ?? 'tag:starhive-device')
  const [ports, setPorts] = useState('22')
  const [proto, setProto] = useState<TailnetProtocol>('tcp')

  const targetChoices = [
    'tag:starhive-device',
    'tag:starhive-admin',
    'tag:starhive-hub',
    ...model.customTags.map(t => t.name),
    ...nodes.filter(n => n.kind !== 'relay').map(n => `node:${n.nodeId}`),
  ]

  const addRule = (): void => {
    const cleanName = name.trim()
    if (cleanName === '') {
      props.onToast('请填写规则名称')
      return
    }
    if (!isValidPortSpec(ports)) {
      props.onToast('端口格式非法（如 22 或 8000-8010）')
      return
    }
    const nextRule: TailnetGlobalRule = {
      id: `gr-${Date.now().toString(36)}`,
      name: cleanName,
      src: [src],
      dst: [dst],
      ports: ports.trim(),
      proto,
      enabled: true,
    }
    props.onChangeModel({ ...model, globalRules: [...model.globalRules, nextRule] })
    setName('')
  }

  return (
    <div className="npv-scroll">
      <h2 style={{ margin: '0 0 4px', fontSize: 16 }}>全局访问规则与系统基线</h2>
      <p className="small muted" style={{ margin: '0 0 14px' }}>
        维护跨角色组或设备间的统一放行规则；下方系统基线由策略编译器自动注入且受防自锁校验保护。
      </p>

      {!readOnly ? (
        <div className="npv-card">
          <div className="npv-card-h">
            <h3>新增角色 / 设备互访规则</h3>
          </div>
          <div className="npv-card-b">
            <div
              className="npv-form-grid"
              style={{ gridTemplateColumns: '1.3fr 1fr 1fr 100px 90px auto', alignItems: 'end' }}
            >
              <div className="npv-field">
                <label htmlFor="npv-gr-name">规则名称</label>
                <input
                  id="npv-gr-name"
                  type="text"
                  value={name}
                  placeholder="例如：个人终端 SSH 访问开发机"
                  onChange={e => setName(e.target.value)}
                />
              </div>
              <div className="npv-field">
                <label htmlFor="npv-gr-src">来源</label>
                <select id="npv-gr-src" value={src} onChange={e => setSrc(e.target.value)}>
                  {targetChoices.map(c => (
                    <option key={c} value={c}>
                      {formatSourceLabel(c, model, nodes)}
                    </option>
                  ))}
                </select>
              </div>
              <div className="npv-field">
                <label htmlFor="npv-gr-dst">目标</label>
                <select id="npv-gr-dst" value={dst} onChange={e => setDst(e.target.value)}>
                  {targetChoices.map(c => (
                    <option key={c} value={c}>
                      {formatSourceLabel(c, model, nodes)}
                    </option>
                  ))}
                </select>
              </div>
              <div className="npv-field">
                <label htmlFor="npv-gr-ports">端口</label>
                <input
                  id="npv-gr-ports"
                  type="text"
                  className="mono"
                  value={ports}
                  onChange={e => setPorts(e.target.value)}
                />
              </div>
              <div className="npv-field">
                <label htmlFor="npv-gr-proto">协议</label>
                <select
                  id="npv-gr-proto"
                  value={proto}
                  onChange={e => setProto(e.target.value as TailnetProtocol)}
                >
                  <option value="tcp">TCP</option>
                  <option value="udp">UDP</option>
                  <option value="any">ALL</option>
                </select>
              </div>
              <button type="button" className="btn pri" onClick={addRule}>
                添加
              </button>
            </div>
          </div>
        </div>
      ) : null}

      <div className="npv-card">
        <div className="npv-card-h">
          <h3>自定义角色互访规则</h3>
        </div>
        {model.globalRules.length === 0 ? (
          <div className="npv-card-b muted small">暂无自定义全局互访规则</div>
        ) : (
          <table className="npv-tbl">
            <thead>
              <tr>
                <th>规则名称</th>
                <th>来源</th>
                <th>目标与端口</th>
                <th>状态</th>
                <th style={{ textAlign: 'right' }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {model.globalRules.map(rule => (
                <tr key={rule.id} className={rule.enabled ? '' : 'disabled-row'}>
                  <td>
                    <b>{rule.name}</b>
                  </td>
                  <td>
                    <div className="npv-chips">
                      {rule.src.map(s => (
                        <span key={s} className="npv-chip role">
                          {formatSourceLabel(s, model, nodes)}
                        </span>
                      ))}
                    </div>
                  </td>
                  <td>
                    <div className="npv-chips">
                      {rule.dst.map(d => (
                        <span key={d} className="npv-chip">
                          {formatSourceLabel(d, model, nodes)}
                        </span>
                      ))}
                      <span className="mono" style={{ fontWeight: 600 }}>
                        :{rule.ports}/{rule.proto.toUpperCase()}
                      </span>
                    </div>
                  </td>
                  <td>
                    <label className="npv-switch">
                      <input
                        type="checkbox"
                        checked={rule.enabled}
                        disabled={readOnly}
                        onChange={e =>
                          props.onChangeModel({
                            ...model,
                            globalRules: model.globalRules.map(item =>
                              item.id === rule.id ? { ...item, enabled: e.target.checked } : item,
                            ),
                          })
                        }
                      />
                      <span>{rule.enabled ? '启用' : '停用'}</span>
                    </label>
                  </td>
                  <td style={{ textAlign: 'right' }}>
                    <button
                      type="button"
                      className="btn danger sm"
                      disabled={readOnly}
                      onClick={() =>
                        props.onChangeModel({
                          ...model,
                          globalRules: model.globalRules.filter(item => item.id !== rule.id),
                        })
                      }
                    >
                      删除
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="npv-card">
        <div className="npv-card-h">
          <h3>🔒 系统保护基线（自动注入 · 不可删除）</h3>
          <span className="spacer" />
          <span className="npv-badge ok">中继权限收敛</span>
        </div>
        <table className="npv-tbl">
          <thead>
            <tr>
              <th>保护项</th>
              <th>源</th>
              <th>目标与端口</th>
              <th>原因</th>
            </tr>
          </thead>
          <tbody>
            {baselineRules.map(rule => (
              <tr key={rule.id}>
                <td>{rule.title}</td>
                <td className="mono">{rule.src}</td>
                <td className="mono">{rule.dst}</td>
                <td className="muted">{rule.reason}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

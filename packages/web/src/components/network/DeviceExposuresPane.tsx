import type {
  TailnetExposure,
  TailnetNodeView,
  TailnetPolicyModel,
} from '@starhive/protocol'
import { useMemo, useState, type ReactNode } from 'react'

import { Icon } from '../../icons'
import { ExposureModal } from './ExposureModal'
import {
  formatSourceLabel,
  getNodePolicy,
  updateNodePolicy,
} from './networkHelpers'

export interface DeviceExposuresPaneProps {
  nodes: readonly TailnetNodeView[]
  model: TailnetPolicyModel
  selectedNodeId: string | null
  readOnly: boolean
  onSelectNode: (nodeId: string) => void
  onChangeModel: (next: TailnetPolicyModel) => void
  onOpenSimulator: (targetNodeId: string) => void
  onOpenRoutes: () => void
}

export function DeviceExposuresPane(props: DeviceExposuresPaneProps): ReactNode {
  const { nodes, model, selectedNodeId, readOnly } = props
  const [search, setSearch] = useState('')
  const [modalExposure, setModalExposure] = useState<{ open: boolean; item: TailnetExposure | null }>({
    open: false,
    item: null,
  })

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (q === '') return nodes
    return nodes.filter(
      n =>
        n.hostname.toLowerCase().includes(q) ||
        n.givenName.toLowerCase().includes(q) ||
        (n.primaryIp ?? '').includes(q),
    )
  }, [nodes, search])

  const groups = useMemo(
    () =>
      [
        {
          title: '工作区设备',
          items: filtered.filter(n => n.kind === 'device' || n.kind === 'hub'),
        },
        { title: '只入网管理终端', items: filtered.filter(n => n.kind === 'admin') },
        { title: '网络基础设施（DERP 中继）', items: filtered.filter(n => n.kind === 'relay') },
        { title: '其他入域节点', items: filtered.filter(n => n.kind === 'other') },
      ].filter(g => g.items.length > 0),
    [filtered],
  )

  const current = nodes.find(n => n.nodeId === selectedNodeId) ?? nodes[0]
  if (current === undefined) {
    return (
      <div className="npv-scroll">
        <div className="note info">
          <Icon name="info" />
          <div>当前 Tailnet 中暂无已注册节点，请先通过「添加设备」接入设备。</div>
        </div>
      </div>
    )
  }

  const nodePolicy = getNodePolicy(model, current.nodeId)

  const toggleNodeTag = (tagName: string): void => {
    props.onChangeModel(
      updateNodePolicy(model, current.nodeId, cur => ({
        ...cur,
        customTags: cur.customTags.includes(tagName)
          ? cur.customTags.filter(t => t !== tagName)
          : [...cur.customTags, tagName],
      })),
    )
  }

  const saveExposure = (exp: TailnetExposure): void => {
    props.onChangeModel(
      updateNodePolicy(model, current.nodeId, cur => {
        const exists = cur.exposures.some(item => item.id === exp.id)
        return {
          ...cur,
          exposures: exists
            ? cur.exposures.map(item => (item.id === exp.id ? exp : item))
            : [...cur.exposures, exp],
        }
      }),
    )
    setModalExposure({ open: false, item: null })
  }

  const toggleExposure = (expId: string, enabled: boolean): void => {
    props.onChangeModel(
      updateNodePolicy(model, current.nodeId, cur => ({
        ...cur,
        exposures: cur.exposures.map(item => (item.id === expId ? { ...item, enabled } : item)),
      })),
    )
  }

  const deleteExposure = (expId: string): void => {
    props.onChangeModel(
      updateNodePolicy(model, current.nodeId, cur => ({
        ...cur,
        exposures: cur.exposures.filter(item => item.id !== expId),
      })),
    )
  }

  const toggleRoute = (cidr: string, approved: boolean): void => {
    props.onChangeModel(
      updateNodePolicy(model, current.nodeId, cur => {
        const existing = cur.routes[cidr] ?? {
          approved: false,
          allowedSources: ['tag:starhive-admin'],
        }
        return {
          ...cur,
          routes: {
            ...cur.routes,
            [cidr]: {
              ...existing,
              approved,
              allowedSources:
                existing.allowedSources.length > 0
                  ? existing.allowedSources
                  : ['tag:starhive-admin'],
            },
          },
        }
      }),
    )
  }

  const toggleExitNode = (approved: boolean): void => {
    props.onChangeModel(
      updateNodePolicy(model, current.nodeId, cur => ({
        ...cur,
        exitNodeApproved: approved,
        exitNodeSources:
          approved && cur.exitNodeSources.length === 0
            ? ['tag:starhive-admin']
            : cur.exitNodeSources,
      })),
    )
  }

  return (
    <>
      <div className="npv-ilist">
        <div className="lh">
          <input
            type="text"
            aria-label="筛选入域设备"
            placeholder="筛选设备名或 Tailnet IP…"
            value={search}
            onChange={e => setSearch(e.target.value)}
          />
        </div>
        <div className="lb">
          {groups.map(group => (
            <div key={group.title}>
              <div className="gl">{group.title}</div>
              {group.items.map(node => {
                const activeExposures = getNodePolicy(model, node.nodeId).exposures.filter(
                  e => e.enabled,
                ).length
                const nodeTags = getNodePolicy(model, node.nodeId).customTags
                return (
                  <button
                    key={node.nodeId}
                    type="button"
                    className={`npv-it${node.nodeId === current.nodeId ? ' cur' : ''}`}
                    onClick={() => props.onSelectNode(node.nodeId)}
                  >
                    <div className="t">
                      <span className={`npv-sdot ${node.online ? 'on' : 'off'}`} />
                      <span className="n">{node.hostname}</span>
                      {activeExposures > 0 ? (
                        <span className="npv-badge info">{activeExposures} 接口</span>
                      ) : null}
                    </div>
                    <div className="d">
                      <span className="mono">{node.primaryIp ?? '未分配 IP'}</span>
                      <span>·</span>
                      <span>
                        {nodeTags.length > 0
                          ? nodeTags.map(t => t.replace(/^tag:(role-)?/, '')).join(', ')
                          : node.kind === 'hub'
                            ? '对等设备 · 组网协调'
                            : (node.sysTags[0] ?? '未标记').replace(/^tag:starhive-/, '')}
                      </span>
                    </div>
                  </button>
                )
              })}
            </div>
          ))}
        </div>
      </div>

      <div className="npv-scroll">
        <div className="npv-detail-head">
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <h2>{current.hostname}</h2>
              <span className={`npv-badge ${current.online ? 'ok' : ''}`}>
                {current.online ? '在线' : '离线'}
              </span>
              {current.sysTags.map(tag => (
                <span key={tag} className="npv-chip sys" title="系统基础身份标签，受基线锁定不可移除">
                  🔒 {tag}
                </span>
              ))}
            </div>
            <div className="npv-meta-line">
              <span className="mono">{current.primaryIp ?? '无 IP'}</span>
              <span>·</span>
              <span className="mono">{current.dnsName}</span>
              {current.os !== undefined ? (
                <>
                  <span>·</span>
                  <span>
                    {current.os}
                    {current.arch !== undefined ? ` · ${current.arch}` : ''}
                  </span>
                </>
              ) : null}
            </div>
          </div>
          <button
            type="button"
            className="btn sm"
            onClick={() => props.onOpenSimulator(current.nodeId)}
          >
            测试谁能连此设备
          </button>
        </div>

        {current.kind === 'relay' ? (
          <div className="note info" style={{ marginBottom: 14 }}>
            <Icon name="shield" />
            <div>
              <b>中继节点最小权限隔离</b>：发布后将自动以 <code className="mono">proto: icmp</code>{' '}
              替代宽泛的 <code className="mono">relay → *:*</code>，在满足{' '}
              <code className="mono">derper --verify-clients</code> 节点可见性的同时阻止中继横向访问业务端口。
            </div>
          </div>
        ) : null}

        {current.kind === 'admin' ? (
          <div className="note info" style={{ marginBottom: 14 }}>
            <Icon name="key" />
            <div>
              此节点为只入网管理终端（<code className="mono">tag:starhive-admin</code>
              ），系统保护基线默认保留管理通道以防止策略误配置导致自锁。
            </div>
          </div>
        ) : null}

        {current.kind !== 'relay' ? (
          <div className="npv-card">
            <div className="npv-card-h">
              <h3>业务角色标签</h3>
              <span className="small muted">用于按角色组批量授权，新设备打上标签自动继承策略</span>
            </div>
            <div className="npv-card-b">
              <div className="npv-chips">
                {nodePolicy.customTags.length === 0 ? (
                  <span className="small muted">暂未分配自定义角色标签</span>
                ) : (
                  nodePolicy.customTags.map(tagName => {
                    const meta = model.customTags.find(t => t.name === tagName)
                    return (
                      <span key={tagName} className="npv-chip role">
                        {meta?.label ?? tagName}
                        <span className="mono" style={{ opacity: 0.7 }}>
                          ({tagName})
                        </span>
                        {!readOnly ? (
                          <button
                            type="button"
                            aria-label={`移除标签 ${tagName}`}
                            onClick={() => toggleNodeTag(tagName)}
                          >
                            ×
                          </button>
                        ) : null}
                      </span>
                    )
                  })
                )}
                {!readOnly
                  ? model.customTags
                      .filter(t => !nodePolicy.customTags.includes(t.name))
                      .map(t => (
                        <button
                          key={t.name}
                          type="button"
                          className="btn sm"
                          style={{ height: 24, padding: '0 8px', fontSize: 11.5 }}
                          onClick={() => toggleNodeTag(t.name)}
                        >
                          + {t.label}
                        </button>
                      ))
                  : null}
              </div>
            </div>
          </div>
        ) : null}

        <div className="npv-card">
          <div className="npv-card-h">
            <h3>域内暴露接口</h3>
            <span className="small muted">默认最小权限拒绝互访，仅放行下方显式声明的接口</span>
            <span className="spacer" />
            <button
              type="button"
              className="btn pri sm"
              disabled={readOnly}
              onClick={() => setModalExposure({ open: true, item: null })}
            >
              + 暴露新接口
            </button>
          </div>
          {nodePolicy.exposures.length === 0 ? (
            <div className="npv-card-b" style={{ padding: '20px 14px', textAlign: 'center' }}>
              <div className="muted">此设备尚未向域内暴露自定义业务接口</div>
              <div className="small muted" style={{ marginTop: 4, opacity: 0.8 }}>
                目前仅按系统基线放行{' '}
                {current.kind === 'hub' || current.kind === 'device'
                  ? '8445 (Mesh mTLS 对等直连)'
                  : current.kind === 'relay'
                    ? '中继最小 ICMP 可见性与出口代理'
                    : '基础管理基线通道'}
              </div>
            </div>
          ) : (
            <table className="npv-tbl">
              <thead>
                <tr>
                  <th>服务</th>
                  <th>端口 / 协议</th>
                  <th>允许访问来源（仅限域内）</th>
                  <th>状态</th>
                  <th style={{ textAlign: 'right' }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {nodePolicy.exposures.map(exp => (
                  <tr key={exp.id} className={exp.enabled ? '' : 'disabled-row'}>
                    <td>
                      <div style={{ fontWeight: 600 }}>{exp.name}</div>
                      {exp.note !== undefined ? (
                        <div className="small muted">{exp.note}</div>
                      ) : null}
                    </td>
                    <td>
                      <span className="mono" style={{ fontWeight: 600 }}>
                        :{exp.ports}
                      </span>{' '}
                      <span className="npv-badge">{exp.proto.toUpperCase()}</span>
                    </td>
                    <td>
                      <div className="npv-chips">
                        {exp.sources.map(src => (
                          <span key={src} className="npv-chip">
                            {formatSourceLabel(src, model, nodes)}
                          </span>
                        ))}
                      </div>
                    </td>
                    <td>
                      <label className="npv-switch">
                        <input
                          type="checkbox"
                          checked={exp.enabled}
                          disabled={readOnly}
                          aria-label={`${exp.name} 放行开关`}
                          onChange={e => toggleExposure(exp.id, e.target.checked)}
                        />
                        <span>{exp.enabled ? '已放行' : '已停用'}</span>
                      </label>
                    </td>
                    <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                      <button
                        type="button"
                        className="btn sm"
                        style={{ marginRight: 6 }}
                        disabled={readOnly}
                        onClick={() => setModalExposure({ open: true, item: exp })}
                      >
                        编辑
                      </button>
                      <button
                        type="button"
                        className="btn danger sm"
                        disabled={readOnly}
                        onClick={() => deleteExposure(exp.id)}
                      >
                        删除
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <div
            className="npv-card-b small muted"
            style={{ background: 'var(--sub)', borderTop: '1px solid var(--line)' }}
          >
            提示：未入域设备无法访问任何接口。域内访问请确认目标服务已监听在{' '}
            <code className="mono">{current.primaryIp ?? '本机 Tailnet IP'}</code> 或{' '}
            <code className="mono">0.0.0.0</code>（仅监听 <code className="mono">127.0.0.1</code>{' '}
            时无法跨机直连）。
          </div>
        </div>

        {current.availableRoutes.length > 0 || current.exitNodeAdvertised ? (
          <div className="npv-card">
            <div className="npv-card-h">
              <h3>子网路由与出口节点</h3>
              <span className="spacer" />
              <button type="button" className="btn sm" onClick={props.onOpenRoutes}>
                管理全部路由
              </button>
            </div>
            <div className="npv-card-b" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {current.availableRoutes.map(route => {
                const approved = nodePolicy.routes[route.cidr]?.approved ?? route.approved
                return (
                  <div
                    key={route.cidr}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 10,
                      padding: '8px 10px',
                      border: `1px solid ${route.danger ? 'var(--errbd)' : 'var(--line)'}`,
                      borderRadius: 7,
                      background: route.danger ? 'var(--errbg)' : 'var(--sub)',
                    }}
                  >
                    <div style={{ flex: 1 }}>
                      <div className="mono" style={{ fontWeight: 600 }}>
                        {route.cidr}
                      </div>
                      {route.danger ? (
                        <div className="small" style={{ color: 'var(--err)' }}>
                          ⛔ {route.dangerReason ?? '危险冲突网段'}
                        </div>
                      ) : null}
                    </div>
                    {route.danger ? (
                      <span className="npv-badge err">硬拦截</span>
                    ) : (
                      <label className="npv-switch">
                        <input
                          type="checkbox"
                          checked={approved}
                          disabled={readOnly}
                          onChange={e => toggleRoute(route.cidr, e.target.checked)}
                        />
                        <span>{approved ? '已批准' : '待审批'}</span>
                      </label>
                    )}
                  </div>
                )
              })}
              {current.exitNodeAdvertised ? (
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 10,
                    padding: '8px 10px',
                    border: '1px solid var(--line)',
                    borderRadius: 7,
                    background: 'var(--sub)',
                  }}
                >
                  <div style={{ flex: 1 }}>
                    <b>出口节点（Exit Node · 0.0.0.0/0, ::/0）</b>
                    <div className="small muted">
                      允许来源：
                      {nodePolicy.exitNodeSources.length > 0
                        ? nodePolicy.exitNodeSources
                            .map(s => formatSourceLabel(s, model, nodes))
                            .join('、')
                        : '未指定（启用时默认仅管理员）'}
                    </div>
                  </div>
                  <label className="npv-switch">
                    <input
                      type="checkbox"
                      checked={nodePolicy.exitNodeApproved}
                      disabled={readOnly}
                      onChange={e => toggleExitNode(e.target.checked)}
                    />
                    <span>{nodePolicy.exitNodeApproved ? '已启用' : '未启用'}</span>
                  </label>
                </div>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>

      {modalExposure.open ? (
        <ExposureModal
          node={current}
          model={model}
          nodes={nodes}
          initial={modalExposure.item}
          onClose={() => setModalExposure({ open: false, item: null })}
          onSave={saveExposure}
        />
      ) : null}
    </>
  )
}

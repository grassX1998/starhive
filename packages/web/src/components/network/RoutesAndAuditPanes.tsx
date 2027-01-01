import {
  tailnetRawAclRuleSchema,
  type TailnetNodeView,
  type TailnetPolicyModel,
  type TailnetPolicyRevisionSummary,
  type TailnetPolicySimulateResponse,
} from '@starhive/protocol'
import { useEffect, useState, type ReactNode } from 'react'

import { formatDateTime } from '../../copy'
import { copyTextToClipboard } from '../../lib/clipboard'
import {
  formatSourceLabel,
  getNodePolicy,
  updateNodePolicy,
} from './networkHelpers'

export function RoutesPane(props: {
  model: TailnetPolicyModel
  nodes: readonly TailnetNodeView[]
  readOnly: boolean
  onChangeModel: (next: TailnetPolicyModel) => void
}): ReactNode {
  const { model, nodes, readOnly } = props
  const routeRows = nodes.flatMap(node =>
    node.availableRoutes.map(route => ({ node, route })),
  )
  const exitNodes = nodes.filter(n => n.exitNodeAdvertised)
  const sourceOptions = [
    'tag:starhive-admin',
    'tag:starhive-device',
    ...model.customTags.map(t => t.name),
  ]

  return (
    <div className="npv-scroll">
      <h2 style={{ margin: '0 0 4px', fontSize: 16 }}>子网路由与出口节点</h2>
      <p className="small muted" style={{ margin: '0 0 14px' }}>
        设备宣告的网段默认拒绝，需管理员手工逐条审批；系统自动硬拦截与 Tailnet 或管理网段冲突的危险路由。
      </p>

      <div className="npv-card">
        <div className="npv-card-h">
          <h3>Subnet Router（子网路由审批）</h3>
        </div>
        {routeRows.length === 0 ? (
          <div className="npv-card-b muted small">当前没有设备宣告子网路由</div>
        ) : (
          <table className="npv-tbl">
            <thead>
              <tr>
                <th>宣告设备</th>
                <th>目标网段 (CIDR)</th>
                <th>允许访问来源</th>
                <th>安全校验</th>
                <th style={{ textAlign: 'right' }}>审批状态</th>
              </tr>
            </thead>
            <tbody>
              {routeRows.map(({ node, route }) => {
                const cfg = getNodePolicy(model, node.nodeId).routes[route.cidr]
                const approved = cfg?.approved ?? route.approved
                const allowed = cfg?.allowedSources ?? ['tag:starhive-admin']
                return (
                  <tr key={`${node.nodeId}:${route.cidr}`}>
                    <td>
                      <b>{node.hostname}</b>
                      <div className="mono small muted">{node.primaryIp ?? '—'}</div>
                    </td>
                    <td className="mono" style={{ fontWeight: 600 }}>
                      {route.cidr}
                    </td>
                    <td>
                      {route.danger ? (
                        <span className="small muted">—</span>
                      ) : (
                        <div className="npv-chips">
                          {sourceOptions.map(opt => {
                            const active = allowed.includes(opt)
                            return (
                              <button
                                key={opt}
                                type="button"
                                disabled={readOnly}
                                className={`npv-chip npv-chip-btn${active ? ' role' : ''}`}
                                onClick={() => {
                                  const nextSources = active
                                    ? allowed.filter(s => s !== opt)
                                    : [...allowed, opt]
                                  props.onChangeModel(
                                    updateNodePolicy(model, node.nodeId, cur => ({
                                      ...cur,
                                      routes: {
                                        ...cur.routes,
                                        [route.cidr]: {
                                          approved,
                                          allowedSources: nextSources,
                                        },
                                      },
                                    })),
                                  )
                                }}
                              >
                                {active ? '✓ ' : '+ '}
                                {formatSourceLabel(opt, model, nodes)}
                              </button>
                            )
                          })}
                        </div>
                      )}
                    </td>
                    <td>
                      {route.danger ? (
                        <span className="npv-badge err" title={route.dangerReason}>
                          ⛔ {route.dangerReason ?? '网段冲突'}
                        </span>
                      ) : (
                        <span className="npv-badge ok">安全</span>
                      )}
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      {route.danger ? (
                        <span className="small" style={{ color: 'var(--err)' }}>
                          硬拦截禁止批准
                        </span>
                      ) : (
                        <label className="npv-switch">
                          <input
                            type="checkbox"
                            checked={approved}
                            disabled={readOnly}
                            onChange={e =>
                              props.onChangeModel(
                                updateNodePolicy(model, node.nodeId, cur => ({
                                  ...cur,
                                  routes: {
                                    ...cur.routes,
                                    [route.cidr]: {
                                      approved: e.target.checked,
                                      allowedSources: allowed,
                                    },
                                  },
                                })),
                              )
                            }
                          />
                          <span>{approved ? '已批准' : '待审批'}</span>
                        </label>
                      )}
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
          <h3>Exit Node（出口节点审批）</h3>
        </div>
        {exitNodes.length === 0 ? (
          <div className="npv-card-b muted small">当前没有节点宣告 Exit Node（0.0.0.0/0）</div>
        ) : (
          <table className="npv-tbl">
            <thead>
              <tr>
                <th>节点</th>
                <th>宣告路由</th>
                <th>允许使用此出口的来源</th>
                <th style={{ textAlign: 'right' }}>状态</th>
              </tr>
            </thead>
            <tbody>
              {exitNodes.map(node => {
                const cfg = getNodePolicy(model, node.nodeId)
                return (
                  <tr key={node.nodeId}>
                    <td>
                      <b>{node.hostname}</b>
                      <div className="mono small muted">{node.primaryIp ?? '—'}</div>
                    </td>
                    <td className="mono small">0.0.0.0/0, ::/0</td>
                    <td>
                      <div className="npv-chips">
                        {sourceOptions.map(opt => {
                          const active = cfg.exitNodeSources.includes(opt)
                          return (
                            <button
                              key={opt}
                              type="button"
                              disabled={readOnly}
                              className={`npv-chip npv-chip-btn${active ? ' role' : ''}`}
                              onClick={() => {
                                const nextSources = active
                                  ? cfg.exitNodeSources.filter(s => s !== opt)
                                  : [...cfg.exitNodeSources, opt]
                                props.onChangeModel(
                                  updateNodePolicy(model, node.nodeId, cur => ({
                                    ...cur,
                                    exitNodeSources: nextSources,
                                  })),
                                )
                              }}
                            >
                              {active ? '✓ ' : '+ '}
                              {formatSourceLabel(opt, model, nodes)}
                            </button>
                          )
                        })}
                      </div>
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      <label className="npv-switch">
                        <input
                          type="checkbox"
                          checked={cfg.exitNodeApproved}
                          disabled={readOnly}
                          onChange={e =>
                            props.onChangeModel(
                              updateNodePolicy(model, node.nodeId, cur => ({
                                ...cur,
                                exitNodeApproved: e.target.checked,
                                exitNodeSources:
                                  e.target.checked && cur.exitNodeSources.length === 0
                                    ? ['tag:starhive-admin']
                                    : cur.exitNodeSources,
                              })),
                            )
                          }
                        />
                        <span>{cfg.exitNodeApproved ? '已启用' : '未启用'}</span>
                      </label>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  )
}

export function SimulatorPane(props: {
  nodes: readonly TailnetNodeView[]
  initialDstNodeId?: string
  onSimulate: (input: {
    srcNodeId: string
    dstNodeId: string
    port: number
    proto: 'tcp' | 'udp'
  }) => Promise<TailnetPolicySimulateResponse>
}): ReactNode {
  const { nodes } = props
  const [srcNodeId, setSrcNodeId] = useState(
    () => nodes.find(n => n.kind === 'device')?.nodeId ?? nodes[0]?.nodeId ?? '',
  )
  const [dstNodeId, setDstNodeId] = useState(
    () => props.initialDstNodeId ?? nodes[1]?.nodeId ?? nodes[0]?.nodeId ?? '',
  )
  const [portText, setPortText] = useState('8445')
  const [proto, setProto] = useState<'tcp' | 'udp'>('tcp')
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<TailnetPolicySimulateResponse | null>(null)
  const [error, setError] = useState<string | null>(null)

  const runSim = (): void => {
    const port = Number(portText)
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      setError('请输入合法端口（1–65535）')
      return
    }
    if (srcNodeId === '' || dstNodeId === '') return
    setError(null)
    setBusy(true)
    void props
      .onSimulate({ srcNodeId, dstNodeId, port, proto })
      .then(res => setResult(res))
      .catch((err: unknown) => setError(err instanceof Error ? err.message : '仿真请求失败'))
      .finally(() => setBusy(false))
  }

  return (
    <div className="npv-scroll">
      <h2 style={{ margin: '0 0 4px', fontSize: 16 }}>连通性仿真测试</h2>
      <p className="small muted" style={{ margin: '0 0 14px' }}>
        基于当前草稿策略实时计算任意两台入域设备间的端口可达性，并标出命中的具体规则。
      </p>

      <div className="npv-card">
        <div className="npv-card-b">
          <div
            className="npv-form-grid"
            style={{ gridTemplateColumns: '1fr 1fr 110px 96px auto', alignItems: 'end' }}
          >
            <div className="npv-field">
              <label htmlFor="npv-sim-src">源设备（发起访问）</label>
              <select
                id="npv-sim-src"
                value={srcNodeId}
                onChange={e => setSrcNodeId(e.target.value)}
              >
                {nodes.map(n => (
                  <option key={n.nodeId} value={n.nodeId}>
                    {n.hostname} ({n.primaryIp ?? '—'})
                  </option>
                ))}
              </select>
            </div>
            <div className="npv-field">
              <label htmlFor="npv-sim-dst">目标设备（提供服务）</label>
              <select
                id="npv-sim-dst"
                value={dstNodeId}
                onChange={e => setDstNodeId(e.target.value)}
              >
                {nodes.map(n => (
                  <option key={n.nodeId} value={n.nodeId}>
                    {n.hostname} ({n.primaryIp ?? '—'})
                  </option>
                ))}
              </select>
            </div>
            <div className="npv-field">
              <label htmlFor="npv-sim-port">目标端口</label>
              <input
                id="npv-sim-port"
                type="text"
                className="mono"
                value={portText}
                onChange={e => setPortText(e.target.value)}
              />
            </div>
            <div className="npv-field">
              <label htmlFor="npv-sim-proto">协议</label>
              <select
                id="npv-sim-proto"
                value={proto}
                onChange={e => setProto(e.target.value as 'tcp' | 'udp')}
              >
                <option value="tcp">TCP</option>
                <option value="udp">UDP</option>
              </select>
            </div>
            <button type="button" className="btn pri" disabled={busy || nodes.length === 0} onClick={runSim}>
              {busy ? '测试中…' : '执行测试'}
            </button>
          </div>

          {error !== null ? (
            <div className="note err" style={{ marginTop: 12 }}>
              {error}
            </div>
          ) : null}

          {result !== null ? (
            <div className={`npv-sim-result ${result.allowed ? 'allow' : 'deny'}`}>
              <div className="verdict">
                {result.allowed ? '✓ 允许访问 (ACCEPT)' : '✕ 拒绝访问 (DENY)'}
              </div>
              <div style={{ fontSize: 12.5 }}>{result.reason}</div>
              <div className="small muted" style={{ marginTop: 6 }}>
                判定来源：<b>{result.matchedRule}</b>
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  )
}

export function PreviewPane(props: {
  compiledPolicy: string
  livePolicyRaw?: string
  driftDetected: boolean
  model: TailnetPolicyModel
  readOnly: boolean
  onChangeModel: (next: TailnetPolicyModel) => void
  onToast: (msg: string) => void
}): ReactNode {
  const { compiledPolicy, livePolicyRaw, driftDetected, model, readOnly } = props
  const serializedRawAcls = JSON.stringify(model.rawAppendAcls, null, 2)
  const [rawText, setRawText] = useState(serializedRawAcls)
  const [rawError, setRawError] = useState<string | null>(null)

  useEffect(() => {
    setRawText(serializedRawAcls)
    setRawError(null)
  }, [serializedRawAcls])

  const applyRaw = (): void => {
    try {
      const parsed: unknown = JSON.parse(rawText)
      if (!Array.isArray(parsed)) {
        setRawError('必须为 JSON 数组（例如 []）')
        return
      }
      const validated = parsed.map(item => tailnetRawAclRuleSchema.parse(item))
      setRawError(null)
      props.onChangeModel({ ...model, rawAppendAcls: validated })
      props.onToast('已更新高级附加规则至草稿')
    } catch (err) {
      setRawError(err instanceof Error ? err.message : 'JSON 或规则格式错误')
    }
  }

  return (
    <div className="npv-scroll">
      <div style={{ display: 'flex', alignItems: 'center', marginBottom: 14 }}>
        <div>
          <h2 style={{ margin: '0 0 4px', fontSize: 16 }}>编译预览与高级附加</h2>
          <div className="small muted">
            完整策略由结构化模型编译生成（只读），避免直接手改整份文件导致双向同步错乱或误删防自锁基线。
          </div>
        </div>
        <span className="spacer" />
        <button
          type="button"
          className="btn sm"
          onClick={() => {
            void copyTextToClipboard(compiledPolicy).then(ok => {
              props.onToast(ok ? '已复制编译后的 Headscale Policy JSON' : '复制失败，请手动复制')
            })
          }}
        >
          复制完整 JSON
        </button>
      </div>

      <div className="npv-card">
        <div className="npv-card-h">
          <h3>当前编译产物（只读）</h3>
          <span className="spacer" />
          <span className="npv-badge ok">内嵌系统基线与防自锁 tests</span>
        </div>
        <div className="npv-card-b" style={{ padding: 10 }}>
          <pre className="npv-code">{compiledPolicy}</pre>
        </div>
      </div>

      {driftDetected && livePolicyRaw !== undefined ? (
        <div className="npv-card">
          <div className="npv-card-h">
            <h3>Headscale 线上实际策略（检测到外部漂移）</h3>
          </div>
          <div className="npv-card-b" style={{ padding: 10 }}>
            <pre className="npv-code">{livePolicyRaw}</pre>
          </div>
        </div>
      ) : null}

      <div className="npv-card">
        <div className="npv-card-h">
          <h3>高级附加规则（Raw Append · 逃生舱）</h3>
          <span className="spacer" />
          <span className="npv-badge warn">仅追加 accept 规则，不可覆盖基线</span>
        </div>
        <div className="npv-card-b">
          {rawError !== null ? (
            <div className="note err" style={{ marginBottom: 8 }}>
              {rawError}
            </div>
          ) : null}
          <div className="npv-field">
            <textarea
              rows={6}
              className="mono"
              aria-label="高级附加 ACL JSON"
              disabled={readOnly}
              value={rawText}
              onChange={e => setRawText(e.target.value)}
            />
          </div>
          {!readOnly ? (
            <div style={{ marginTop: 8, display: 'flex', justifyContent: 'flex-end' }}>
              <button type="button" className="btn sm" onClick={applyRaw}>
                校验并应用到草稿
              </button>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  )
}

export function HistoryPane(props: {
  history: readonly TailnetPolicyRevisionSummary[]
  readOnly: boolean
  rollingBack: boolean
  onRollback: (revision: number) => void
}): ReactNode {
  const { history, readOnly, rollingBack } = props
  return (
    <div className="npv-scroll">
      <h2 style={{ margin: '0 0 4px', fontSize: 16 }}>发布历史与一键回滚</h2>
      <p className="small muted" style={{ margin: '0 0 14px' }}>
        每次发布均持久化完整策略快照与变更摘要（Zero-Hub 模式下同步至工作区 CRDT 状态），可随时一键回滚到任意历史版本。
      </p>
      <div className="npv-card">
        {history.length === 0 ? (
          <div className="npv-card-b muted small">暂无通过 Starhive 发布的策略历史记录</div>
        ) : (
          <table className="npv-tbl">
            <thead>
              <tr>
                <th>版本</th>
                <th>发布时间</th>
                <th>变更说明</th>
                <th>改动数</th>
                <th style={{ textAlign: 'right' }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {history.map((item, idx) => (
                <tr key={item.revision}>
                  <td>
                    <b className="mono">v{item.revision}</b>
                    {idx === 0 ? (
                      <span className="npv-badge ok" style={{ marginLeft: 6 }}>
                        当前生效
                      </span>
                    ) : null}
                  </td>
                  <td className="muted">{formatDateTime(item.createdAt)}</td>
                  <td>{item.message}</td>
                  <td className="muted">{item.changes.length} 项</td>
                  <td style={{ textAlign: 'right' }}>
                    {idx === 0 ? (
                      <span className="small muted">—</span>
                    ) : (
                      <button
                        type="button"
                        className="btn sm"
                        disabled={readOnly || rollingBack}
                        onClick={() => props.onRollback(item.revision)}
                      >
                        回滚到此版本
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  )
}

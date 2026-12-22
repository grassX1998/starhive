import '../../styles/network.css'

import type {
  TailnetPolicyModel,
  TailnetPolicyStateResponse,
  TailnetPolicyValidateResponse,
  WorkspaceRole,
} from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'

import { isApiError, type ApiClient } from '../../api/client'
import { Icon } from '../../icons'
import { copyTextToClipboard } from '../../lib/clipboard'
import { humanError } from '../../lib/errors'
import { DeviceExposuresPane } from './DeviceExposuresPane'
import { DriftBanner } from './DriftBanner'
import {
  evaluateDraftDriftCoverage,
  importUnmanagedAclsIntoDraft,
  type DriftImportSummary,
} from './driftImport'
import {
  summarizeDraftChanges,
  type NetworkSection,
} from './networkHelpers'
import { PublishModal } from './PublishModal'
import {
  HistoryPane,
  PreviewPane,
  RoutesPane,
  SimulatorPane,
} from './RoutesAndAuditPanes'
import { RulesPane, TagsPane } from './TagsAndRulesPanes'

export interface NetworkPolicyViewProps {
  api: Pick<
    ApiClient,
    | 'getTailnetPolicy'
    | 'validateTailnetPolicy'
    | 'publishTailnetPolicy'
    | 'rollbackTailnetPolicy'
    | 'simulateTailnetPolicy'
  >
  canWrite: boolean
  /** 当前入口节点的 Workspace 信任角色（非 root/trusted 节点无权修改策略）。 */
  workspaceRole?: WorkspaceRole
  initialDeviceId?: string
  sidebarVisible?: boolean
  onShowSidebar?: () => void
  onToast: (message: string) => void
  onDirtyChange?: (dirty: boolean) => void
}

const MIGRATE_CMD = 'node scripts/install-net.mjs policy migrate-db'

export function NetworkPolicyView(props: NetworkPolicyViewProps): ReactNode {
  const [state, setState] = useState<TailnetPolicyStateResponse | null>(null)
  const [draft, setDraft] = useState<TailnetPolicyModel | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [section, setSection] = useState<NetworkSection>('devices')
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null)
  const [simTargetNodeId, setSimTargetNodeId] = useState<string | undefined>(undefined)

  const [publishOpen, setPublishOpen] = useState(false)
  const [validating, setValidating] = useState(false)
  const [validation, setValidation] = useState<TailnetPolicyValidateResponse | null>(null)
  const [publishError, setPublishError] = useState<string | null>(null)
  const [publishConflict, setPublishConflict] = useState(false)
  const [refreshingConflict, setRefreshingConflict] = useState(false)
  const [publishing, setPublishing] = useState(false)
  const [rollingBack, setRollingBack] = useState(false)
  const [importSummary, setImportSummary] = useState<DriftImportSummary | null>(null)

  const loadState = useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    try {
      const next = await props.api.getTailnetPolicy()
      setState(next)
      setDraft(next.model)
      setImportSummary(null)
      setSelectedNodeId(prev => {
        if (props.initialDeviceId !== undefined) {
          const matched = next.nodes.find(n => n.deviceId === props.initialDeviceId)
          if (matched !== undefined) return matched.nodeId
        }
        if (prev !== null && next.nodes.some(n => n.nodeId === prev)) return prev
        return next.nodes.find(n => n.kind === 'device')?.nodeId ?? next.nodes[0]?.nodeId ?? null
      })
    } catch (error) {
      setLoadError(humanError(error))
    } finally {
      setLoading(false)
    }
  }, [props.api, props.initialDeviceId])

  useEffect(() => {
    void loadState()
  }, [loadState])

  useEffect(() => {
    if (props.initialDeviceId === undefined || state === null) return
    const matched = state.nodes.find(n => n.deviceId === props.initialDeviceId)
    if (matched !== undefined) {
      setSelectedNodeId(matched.nodeId)
      setSection('devices')
    }
  }, [props.initialDeviceId, state])

  const changes = useMemo(() => {
    if (state === null || draft === null) return []
    return summarizeDraftChanges(state.model, draft, state.nodes)
  }, [state, draft])

  const driftCoverage = useMemo(
    () => evaluateDraftDriftCoverage(state, draft),
    [state, draft],
  )

  const dirty = changes.length > 0
  const readOnly =
    !props.canWrite ||
    state === null ||
    state.controlMode !== 'database'

  useEffect(() => {
    props.onDirtyChange?.(dirty)
  }, [dirty, props.onDirtyChange])

  const pendingRoutesCount = useMemo(() => {
    if (state === null || draft === null) return 0
    return state.nodes.reduce(
      (sum, node) =>
        sum +
        node.availableRoutes.filter(r => !r.danger && !(draft.nodePolicies[node.nodeId]?.routes[r.cidr]?.approved ?? r.approved)).length,
      0,
    )
  }, [state, draft])

  const openPublishModal = (): void => {
    if (draft === null) return
    setPublishOpen(true)
    setValidating(true)
    setValidation(null)
    setPublishError(null)
    setPublishConflict(false)
    void props.api
      .validateTailnetPolicy(draft)
      .then(res => setValidation(res))
      .catch((error: unknown) => setPublishError(humanError(error)))
      .finally(() => setValidating(false))
  }

  const handleImportUnmanaged = (): void => {
    if (draft === null || state === null) return
    const result = importUnmanagedAclsIntoDraft(draft, state)
    setDraft(result.nextModel)
    setImportSummary(result.summary)
    const { structuredCount, fallbackCount, skippedDuplicates } = result.summary
    if (structuredCount === 0 && fallbackCount === 0 && skippedDuplicates > 0) {
      props.onToast('现网规则已存在于当前草稿中，无需重复导入')
      return
    }
    props.onToast(
      `已导入现网规则：结构化 ${structuredCount} 条${
        fallbackCount > 0 ? `，原样保留至高级附加 ${fallbackCount} 条` : ''
      }`,
    )
  }

  const handleRefreshAfterConflict = (): void => {
    if (draft === null) return
    setRefreshingConflict(true)
    setPublishError(null)
    setPublishConflict(false)
    setValidating(true)
    void props.api
      .getTailnetPolicy()
      .then(async latest => {
        setState(latest)
        const nextValidation = await props.api.validateTailnetPolicy(draft)
        setValidation(nextValidation)
        props.onToast('已刷新现网状态并保留当前草稿，请重新核对 Diff 后发布')
      })
      .catch((error: unknown) => setPublishError(humanError(error)))
      .finally(() => {
        setValidating(false)
        setRefreshingConflict(false)
      })
  }

  const handleConfirmPublish = (message: string, forceOverrideDrift: boolean): void => {
    if (draft === null || state === null) return
    setPublishing(true)
    setPublishError(null)
    setPublishConflict(false)
    void props.api
      .publishTailnetPolicy({
        model: draft,
        message,
        expectedRevision: state.revision,
        ...(state.livePolicySha256 !== undefined
          ? { expectedLivePolicySha256: state.livePolicySha256 }
          : {}),
        ...(forceOverrideDrift ? { forceOverrideDrift: true } : {}),
      })
      .then(res => {
        setState(res.state)
        setDraft(res.state.model)
        setImportSummary(null)
        setPublishOpen(false)
        props.onToast(`网络策略 v${res.revision} 已通过预检并生效`)
      })
      .catch((error: unknown) => {
        setPublishError(humanError(error))
        if (isApiError(error) && (error.status === 409 || error.code === 'CONFLICT')) {
          setPublishConflict(true)
        }
      })
      .finally(() => setPublishing(false))
  }

  const handleRollback = (targetRevision: number): void => {
    if (
      typeof window.confirm === 'function' &&
      !window.confirm(`确定回滚到历史版本 v${targetRevision} 并立即下发至所有在线节点吗？`)
    ) {
      return
    }
    setRollingBack(true)
    void props.api
      .rollbackTailnetPolicy({ targetRevision })
      .then(res => {
        setState(res.state)
        setDraft(res.state.model)
        setImportSummary(null)
        props.onToast(`已回滚至 v${targetRevision}（生成新版本 v${res.revision}）`)
      })
      .catch((error: unknown) => props.onToast(humanError(error)))
      .finally(() => setRollingBack(false))
  }

  const handleDiscardDraft = (): void => {
    if (state === null) return
    setDraft(state.model)
    setImportSummary(null)
    props.onToast('已放弃未发布的草稿变更')
  }

  const modeBadge = (): ReactNode => {
    if (state === null) return <span className="npv-badge">加载中…</span>
    if (state.driftDetected) {
      if (driftCoverage.driftKind === 'unmanaged_live_policy') {
        if (driftCoverage.losslessReady) {
          return (
            <span className="npv-badge ok">
              <span className="bdot" />
              可无损纳管 v1
            </span>
          )
        }
        return (
          <span className="npv-badge warn">
            <span className="bdot" />
            待首次纳管
          </span>
        )
      }
      if (driftCoverage.driftKind === 'unparseable_live_policy') {
        return (
          <span className="npv-badge err">
            <span className="bdot" />
            现网策略无法解析
          </span>
        )
      }
      return (
        <span className="npv-badge err">
          <span className="bdot" />
          检测到外部策略漂移
        </span>
      )
    }
    if (state.controlMode === 'database') {
      return (
        <span
          className="npv-badge ok"
          title={
            state.providerHostname !== undefined
              ? `由具备组网能力的节点 ${state.providerHostname} 经 P2P 执行`
              : undefined
          }
        >
          <span className="bdot" />
          Headscale · 数据库模式
        </span>
      )
    }
    if (state.controlMode === 'file') {
      return (
        <span className="npv-badge warn">
          <span className="bdot" />
          Headscale · 只读文件模式
        </span>
      )
    }
    return (
      <span className="npv-badge err">
        <span className="bdot" />
        组网后端不可用
      </span>
    )
  }

  return (
    <div className="npv">
      <header className="npv-h">
        {props.sidebarVisible === false && props.onShowSidebar !== undefined ? (
          <button
            type="button"
            className="ib"
            aria-label="显示侧边栏"
            onClick={props.onShowSidebar}
          >
            <Icon name="list" />
          </button>
        ) : null}
        <h1>网络策略</h1>
        {modeBadge()}
        <span className="npv-badge info">仅入域设备 · 默认最小权限</span>
        {state !== null ? (
          state.relayConverged ? (
            <span className="npv-badge ok" title="已收敛 tag:starhive-relay 为 DERP 最小可见性">
              ✓ 中继权限已收敛
            </span>
          ) : (
            <span className="npv-badge warn" title="当前线上 ACL 仍含宽泛 relay 规则，发布一次即可自动收敛">
              ⚠ 中继待收敛
            </span>
          )
        ) : null}
        <span className="spacer" />
        {state !== null && state.revision > 0 ? (
          <span className="small muted">当前生效 v{state.revision}</span>
        ) : null}
        <button
          type="button"
          className="btn sm"
          disabled={loading}
          onClick={() => void loadState()}
        >
          <Icon name="refresh" />
          刷新
        </button>
        <button
          type="button"
          className="btn pri sm"
          disabled={
            readOnly ||
            (!dirty && state?.relayConverged === true && state?.driftDetected === false)
          }
          onClick={openPublishModal}
        >
          {dirty ? `预检并发布 (${changes.length})` : '预检并发布'}
        </button>
      </header>

      {state !== null && state.controlMode === 'file' ? (
        <div className="npv-banner" role="status">
          <Icon name="warn" />
          <div>
            <b>当前组网后端为 policy.mode: file（只读）</b>：可查看设备、暴露接口与连通性仿真。请在运行
            Headscale 的节点
            {state.providerHostname !== undefined ? `（${state.providerHostname}）` : ''}
            执行 <code className="mono">{MIGRATE_CMD}</code> 完成平滑迁移后即可在线发布。
          </div>
          <span className="spacer" />
          <button
            type="button"
            className="btn sm"
            onClick={() => {
              void copyTextToClipboard(MIGRATE_CMD).then(ok => {
                props.onToast(ok ? '已复制迁移命令' : '复制失败，请手动复制')
              })
            }}
          >
            复制迁移命令
          </button>
        </div>
      ) : null}

      {state !== null && state.controlMode === 'unavailable' ? (
        <div className="npv-banner err" role="alert">
          <Icon name="warn" />
          <div>
            <b>Tailnet 组网后端暂不可用</b>：{state.controlModeReason ?? '请检查 Headscale 服务状态'}
          </div>
        </div>
      ) : null}

      {state !== null && state.driftDetected ? (
        <DriftBanner
          state={state}
          coverage={driftCoverage}
          readOnly={readOnly}
          importSummary={importSummary}
          onViewLivePolicy={() => setSection('preview')}
          onImportUnmanaged={handleImportUnmanaged}
          onOpenPublish={openPublishModal}
          onDismissImportSummary={() => setImportSummary(null)}
        />
      ) : null}

      {loading && state === null ? (
        <div className="npv-scroll">
          <div className="note info" role="status">
            <span className="spin" aria-hidden="true" />
            <div>正在加载 Tailnet 节点与网络策略…</div>
          </div>
        </div>
      ) : loadError !== null && state === null ? (
        <div className="npv-scroll">
          <div className="note err" role="alert">
            <Icon name="warn" />
            <div>加载网络策略失败：{loadError}</div>
          </div>
        </div>
      ) : state !== null && draft !== null ? (
        <>
          <div className="npv-b">
            <nav className="npv-nav" aria-label="网络策略分栏">
              <div className="grpl">设备与暴露</div>
              <button
                type="button"
                className={`row${section === 'devices' ? ' sel' : ''}`}
                onClick={() => setSection('devices')}
              >
                <span>设备与接口</span>
                <span className="cnt">{state.nodes.length}</span>
              </button>
              <button
                type="button"
                className={`row${section === 'tags' ? ' sel' : ''}`}
                onClick={() => setSection('tags')}
              >
                <span>角色标签</span>
                <span className="cnt">{draft.customTags.length}</span>
              </button>

              <div className="grpl">全局策略与路由</div>
              <button
                type="button"
                className={`row${section === 'rules' ? ' sel' : ''}`}
                onClick={() => setSection('rules')}
              >
                <span>访问规则与基线</span>
                <span className="cnt">{draft.globalRules.length}</span>
              </button>
              <button
                type="button"
                className={`row${section === 'routes' ? ' sel' : ''}`}
                onClick={() => setSection('routes')}
              >
                <span>子网与出口节点</span>
                {pendingRoutesCount > 0 ? (
                  <span className="wdot" title="有待审批子网路由" />
                ) : null}
                <span className="cnt">{pendingRoutesCount}</span>
              </button>
              <button
                type="button"
                className={`row${section === 'simulator' ? ' sel' : ''}`}
                onClick={() => setSection('simulator')}
              >
                <span>连通性测试</span>
              </button>

              <div className="grpl">安全与审计</div>
              <button
                type="button"
                className={`row${section === 'preview' ? ' sel' : ''}`}
                onClick={() => setSection('preview')}
              >
                <span>编译预览与高级</span>
              </button>
              <button
                type="button"
                className={`row${section === 'history' ? ' sel' : ''}`}
                onClick={() => setSection('history')}
              >
                <span>发布历史</span>
                <span className="cnt">{state.history.length}</span>
              </button>
            </nav>

            <section className="npv-pane">
              {section === 'devices' ? (
                <DeviceExposuresPane
                  nodes={state.nodes}
                  model={draft}
                  selectedNodeId={selectedNodeId}
                  readOnly={readOnly}
                  onSelectNode={setSelectedNodeId}
                  onChangeModel={setDraft}
                  onOpenSimulator={targetId => {
                    setSimTargetNodeId(targetId)
                    setSection('simulator')
                  }}
                  onOpenRoutes={() => setSection('routes')}
                />
              ) : null}

              {section === 'tags' ? (
                <TagsPane
                  model={draft}
                  nodes={state.nodes}
                  readOnly={readOnly}
                  onChangeModel={setDraft}
                  onToast={props.onToast}
                />
              ) : null}

              {section === 'rules' ? (
                <RulesPane
                  model={draft}
                  nodes={state.nodes}
                  baselineRules={state.baselineRules}
                  readOnly={readOnly}
                  onChangeModel={setDraft}
                  onToast={props.onToast}
                />
              ) : null}

              {section === 'routes' ? (
                <RoutesPane
                  model={draft}
                  nodes={state.nodes}
                  readOnly={readOnly}
                  onChangeModel={setDraft}
                />
              ) : null}

              {section === 'simulator' ? (
                <SimulatorPane
                  nodes={state.nodes}
                  {...(simTargetNodeId !== undefined ? { initialDstNodeId: simTargetNodeId } : {})}
                  onSimulate={input =>
                    props.api.simulateTailnetPolicy({
                      model: draft,
                      ...input,
                    })
                  }
                />
              ) : null}

              {section === 'preview' ? (
                <PreviewPane
                  compiledPolicy={state.compiledPolicy}
                  {...(state.livePolicyRaw !== undefined
                    ? { livePolicyRaw: state.livePolicyRaw }
                    : {})}
                  driftDetected={state.driftDetected}
                  model={draft}
                  readOnly={readOnly}
                  onChangeModel={setDraft}
                  onToast={props.onToast}
                />
              ) : null}

              {section === 'history' ? (
                <HistoryPane
                  history={state.history}
                  readOnly={readOnly}
                  rollingBack={rollingBack}
                  onRollback={handleRollback}
                />
              ) : null}
            </section>
          </div>

          {dirty && !readOnly ? (
            <div className="npv-draft-bar" role="status">
              <span className="npv-badge warn">草稿未发布</span>
              <span>
                {changes.length} 项变更尚未生效（{changes[0]}）
              </span>
              <span className="spacer" />
              <button type="button" className="btn sm" onClick={handleDiscardDraft}>
                放弃草稿
              </button>
              <button type="button" className="btn pri sm" onClick={openPublishModal}>
                预检并发布变更
              </button>
            </div>
          ) : null}
        </>
      ) : null}

      {publishOpen ? (
        <PublishModal
          validation={validation}
          validating={validating}
          publishing={publishing}
          driftDetected={state?.driftDetected === true}
          driftKind={driftCoverage.driftKind}
          losslessReady={driftCoverage.losslessReady}
          conflictError={publishConflict}
          refreshingConflict={refreshingConflict}
          error={publishError}
          onRefreshConflict={handleRefreshAfterConflict}
          onClose={() => setPublishOpen(false)}
          onConfirm={handleConfirmPublish}
        />
      ) : null}
    </div>
  )
}

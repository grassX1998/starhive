/**
 * Device workspace controller (WP13).
 *
 * Composes the gateway/device column, identity approval, lifecycle maintenance,
 * details and the terminal workspace. Business mutations stay outside dialogs:
 * closing a dialog never cancels an operation, uncertain results are never
 * retried blindly, and a lost projection falls back to refreshing the lists.
 *
 * @module @starhive/web/views/device/DeviceRegion
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Icon } from '@starhive/web-icons'
import type { StarhiveApi } from '../../api/client'
import type {
  AgentOperationView,
  AgentSessionView,
  DeploymentOperationView,
  DeviceV2View,
  WorkspaceSelectView,
  WorkspaceView,
} from '../../api/types'
import {
  describeError,
  errorCodeOf,
  isPathFailure,
  newRequestKey,
} from './common'
import { connectionFacts, identityLabel, maintenanceGate, sampleLabelFor } from './device-facts'
import { PendingApprovalPanel } from './DeviceApproval'
import { DeviceDetails } from './DeviceDetails'
import { DeviceList } from './DeviceList'
import { EnrollmentTicketDialog } from './EnrollmentTicketDialog'
import {
  enrollmentReleaseTarget,
  isTrustedManagementOrigin,
  type EnrollmentReleaseSource,
  type JoinPreflight,
} from './enrollment-state'
import type { GatewayProjection } from './gateway-state'
import { LifecycleOperations } from './LifecycleOperations'
import { Modal } from './Modal'
import { RevokeDeviceDialog } from './RevokeDeviceDialog'
import { CreateAgentDialog, RenameDialog, TerminateDialog } from './SessionDialogs'
import { TerminalWorkspace, type AgentOperationCard } from './TerminalWorkspace'
import { WorkspacePicker } from './WorkspacePicker'

type DialogState =
  | { readonly kind: 'none' }
  | { readonly kind: 'tickets' }
  | { readonly kind: 'workspace' }
  | { readonly kind: 'details'; readonly deviceId: string }
  | { readonly kind: 'revoke'; readonly deviceId: string }
  | { readonly kind: 'create' }
  | { readonly kind: 'rename'; readonly agentId: string }
  | { readonly kind: 'terminate'; readonly agentId: string }

export function DeviceRegion({ api }: { api: StarhiveApi }) {
  const [approved, setApproved] = useState<readonly DeviceV2View[]>([])
  const [pending, setPending] = useState<readonly DeviceV2View[]>([])
  const [inactive, setInactive] = useState<readonly DeviceV2View[]>([])
  const [selectedId, setSelectedId] = useState('')
  const [workspace, setWorkspace] = useState<WorkspaceView | null>(null)
  const [agents, setAgents] = useState<readonly AgentSessionView[]>([])
  const [observedAt, setObservedAt] = useState<string | undefined>()
  const [warnings, setWarnings] = useState<readonly unknown[]>([])
  const [activeId, setActiveId] = useState<string | undefined>()
  const [closedIds, setClosedIds] = useState<ReadonlySet<string>>(() => new Set())
  const [operations, setOperations] = useState<Record<string, AgentOperationCard>>({})
  const operationsRef = useRef<Record<string, AgentOperationCard>>({})
  const [dialog, setDialog] = useState<DialogState>({ kind: 'none' })
  const [notice, setNotice] = useState<string | null>(null)
  const [listError, setListError] = useState<string | null>(null)
  const [loadingDevices, setLoadingDevices] = useState(true)
  const [gateway, setGateway] = useState<GatewayProjection | null>(null)
  const [releaseDigest, setReleaseDigest] = useState<string | undefined>()
  const [releaseSource, setReleaseSource] = useState<EnrollmentReleaseSource | undefined>()
  const [releaseReady, setReleaseReady] = useState(false)
  const [operation, setOperation] = useState<DeploymentOperationView | null>(null)

  operationsRef.current = operations

  const selected =
    approved.find((device) => device.id === selectedId) ??
    pending.find((device) => device.id === selectedId) ??
    inactive.find((device) => device.id === selectedId) ??
    undefined
  const available = approved.concat(pending, inactive)
  const detailDevice =
    dialog.kind === 'details' ? available.find((device) => device.id === dialog.deviceId) : undefined
  const revokeDevice =
    dialog.kind === 'revoke' ? available.find((device) => device.id === dialog.deviceId) : undefined
  const operationId = selected?.deployment.operationId

  const updateOperation = useCallback((id: string, patch: Partial<AgentOperationCard>) => {
    setOperations((current) => {
      const existing = current[id]
      if (existing === undefined) return current
      const next = { ...current, [id]: { ...existing, ...patch } }
      operationsRef.current = next
      return next
    })
  }, [])

  const refreshDevices = useCallback(async (): Promise<void> => {
    try {
      const [approvedView, pendingView] = await Promise.all([
        api.devicesV2List(),
        api.devicesV2List(true),
      ])
      const approvedRows = approvedView.filter((device) => device.approval.state === 'approved')
      const pendingRows = pendingView.filter((device) => device.approval.state === 'pending')
      const inactiveRows = pendingView.filter(
        (device) => device.approval.state === 'rejected' || device.approval.state === 'revoked',
      )
      setApproved(approvedRows)
      setPending(pendingRows)
      setInactive(inactiveRows)
      setListError(null)
      setSelectedId((current) => {
        if (current.length > 0 && approvedRows.concat(pendingRows, inactiveRows).some((device) => device.id === current)) {
          return current
        }
        return approvedRows[0]?.id ?? pendingRows[0]?.id ?? inactiveRows[0]?.id ?? ''
      })
    } catch (caught) {
      setListError(describeError(caught))
    } finally {
      setLoadingDevices(false)
    }
  }, [api])

  useEffect(() => {
    void refreshDevices()
    const timer = window.setInterval(() => void refreshDevices(), 5_000)
    return () => window.clearInterval(timer)
  }, [refreshDevices])

  // Initial-release target for enrollment: the configured bootstrap release is
  // authoritative; the published default row is only a labelled fallback. The
  // UI never lets the user type an arbitrary URL.
  useEffect(() => {
    let cancelled = false
    const load = async (): Promise<void> => {
      try {
        const result = await api.manifests()
        if (cancelled) return
        const target = enrollmentReleaseTarget(result)
        setReleaseDigest(target.digest)
        setReleaseSource(target.source)
        setReleaseReady(target.ready)
      } catch {
        if (!cancelled) {
          setReleaseDigest(undefined)
          setReleaseSource(undefined)
          setReleaseReady(false)
        }
      }
    }
    void load()
    const timer = window.setInterval(() => void load(), 60_000)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [api])

  // Operation projection for the selected device; refresh never re-sends a
  // mutation, it only re-reads the same operation id.
  useEffect(() => {
    if (operationId === undefined) {
      setOperation(null)
      return
    }
    let cancelled = false
    let timer: number | undefined
    const tick = async (): Promise<void> => {
      try {
        const next = await api.deploymentsGet(operationId)
        if (cancelled) return
        setOperation(next)
      } catch {
        if (!cancelled) setOperation(null)
      }
      if (!cancelled) timer = window.setTimeout(() => void tick(), 3_000)
    }
    void tick()
    return () => {
      cancelled = true
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [api, operationId])

  const refreshAgents = useCallback(async (): Promise<void> => {
    if (workspace === null) return
    try {
      const result = await api.agentSessionsList(workspace.deviceId, workspace.id)
      setAgents(result.agents)
      setObservedAt(result.observedAt)
      setWarnings(result.warnings)
    } catch (caught) {
      if (isPathFailure(caught)) {
        setWorkspace(null)
        setAgents([])
        setActiveId(undefined)
        setNotice(describeError(caught))
        return
      }
      setNotice(describeError(caught))
    }
  }, [api, workspace])

  // Device change: reset workspace; only an approved, active device may resolve
  // a remembered path (realpath/dev-ino), never stale local state.
  useEffect(() => {
    setWorkspace(null)
    setAgents([])
    setActiveId(undefined)
    setClosedIds(new Set())
    setObservedAt(undefined)
    setWarnings([])
    if (selectedId.length === 0) return
    const selectedDevice = available.find((device) => device.id === selectedId)
    if (
      selectedDevice === undefined ||
      selectedDevice.approval.state !== 'approved' ||
      !selectedDevice.online ||
      !selectedDevice.dispatchable
    ) {
      return
    }
    let cancelled = false
    const restore = async (): Promise<void> => {
      try {
        const list = await api.workspacesList(selectedId)
        if (cancelled) return
        const recent = list.workspaces[0]
        if (recent === undefined) return
        try {
          const resolved = await api.workspacesSelect(selectedId, recent.canonicalPath)
          if (cancelled) return
          setWorkspace(resolved.workspace)
          if (resolved.pathChanged) setNotice('最近目录身份已变化，已重新解析并载入')
        } catch (caught) {
          if (cancelled) return
          if (isPathFailure(caught)) setNotice('最近目录已失效，请重新选择工作目录')
          else setNotice(describeError(caught))
        }
      } catch (caught) {
        if (!cancelled) setNotice(describeError(caught))
      }
    }
    void restore()
    return () => {
      cancelled = true
    }
    // `available` changes every poll; keying on the selected id is intentional.
  }, [api, selectedId, selected?.approval.state, selected?.online, selected?.dispatchable])

  useEffect(() => {
    if (workspace === null) return
    void refreshAgents()
    const timer = window.setInterval(() => void refreshAgents(), 5_000)
    return () => window.clearInterval(timer)
  }, [workspace, refreshAgents])

  const managedTabs = agents.filter(
    (agent) => agent.ownership === 'managed' && !closedIds.has(agent.id),
  )
  const tabs = agents.filter(
    (agent) => agent.ownership !== 'managed' || !closedIds.has(agent.id),
  )

  useEffect(() => {
    if (tabs.length === 0) {
      if (activeId !== undefined) setActiveId(undefined)
      return
    }
    if (activeId !== undefined && tabs.some((agent) => agent.id === activeId)) return
    const preferred = managedTabs.find((agent) => agent.state === 'running') ?? tabs[0]
    setActiveId(preferred?.id)
  }, [tabs, managedTabs, activeId])

  const pendingKey = Object.values(operations)
    .filter((item) => item.status === 'pending')
    .map((item) => item.id)
    .sort()
    .join(',')

  useEffect(() => {
    if (pendingKey.length === 0) return
    let cancelled = false
    let timer: number | undefined
    const settle = (item: AgentOperationCard, result: AgentOperationView): void => {
      if (result.status === 'succeeded') {
        if (result.action === 'create' && result.session !== undefined) {
          const created = result.session
          setAgents((current) => {
            const without = current.filter(
              (agent) => agent.id !== created.id && agent.instanceId !== created.instanceId,
            )
            return [...without, created]
          })
          setClosedIds((current) => {
            const next = new Set(current)
            next.delete(created.id)
            return next
          })
          setActiveId(created.id)
          updateOperation(item.id, {
            status: 'succeeded',
            hint: `${created.agentKind} · ${created.displayName}`,
          })
        } else if (result.action === 'terminate') {
          setAgents((current) =>
            current.filter((agent) => agent.instanceId !== item.instanceId),
          )
          updateOperation(item.id, { status: 'succeeded', hint: '进程已确认退出' })
          void refreshAgents()
        } else {
          updateOperation(item.id, { status: 'succeeded' })
        }
        return
      }
      if (result.status === 'failed') {
        updateOperation(item.id, {
          status: 'failed',
          error: result.error?.message ?? 'operation failed',
        })
        return
      }
      if (result.status === 'uncertain') {
        updateOperation(item.id, {
          status: 'uncertain',
          error: `${result.error?.message ?? '结果不确定'}；不要重复创建，先核对远端会话`,
        })
      }
    }

    const tick = async (): Promise<void> => {
      for (const item of Object.values(operationsRef.current)) {
        if (item.status !== 'pending') continue
        try {
          const result = await api.agentsV2Get(item.id)
          if (cancelled) return
          settle(item, result)
        } catch (caught) {
          if (cancelled) return
          if (errorCodeOf(caught) === 'OPERATION_NOT_FOUND') {
            updateOperation(item.id, { status: 'lost', error: describeError(caught) })
            void refreshAgents()
          } else {
            updateOperation(item.id, { error: describeError(caught) })
          }
        }
      }
      if (!cancelled) timer = window.setTimeout(() => void tick(), 800)
    }
    void tick()
    return () => {
      cancelled = true
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [api, pendingKey, refreshAgents, updateOperation])

  const chooseWorkspace = (result: WorkspaceSelectView): void => {
    setWorkspace(result.workspace)
    setActiveId(undefined)
    setClosedIds(new Set())
    setDialog({ kind: 'none' })
    setNotice(result.pathChanged ? '目录身份已更新，已切换到新的工作区记录' : null)
  }

  const openWorkspacePicker = (): void => {
    if (selected === undefined) return
    if (!selected.online || !selected.dispatchable || selected.approval.state !== 'approved') {
      setNotice('设备未就绪（需 approved + active），暂不能选择目录')
      return
    }
    setDialog({ kind: 'workspace' })
  }

  const addOperation = (item: AgentOperationCard): void => {
    setOperations((current) => {
      const next = { ...current, [item.id]: item }
      operationsRef.current = next
      return next
    })
  }

  const createAgent = async (kind: 'claude' | 'codex'): Promise<string | null> => {
    if (selected === undefined || workspace === null) return '请先选择设备与工作目录'
    try {
      const result = await api.agentsV2Create({
        requestKey: newRequestKey('create'),
        deviceId: selected.id,
        workspaceId: workspace.id,
        agentKind: kind,
      })
      addOperation({
        id: result.operationId,
        kind: 'create',
        label: kind,
        status: 'pending',
        instanceId: result.instanceId,
        hint: '已受理，等待远端会话事实',
      })
      return null
    } catch (caught) {
      return describeError(caught)
    }
  }

  const requestTerminate = async (agent: AgentSessionView): Promise<string | null> => {
    if (selected === undefined || workspace === null) return '工作区已失效'
    try {
      const fresh = await api.agentSessionsList(selected.id, workspace.id)
      setAgents(fresh.agents)
      setObservedAt(fresh.observedAt)
      const target = fresh.agents.find((item) => item.id === agent.id)
      if (target?.instanceId === undefined) {
        return 'AGENT_INSTANCE_UNKNOWN：会话实例未知，已刷新列表；请确认后重试'
      }
      const result = await api.agentsV2Terminate({
        requestKey: newRequestKey('terminate'),
        instanceId: target.instanceId,
        expectedGeneration: target.generation,
        reason: 'web-device: explicit terminate',
      })
      addOperation({
        id: result.operationId,
        kind: 'terminate',
        label: target.displayName,
        status: 'pending',
        instanceId: result.instanceId,
        hint: '已受理，等待远端退出结果',
      })
      return null
    } catch (caught) {
      return describeError(caught)
    }
  }

  const renameAgent = async (
    agent: AgentSessionView,
    displayName: string,
  ): Promise<string | null> => {
    if (agent.instanceId === undefined) return '该会话没有受管实例，不能重命名'
    try {
      await api.agentsV2Rename({
        requestKey: newRequestKey('rename'),
        instanceId: agent.instanceId,
        displayName,
      })
      setAgents((current) =>
        current.map((item) =>
          item.instanceId === agent.instanceId ? { ...item, displayName } : item,
        ),
      )
      return null
    } catch (caught) {
      return describeError(caught)
    }
  }

  const closeTab = (agentId: string): void => {
    setClosedIds((current) => {
      const next = new Set(current)
      next.add(agentId)
      return next
    })
    if (activeId === agentId) setActiveId(undefined)
  }

  const renameTarget =
    dialog.kind === 'rename' ? agents.find((agent) => agent.id === dialog.agentId) : undefined
  const terminateTarget =
    dialog.kind === 'terminate' ? agents.find((agent) => agent.id === dialog.agentId) : undefined

  const gatewayProjection = gateway
  // Local secure-context/loopback fast path OR the server-authoritative marker.
  const trusted = isTrustedManagementOrigin(undefined, gatewayProjection?.enrollmentOriginTrusted)
  const preflight: JoinPreflight = {
    trusted,
    routeReady: gatewayProjection?.health === 'healthy',
    releaseReady,
    gatewayHealth: gatewayProjection?.health ?? 'unknown',
    ...(releaseDigest === undefined ? {} : { releaseDigest }),
    ...(releaseSource === undefined ? {} : { releaseSource }),
  }
  const gatewayAddress = gatewayProjection?.entries.join(' / ') ?? ''
  const onGatewayProjection = useCallback(
    (projection: GatewayProjection) => setGateway(projection),
    [],
  )

  const connection = selected === undefined ? null : connectionFacts(selected, operation)
  const gate = selected === undefined ? null : maintenanceGate(selected, operation)

  return (
    <div
      className="sh-device"
      data-device-region
      data-device-count={approved.length + pending.length + inactive.length}
    >
      <div className="sh-device-main">
        <header className="sh-device-workspace">
          <div className="sh-device-workspace-row">
            <div className="sh-device-workspace-title">
              <Icon id="device" size={16} />
              <h1 className="sh-device-truncate">{selected?.name ?? 'Device 工作区'}</h1>
              {selected === undefined ? (
                <span className="sh-badge">先选设备</span>
              ) : (
                <span className="sh-badge" data-device-phase>
                  身份 · {identityLabel(selected.approval.state)}
                </span>
              )}
              {selected === undefined || connection === null ? null : (
                <span className="sh-badge" data-device-connection-badge>
                  连接 · {connection.label}
                </span>
              )}
            </div>
            {selected === undefined ? null : (
              <button
                type="button"
                className="sh-icon-button"
                aria-label="当前设备详情"
                onClick={() => {
                  setSelectedId(selected.id)
                  setDialog({ kind: 'details', deviceId: selected.id })
                }}
              >
                <Icon id="more" size={15} />
              </button>
            )}
          </div>
          {selected === undefined ? null : (
            <p className="sh-device-workspace-sample" data-device-sample>
              样本 · {sampleLabelFor(selected, operation)}
            </p>
          )}
          <button
            type="button"
            className="sh-device-path"
            data-device-path
            disabled={selected === undefined}
            title={workspace?.canonicalPath ?? '选择工作目录'}
            onClick={openWorkspacePicker}
          >
            <Icon id="project" size={14} />
            <span className="sh-device-mono sh-device-truncate">
              {workspace?.displayPath ??
                (connection?.active === true ? '选择工作目录后查看会话' : '业务 active 后才可选择工作目录')}
            </span>
            <span aria-hidden="true">⌄</span>
          </button>
        </header>

        <div className="sh-device-body">
          {selected === undefined ? (
            <div className="sh-device-empty" data-device-empty>
              <h2>{loadingDevices ? '正在载入设备…' : '让设备主动加入'}</h2>
              <p>
                {loadingDevices
                  ? '不将加载中的未知状态写成零台在线。'
                  : '生成一条入域命令，在目标设备执行；设备进入 pending 不代表安装已经完成。'}
              </p>
              <button
                type="button"
                className="sh-button sh-button-primary"
                data-device-register
                disabled={preflight.routeReady === false || !preflight.releaseReady || !trusted}
                onClick={() => setDialog({ kind: 'tickets' })}
              >
                <Icon id="plus" size={14} /> 生成入域命令
              </button>
            </div>
          ) : selected.approval.state === 'pending' ? (
            <PendingApprovalPanel
              api={api}
              device={selected}
              operation={operation}
              onChanged={() => void refreshDevices()}
            />
          ) : selected.approval.state === 'rejected' || selected.approval.state === 'revoked' ? (
            <div className="sh-device-empty" data-device-identity-blocked>
              <h2>{identityLabel(selected.approval.state)}</h2>
              <p>
                {selected.approval.state === 'rejected'
                  ? '拒绝只处理待审批申请。'
                  : '控制面已阻断此身份的后续业务准入；不要求设备在线。'}
                不代表已卸载本地文件或终止已有 tmux 进程。
              </p>
              <button
                type="button"
                className="sh-button"
                onClick={() => {
                  setSelectedId(selected.id)
                  setDialog({ kind: 'details', deviceId: selected.id })
                }}
              >
                查看设备详情
              </button>
            </div>
          ) : (
            <>
              {gatewayProjection !== null && gatewayProjection.health !== 'healthy' ? (
                <div className="sh-device-notice" data-device-gateway-warning>
                  <strong>{gatewayProjection.title}</strong>
                  <p>{gatewayProjection.copy}</p>
                </div>
              ) : null}
              {connection?.active !== true ? (
                <div className="sh-device-notice" data-device-not-active>
                  <strong>已批准，但业务 broker 尚未 active</strong>
                  <p>
                    {gate?.slotInstall
                      ? '首次初始化仍在进行，占用操作槽位；不能并发发起 OTA。'
                      : gate?.allowed
                        ? '维护连接观测就绪且没有操作占用，仍可通过 supervisor 升级、回滚或卸载来修复业务 broker。'
                        : gate?.reason}
                  </p>
                </div>
              ) : null}

              {gate === null ? null : (
                <LifecycleOperations
                  api={api}
                  device={selected}
                  operation={operation}
                  gate={gate}
                  onChanged={() => void refreshDevices()}
                  onOperation={(next) => {
                    setOperation(next)
                    void refreshDevices()
                  }}
                  onRefresh={() => {
                    if (operationId === undefined) return
                    void api
                      .deploymentsGet(operationId)
                      .then(setOperation)
                      .catch((caught: unknown) => setNotice(describeError(caught)))
                  }}
                  onRequestRevoke={() => setDialog({ kind: 'revoke', deviceId: selected.id })}
                />
              )}

              {connection?.active === true && workspace !== null ? (
                <TerminalWorkspace
                  api={api}
                  device={selected}
                  workspace={workspace}
                  tabs={tabs}
                  activeId={activeId}
                  onActivate={setActiveId}
                  onCloseTab={closeTab}
                  onCreate={() => setDialog({ kind: 'create' })}
                  onRename={(agent) => setDialog({ kind: 'rename', agentId: agent.id })}
                  onTerminate={(agent) => setDialog({ kind: 'terminate', agentId: agent.id })}
                  onRequestWorkspace={openWorkspacePicker}
                  onRefreshAgents={() => void refreshAgents()}
                  operations={Object.values(operations)}
                  onDismissOperation={(id) => {
                    setOperations((current) => {
                      const next = { ...current }
                      delete next[id]
                      operationsRef.current = next
                      return next
                    })
                  }}
                  resetKey={`${selected.id}:${workspace.id}`}
                />
              ) : (
                <div className="sh-device-empty" data-device-no-workspace>
                  <h2>工作区暂不可用</h2>
                  <p>
                    {connection?.active === true
                      ? '选择工作目录后查看该 workspace 的会话，不枚举全机 agents。'
                      : '只有身份已批准且业务 active、具备调度权限时，才开放目录与终端。维护可用性独立判断。'}
                  </p>
                  <button
                    type="button"
                    className="sh-button"
                    data-device-choose-workspace
                    disabled={connection?.active !== true}
                    onClick={openWorkspacePicker}
                  >
                    选择工作目录
                  </button>
                </div>
              )}
            </>
          )}
        </div>

        {notice !== null ? (
          <p className="sh-device-banner" data-device-notice aria-live="polite">
            {notice}
            <button type="button" className="sh-link" onClick={() => setNotice(null)}>
              知道了
            </button>
          </p>
        ) : null}
        {observedAt !== undefined && warnings.length > 0 ? (
          <p className="sh-device-banner" data-device-warnings>
            发现 {warnings.length} 条 tmux 警告；外部能力以权限为准。
          </p>
        ) : null}
      </div>

      <DeviceList
        api={api}
        preflight={preflight}
        gatewayAddress={gatewayAddress}
        approved={approved}
        pending={pending}
        inactive={inactive}
        selectedId={selectedId}
        operation={operation}
        loading={loadingDevices}
        listError={listError}
        onSelect={setSelectedId}
        onDetails={(deviceId) => {
          setSelectedId(deviceId)
          setDialog({ kind: 'details', deviceId })
        }}
        onJoin={() => setDialog({ kind: 'tickets' })}
        onProjection={onGatewayProjection}
      />

      {dialog.kind === 'tickets' ? (
        <EnrollmentTicketDialog
          api={api}
          preflight={preflight}
          gatewayAddress={gatewayAddress}
          onClose={() => setDialog({ kind: 'none' })}
        />
      ) : null}
      {dialog.kind === 'workspace' && selected !== undefined ? (
        <WorkspacePicker
          api={api}
          device={selected}
          current={workspace}
          onClose={() => setDialog({ kind: 'none' })}
          onSelect={chooseWorkspace}
        />
      ) : null}
      {detailDevice !== undefined ? (
        <DeviceDetails
          api={api}
          device={detailDevice}
          operation={operation}
          gatewayAddress={gatewayAddress}
          onClose={() => setDialog({ kind: 'none' })}
          onChanged={() => void refreshDevices()}
          onRequestRevoke={() => setDialog({ kind: 'revoke', deviceId: detailDevice.id })}
        />
      ) : null}
      {revokeDevice !== undefined && revokeDevice.approval.state === 'approved' ? (
        <RevokeDeviceDialog
          api={api}
          device={revokeDevice}
          onClose={() => setDialog({ kind: 'none' })}
          onChanged={() => void refreshDevices()}
        />
      ) : null}
      {dialog.kind === 'create' ? (
        <CreateAgentDialog onClose={() => setDialog({ kind: 'none' })} onCreate={createAgent} />
      ) : null}
      {renameTarget !== undefined ? (
        <RenameDialog
          agent={renameTarget}
          onClose={() => setDialog({ kind: 'none' })}
          onRename={renameAgent}
        />
      ) : null}
      {terminateTarget !== undefined ? (
        <TerminateDialog
          agent={terminateTarget}
          onClose={() => setDialog({ kind: 'none' })}
          onTerminate={requestTerminate}
        />
      ) : null}
      {dialog.kind === 'workspace' && selected === undefined ? (
        <Modal title="设备不可用" onClose={() => setDialog({ kind: 'none' })}>
          <p className="sh-device-note">请先选择一个已批准且业务 active 的设备。</p>
        </Modal>
      ) : null}
    </div>
  )
}

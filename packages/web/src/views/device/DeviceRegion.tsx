/**
 * Device workspace region (WP10, DESIGN-v2 落地映射).
 *
 * Three areas: device column (approved + independent pending partition), the
 * main workspace (workspace header + terminal tabs), and the session info bar.
 * Device list polls every 5 s; the terminal polls at 250 ms only while visible.
 *
 * Operations (create/terminate) are owned here, independent of dialogs and of
 * the selected workspace: closing a dialog never cancels one, uncertain results
 * are never retried blindly, and a lost control projection (`OPERATION_NOT_FOUND`)
 * falls back to refreshing the session list.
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
  DeviceSshTargetView,
  DeviceV2View,
  WorkspaceSelectView,
  WorkspaceView,
} from '../../api/types'
import {
  authLabel,
  describeError,
  errorCodeOf,
  formatAge,
  formatBytes,
  formatPercent,
  isPathFailure,
  latestMetrics,
  metricsLabel,
  modelLabel,
  newRequestKey,
  percentageOf,
  phaseLabel,
  shortId,
  sshTargetLabel,
  toolOf,
} from './common'
import { EnrollDialog } from './EnrollDialog'
import { ErrorNotice } from './ErrorNotice'
import { Modal } from './Modal'
import { TerminalWorkspace, type AgentOperationCard } from './TerminalWorkspace'
import { WorkspacePicker } from './WorkspacePicker'

type DialogState =
  | { readonly kind: 'none' }
  | { readonly kind: 'enroll' }
  | { readonly kind: 'workspace' }
  | {
      readonly kind: 'details'
      readonly deviceId: string
      readonly notice?: string
      readonly openDeployment?: boolean
    }
  | { readonly kind: 'credential-clear'; readonly deviceId: string }
  | {
      readonly kind: 'credential-rotate'
      readonly deviceId: string
      readonly source?: 'required' | 'auth'
    }
  | { readonly kind: 'create' }
  | { readonly kind: 'rename'; readonly agentId: string }
  | { readonly kind: 'terminate'; readonly agentId: string }

export function DeviceRegion({ api }: { api: StarhiveApi }) {
  const [approved, setApproved] = useState<readonly DeviceV2View[]>([])
  const [pending, setPending] = useState<readonly DeviceV2View[]>([])
  const [selectedId, setSelectedId] = useState('')
  const [workspaces, setWorkspaces] = useState<readonly WorkspaceView[]>([])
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

  operationsRef.current = operations

  const selected = approved.find((device) => device.id === selectedId)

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
      setApproved(approvedRows)
      setPending(pendingRows)
      setListError(null)
      setSelectedId((current) => {
        if (current.length > 0 && approvedRows.some((device) => device.id === current)) return current
        return approvedRows[0]?.id ?? ''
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

  // Device change: reset the workspace binding. A remembered path is re-resolved
  // first (realpath/dev-ino), never trusted from stale local state.
  useEffect(() => {
    setWorkspace(null)
    setAgents([])
    setActiveId(undefined)
    setClosedIds(new Set())
    setObservedAt(undefined)
    setWarnings([])
    if (selectedId.length === 0) return
    let cancelled = false
    const restore = async (): Promise<void> => {
      try {
        const list = await api.workspacesList(selectedId)
        if (cancelled) return
        setWorkspaces(list.workspaces)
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
  }, [api, selectedId])

  // Workspace session list: 5 s refresh (only with a selected workspace).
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

  // Keep a valid active tab; prefer a managed running session.
  useEffect(() => {
    if (tabs.length === 0) {
      if (activeId !== undefined) setActiveId(undefined)
      return
    }
    if (activeId !== undefined && tabs.some((agent) => agent.id === activeId)) return
    const preferred =
      managedTabs.find((agent) => agent.state === 'running') ?? tabs[0]
    setActiveId(preferred?.id)
  }, [tabs, managedTabs, activeId])

  // Operation polling: independent of any dialog or workspace switch.
  const pendingKey = Object.values(operations)
    .filter((operation) => operation.status === 'pending')
    .map((operation) => operation.id)
    .sort()
    .join(',')

  useEffect(() => {
    if (pendingKey.length === 0) return
    let cancelled = false
    let timer: number | undefined
    const settle = (operation: AgentOperationCard, result: AgentOperationView): void => {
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
          updateOperation(operation.id, {
            status: 'succeeded',
            hint: `${created.agentKind} · ${created.displayName}`,
          })
        } else if (result.action === 'terminate') {
          setAgents((current) =>
            current.filter((agent) => agent.instanceId !== operation.instanceId),
          )
          updateOperation(operation.id, { status: 'succeeded', hint: '进程已确认退出' })
          void refreshAgents()
        } else {
          updateOperation(operation.id, { status: 'succeeded' })
        }
        return
      }
      if (result.status === 'failed') {
        updateOperation(operation.id, {
          status: 'failed',
          error: result.error?.message ?? 'operation failed',
        })
        return
      }
      if (result.status === 'uncertain') {
        updateOperation(operation.id, {
          status: 'uncertain',
          error: `${result.error?.message ?? '结果不确定'}；不要重复创建，先核对远端会话`,
        })
      }
    }

    const tick = async (): Promise<void> => {
      for (const operation of Object.values(operationsRef.current)) {
        if (operation.status !== 'pending') continue
        try {
          const result = await api.agentsV2Get(operation.id)
          if (cancelled) return
          settle(operation, result)
        } catch (caught) {
          if (cancelled) return
          if (errorCodeOf(caught) === 'OPERATION_NOT_FOUND') {
            updateOperation(operation.id, {
              status: 'lost',
              error: describeError(caught),
            })
            void refreshAgents()
          } else {
            updateOperation(operation.id, { error: describeError(caught) })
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
    setNotice(
      result.pathChanged ? '目录身份已更新，已切换到新的工作区记录' : null,
    )
  }

  const openWorkspacePicker = (): void => {
    if (selected === undefined) return
    if (!selected.online || !selected.dispatchable) {
      setNotice('设备未就绪（需 approved + active），暂不能选择目录')
      return
    }
    setDialog({ kind: 'workspace' })
  }

  const addOperation = (operation: AgentOperationCard): void => {
    setOperations((current) => {
      const next = { ...current, [operation.id]: operation }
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
      // instanceId/generation must come from the most recent discovery result.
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

  const renameAgent = async (agent: AgentSessionView, displayName: string): Promise<string | null> => {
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

  const detailDevice =
    dialog.kind === 'details'
      ? approved.find((device) => device.id === dialog.deviceId) ??
        pending.find((device) => device.id === dialog.deviceId) ??
        null
      : null
  const credentialDevice =
    dialog.kind === 'credential-clear' || dialog.kind === 'credential-rotate'
      ? approved.find((device) => device.id === dialog.deviceId) ??
        pending.find((device) => device.id === dialog.deviceId) ??
        null
      : null
  const openDevice = (deviceId: string, notice?: string, openDeployment = false): void => {
    setDialog({
      kind: 'details',
      deviceId,
      ...(notice === undefined ? {} : { notice }),
      ...(openDeployment ? { openDeployment: true } : {}),
    })
  }
  const renameTarget =
    dialog.kind === 'rename' ? agents.find((agent) => agent.id === dialog.agentId) : undefined
  const terminateTarget =
    dialog.kind === 'terminate' ? agents.find((agent) => agent.id === dialog.agentId) : undefined

  return (
    <div className="sh-device" data-device-region data-device-count={approved.length + pending.length}>
      <div className="sh-device-main">
        <header className="sh-device-workspace">
          <div className="sh-device-workspace-row">
            <div className="sh-device-workspace-title">
              <Icon id="device" size={16} />
              <h1 className="sh-device-truncate">{selected?.name ?? 'Device 工作区'}</h1>
              <span className="sh-badge" data-device-phase>
                {selected === undefined
                  ? '先选设备'
                  : `${selected.approval.state === 'approved' ? '已批准' : phaseLabel(selected)} · ${phaseLabel(selected)}`}
              </span>
            </div>
            {selected !== undefined ? (
              <button
                type="button"
                className="sh-icon-button"
                aria-label="当前设备详情"
                onClick={() => setDialog({ kind: 'details', deviceId: selected.id })}
              >
                <Icon id="more" size={15} />
              </button>
            ) : null}
          </div>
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
              {workspace?.displayPath ?? '选择工作目录后查看会话'}
            </span>
            <span aria-hidden="true">⌄</span>
          </button>
        </header>

        <div className="sh-device-body">
          {selected === undefined ? (
            <div className="sh-device-empty" data-device-empty>
              <h2>{loadingDevices ? '正在载入设备…' : '尚无已批准设备'}</h2>
              <p>
                {pending.length === 0
                  ? '在右侧注册设备；安装成功后仍需核对指纹并批准。'
                  : '有设备待审批，核对右侧 pending 分区的指纹后批准。'}
              </p>
              <button
                type="button"
                className="sh-button sh-button-primary"
                data-device-register
                onClick={() => setDialog({ kind: 'enroll' })}
              >
                <Icon id="plus" size={14} /> 注册设备
              </button>
            </div>
          ) : workspace === null ? (
            <div className="sh-device-empty" data-device-no-workspace>
              <h2>选择工作目录后查看会话</h2>
              <p>
                {selected.online && selected.dispatchable
                  ? '只列所选 workspace 的会话，不枚举全机 agents。'
                  : '设备尚未就绪（approved + active）；目录与终端暂不可用。'}
              </p>
              <button
                type="button"
                className="sh-button"
                data-device-choose-workspace
                disabled={!selected.online || !selected.dispatchable}
                onClick={openWorkspacePicker}
              >
                选择工作目录
              </button>
            </div>
          ) : (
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

      <aside className="sh-device-column" aria-label="设备列表">
        <div className="sh-device-column-head">
          <h2>
            设备 <small>{approved.length + pending.length}</small>
          </h2>
          <button
            type="button"
            className="sh-button"
            data-device-register
            onClick={() => setDialog({ kind: 'enroll' })}
          >
            <Icon id="plus" size={13} /> 注册
          </button>
        </div>
        {listError !== null ? (
          <p className="sh-device-error" data-device-list-error>
            {listError}
          </p>
        ) : null}
        <p className="sh-device-caption">已批准 · {approved.length}</p>
        {approved.length === 0 ? (
          <p className="sh-device-empty-line">尚无已批准设备</p>
        ) : (
          approved.map((device) => (
            <DeviceCard
              key={device.id}
              device={device}
              selected={device.id === selectedId}
              onSelect={() => setSelectedId(device.id)}
              onDetails={() => setDialog({ kind: 'details', deviceId: device.id })}
            />
          ))
        )}
        {pending.length > 0 ? (
          <>
            <div className="sh-device-pending-head">
              <span className="sh-device-caption">待审批</span>
              <span className="sh-badge">{pending.length}</span>
            </div>
            {pending.map((device) => (
              <PendingCard
                key={device.id}
                device={device}
                onDetails={() => setDialog({ kind: 'details', deviceId: device.id })}
              />
            ))}
          </>
        ) : null}
        <div className="sh-device-legend">
          CPU 为全部逻辑核心用量。内存含缓存；磁盘为 home 文件系统。
          <br />
          认证：已配置 / 待登录 / 未知。模型调用需单独验证。
          <br />
          在线、审批、部署、安装与认证分别展示。
        </div>
      </aside>

      {dialog.kind === 'enroll' ? (
        <EnrollDialog
          api={api}
          onClose={() => setDialog({ kind: 'none' })}
          onEnrolled={() => void refreshDevices()}
          onOpenDevice={(deviceId) => openDevice(deviceId, '已打开该 SSH 目标对应的已有设备。')}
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
      {detailDevice !== null ? (
        <DetailsDialog
          api={api}
          device={detailDevice}
          initialNotice={dialog.kind === 'details' ? dialog.notice : undefined}
          initialDeploymentId={
            dialog.kind === 'details' && dialog.openDeployment === true
              ? detailDevice.deployment.operationId
              : undefined
          }
          onClose={() => setDialog({ kind: 'none' })}
          onChanged={() => void refreshDevices()}
          onRequestClear={(deviceId) => setDialog({ kind: 'credential-clear', deviceId })}
          onRequestRotate={(deviceId) => setDialog({ kind: 'credential-rotate', deviceId })}
        />
      ) : null}
      {credentialDevice !== null && dialog.kind === 'credential-clear' ? (
        <CredentialClearDialog
          api={api}
          device={credentialDevice}
          onBack={() => openDevice(credentialDevice.id)}
          onChanged={() => void refreshDevices()}
          onCleared={() =>
            openDevice(credentialDevice.id, 'SSH 凭据已清除。需要部署时，请重新提供密码。')
          }
          onViewDeployment={() =>
            openDevice(credentialDevice.id, undefined, true)
          }
        />
      ) : null}
      {credentialDevice !== null && dialog.kind === 'credential-rotate' ? (
        <CredentialRotateDialog
          api={api}
          device={credentialDevice}
          onBack={() => openDevice(credentialDevice.id)}
          onChanged={() => void refreshDevices()}
          onSaved={() =>
            openDevice(
              credentialDevice.id,
              '密码已更新，尚未验证可用性。设备无需重新注册，请重试部署。',
            )
          }
        />
      ) : null}
      {dialog.kind === 'create' ? (
        <CreateAgentDialog
          onClose={() => setDialog({ kind: 'none' })}
          onCreate={createAgent}
        />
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
    </div>
  )
}

// ---------------------------------------------------------------------------
// device column
// ---------------------------------------------------------------------------

function MetricRow({
  label,
  percent,
  value,
  detail,
  muted,
}: {
  label: string
  percent: number | null
  value: string
  detail?: string
  muted?: boolean
}) {
  return (
    <div className="sh-device-metric" data-device-metric={label}>
      <div>
        <span>{label}</span> <strong>{value}</strong>
        {detail === undefined ? null : <small>{detail}</small>}
      </div>
      <div className="sh-device-bar" aria-hidden="true">
        {percent === null || muted === true ? null : (
          <i style={{ width: `${Math.max(0, Math.min(100, percent))}%` }} />
        )}
      </div>
    </div>
  )
}

function DeviceCard({
  device,
  selected,
  onSelect,
  onDetails,
}: {
  device: DeviceV2View
  selected: boolean
  onSelect: () => void
  onDetails: () => void
}) {
  const metrics = latestMetrics(device)
  const state = device.metrics.state
  const stale = state === 'stale'
  const offline = state === 'offline'
  const missing = state === 'missing'
  const cpu = metrics?.cpu
  const memory = metrics?.memory
  const disk = metrics?.disk
  const cpuValue =
    missing || offline || cpu === undefined || cpu.status !== 'ok'
      ? '—'
      : formatPercent(cpu.usedPercent)
  const cpuDetail =
    cpu === undefined || cpu.status === 'ok'
      ? undefined
      : cpu.status === 'warming'
        ? 'CPU 预热'
        : 'CPU 不可用'
  const memoryPercent =
    memory === undefined ? null : percentageOf(memory.usedBytes, memory.totalBytes)
  const diskPercent = disk === undefined ? null : percentageOf(disk.usedBytes, disk.totalBytes)
  const clamping = (value: number | null): number | null =>
    value === null ? null : Math.max(0, Math.min(100, value))
  const ready = device.connection.phase !== 'active'

  return (
    <article
      className={`sh-device-card${selected ? ' is-current' : ''}`}
      data-device-card={device.id}
      data-device-online={device.online ? 'true' : 'false'}
      data-device-metrics-state={state}
    >
      <button
        type="button"
        className="sh-device-pick"
        data-device-pick={device.id}
        aria-pressed={selected}
        onClick={onSelect}
      >
        <strong>{device.name}</strong>
        <span>
          <i className={`sh-device-dot${device.online ? '' : ' off'}`} />
          {phaseLabel(device)}
        </span>
      </button>
      <div className="sh-device-metrics">
        <MetricRow
          label="CPU"
          percent={clamping(cpu?.usedPercent ?? null)}
          value={cpuValue}
          detail={cpuDetail}
          muted={missing || offline || cpu?.status !== 'ok'}
        />
        <MetricRow
          label="内存"
          percent={clamping(memoryPercent)}
          value={
            missing || memory === undefined
              ? '—'
              : `${formatBytes(memory.usedBytes)} / ${formatBytes(memory.totalBytes)}`
          }
          muted={missing || offline || memory?.status !== 'ok'}
        />
        <MetricRow
          label="磁盘"
          percent={clamping(diskPercent)}
          value={
            missing || disk === undefined
              ? '—'
              : `${formatBytes(disk.usedBytes)} / ${formatBytes(disk.totalBytes)}`
          }
          detail={missing || disk === undefined ? undefined : disk.path}
          muted={missing || offline || disk?.status !== 'ok'}
        />
      </div>
      <div className="sh-device-metric-age" data-device-metrics-label>
        {metricsLabel(device.metrics)}
        {stale && device.metrics.latest !== null ? ` · ${formatAge(device.metrics.latest.ageMs)}` : ''}
      </div>
      <div className="sh-device-tools">
        {(['claude', 'codex'] as const).map((kind) => {
          const tool = toolOf(device, kind)
          return (
            <span key={kind} title={`${authLabel(tool, ready)}；${modelLabel(tool)}`}>
              <Icon id={tool?.installed === true ? 'status' : 'terminal'} size={12} /> {kind} ·{' '}
              {authLabel(tool, ready)} · {modelLabel(tool)}
            </span>
          )
        })}
      </div>
      <div className="sh-device-foot">
        {device.lastSeenAt === undefined
          ? '尚无心跳'
          : `心跳 · ${formatAge(Date.now() - new Date(device.lastSeenAt).getTime())}`}
        <div className="sh-device-foot-row">
          <span>内存含缓存 · 磁盘为 home</span>
          <button type="button" className="sh-link" data-device-details={device.id} onClick={onDetails}>
            详情
          </button>
        </div>
      </div>
    </article>
  )
}

function PendingCard({ device, onDetails }: { device: DeviceV2View; onDetails: () => void }) {
  return (
    <article className="sh-device-pending" data-device-pending={device.id}>
      <strong>{device.name}</strong>
      <p>已安装 · {phaseLabel(device)} · 待审批</p>
      <code className="sh-device-fingerprint" title={device.identity.spkiSha256 ?? '缺失'}>
        {device.identity.spkiSha256 ?? '缺少 SPKI 指纹'}
      </code>
      <p className="sh-device-mono">
        revision {device.approval.revision} · {device.approval.enrollmentId}
        <br />
        {device.approval.requestedAt}
      </p>
      <div className="sh-device-pending-actions">
        <button
          type="button"
          className="sh-button"
          data-device-approve-entry={device.id}
          onClick={onDetails}
        >
          核对并批准
        </button>
      </div>
    </article>
  )
}

// ---------------------------------------------------------------------------
// dialogs
// ---------------------------------------------------------------------------

function DetailsDialog({
  api,
  device,
  initialNotice,
  initialDeploymentId,
  onClose,
  onChanged,
  onRequestClear,
  onRequestRotate,
}: {
  api: StarhiveApi
  device: DeviceV2View
  initialNotice?: string
  initialDeploymentId?: string
  onClose: () => void
  onChanged: () => void
  onRequestClear: (deviceId: string) => void
  onRequestRotate: (deviceId: string) => void
}) {
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState<'approve' | 'reject' | 'revoke' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(initialNotice ?? null)
  const [deploymentId, setDeploymentId] = useState<string | null>(initialDeploymentId ?? null)
  const [retrying, setRetrying] = useState(false)
  const [retryError, setRetryError] = useState<unknown>(null)
  const metrics = latestMetrics(device)

  const act = async (action: 'approve' | 'reject' | 'revoke'): Promise<void> => {
    setError(null)
    setNotice(null)
    setBusy(action)
    try {
      if (action === 'approve') {
        if (device.identity.spkiSha256 === undefined) {
          throw new Error('缺少 SPKI 指纹，不能批准')
        }
        await api.devicesApprove({
          requestKey: newRequestKey('approve'),
          deviceId: device.id,
          expectedRevision: device.approval.revision,
          expectedFingerprint: device.identity.spkiSha256,
        })
        setNotice('已批准；等待设备连接 active 后才具备业务能力')
      } else {
        if (reason.trim().length === 0) throw new Error('请填写原因')
        const input = {
          requestKey: newRequestKey(action),
          deviceId: device.id,
          expectedRevision: device.approval.revision,
          reason: reason.trim(),
        }
        if (action === 'reject') await api.devicesReject(input)
        else await api.devicesRevoke(input)
        setNotice(action === 'reject' ? '已拒绝' : '已撤销')
      }
      onChanged()
    } catch (caught) {
      setError(describeError(caught))
      onChanged()
    } finally {
      setBusy(null)
    }
  }

  const retryDeployment = async (): Promise<void> => {
    const operationId = device.deployment.operationId
    if (operationId === undefined) return
    setRetrying(true)
    setRetryError(null)
    try {
      // Explicit user action: a new operation id starting from `probing`.
      const next = await api.deploymentsRetry(operationId, newRequestKey('retry'))
      setDeploymentId(next.id)
      setNotice('已重新开始部署（新操作，从探测开始）')
      onChanged()
    } catch (caught) {
      setRetryError(caught)
    } finally {
      setRetrying(false)
    }
  }

  return (
    <Modal title={`设备详情 · ${device.name}`} onClose={onClose} testId="details" wide>
      <dl className="sh-device-details">
        <dt>deviceId</dt>
        <dd className="sh-device-mono">{device.id}</dd>
        <dt>SSH 目标</dt>
        <dd className="sh-device-mono" data-device-ssh-target>
          {device.ssh === undefined ? '—' : sshTargetLabel(device.ssh)}
        </dd>
        <dt>审批</dt>
        <dd>
          {device.approval.state} · revision {device.approval.revision} · {device.approval.enrollmentId}
          <br />
          申请 {device.approval.requestedAt}
          {device.approval.decidedAt === undefined ? '' : ` · 决定 ${device.approval.decidedAt}`}
          {device.approval.reason === undefined ? '' : ` · ${device.approval.reason}`}
        </dd>
        <dt>证书序列</dt>
        <dd className="sh-device-mono">{device.identity.serial ?? '—'}</dd>
        <dt>连接</dt>
        <dd>
          {device.connection.phase} · {device.online ? '在线' : '离线'}
          {device.dispatchable ? ' · dispatchable' : ''}
        </dd>
        <dt>部署</dt>
        <dd>
          {device.deployment.state}
          {device.deployment.releaseDigest === undefined
            ? ''
            : ` · ${device.deployment.releaseDigest.slice(0, 16)}…`}
          {device.deployment.operationId === undefined ? '' : ` · ${device.deployment.operationId}`}
        </dd>
        <dt>指标</dt>
        <dd>
          {metricsLabel(device.metrics)}
          {metrics === null ? (
            ''
          ) : (
            <>
              <br />
              CPU {metrics.cpu.status} · {formatPercent(metrics.cpu.usedPercent)} · 内存{' '}
              {formatBytes(metrics.memory.usedBytes)}/{formatBytes(metrics.memory.totalBytes)} · 磁盘{' '}
              {formatBytes(metrics.disk.usedBytes)}/{formatBytes(metrics.disk.totalBytes)}
            </>
          )}
        </dd>
        <dt>工具链</dt>
        <dd>
          {device.tools.length === 0
            ? '—'
            : device.tools.map((tool) => (
                <div key={tool.kind} className="sh-device-mono">
                  {tool.kind} {tool.version ?? ''} · {tool.installed ? '已安装' : '未安装'} ·{' '}
                  {authLabel(tool, device.connection.phase !== 'active')} · {modelLabel(tool)}
                </div>
              ))}
        </dd>
      </dl>

      <IdentityColumns device={device} />
      <CredentialSection
        device={device}
        onClear={() => onRequestClear(device.id)}
        onRotate={() => onRequestRotate(device.id)}
      />

      {device.approval.state === 'pending' ? (
        <>
          <label className="sh-field">
            <span>拒绝原因（拒绝时必填）</span>
            <input value={reason} onChange={(event) => setReason(event.target.value)} />
          </label>
          <div className="sh-device-dialog-actions">
            <button
              type="button"
              className="sh-button sh-button-primary"
              data-device-approve
              disabled={busy !== null || device.identity.spkiSha256 === undefined}
              onClick={() => void act('approve')}
            >
              核对并批准（revision {device.approval.revision}）
            </button>
            <button
              type="button"
              className="sh-button"
              data-device-reject
              disabled={busy !== null}
              onClick={() => void act('reject')}
            >
              拒绝
            </button>
          </div>
          <p className="sh-device-note">
            批准会提交 expectedRevision 与 SPKI 指纹；任一不一致都返回冲突，不会盲目覆盖。
          </p>
        </>
      ) : null}

      {device.approval.state === 'approved' ? (
        <>
          <label className="sh-field">
            <span>撤销原因</span>
            <input value={reason} onChange={(event) => setReason(event.target.value)} />
          </label>
          <div className="sh-device-dialog-actions">
            <button
              type="button"
              className="sh-button"
              data-device-revoke
              disabled={busy !== null}
              onClick={() => void act('revoke')}
            >
              撤销设备
            </button>
          </div>
        </>
      ) : null}

      {device.deployment.operationId !== undefined ? (
        <div className="sh-device-dialog-actions">
          <button
            type="button"
            className="sh-link"
            data-device-open-deployment
            onClick={() => setDeploymentId(device.deployment.operationId ?? null)}
          >
            查看部署阶段
          </button>
          {device.deployment.state === 'failed' ? (
            <button
              type="button"
              className="sh-button"
              data-device-details-retry
              disabled={retrying}
              onClick={() => void retryDeployment()}
            >
              {retrying ? '重试中…' : '重试部署'}
            </button>
          ) : null}
        </div>
      ) : null}
      {retryError !== null ? <ErrorNotice error={retryError} /> : null}
      {notice !== null ? (
        <p className="sh-device-notice" data-device-details-notice>
          {notice}
        </p>
      ) : null}
      {error !== null ? (
        <p className="sh-device-error" data-device-details-error>
          {error}
        </p>
      ) : null}
      {deploymentId !== null ? (
        <DeploymentDialog
          api={api}
          operationId={deploymentId}
          onClose={() => setDeploymentId(null)}
          onChanged={onChanged}
          onRequestRotate={() => {
            setDeploymentId(null)
            onRequestRotate(device.id)
          }}
        />
      ) : null}
    </Modal>
  )
}

function FingerprintValue({
  label,
  value,
  kind,
}: {
  label: string
  value: string
  kind: 'hostkey' | 'spki'
}) {
  const [copied, setCopied] = useState(false)
  const [manual, setManual] = useState(false)
  const copy = async (): Promise<void> => {
    try {
      if (navigator.clipboard === undefined) throw new Error('clipboard unavailable')
      await navigator.clipboard.writeText(value)
      setCopied(true)
      setManual(false)
    } catch {
      // Non-secure context or permission denied: never claim a copy happened.
      setCopied(false)
      setManual(true)
    }
  }
  if (manual) {
    return (
      <div data-device-fingerprint={kind}>
        <code className="sh-device-copytext">{value}</code>
        <p className="sh-device-hint">当前浏览器无法自动复制，请选中完整指纹手动复制。</p>
      </div>
    )
  }
  return (
    <button
      type="button"
      className="sh-device-fingerprint-button"
      title={value}
      aria-label={`复制${label}`}
      data-device-fingerprint={kind}
      onClick={() => void copy()}
    >
      <span className="sh-device-mono">{value}</span>
      <span>{copied ? '已复制' : '复制'}</span>
    </button>
  )
}

function IdentityColumns({ device }: { device: DeviceV2View }) {
  const ssh = device.ssh
  const verified = ssh?.hostKeyVerified === true
  const hostKey = ssh?.hostKeyFingerprint
  const spki = device.identity.spkiSha256
  return (
    <div className="sh-device-identity">
      <article data-device-identity-hostkey data-device-hostkey-verified={verified ? 'true' : 'false'}>
        <div className="sh-device-identity-head">
          <h3>SSH host key 指纹</h3>
          <span className="sh-badge">{verified ? '已握手验证 · verified' : '未验证 · unverified'}</span>
        </div>
        {hostKey === undefined ? (
          <div className="sh-device-target" data-device-hostkey-empty>
            — 尚未记录
          </div>
        ) : (
          <FingerprintValue label=" SSH host key 指纹" value={hostKey} kind="hostkey" />
        )}
        <p>
          {verified
            ? '首次实际 SSH 握手记录（TOFU）；后续连接须匹配。'
            : '只有实际 SSH 握手成功后才标记 verified；保存密码或批准不会推导该标记。'}
        </p>
      </article>
      <article data-device-identity-spki>
        <div className="sh-device-identity-head">
          <h3>设备证书 mTLS SPKI</h3>
          <span className="sh-badge">{spki === undefined ? '尚无证书' : '证书公钥摘要'}</span>
        </div>
        {spki === undefined ? (
          <div className="sh-device-target" data-device-spki>
            — 尚未签发
          </div>
        ) : (
          <div data-device-spki>
            <FingerprintValue label="设备证书 mTLS SPKI" value={spki} kind="spki" />
          </div>
        )}
        <p>用于设备与控制面的 mTLS 身份核对，审批时单独校验。</p>
      </article>
    </div>
  )
}

function CredentialSection({
  device,
  onClear,
  onRotate,
}: {
  device: DeviceV2View
  onClear: () => void
  onRotate: () => void
}) {
  const ssh = device.ssh
  if (ssh === undefined) {
    return (
      <div className="sh-device-credential" data-device-credential-state="unrecorded">
        <h3>SSH 凭据</h3>
        <p>未记录 SSH 目标，无法提供密码凭据。</p>
      </div>
    )
  }
  if (ssh.authMode !== 'password') {
    return (
      <div className="sh-device-credential" data-device-credential-state="key">
        <h3>SSH 凭据</h3>
        <p>密钥认证 · 不保存密码。</p>
      </div>
    )
  }
  const saved = ssh.credentialRevision !== undefined
  return (
    <div
      className="sh-device-credential"
      data-device-credential-state={saved ? 'saved' : 'missing'}
    >
      <div className="sh-device-credential-row">
        <div>
          <h3>SSH 凭据</h3>
          <p>
            {saved
              ? `已保存 · revision ${ssh.credentialRevision} · 页面不展示或回填密码`
              : '未保存 · 部署前需重新提供密码'}
          </p>
        </div>
        {saved ? (
          <button
            type="button"
            className="sh-button"
            data-device-credential-clear
            onClick={onClear}
          >
            清除 SSH 凭据
          </button>
        ) : (
          <button
            type="button"
            className="sh-button"
            data-device-credential-rotate
            onClick={onRotate}
          >
            重新提供密码
          </button>
        )}
      </div>
    </div>
  )
}

function CredentialClearDialog({
  api,
  device,
  onBack,
  onChanged,
  onCleared,
  onViewDeployment,
}: {
  api: StarhiveApi
  device: DeviceV2View
  onBack: () => void
  onChanged: () => void
  onCleared: () => void
  onViewDeployment: () => void
}) {
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const blocked = error !== null && errorCodeOf(error) === 'OPERATION_BUSY'

  const confirm = async (): Promise<void> => {
    if (saving || blocked) return
    setSaving(true)
    setError(null)
    try {
      await api.devicesCredentialsClear(device.id)
      onChanged()
      onCleared()
    } catch (caught) {
      setError(caught)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      title="清除 SSH 凭据？"
      onClose={onBack}
      testId="credential-clear"
      initialFocus="[data-device-clear-cancel]"
      footer={
        <>
          <button type="button" className="sh-button" data-device-clear-cancel onClick={onBack}>
            取消
          </button>
          <button
            type="button"
            className="sh-button sh-button-primary"
            data-device-clear-confirm
            disabled={saving || blocked}
            onClick={() => void confirm()}
          >
            {saving ? '清除中…' : '清除 SSH 凭据'}
          </button>
        </>
      }
    >
      <p className="sh-device-note">
        将清除为此设备保存的 SSH 密码。后续部署需重新提供密码。
      </p>
      <div className="sh-device-target">
        <strong>{device.name}</strong>
        <br />
        <span className="sh-device-mono">
          {device.id}
          <br />
          {device.ssh === undefined ? '—' : sshTargetLabel(device.ssh)}
        </span>
      </div>
      <p className="sh-device-note">
        设备注册、SSH 主机密钥记录与 mTLS 身份仍保留。此操作不会撤销设备。
      </p>
      {error !== null ? (
        <ErrorNotice
          error={error}
          action={
            blocked ? (
              <button
                type="button"
                className="sh-button"
                data-device-clear-view-deployment
                onClick={onViewDeployment}
              >
                查看部署进度
              </button>
            ) : undefined
          }
        />
      ) : null}
    </Modal>
  )
}

function CredentialRotateDialog({
  api,
  device,
  onBack,
  onChanged,
  onSaved,
}: {
  api: StarhiveApi
  device: DeviceV2View
  onBack: () => void
  onChanged: () => void
  onSaved: () => void
}) {
  const [password, setPassword] = useState('')
  const [saving, setSaving] = useState(false)
  const [fieldError, setFieldError] = useState<string | null>(null)
  const [failure, setFailure] = useState<unknown>(null)

  const save = async (): Promise<void> => {
    if (saving) return
    if (password.length === 0 || /[\0\r\n]/.test(password)) {
      setFieldError('请输入 SSH 密码。')
      return
    }
    setSaving(true)
    setFieldError(null)
    setFailure(null)
    // Clear the input/state before awaiting; a failure never refills it.
    setPassword('')
    try {
      await api.devicesCredentialsSet({
        requestKey: newRequestKey('credential'),
        deviceId: device.id,
        password,
      })
      onChanged()
      onSaved()
    } catch (caught) {
      setFailure(caught)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      title="重新提供密码"
      onClose={onBack}
      testId="credential-rotate"
      initialFocus="[data-device-rotate-password]"
      footer={
        <>
          <button type="button" className="sh-button" onClick={onBack}>
            取消
          </button>
          <button
            type="button"
            className="sh-button sh-button-primary"
            data-device-rotate-submit
            disabled={saving}
            onClick={() => void save()}
          >
            {saving ? '保存中…' : '保存密码'}
          </button>
        </>
      }
    >
      <p className="sh-device-note">为现有设备更新 SSH 密码，设备 ID 与目标保持不变。</p>
      <div className="sh-device-target">
        <strong>{device.name}</strong>
        <br />
        <span className="sh-device-mono" data-device-rotate-target>
          {device.id}
          <br />
          {device.ssh === undefined ? '—' : sshTargetLabel(device.ssh)}
        </span>
      </div>
      <div className="sh-device-field">
        <label htmlFor="device-rotate-password">新的 SSH 密码</label>
        <input
          id="device-rotate-password"
          data-device-rotate-password
          type="password"
          autoComplete="new-password"
          value={password}
          disabled={saving}
          placeholder="输入当前有效的 SSH 密码"
          aria-invalid={fieldError === null ? undefined : true}
          aria-describedby="device-rotate-password-hint device-rotate-password-error"
          onChange={(event) => setPassword(event.target.value)}
        />
        <span className="sh-device-hint" id="device-rotate-password-hint">
          保存密码不会更改远端账户密码；下次部署时验证是否可用。
        </span>
        <span className="sh-device-validation" id="device-rotate-password-error" aria-live="polite">
          {fieldError ?? ''}
        </span>
      </div>
      <p className="sh-device-note">保存后返回设备详情，再由你重试原部署。</p>
      {failure !== null ? <ErrorNotice error={failure} /> : null}
    </Modal>
  )
}

const DEPLOY_PHASES = [
  'probing',
  'staging',
  'verifying',
  'installing',
  'activating',
  'awaiting_connection',
] as const

/** Failures whose recovery path is re-entering the password for this device. */
const ROTATE_ERROR_CODES: ReadonlySet<string> = new Set([
  'AUTH_FAILED',
  'SSH_AUTH_FAILED',
  'CREDENTIAL_REQUIRED',
  'CREDENTIAL_CORRUPT',
  'CREDENTIAL_KEY_UNAVAILABLE',
  'SSH_PASS_UNAVAILABLE',
])

function DeploymentDialog({
  api,
  operationId,
  onClose,
  onChanged,
  onRequestRotate,
}: {
  api: StarhiveApi
  operationId: string
  onClose: () => void
  onChanged: () => void
  onRequestRotate: () => void
}) {
  const [operation, setOperation] = useState<DeploymentOperationView | null>(null)
  const [trackedId, setTrackedId] = useState(operationId)
  const [error, setError] = useState<unknown>(null)
  const [retrying, setRetrying] = useState(false)

  useEffect(() => {
    let cancelled = false
    let timer: number | undefined
    const tick = async (): Promise<void> => {
      try {
        const next = await api.deploymentsGet(trackedId)
        if (cancelled) return
        setOperation(next)
        if (next.state === 'failed' || next.state === 'succeeded' || next.state === 'awaiting_connection') {
          onChanged()
          return
        }
        timer = window.setTimeout(() => void tick(), 700)
      } catch (caught) {
        if (!cancelled) setError(caught)
      }
    }
    void tick()
    return () => {
      cancelled = true
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [api, trackedId, onChanged])

  const retry = async (): Promise<void> => {
    setRetrying(true)
    setError(null)
    try {
      const next = await api.deploymentsRetry(trackedId, newRequestKey('retry'))
      setOperation(next)
      setTrackedId(next.id)
      onChanged()
    } catch (caught) {
      setError(caught)
    } finally {
      setRetrying(false)
    }
  }

  const currentIndex = operation?.phase === undefined ? -1 : DEPLOY_PHASES.indexOf(operation.phase as never)

  return (
    <Modal title="部署阶段" onClose={onClose} testId="deployment" wide>
      <p className="sh-device-note">
        {operationId} · {operation?.state ?? '加载中'}
        {operation?.phase === undefined ? '' : ` / ${operation.phase}`}
      </p>
      <ol className="sh-device-steps">
        {DEPLOY_PHASES.map((phase, index) => {
          const step = operation?.steps.find((item) => item.name === phase)
          const state =
            step?.state === 'failed'
              ? 'failed'
              : step?.state === 'succeeded'
                ? 'succeeded'
                : operation?.state === 'failed' && index === DEPLOY_PHASES.length - 1 && currentIndex < index
                  ? 'pending'
                  : currentIndex === index
                    ? 'running'
                    : currentIndex > index
                      ? 'succeeded'
                      : 'pending'
          return (
            <li key={phase} className={state} data-device-deploy-phase={phase} data-state={state}>
              <span className="sh-device-step-number" aria-hidden="true" />
              <span>{phase}</span>
              <small>{state}</small>
            </li>
          )
        })}
      </ol>
      {operation?.error !== undefined ? (
        <div data-device-deploy-error>
          <ErrorNotice
            code={operation.error.code}
            action={
              ROTATE_ERROR_CODES.has(operation.error.code) ? (
                <button
                  type="button"
                  className="sh-button"
                  data-device-deploy-rotate
                  onClick={onRequestRotate}
                >
                  重新提供密码
                </button>
              ) : undefined
            }
          />
        </div>
      ) : null}
      {operation?.state === 'failed' ? (
        <div className="sh-device-dialog-actions">
          <button
            type="button"
            className="sh-button sh-button-primary"
            data-device-deploy-retry
            disabled={retrying}
            onClick={() => void retry()}
          >
            {retrying ? '重试中…' : '重试（先 probe）'}
          </button>
        </div>
      ) : null}
      {error !== null ? <ErrorNotice error={error} /> : null}
    </Modal>
  )
}

function CreateAgentDialog({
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

function RenameDialog({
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

function TerminateDialog({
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

/**
 * Device terminal workspace (WP10, split in WP13).
 *
 * The attachment controller lives in `useTerminalAttachment`; the tab strip and
 * xterm panel are presentational siblings. This module keeps the splitter,
 * session actions and info bar. Closing a tab only detaches the view.
 *
 * @module @starhive/web/views/device/TerminalWorkspace
 */
import { useEffect, useRef, useState } from 'react'
import { Icon } from '@starhive/web-icons'
import type { StarhiveApi } from '../../api/client'
import type { AgentSessionView, DeviceV2View, WorkspaceView } from '../../api/types'
import { shortId } from './common'
import { TerminalTabs } from './TerminalTabs'
import { TerminalXtermView } from './TerminalXtermView'
import { useTerminalAttachment } from './useTerminalAttachment'

const MIN_TERMINAL_PX = 160
const MIN_INFO_PX = 102
const MAX_INFO_PX = 300

/** One lifecycle operation held independently of any dialog (MAJOR-2). */
export interface AgentOperationCard {
  readonly id: string
  readonly kind: 'create' | 'terminate'
  readonly label: string
  readonly status: 'pending' | 'succeeded' | 'failed' | 'uncertain' | 'lost'
  readonly instanceId: string
  readonly error?: string
  readonly hint?: string
}

export interface TerminalWorkspaceProps {
  readonly api: StarhiveApi
  readonly device: DeviceV2View
  readonly workspace: WorkspaceView
  readonly tabs: readonly AgentSessionView[]
  readonly activeId: string | undefined
  readonly onActivate: (agentId: string) => void
  readonly onCloseTab: (agentId: string) => void
  readonly onCreate: () => void
  readonly onRename: (agent: AgentSessionView) => void
  readonly onTerminate: (agent: AgentSessionView) => void
  readonly onRequestWorkspace: () => void
  readonly onRefreshAgents: () => void
  readonly operations: readonly AgentOperationCard[]
  readonly onDismissOperation: (operationId: string) => void
  readonly resetKey: string
}

export function TerminalWorkspace({
  api,
  device,
  workspace,
  tabs,
  activeId,
  onActivate,
  onCloseTab,
  onCreate,
  onRename,
  onTerminate,
  onRequestWorkspace,
  onRefreshAgents,
  operations,
  onDismissOperation,
  resetKey,
}: TerminalWorkspaceProps) {
  const active = tabs.find((tab) => tab.id === activeId)
  const [infoHeight, setInfoHeight] = useState(132)
  const [maximized, setMaximized] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)

  const stageRef = useRef<HTMLDivElement | null>(null)
  const draggingRef = useRef<{ startY: number; startHeight: number } | null>(null)

  const attachment = useTerminalAttachment({
    api,
    deviceId: device.id,
    workspaceId: workspace.id,
    active,
    resetKey,
  })
  const {
    status,
    notice,
    setNotice,
    error,
    gap,
    owner,
    permissions,
    cursorVisible,
    hostRef,
    termRef,
    generationRef,
    inputGenerationRef,
    sendResize,
    fitLocal,
    acquire,
    release,
    copySelection,
  } = attachment

  // ResizeObserver: fit locally always; remote resize only for the controller.
  useEffect(() => {
    const host = hostRef.current
    if (host === null) return
    const observer = new ResizeObserver(() => {
      fitLocal()
      if (owner && permissions?.resize === true) sendResize()
    })
    observer.observe(host)
    return () => observer.disconnect()
  }, [hostRef, fitLocal, owner, permissions?.resize, sendResize])

  // Splitter pointer + keyboard.
  useEffect(() => {
    const onMove = (event: PointerEvent): void => {
      const drag = draggingRef.current
      if (drag === null) return
      const stage = stageRef.current
      const height = stage?.getBoundingClientRect().height ?? 600
      const maxInfo = Math.max(MIN_INFO_PX, Math.min(MAX_INFO_PX, height - MIN_TERMINAL_PX))
      const next = Math.round(drag.startHeight + (drag.startY - event.clientY))
      setInfoHeight(Math.max(MIN_INFO_PX, Math.min(maxInfo, next)))
    }
    const onUp = (): void => {
      draggingRef.current = null
      document.body.style.userSelect = ''
      document.body.style.cursor = ''
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
  }, [])

  const onSplitterKey = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
    event.preventDefault()
    const stage = stageRef.current
    const height = stage?.getBoundingClientRect().height ?? 600
    const maxInfo = Math.max(MIN_INFO_PX, Math.min(MAX_INFO_PX, height - MIN_TERMINAL_PX))
    const delta = event.key === 'ArrowUp' ? 16 : -16
    setInfoHeight((current) => Math.max(MIN_INFO_PX, Math.min(maxInfo, current + delta)))
  }

  const activeTool =
    active === undefined ? undefined : device.tools.find((tool) => tool.kind === active.agentKind)
  const readOnly = active !== undefined && active.ownership !== 'managed'
  const canType = owner && permissions?.input === true && status === 'attached'
  const inputState = readOnly
    ? '外部只读'
    : status !== 'attached'
      ? status === 'attaching'
        ? '连接中'
        : '未连接'
      : owner
        ? '当前浏览器控制输入'
        : '观察模式'
  const disabledReason = readOnly
    ? '外部会话为只读镜像，不能取得控制'
    : permissions?.input !== true
      ? '后端未授予输入权限'
      : status !== 'attached'
        ? '终端未连接'
        : undefined

  return (
    <section
      ref={stageRef}
      className={`sh-device-terminal${maximized ? ' is-max' : ''}`}
      data-device-terminal
      data-device-input-state={owner ? 'owner' : 'observer'}
      data-device-terminal-status={status}
    >
      <div className="sh-device-toolbar" data-device-toolbar>
        <TerminalTabs
          tabs={tabs}
          activeId={activeId}
          onActivate={onActivate}
          onCloseTab={onCloseTab}
          onCreate={onCreate}
          createBlocked={operations.some((op) => op.kind === 'create' && op.status === 'pending')}
        />
        <div className="sh-device-tools">
          <span className="sh-device-input-state" data-device-input-control-state>
            {inputState}
          </span>
          <button
            type="button"
            className="sh-button sh-device-control-button"
            data-device-control={owner ? 'release' : 'acquire'}
            title={owner ? '释放输入控制（断开附件，重新以观察模式连接）' : disabledReason ?? '取得输入控制'}
            disabled={readOnly || status !== 'attached' || permissions?.input !== true}
            onClick={() => (owner ? void release() : void acquire())}
          >
            {owner ? '释放控制' : '取得控制'}
          </button>
          <button
            type="button"
            className="sh-button"
            data-device-copy
            title="复制终端选区（Shift 拖动选择）"
            onClick={() => void copySelection()}
          >
            <Icon id="copy" size={13} /> 复制
          </button>
          <button
            type="button"
            className="sh-button"
            data-device-maximize
            aria-pressed={maximized}
            onClick={() => setMaximized((value) => !value)}
          >
            {maximized ? '恢复' : '最大化'}
          </button>
          <div className="sh-device-menu-host">
            <button
              type="button"
              className="sh-icon-button"
              aria-label="会话操作"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen((value) => !value)}
            >
              <Icon id="more" size={15} />
            </button>
            {menuOpen ? (
              <div className="sh-menu sh-device-session-menu" role="menu" aria-label="会话操作">
                <button
                  type="button"
                  role="menuitem"
                  disabled={active === undefined || readOnly || active.permissions.rename !== true}
                  onClick={() => {
                    setMenuOpen(false)
                    if (active !== undefined) onRename(active)
                  }}
                >
                  重命名展示别名
                </button>
                <button
                  type="button"
                  role="menuitem"
                  data-device-terminate
                  disabled={active === undefined || readOnly || active.permissions.terminate !== true}
                  onClick={() => {
                    setMenuOpen(false)
                    if (active !== undefined) onTerminate(active)
                  }}
                >
                  终止会话…
                </button>
              </div>
            ) : null}
          </div>
        </div>
      </div>

      {operations.length > 0 ? (
        <div className="sh-device-ops" data-device-operations aria-live="polite">
          {operations.map((operation) => (
            <div key={operation.id} className="sh-device-op" data-device-operation={operation.id}>
              <strong>
                {operation.kind === 'create' ? '创建会话' : '终止会话'} · {operation.label}
              </strong>
              <span className={`sh-badge sh-badge-${operation.status}`}>{operation.status}</span>
              <small data-device-operation-error={operation.error ?? ''}>
                {operation.error ?? operation.hint ?? `实例 ${shortId(operation.instanceId)}`}
              </small>
              {operation.status === 'pending' ? null : (
                <button
                  type="button"
                  className="sh-link"
                  onClick={() => onDismissOperation(operation.id)}
                >
                  关闭结果
                </button>
              )}
            </div>
          ))}
        </div>
      ) : null}

      <TerminalXtermView
        hostRef={hostRef}
        active={active}
        status={status}
        error={error}
        readOnly={readOnly}
        tabsEmpty={tabs.length === 0}
      />

      <div
        className="sh-device-splitter"
        role="separator"
        tabIndex={0}
        aria-orientation="horizontal"
        aria-label="调整终端与会话信息高度，上下键每次 16 像素"
        aria-controls="sh-device-session-info"
        aria-valuemin={MIN_INFO_PX}
        aria-valuemax={MAX_INFO_PX}
        aria-valuenow={infoHeight}
        aria-valuetext={`会话信息 ${infoHeight} 像素`}
        data-device-splitter
        onKeyDown={onSplitterKey}
        onPointerDown={(event) => {
          draggingRef.current = { startY: event.clientY, startHeight: infoHeight }
          document.body.style.userSelect = 'none'
          document.body.style.cursor = 'ns-resize'
        }}
      />

      <section
        id="sh-device-session-info"
        className="sh-device-info"
        style={{ height: `${infoHeight}px` }}
        data-device-session-info
      >
        <div className="sh-device-info-head">
          <strong>会话信息</strong>
          <div className="sh-device-info-actions">
            <button type="button" className="sh-link" data-device-refresh onClick={onRefreshAgents}>
              刷新会话
            </button>
            <button type="button" className="sh-link" data-device-change-workspace onClick={onRequestWorkspace}>
              切换目录
            </button>
            <button type="button" className="sh-link" data-device-copy-info onClick={() => void copySelection()}>
              复制选区
            </button>
          </div>
        </div>
        <dl className="sh-device-facts">
          <dt>设备 / 目录</dt>
          <dd className="sh-device-mono">
            {device.name} · {workspace.displayPath || workspace.canonicalPath}
          </dd>
          <dt>Agent</dt>
          <dd className="sh-device-mono">
            {active === undefined
              ? '—'
              : `${active.agentKind} · ${active.state} · ${active.ownership}${
                  activeTool?.version === undefined ? '' : ` · v${activeTool.version}`
                }`}
          </dd>
          <dt>认证</dt>
          <dd>
            {activeTool === undefined
              ? '—'
              : `${activeTool.authState === 'configured' ? '已配置' : activeTool.authState === 'login_required' ? '待登录' : '未知'} · ${
                  activeTool.modelConnectivity === 'verified' ? '模型已验证' : '模型调用未验证'
                }`}
          </dd>
          <dt>输入控制</dt>
          <dd data-device-info-input>
            {readOnly
              ? '外部只读，不接受输入'
              : owner
                ? '当前浏览器（你）'
                : status === 'attached'
                  ? '观察模式'
                  : '连接中断，不接受输入'}
            {gap === null ? '' : ` · 历史快照有缺口 ${gap.fromSeq}-${gap.toSeq}`}
          </dd>
          <dt>连接</dt>
          <dd>
            {status} · generation {generationRef.current} · inputGeneration{' '}
            {inputGenerationRef.current}
            {canType ? ' · 可输入' : ''}
          </dd>
        </dl>
        {notice !== null ? (
          <p className="sh-device-notice" data-device-notice aria-live="polite">
            {notice}
            <button type="button" className="sh-link" onClick={() => setNotice(null)}>
              知道了
            </button>
          </p>
        ) : null}
        {cursorVisible ? <span className="sh-sr-only">终端已有选区，可显式复制</span> : null}
      </section>
    </section>
  )
}

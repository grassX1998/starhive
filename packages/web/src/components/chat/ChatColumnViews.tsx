import type { ChatEngine, DeviceSummary } from '@starhive/protocol'
import type { ReactNode } from 'react'

import {
  CHAT_COLUMN_UI,
  CHAT_ENGINE_DESCRIPTION,
  CHAT_UI,
  KIND_LABEL,
  TASK_UI,
  deviceCapAvailable,
} from '../../copy'
import { Icon } from '../../icons'
import { Modal } from '../Modal'
import {
  MANAGED_CHAT_ENGINES,
  engineState,
  engineStateHint,
  pickerEngines,
} from './chatCache'

export function EnginePickerButton(props: {
  engine: ChatEngine
  device: DeviceSummary | undefined
  ready: boolean
  creating: ChatEngine | null
  inMenu: boolean
  disabledByCap: boolean
  onCreate: (engine: ChatEngine) => void
}): ReactNode {
  const state = engineState(props.device, props.engine)
  const disabled = props.disabledByCap || !props.ready || state !== 'ready' || props.creating !== null
  const hint = props.disabledByCap
    ? CHAT_UI.oldDeviceTitle
    : state === 'ready'
      ? props.ready
        ? CHAT_ENGINE_DESCRIPTION[props.engine]
        : CHAT_UI.offlineBar
      : engineStateHint(state, props.engine)
  if (props.inMenu) {
    return (
      <button
        key={props.engine}
        type="button"
        role="menuitem"
        className="mi"
        disabled={disabled}
        title={hint}
        onClick={() => props.onCreate(props.engine)}
      >
        <Icon name={props.engine} />
        {KIND_LABEL[props.engine]}
        {state === 'ready' ? null : <small>{engineStateHint(state, props.engine)}</small>}
      </button>
    )
  }
  return (
    <button
      key={props.engine}
      type="button"
      className="ecard"
      disabled={disabled}
      title={hint}
      onClick={() => props.onCreate(props.engine)}
    >
      <Icon name={props.engine} />
      {KIND_LABEL[props.engine]}
      {state === 'ready' ? null : <small>{engineStateHint(state, props.engine)}</small>}
    </button>
  )
}

export function ChatCollapsedRail(props: {
  engine: ChatEngine
  sidebarVisible: boolean
  pending: boolean
  onShowSidebar: () => void
  onExpand: () => void
}): ReactNode {
  return (
    <aside className="chat-col rail" style={{ width: 36 }} aria-label={CHAT_COLUMN_UI.label}>
      {props.sidebarVisible ? null : (
        <button
          type="button"
          className="ib"
          title={CHAT_COLUMN_UI.label}
          aria-label="显示侧栏"
          onClick={props.onShowSidebar}
        >
          <Icon name="side" />
        </button>
      )}
      <button
        type="button"
        className="ib rail-expand"
        title={CHAT_COLUMN_UI.expand}
        aria-label={CHAT_COLUMN_UI.expand}
        onClick={props.onExpand}
      >
        <Icon name={props.engine} />
        {props.pending ? <span className="dot warn pulse rail-dot" aria-hidden="true" /> : null}
      </button>
    </aside>
  )
}

export function ChatOldDeviceEmpty(props: {
  deviceId: string
  device: DeviceSummary | undefined
  onOpenUpdates: () => void
  onDeviceUpdate: (deviceId: string, version: string) => void
}): ReactNode {
  const update = props.device?.updateAvailable
  return (
    <div className="cempty">
      <div className="oldcard">
        <Icon name="agy" />
        <b>{CHAT_UI.oldDeviceTitle}</b>
        <p>{CHAT_UI.oldDeviceBody}</p>
        <button
          type="button"
          className="btn sm pri"
          onClick={() => {
            if (update === undefined) props.onOpenUpdates()
            else props.onDeviceUpdate(props.deviceId, update.version)
          }}
        >
          {update === undefined ? CHAT_UI.viewUpdates : CHAT_UI.updateTo(update.version)}
        </button>
      </div>
    </div>
  )
}

export function ChatEmptyPicker(props: {
  device: DeviceSummary | undefined
  projectPath: string
  ready: boolean
  loaded: boolean
  creating: ChatEngine | null
  enabledEngines?: ReadonlySet<ChatEngine>
  onCreateChat: (engine: ChatEngine) => void
  onStartTaskDraft?: () => void
  onOpenEngineSettings: () => void
}): ReactNode {
  const engines = pickerEngines(props.device, props.enabledEngines)
  const notReady = MANAGED_CHAT_ENGINES.filter(
    engine =>
      (props.enabledEngines === undefined || props.enabledEngines.has(engine)) &&
      engineState(props.device, engine) !== 'ready',
  )
  const gitCapable = deviceCapAvailable(props.device, 'git')
  return (
    <div className="cempty">
      <Icon name={engines[0] ?? 'agy'} />
      <b>{CHAT_COLUMN_UI.emptyTitle}</b>
      {props.onStartTaskDraft !== undefined && gitCapable && engines.length > 0 ? (
        <button
          type="button"
          className="btn sm pri"
          disabled={!props.ready || props.creating !== null}
          onClick={props.onStartTaskDraft}
        >
          <Icon name="worktree" />
          {TASK_UI.newTaskEmptyBtn}
        </button>
      ) : null}
      {engines.length === 0 ? (
        <p>当前设备未启用任何 Agent，请在 Agent 配置中为该设备启用。</p>
      ) : (
        <div className="ecards">
          {engines.map(engine => (
            <EnginePickerButton
              key={engine}
              engine={engine}
              device={props.device}
              ready={props.ready}
              creating={props.creating}
              inMenu={false}
              disabledByCap={false}
              onCreate={props.onCreateChat}
            />
          ))}
        </div>
      )}
      <p>{CHAT_COLUMN_UI.emptyHint(props.projectPath)}</p>
      {engines.length === 0 || notReady.length > 0 ? (
        <button type="button" className="btn sm" onClick={props.onOpenEngineSettings}>
          {CHAT_UI.openEngineSettings}
        </button>
      ) : null}
      {props.loaded ? null : <p>{CHAT_UI.engineInstallingHint}</p>}
    </div>
  )
}

export function ChatArchiveConfirmModal(props: {
  label: string
  runningSubagents?: number
  runningBgTasks?: number
  archiving: boolean
  onCancel: () => void
  onConfirm: () => void
}): ReactNode {
  return (
    <Modal
      label={CHAT_UI.historyArchiveConfirmTitle}
      onClose={() => {
        if (!props.archiving) props.onCancel()
      }}
    >
      <div className="dh">
        <h2>{CHAT_UI.historyArchiveConfirmTitle}</h2>
        <button
          type="button"
          className="ib"
          disabled={props.archiving}
          aria-label="关闭"
          onClick={props.onCancel}
        >
          <Icon name="x" />
        </button>
      </div>
      <div className="db">
        <p style={{ margin: 0 }}>
          {CHAT_UI.historyArchiveConfirmBody(
            props.label,
            props.runningSubagents ?? 0,
            props.runningBgTasks ?? 0,
          )}
        </p>
      </div>
      <div className="df">
        <button type="button" className="btn" disabled={props.archiving} onClick={props.onCancel}>
          {CHAT_UI.historyArchiveConfirmCancel}
        </button>
        <button
          type="button"
          className="btn danger"
          disabled={props.archiving}
          onClick={props.onConfirm}
        >
          {props.archiving ? <span className="spin" /> : null}
          {CHAT_UI.historyArchiveConfirmAction}
        </button>
      </div>
    </Modal>
  )
}

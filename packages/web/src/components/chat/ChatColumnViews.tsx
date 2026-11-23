import type { ChatEngine, DeviceSummary, SessionKind } from '@starhive/protocol'
import type { ReactNode } from 'react'

import {
  CHAT_COLUMN_UI,
  CHAT_ENGINE_DESCRIPTION,
  CHAT_UI,
  KIND_LABEL,
  SHELL_UI,
  sessionKindAvailable,
} from '../../copy'
import { Icon } from '../../icons'
import { Modal } from '../Modal'
import {
  CHAT_TERMINAL_KINDS,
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

export function TerminalMenuSection(props: {
  projectName: string
  device: DeviceSummary | undefined
  canWriteTerminal: boolean
  onCreateTerminal?: (kind: SessionKind) => void
  onCloseMenus: () => void
}): ReactNode {
  if (props.onCreateTerminal === undefined) return null
  return (
    <>
      <div className="msep" />
      <div className="mg">{CHAT_UI.newTerminalChatInProject(props.projectName)}</div>
      {CHAT_TERMINAL_KINDS.map(kind => {
        const installed = sessionKindAvailable(props.device, kind)
        return (
          <button
            key={`term-${kind}`}
            type="button"
            role="menuitem"
            className="mi"
            disabled={!props.canWriteTerminal || !installed}
            onClick={() => {
              props.onCloseMenus()
              props.onCreateTerminal?.(kind)
            }}
          >
            <Icon name={kind} />
            {SHELL_UI.create(KIND_LABEL[kind])}
            {installed ? <span className="ckind">{CHAT_UI.terminalModeBadge}</span> : <small>未安装</small>}
          </button>
        )
      })}
    </>
  )
}

export function ChatCollapsedRail(props: {
  engine: SessionKind | ChatEngine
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
        <Icon name="claude" />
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
  canWriteTerminal: boolean
  onCreateChat: (engine: ChatEngine) => void
  onCreateTerminal?: (kind: SessionKind) => void
  onOpenEngineSettings: () => void
}): ReactNode {
  const notReady = MANAGED_CHAT_ENGINES.filter(engine => engineState(props.device, engine) !== 'ready')
  return (
    <div className="cempty">
      <Icon name="claude" />
      <b>{CHAT_COLUMN_UI.emptyTitle}</b>
      <div className="ecards">
        {pickerEngines(props.device).map(engine => (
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
      <p>{CHAT_COLUMN_UI.emptyHint(props.projectPath)}</p>
      {props.onCreateTerminal === undefined ? null : (
        <div className="cempty-term">
          <span className="cempty-term-title">{CHAT_UI.terminalModeEmptyHint}</span>
          <div className="cempty-term-row">
            {CHAT_TERMINAL_KINDS.map(kind => {
              const installed = sessionKindAvailable(props.device, kind)
              return (
                <button
                  key={`empty-term-${kind}`}
                  type="button"
                  className="btn sm"
                  disabled={!props.canWriteTerminal || !installed}
                  onClick={() => props.onCreateTerminal?.(kind)}
                >
                  <Icon name={kind} />
                  {KIND_LABEL[kind]}
                </button>
              )
            })}
          </div>
        </div>
      )}
      {notReady.length === 0 ? null : (
        <button type="button" className="btn sm" onClick={props.onOpenEngineSettings}>
          {CHAT_UI.openEngineSettings}
        </button>
      )}
      {props.loaded ? null : <p>{CHAT_UI.engineInstallingHint}</p>}
    </div>
  )
}

export function ChatArchiveConfirmModal(props: {
  label: string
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
        <p style={{ margin: 0 }}>{CHAT_UI.historyArchiveConfirmBody(props.label)}</p>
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

import type { DeviceSummary } from '@starhive/protocol'
import { type ReactNode } from 'react'

import {
  CHAT_DEVICE_OUTDATED_TEXT,
  CHAT_PLACEHOLDER_TEXT,
  CHAT_UI,
  KIND_LABEL,
  deviceCapAvailable,
} from '../../copy'
import { Icon } from '../../icons'
import type { ChatTab } from '../../state/appState'

export interface ChatWorkspaceProps {
  tab: ChatTab
  active: boolean
  device: DeviceSummary | undefined
}

/** Phase B 的独立对话占位；Phase C 会在同一容器里挂载 ChatView（standalone）。 */
export function ChatWorkspace(props: ChatWorkspaceProps): ReactNode {
  const available = deviceCapAvailable(props.device, 'chat')
  return (
    <div className={`chat-pane${props.active ? '' : ' hidden'}`} aria-label={`${KIND_LABEL[props.tab.engine]} ${props.tab.label}`}>
      <div className="chat-head">
        <Icon name={props.tab.engine} />
        <b>{KIND_LABEL[props.tab.engine]}</b>
        <span className="muted small">{props.device?.hostname ?? props.tab.deviceId}</span>
        <span className="grow" />
        <span className="muted small" title={props.tab.cwd}>
          {props.tab.cwd}
        </span>
      </div>
      <div className="chat-placeholder">
        <Icon name={props.tab.engine} />
        <b>{available ? CHAT_PLACEHOLDER_TEXT : CHAT_DEVICE_OUTDATED_TEXT}</b>
        <p>
          {available
            ? CHAT_UI.upcomingHint
            : CHAT_UI.outdatedHint}
        </p>
      </div>
    </div>
  )
}

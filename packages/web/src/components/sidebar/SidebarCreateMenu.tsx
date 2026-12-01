import type { ChatEngine, DeviceSummary } from '@starhive/protocol'
import type { ReactNode } from 'react'

import { CHAT_UI, TASK_UI, deviceCapAvailable, type ConnectionPhase } from '../../copy'
import { Icon } from '../../icons'
import { FloatingMenu, type FloatingRectAnchor } from '../../layout'
import { EnginePickerButton } from '../chat/ChatColumnViews'
import { pickerEngines } from '../chat/chatCache'

export interface ProjectCreateMenuState {
  key: string
  projectName: string
  device: DeviceSummary
  anchor: FloatingRectAnchor
  anchorEl: HTMLButtonElement
}

export interface SidebarCreateMenuProps {
  menu: ProjectCreateMenuState | null
  canWrite: boolean
  connection: ConnectionPhase
  enabledEnginesByDevice?: Record<string, ReadonlySet<ChatEngine>>
  onClose: () => void
  onExpandProject: (key: string) => void
  onStartTaskDraft?: (key: string) => void
  onCreateProjectChat?: (key: string, engine: ChatEngine) => void
}

/** 侧栏项目行「+」新建菜单：创建并行 Task 或指定引擎对话。 */
export function SidebarCreateMenu({
  menu,
  canWrite,
  connection,
  enabledEnginesByDevice,
  onClose,
  onExpandProject,
  onStartTaskDraft,
  onCreateProjectChat,
}: SidebarCreateMenuProps): ReactNode {
  return (
    <FloatingMenu
      open={menu !== null}
      anchor={menu?.anchor ?? null}
      anchorEl={menu?.anchorEl ?? null}
      placement="bottom-start"
      width={224}
      estimatedHeight={220}
      label={CHAT_UI.newChat}
      className="cmenu prj-new-menu"
      onClose={onClose}
    >
      {menu === null ? null : (
        <>
          <div className="mg">{CHAT_UI.newChatInProject(menu.projectName)}</div>
          {onStartTaskDraft !== undefined &&
          deviceCapAvailable(menu.device, 'chat') &&
          deviceCapAvailable(menu.device, 'git') ? (
            <button
              type="button"
              role="menuitem"
              className="mi"
              disabled={!(canWrite && connection === 'open' && menu.device.status === 'online')}
              onClick={() => {
                const targetKey = menu.key
                onClose()
                onExpandProject(targetKey)
                onStartTaskDraft(targetKey)
              }}
            >
              <Icon name="worktree" />
              {TASK_UI.newTaskMenu}
            </button>
          ) : null}
          {deviceCapAvailable(menu.device, 'chat') ? (
            (() => {
              const enabledEngines = enabledEnginesByDevice?.[menu.device.deviceId]
              const availableEngines = pickerEngines(menu.device, enabledEngines)
              if (availableEngines.length === 0) {
                return <div className="mg muted">该设备未启用任何 Agent</div>
              }
              return availableEngines.map(engine => (
                <EnginePickerButton
                  key={engine}
                  engine={engine}
                  device={menu.device}
                  ready={canWrite && connection === 'open' && menu.device.status === 'online'}
                  creating={null}
                  inMenu
                  disabledByCap={false}
                  onCreate={selectedEngine => {
                    const targetKey = menu.key
                    onClose()
                    onExpandProject(targetKey)
                    onCreateProjectChat?.(targetKey, selectedEngine)
                  }}
                />
              ))
            })()
          ) : (
            <div className="mg muted">{CHAT_UI.oldDeviceTitle}</div>
          )}
        </>
      )}
    </FloatingMenu>
  )
}

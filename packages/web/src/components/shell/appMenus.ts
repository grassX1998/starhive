import type { DeviceSummary, SessionInfo } from '@starhive/protocol'

import { APP_UI, PROJECT_UI, sessionDisplayName } from '../../copy'
import type { MenuEntry, MenuState } from '../ContextMenu'

export interface DeviceMenuParams {
  x: number
  y: number
  device: DeviceSummary
  online: boolean
  canWrite: boolean
  gatewayUpdating: boolean
  availableVersion: string | undefined
  onNewSession: () => void
  onOpenFolder: () => void
  onRunCommand: () => void
  onDeviceInfo: () => void
  onRenameDevice?: () => void
  onDeviceUpdate: (version: string) => void
  onCopyId: () => void
}

export function buildDeviceMenu(params: DeviceMenuParams): MenuState {
  const items: MenuEntry[] = [
    {
      label: '新建终端…',
      icon: 'plus',
      disabled: !params.online || !params.canWrite,
      onSelect: params.onNewSession,
    },
    {
      label: APP_UI.openFolderMenu,
      icon: 'folder',
      disabled: !params.online || !params.canWrite,
      onSelect: params.onOpenFolder,
    },
    {
      label: '运行命令…',
      icon: 'run',
      disabled: !params.online || !params.canWrite,
      onSelect: params.onRunCommand,
    },
    { separator: true },
    {
      label: '设备信息',
      icon: 'info',
      onSelect: params.onDeviceInfo,
    },
    ...(params.onRenameDevice === undefined
      ? []
      : [
          {
            label: '重命名…',
            icon: 'pencil' as const,
            disabled: !params.canWrite,
            onSelect: params.onRenameDevice,
          },
        ]),
  ]
  if (params.availableVersion !== undefined) {
    const version = params.availableVersion
    items.push({
      label: `更新到 ${version}`,
      icon: 'up',
      disabled: !params.online || params.gatewayUpdating || !params.canWrite,
      onSelect: () => params.onDeviceUpdate(version),
    })
  }
  items.push({
    label: '复制设备 ID',
    icon: 'copy',
    onSelect: params.onCopyId,
  })
  return { x: params.x, y: params.y, label: `${params.device.hostname} 的操作`, items }
}

export interface ProjectMenuParams {
  x: number
  y: number
  online: boolean
  canWrite: boolean
  onOpenTerminal: () => void
  onCopyPath: () => void
  onProjectSettings?: () => void
  onRemoveProject: () => void
}

export function buildProjectMenu(params: ProjectMenuParams): MenuState {
  return {
    x: params.x,
    y: params.y,
    label: PROJECT_UI.projectMenu,
    items: [
      {
        label: PROJECT_UI.openTerminal,
        icon: 'shell',
        disabled: !params.online || !params.canWrite,
        onSelect: params.onOpenTerminal,
      },
      {
        label: PROJECT_UI.copyPath,
        icon: 'copy',
        onSelect: params.onCopyPath,
      },
      ...(params.onProjectSettings === undefined
        ? []
        : [
            {
              label: '项目设置',
              icon: 'gear' as const,
              disabled: !params.online,
              onSelect: params.onProjectSettings,
            },
          ]),
      { separator: true },
      {
        label: PROJECT_UI.removeProject,
        icon: 'x',
        danger: true,
        disabled: !params.online,
        onSelect: params.onRemoveProject,
      },
    ],
  }
}

export interface ShellMenuParams {
  x: number
  y: number
  session: SessionInfo
  online: boolean
  onCopyCwd: () => void
  onEndSession: () => void
}

export function buildShellMenu(params: ShellMenuParams): MenuState {
  return {
    x: params.x,
    y: params.y,
    label: `${sessionDisplayName(params.session)} 的操作`,
    items: [
      {
        label: '复制工作目录',
        icon: 'copy',
        onSelect: params.onCopyCwd,
      },
      { separator: true },
      {
        label: '在设备上结束会话…',
        icon: 'trash',
        danger: true,
        disabled: !params.online,
        onSelect: params.onEndSession,
      },
    ],
  }
}

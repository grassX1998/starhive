import type {
  ArtifactInfo,
  ConfigResponse,
  DeviceSummary,
  SessionKind,
  UpdateRecord,
} from '@starhive/protocol'
import { Suspense, useState, type Dispatch, type MutableRefObject, type ReactNode } from 'react'

import type { ApiClient } from '../../api/client'
import type { BrokerConfigParams, GatewayInfoResponse } from '../../api/types'
import type { FsEntry } from '../../conn/types'
import type { UiConnection } from '../../conn/UiConnection'
import { APP_UI, PROJECT_UI, basename, sessionDisplayName, type ConnectionPhase } from '../../copy'
import { lazyWithRecovery } from '../../lazy'
import type { Action, ModalState } from '../../state/appState'
import { parseProjectKey } from '../../state/projects'
import { terminalKey } from '../../state/terminalKey'
import {
  resolveWorkspacePermissions,
  type WorkspacePermissions,
} from '../../state/workspacePermissions'
import type { WorkspaceV2Action, WorkspaceV2State } from '../../state/workspaceState'
import type { EditorGuard } from '../editor/EditorWorkspace'
import { ErrorBoundary } from '../ErrorBoundary'
import { Modal } from '../Modal'

const DeviceInfoDialog = lazyWithRecovery(() =>
  import('../DeviceInfoDialog').then(module => ({ default: module.DeviceInfoDialog })),
)
const RenameDeviceDialog = lazyWithRecovery(() =>
  import('../RenameDeviceDialog').then(module => ({ default: module.RenameDeviceDialog })),
)
const NewSessionDialog = lazyWithRecovery(() =>
  import('../NewSessionDialog').then(module => ({ default: module.NewSessionDialog })),
)
const OpenFolderDialog = lazyWithRecovery(() =>
  import('../OpenFolderDialog').then(module => ({ default: module.OpenFolderDialog })),
)
const ProjectScmDrawer = lazyWithRecovery(() =>
  import('../project/ProjectScmDrawer').then(module => ({ default: module.ProjectScmDrawer })),
)
const AddDeviceWizardModal = lazyWithRecovery(() =>
  import('../AddDeviceWizardModal').then(module => ({ default: module.AddDeviceWizardModal })),
)
const SettingsWindow = lazyWithRecovery(() =>
  import('../SettingsWindow').then(module => ({ default: module.SettingsWindow })),
)

export interface AppModalsProps {
  modal: ModalState
  api: ApiClient
  ws: WorkspaceV2State
  config: ConfigResponse | undefined
  gatewayInfo: GatewayInfoResponse | undefined
  gatewayUpdating: boolean
  updates: UpdateRecord[]
  artifacts: ArtifactInfo[]
  ackedUpdates: string[]
  connectionPhase: ConnectionPhase
  uiConnection?: UiConnection | null
  canWrite: boolean
  workspacePerms?: WorkspacePermissions
  clock: number
  sessionLabels: Map<string, string>
  editorGuards: MutableRefObject<Map<string, EditorGuard>>
  availableVersionFor: (device: DeviceSummary) => string | undefined
  cwdForDevice: (deviceId: string) => string
  homeForDevice: (deviceId: string) => string
  listDirectory: (deviceId: string, path: string) => Promise<FsEntry[]>
  makeDirectory: (deviceId: string, path: string, recursive?: boolean) => Promise<void>
  dispatch: Dispatch<Action>
  wsDispatch: Dispatch<WorkspaceV2Action>
  onCreateSession: (
    deviceId: string,
    kind: SessionKind,
    cwd: string,
    name: string | undefined,
    fromDialog: boolean,
  ) => Promise<void>
  onAddProject: (deviceId: string, path: string) => void
  onPerformRemoveProject: (key: string) => void
  onRemoveDevice: (deviceId: string) => void
  onRenameDevice?: (deviceId: string, name: string | null) => Promise<unknown>
  onDeviceUpdate: (deviceId: string, version: string) => void
  onGatewayUpdate: (version: string) => void
  onApplyConfig?: (params: BrokerConfigParams) => Promise<void>
  onReloadConfig?: () => Promise<void>
  onUploadArtifact?: (files: { tgz: File; manifest: File; signature: File }) => Promise<void>
  onLogout: () => void
  onOpenAgentConfig: () => void
  onOpenNetworkPolicy?: (deviceId?: string) => void
  onEndSession: (deviceId: string, session: string) => void
  onToast?: (message: string) => void
}

/** App 级模态弹窗集合：会话/文件夹/移除项目/设备信息/移除设备/添加设备/设置/结束会话。 */
export function AppModals(props: AppModalsProps): ReactNode {
  const { modal, ws, dispatch, wsDispatch } = props
  const [closingEditor, setClosingEditor] = useState(false)
  if (modal === null) return null

  const workspacePerms =
    props.workspacePerms ??
    resolveWorkspacePermissions({
      connectionCanWrite: props.canWrite,
      gatewayWorkspace: props.gatewayInfo?.workspace,
    })
  const close = (): void => dispatch({ type: 'modal', modal: null })
  const wrapLazy = (content: ReactNode): ReactNode => (
    <ErrorBoundary variant="modal" resetKey={modal.type} onClose={close}>
      <Suspense fallback={null}>{content}</Suspense>
    </ErrorBoundary>
  )

  switch (modal.type) {
    case 'new-session':
      return wrapLazy(
        <NewSessionDialog
          devices={ws.devices}
          initialDeviceId={modal.deviceId}
          cwdForDevice={props.cwdForDevice}
          homeForDevice={props.homeForDevice}
          busyKind={modal.busyKind ?? null}
          error={modal.error}
          onClose={close}
          onCreate={(deviceId, kind, cwd, name) => {
            dispatch({
              type: 'modal',
              modal: { type: 'new-session', deviceId, busyKind: kind },
            })
            void props.onCreateSession(deviceId, kind, cwd, name, true)
          }}
        />,
      )

    case 'open-folder':
      return wrapLazy(
        <OpenFolderDialog
          devices={ws.devices}
          initialDeviceId={modal.deviceId}
          cwdForDevice={props.cwdForDevice}
          homeForDevice={props.homeForDevice}
          listDirectory={props.listDirectory}
          makeDirectory={props.makeDirectory}
          error={modal.error}
          onClose={close}
          onOpen={(deviceId, path) => {
            close()
            props.onAddProject(deviceId, path)
          }}
        />,
      )

    case 'remove-project': {
      const ref = parseProjectKey(modal.key)
      const path = ref?.path ?? modal.key
      const name = basename(path)
      const guard = props.editorGuards.current.get(modal.key)
      return (
        <Modal label={PROJECT_UI.removeProject} onClose={close}>
          <div className="dh">
            <h2>{PROJECT_UI.removeTitle(name)}</h2>
          </div>
          <div className="db">
            <p style={{ margin: 0 }}>{PROJECT_UI.removeBody}</p>
            {modal.dirty ? (
              <p className="muted small" style={{ marginTop: 8 }}>
                {PROJECT_UI.removeDirtyBody}
              </p>
            ) : null}
          </div>
          <div className="df">
            <button type="button" className="btn" onClick={close}>
              {PROJECT_UI.removeCancel}
            </button>
            {modal.dirty ? (
              <button
                type="button"
                className="btn"
                onClick={() => {
                  wsDispatch({ type: 'workspace-dirty', key: modal.key, dirty: false })
                  close()
                  props.onPerformRemoveProject(modal.key)
                }}
              >
                {PROJECT_UI.removeDiscard}
              </button>
            ) : null}
            <button
              type="button"
              className={modal.dirty ? 'btn pri' : 'btn danger'}
              disabled={modal.dirty && closingEditor}
              onClick={() => {
                if (!modal.dirty || guard === undefined) {
                  close()
                  props.onPerformRemoveProject(modal.key)
                  return
                }
                setClosingEditor(true)
                void guard
                  .saveAll()
                  .then(ok => {
                    if (ok) {
                      close()
                      props.onPerformRemoveProject(modal.key)
                    }
                  })
                  .finally(() => setClosingEditor(false))
              }}
            >
              {closingEditor ? <span className="spin" /> : null}
              {modal.dirty ? PROJECT_UI.removeSave : PROJECT_UI.removeProject}
            </button>
          </div>
        </Modal>
      )
    }

    case 'device-info': {
      const device = ws.devices.find(item => item.deviceId === modal.deviceId)
      if (device === undefined) return null
      return wrapLazy(
        <DeviceInfoDialog
          device={device}
          connection={props.connectionPhase}
          config={props.config}
          updates={props.updates}
          ackedUpdates={props.ackedUpdates}
          availableVersion={props.availableVersionFor(device)}
          gatewayUpdating={props.gatewayUpdating}
          now={props.clock}
          api={props.api}
          canWrite={props.canWrite}
          canRemoveDevice={workspacePerms.canRemoveDevice}
          {...(props.onToast !== undefined ? { onToast: props.onToast } : {})}
          onClose={close}
          onUpdate={version => props.onDeviceUpdate(device.deviceId, version)}
          onAck={updateId => dispatch({ type: 'ack-update', updateId })}
          onNewSession={() => {
            dispatch({
              type: 'modal',
              modal: { type: 'new-session', deviceId: device.deviceId },
            })
          }}
          onRunCommand={() => {
            close()
            dispatch({ type: 'exec-device', deviceId: device.deviceId })
            dispatch({ type: 'panel', open: true })
          }}
          onRemove={() =>
            dispatch({
              type: 'modal',
              modal: { type: 'remove-device', deviceId: device.deviceId },
            })
          }
          {...(props.onRenameDevice !== undefined
            ? {
                onRename: async name => {
                  await props.onRenameDevice?.(device.deviceId, name)
                },
              }
            : {})}
          onToggleWeb={async enabled => {
            try {
              const res = await props.api.setNodeWebConfig(device.deviceId, { enabled })
              wsDispatch({
                type: 'device-upsert',
                device: {
                  ...device,
                  webEnabled: res.config.enabled,
                  webBind: res.config.bind,
                  webPort: res.config.port,
                },
              })
              props.onToast?.(
                res.config.enabled
                  ? `已开启 ${device.hostname} 本地 Web（:${res.config.port}）`
                  : `已关闭 ${device.hostname} 本地 Web`,
              )
            } catch (error) {
              props.onToast?.(error instanceof Error ? error.message : '切换本地 Web 失败')
            }
          }}
          {...(props.onOpenNetworkPolicy !== undefined
            ? {
                onOpenNetworkPolicy: deviceId => {
                  close()
                  props.onOpenNetworkPolicy?.(deviceId)
                },
              }
            : {})}
        />,
      )
    }

    case 'rename-device': {
      const device = ws.devices.find(item => item.deviceId === modal.deviceId)
      if (device === undefined || props.onRenameDevice === undefined) return null
      return wrapLazy(
        <RenameDeviceDialog
          device={device}
          connection={props.connectionPhase}
          canWrite={props.canWrite}
          onClose={close}
          onRename={async name => {
            await props.onRenameDevice?.(device.deviceId, name)
          }}
        />,
      )
    }

    case 'remove-device': {
      const device = ws.devices.find(item => item.deviceId === modal.deviceId)
      return (
        <Modal label="移除设备" onClose={close}>
          <div className="dh">
            <h2>移除设备「{device?.hostname ?? '设备'}」？</h2>
          </div>
          <div className="db">
            <p style={{ margin: 0 }}>
              该设备将无法再连接，需重新安装才能接入；设备上已打开的会话不受影响。
            </p>
          </div>
          <div className="df">
            <button type="button" className="btn" onClick={close}>
              {APP_UI.cancel}
            </button>
            <button
              type="button"
              className="btn danger"
              disabled={!workspacePerms.canRemoveDevice}
              onClick={() => props.onRemoveDevice(modal.deviceId)}
            >
              移除设备
            </button>
          </div>
        </Modal>
      )
    }

    case 'add-device':
      return wrapLazy(
        <AddDeviceWizardModal
          api={props.api}
          canWrite={props.canWrite}
          workspaceCanWrite={workspacePerms.canWriteWorkspace}
          isRoot={workspacePerms.isRoot}
          now={props.clock}
          onClose={close}
          {...(props.onToast !== undefined ? { onToast: props.onToast } : {})}
          onDevicesChanged={() => {
            void props.api
              .getDevices()
              .then(result => {
                dispatch({ type: 'devices', devices: result.devices })
                wsDispatch({ type: 'devices', devices: result.devices })
              })
              .catch(() => undefined)
          }}
        />,
      )

    case 'prefs':
      return wrapLazy(
        <SettingsWindow
          pane={modal.pane}
          devices={ws.devices}
          config={props.config}
          gatewayInfo={props.gatewayInfo}
          gatewayUpdating={props.gatewayUpdating}
          updates={props.updates}
          artifacts={props.artifacts}
          connection={props.connectionPhase}
          api={props.api}
          {...(props.uiConnection !== undefined ? { uiConnection: props.uiConnection } : {})}
          canWrite={props.canWrite}
          now={props.clock}
          availableVersionFor={props.availableVersionFor}
          onClose={close}
          onPane={pane => dispatch({ type: 'modal', modal: { type: 'prefs', pane } })}
          {...(props.onApplyConfig !== undefined ? { onApplyConfig: props.onApplyConfig } : {})}
          {...(props.onReloadConfig !== undefined ? { onReloadConfig: props.onReloadConfig } : {})}
          onGatewayUpdate={props.onGatewayUpdate}
          onDeviceUpdate={props.onDeviceUpdate}
          {...(props.onUploadArtifact !== undefined ? { onUpload: props.onUploadArtifact } : {})}
          onArtifactsSynced={() => {
            void props.api
              .getGatewayInfo()
              .then(info => dispatch({ type: 'gateway-info', info }))
              .catch(() => undefined)
            void props.api
              .getDevices()
              .then(result => {
                dispatch({ type: 'devices', devices: result.devices })
                wsDispatch({ type: 'devices', devices: result.devices })
              })
              .catch(() => undefined)
            void props.api
              .listArtifacts()
              .then(result => dispatch({ type: 'artifacts', artifacts: result.artifacts }))
              .catch(() => undefined)
          }}
          onLogout={props.onLogout}
          onOpenAgentConfig={() => {
            close()
            props.onOpenAgentConfig()
          }}
          {...(props.onOpenNetworkPolicy !== undefined
            ? {
                onOpenNetworkPolicy: () => {
                  close()
                  props.onOpenNetworkPolicy?.()
                },
              }
            : {})}
          {...(props.onToast !== undefined ? { onToast: props.onToast } : {})}
        />,
      )

    case 'project-scm': {
      const ref = parseProjectKey(modal.key)
      if (ref === undefined) return null
      const project = ws.projects.find(
        item => item.deviceId === ref.deviceId && item.path === ref.path,
      )
      const path = project?.path ?? ref.path
      const device = ws.devices.find(item => item.deviceId === ref.deviceId)
      return wrapLazy(
        <ProjectScmDrawer
          deviceId={ref.deviceId}
          projectPath={path}
          projectName={basename(path)}
          online={device?.status === 'online'}
          canWrite={props.canWrite}
          uiConnection={props.uiConnection ?? null}
          onClose={close}
          onOpenScmSettings={() => dispatch({ type: 'modal', modal: { type: 'prefs', pane: 'scm' } })}
          {...(props.onToast !== undefined ? { onToast: props.onToast } : {})}
        />,
      )
    }

    case 'end-session': {
      const session = ws.sessions[modal.deviceId]?.sessions.find(
        item => item.name === modal.session,
      )
      const device = ws.devices.find(item => item.deviceId === modal.deviceId)
      const display =
        props.sessionLabels.get(terminalKey(modal.deviceId, modal.session)) ??
        (session === undefined ? modal.session : sessionDisplayName(session))
      return (
        <Modal label="结束会话" onClose={close}>
          <div className="dh">
            <h2>结束会话「{display}」？</h2>
          </div>
          <div className="db">
            <p style={{ margin: 0 }}>会话里正在运行的程序会被停止，无法恢复。</p>
            <p className="muted small">
              只想离开的话，关闭标签即可，会话会继续在 {device?.hostname ?? '设备'} 上运行。
            </p>
          </div>
          <div className="df">
            <button type="button" className="btn" onClick={close}>
              {APP_UI.cancel}
            </button>
            <button
              type="button"
              className="btn danger"
              onClick={() => props.onEndSession(modal.deviceId, modal.session)}
            >
              结束会话
            </button>
          </div>
        </Modal>
      )
    }

    default:
      return null
  }
}

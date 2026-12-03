import type { RenameDeviceResponse, SessionInfo, SessionKind, UpdateRecord } from '@starhive/protocol'
import { useCallback, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from 'react'

import { isApiError, type ApiClient } from '../api/client'
import type { BrokerConfigParams } from '../api/types'
import type { TerminalRuntime } from '../components/project/terminalTab'
import { ConnectionError } from '../conn/types'
import type { UiConnection } from '../conn/UiConnection'
import {
  APP_UI,
  PROJECT_UI,
  sessionKindAvailable,
  sessionKindMissingText,
} from '../copy'
import { humanError } from '../lib/errors'
import { fileToBase64, fileToText } from '../lib/fileEncoding'
import type { Action, AppState, ExecRun } from '../state/appState'
import { readWorkspace, writeActive, writeCwd } from '../state/persistence'
import { normalizeProjectPath, parseProjectKey, projectForCwd } from '../state/projects'
import { terminalKey } from '../state/terminalKey'
import {
  buildWorkspaceScopePatch,
  createWorkspaceState,
  keyForProject,
  readWorkspaceScope,
  type WorkspacePatch,
  type WorkspaceV2Action,
  type WorkspaceV2State,
} from '../state/workspaceState'

export interface UseDeviceOperationsParams {
  api: ApiClient
  canWrite: boolean
  now: () => number
  stateRef: MutableRefObject<AppState>
  wsRef: MutableRefObject<WorkspaceV2State>
  connectionRef: MutableRefObject<UiConnection | null>
  dispatch: Dispatch<Action>
  wsDispatch: Dispatch<WorkspaceV2Action>
  setTerminalRuntime: Dispatch<SetStateAction<Record<string, TerminalRuntime>>>
  showToast: (message: string, actionLabel?: string, action?: () => void) => void
  patchProject: (key: string, patch: WorkspacePatch) => void
  activateProject: (key: string) => void
  activateLoose: (deviceId: string, session: SessionInfo) => void
  cwdForDevice: (deviceId: string) => string
  applyUpdateSideEffects: (update: UpdateRecord) => void
  applyDeviceRemoved: (deviceId: string) => void
}

export function useDeviceOperations(params: UseDeviceOperationsParams) {
  const {
    api,
    canWrite,
    now,
    stateRef,
    wsRef,
    connectionRef,
    dispatch,
    wsDispatch,
    setTerminalRuntime,
    showToast,
    patchProject,
    activateProject,
    activateLoose,
    cwdForDevice,
    applyUpdateSideEffects,
    applyDeviceRemoved,
  } = params
  const execSeq = useRef(0)

  const removeDevice = useCallback(
    (deviceId: string): void => {
      const hostname = wsRef.current.devices.find(device => device.deviceId === deviceId)?.hostname
      void api
        .removeDevice(deviceId)
        .then(() => {
          applyDeviceRemoved(deviceId)
          showToast(hostname === undefined ? '设备已移除' : `${hostname} 已移除`)
        })
        .catch((error: unknown) => showToast(humanError(error)))
    },
    [api, applyDeviceRemoved, showToast, wsRef],
  )

  const renameDevice = useCallback(
    async (deviceId: string, name: string | null): Promise<RenameDeviceResponse> => {
      try {
        const result = await api.renameDevice(deviceId, name)
        dispatch({ type: 'device', device: result.device })
        wsDispatch({ type: 'device-upsert', device: result.device })
        showToast(
          result.customName === null
            ? `已恢复默认设备名「${result.device.hostname}」`
            : `设备已重命名为「${result.device.hostname}」`,
        )
        return result
      } catch (error) {
        showToast(humanError(error))
        throw error
      }
    },
    [api, dispatch, showToast, wsDispatch],
  )

  const createProjectShell = useCallback(
    async (
      deviceId: string,
      path: string,
      kind: SessionKind,
      key: string,
    ): Promise<SessionInfo | undefined> => {
      const device = wsRef.current.devices.find(item => item.deviceId === deviceId)
      if (device === undefined || device.status !== 'online') {
        showToast(APP_UI.deviceOffline)
        return undefined
      }
      if (!canWrite || connectionRef.current === null || !connectionRef.current.isOpen) {
        showToast(APP_UI.reconnectWait)
        return undefined
      }
      if (!sessionKindAvailable(device, kind)) {
        showToast(sessionKindMissingText(kind) ?? '这台设备上无法创建这个会话')
        return undefined
      }
      try {
        const result = await api.createSession(deviceId, { kind, cwd: path })
        writeCwd(deviceId, result.session.cwd)
        const list = [
          ...(wsRef.current.sessions[deviceId]?.sessions ?? []).filter(
            session => session.name !== result.session.name,
          ),
          result.session,
        ]
        wsDispatch({ type: 'sessions', deviceId, sessions: list })
        const identity = { name: result.session.name, createdAt: result.session.createdAt }
        const primaryPath = parseProjectKey(key)?.path ?? path
        const workspace = wsRef.current.workspaces[key] ?? createWorkspaceState()
        const scope = readWorkspaceScope(workspace, path, primaryPath)
        const hidden = scope.hiddenShells.filter(
          shell =>
            !(shell.name === result.session.name && shell.createdAt === result.session.createdAt),
        )
        patchProject(key, {
          ...buildWorkspaceScopePatch(workspace, path, primaryPath, {
            activeShell: identity,
            hiddenShells: hidden,
          }),
          layout: { shellCollapsed: false },
        })
        return result.session
      } catch (error) {
        showToast(humanError(error))
        return undefined
      }
    },
    [api, canWrite, connectionRef, dispatch, patchProject, showToast, wsDispatch, wsRef],
  )

  const createLooseSession = useCallback(
    async (deviceId: string, kind: SessionKind, cwd: string): Promise<void> => {
      const device = wsRef.current.devices.find(item => item.deviceId === deviceId)
      if (device === undefined || device.status !== 'online') {
        showToast(APP_UI.deviceOffline)
        return
      }
      if (!canWrite || connectionRef.current === null || !connectionRef.current.isOpen) {
        showToast(APP_UI.reconnectWait)
        return
      }
      try {
        const result = await api.createSession(deviceId, { kind, cwd })
        writeCwd(deviceId, result.session.cwd)
        const list = [
          ...(wsRef.current.sessions[deviceId]?.sessions ?? []).filter(
            session => session.name !== result.session.name,
          ),
          result.session,
        ]
        wsDispatch({ type: 'sessions', deviceId, sessions: list })
        activateLoose(deviceId, result.session)
      } catch (error) {
        showToast(humanError(error))
      }
    },
    [activateLoose, api, canWrite, connectionRef, dispatch, showToast, wsDispatch, wsRef],
  )

  const newSession = useCallback(
    (deviceId?: string): void => {
      if (!canWrite) {
        showToast('正在重新连接，稍候…')
        return
      }
      let target = deviceId
      if (
        target === undefined &&
        (wsRef.current.active?.type === 'loose' || wsRef.current.active?.type === 'device')
      ) {
        target = wsRef.current.active.deviceId
      }
      if (
        target === undefined &&
        !wsRef.current.devices.some(device => device.status === 'online')
      ) {
        dispatch({ type: 'modal', modal: { type: 'add-device' } })
        return
      }
      dispatch({ type: 'modal', modal: { type: 'new-session', deviceId: target } })
    },
    [canWrite, dispatch, showToast, wsRef],
  )

  const createSession = useCallback(
    async (
      deviceId: string,
      kind: SessionKind,
      cwd: string,
      name: string | undefined,
      fromDialog: boolean,
    ): Promise<void> => {
      const fail = (message: string): void => {
        if (fromDialog) {
          dispatch({ type: 'modal', modal: { type: 'new-session', deviceId, error: message } })
        } else {
          showToast(message)
        }
      }
      const device = wsRef.current.devices.find(item => item.deviceId === deviceId)
      if (device === undefined || device.status !== 'online') {
        fail('设备离线，恢复后再试。')
        return
      }
      if (connectionRef.current === null || !connectionRef.current.isOpen) {
        fail('正在重新连接，稍候…')
        return
      }
      try {
        const result = await api.createSession(deviceId, {
          kind,
          cwd,
          ...(name === undefined ? {} : { name }),
        })
        writeCwd(deviceId, result.session.cwd)
        const list = [
          ...(wsRef.current.sessions[deviceId]?.sessions ?? []).filter(
            session => session.name !== result.session.name,
          ),
          result.session,
        ]
        wsDispatch({ type: 'sessions', deviceId, sessions: list })
        dispatch({ type: 'modal', modal: null })
        activateLoose(deviceId, result.session)
      } catch (error) {
        fail(humanError(error))
      }
    },
    [activateLoose, api, connectionRef, dispatch, showToast, wsDispatch, wsRef],
  )

  const quickCreate = useCallback(
    (kind: SessionKind): void => {
      const active = wsRef.current.active
      if (active?.type === 'project') {
        const ref = parseProjectKey(active.key)
        const project = wsRef.current.projects.find(item => keyForProject(item) === active.key)
        if (ref !== undefined && project !== undefined) {
          void createProjectShell(ref.deviceId, project.path, kind, active.key)
          return
        }
      }
      const devices = wsRef.current.devices.filter(device => device.status === 'online')
      if (devices.length === 0) {
        showToast(APP_UI.noOnlineDevice)
        return
      }
      const device =
        (active?.type === 'loose' || active?.type === 'device'
          ? devices.find(item => item.deviceId === active.deviceId)
          : undefined) ?? devices[0]
      if (device === undefined) return
      void createLooseSession(device.deviceId, kind, cwdForDevice(device.deviceId))
    },
    [createLooseSession, createProjectShell, cwdForDevice, showToast, wsRef],
  )

  const endSession = useCallback(
    (deviceId: string, session: string): void => {
      void api
        .killSession(deviceId, session)
        .then(() => {
          const list = (wsRef.current.sessions[deviceId]?.sessions ?? []).filter(
            item => item.name !== session,
          )
          wsDispatch({ type: 'sessions', deviceId, sessions: list })
          dispatch({ type: 'modal', modal: null })
          setTerminalRuntime(current => {
            const next = { ...current }
            delete next[terminalKey(deviceId, session)]
            return next
          })
          showToast('会话已结束')
        })
        .catch((error: unknown) => {
          showToast(humanError(error))
        })
    },
    [api, dispatch, setTerminalRuntime, showToast, wsDispatch, wsRef],
  )

  const deviceUpdate = useCallback(
    (deviceId: string, version: string): void => {
      if (!canWrite) {
        showToast('正在重新连接，稍候…')
        return
      }
      if (stateRef.current.gatewayUpdating) {
        showToast('starhive 服务正在更新，稍后再试')
        return
      }
      const device = wsRef.current.devices.find(item => item.deviceId === deviceId)
      if (device === undefined || device.status !== 'online') {
        showToast('设备离线，恢复后再试。')
        return
      }
      void api
        .createUpdate(deviceId, version)
        .then(result => {
          dispatch({ type: 'update', update: result.update })
          applyUpdateSideEffects(result.update)
        })
        .catch((error: unknown) => showToast(humanError(error)))
    },
    [api, applyUpdateSideEffects, canWrite, dispatch, showToast, stateRef, wsRef],
  )

  const gatewayUpdate = useCallback(
    (version: string): void => {
      if (!canWrite) {
        showToast('正在重新连接，稍候…')
        return
      }
      const busyDevice = stateRef.current.updates.some(
        update =>
          update.target !== 'gateway' &&
          (update.status === 'pending' || update.status === 'running'),
      )
      if (busyDevice) {
        showToast('有设备正在更新，完成后再更新 starhive')
        return
      }
      void api
        .createUpdate('gateway', version)
        .then(result => {
          dispatch({ type: 'update', update: result.update })
          dispatch({ type: 'gateway-updating', value: true })
        })
        .catch((error: unknown) => showToast(humanError(error)))
    },
    [api, canWrite, dispatch, showToast, stateRef],
  )

  const runExec = useCallback(
    (cmd: string): void => {
      const deviceId =
        stateRef.current.execDevice ??
        wsRef.current.devices.find(device => device.status === 'online')?.deviceId
      const device = wsRef.current.devices.find(item => item.deviceId === deviceId)
      if (device === undefined || device.status !== 'online' || !canWrite) {
        showToast('设备离线，恢复后再试。')
        return
      }
      if (deviceId === undefined) return
      execSeq.current += 1
      const clientId = `exec-${execSeq.current}`
      const run: ExecRun = {
        id: clientId,
        clientId,
        deviceId,
        cmd,
        status: 'running',
        output: [],
        truncated: false,
        startedAt: now(),
      }
      dispatch({ type: 'exec-start', run })
      void api
        .exec(deviceId, { cmd })
        .then(result => dispatch({ type: 'exec-id', clientId, execId: result.execId }))
        .catch((error: unknown) => {
          dispatch({ type: 'exec-status', id: clientId, status: 'error' })
          showToast(humanError(error))
        })
    },
    [api, canWrite, dispatch, now, showToast, stateRef],
  )

  const killExec = useCallback(
    (run: ExecRun): void => {
      if (run.execId === undefined) {
        dispatch({ type: 'exec-status', id: run.id, status: 'killed' })
        return
      }
      void api
        .killExec(run.deviceId, run.execId)
        .then(() => dispatch({ type: 'exec-status', id: run.id, status: 'killed' }))
        .catch((error: unknown) => showToast(humanError(error)))
    },
    [api, dispatch, showToast],
  )

  const applyConfig = useCallback(
    async (configParams: BrokerConfigParams): Promise<void> => {
      try {
        const config = await api.updateConfig(configParams)
        dispatch({ type: 'config', config })
        showToast('设置已应用')
      } catch (error) {
        showToast(humanError(error))
        throw error
      }
    },
    [api, dispatch, showToast],
  )

  const reloadConfig = useCallback(async (): Promise<void> => {
    try {
      const config = await api.reloadConfig()
      dispatch({ type: 'config', config })
      showToast('已从配置文件重新载入')
    } catch (error) {
      showToast(humanError(error))
      throw error
    }
  }, [api, dispatch, showToast])

  const uploadArtifact = useCallback(
    async (files: { tgz: File; manifest: File; signature: File }): Promise<void> => {
      try {
        const result = await api.uploadArtifact({
          tgzBase64: await fileToBase64(files.tgz),
          manifestBase64: await fileToBase64(files.manifest),
          signature: await fileToText(files.signature),
        })
        dispatch({ type: 'artifact', artifact: result.artifact })
        showToast(
          `已上传 ${result.artifact.kind === 'gateway' ? 'starhive 服务' : '设备端'} ${result.artifact.version}`,
        )
      } catch (error) {
        showToast(humanError(error))
        throw error
      }
    },
    [api, dispatch, showToast],
  )

  const addProject = useCallback(
    (deviceId: string, path: string): void => {
      const device = wsRef.current.devices.find(item => item.deviceId === deviceId)
      if (device === undefined) return
      if (device.status !== 'online') {
        showToast(APP_UI.deviceOffline)
        return
      }
      const normalized = normalizeProjectPath(path, device.home)
      if (normalized.status === 'deferred') {
        showToast('无法确定设备主目录，稍后再试')
        return
      }
      if (normalized.status !== 'ok') {
        showToast('请填写设备的绝对路径')
        return
      }
      if (!canWrite || connectionRef.current === null || !connectionRef.current.isOpen) {
        showToast(APP_UI.reconnectWait)
        return
      }
      if (wsRef.current.projectsSync === 'unsupported') {
        showToast(PROJECT_UI.projectUnsupported)
        return
      }
      void api
        .addProject(deviceId, normalized.path)
        .then(project => {
          wsDispatch({
            type: 'project-added',
            project,
            pushSeq: wsRef.current.pushSeq,
          })
          const key = keyForProject(project)
          try {
            const scene = readWorkspace(key)
            if (scene !== undefined) wsDispatch({ type: 'workspace-patch', key, patch: scene })
          } catch {
            // 忽略坏现场。
          }
          wsDispatch({ type: 'activate-project', key })
          writeActive({ type: 'project', key })
          writeCwd(deviceId, project.path)
        })
        .catch((error: unknown) => {
          showToast(
            isApiError(error) || error instanceof ConnectionError
              ? humanError(error)
              : PROJECT_UI.addProjectFailed,
          )
        })
    },
    [api, canWrite, connectionRef, showToast, wsDispatch, wsRef],
  )

  const performRemoveProject = useCallback(
    (key: string): void => {
      const ref = parseProjectKey(key)
      if (ref === undefined) return
      const conn = connectionRef.current
      if (conn === null || !conn.isOpen) {
        showToast(APP_UI.reconnectWait)
        return
      }
      void api
        .removeProject(ref.deviceId, ref.path)
        .then(() => {
          wsDispatch({
            type: 'project-removed',
            deviceId: ref.deviceId,
            path: ref.path,
            pushSeq: wsRef.current.pushSeq,
          })
        })
        .catch((error: unknown) => {
          showToast(
            error instanceof ConnectionError || isApiError(error)
              ? humanError(error)
              : PROJECT_UI.removeProjectFailed,
          )
        })
    },
    [api, connectionRef, showToast, wsDispatch, wsRef],
  )

  const openSessionAnywhere = useCallback(
    (deviceId: string, session: SessionInfo): void => {
      const device = wsRef.current.devices.find(item => item.deviceId === deviceId)
      if (device === undefined || device.status !== 'online') {
        showToast(APP_UI.deviceOffline)
        return
      }
      const project = projectForCwd(wsRef.current.projects, deviceId, session.cwd, device.home)
      if (project === undefined) {
        activateLoose(deviceId, session)
        return
      }
      const key = keyForProject(project)
      activateProject(key)
      const identity = { name: session.name, createdAt: session.createdAt }
      patchProject(key, {
        activeShell: identity,
        hiddenShells: (wsRef.current.workspaces[key]?.hiddenShells ?? []).filter(
          shell => !(shell.name === session.name && shell.createdAt === session.createdAt),
        ),
        layout: { shellCollapsed: false },
      })
    },
    [activateLoose, activateProject, patchProject, showToast, wsRef],
  )

  return {
    removeDevice,
    renameDevice,
    createProjectShell,
    createLooseSession,
    newSession,
    createSession,
    quickCreate,
    endSession,
    deviceUpdate,
    gatewayUpdate,
    runExec,
    killExec,
    applyConfig,
    reloadConfig,
    uploadArtifact,
    addProject,
    performRemoveProject,
    openSessionAnywhere,
  }
}

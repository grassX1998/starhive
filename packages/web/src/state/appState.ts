import type {
  ArtifactInfo,
  ChatEngine,
  DeviceSummary,
  ExecExitReason,
  ExecStream,
  SessionKind,
  UpdateRecord,
} from '@starhive/protocol'

import type { GatewayInfoResponse } from '../api/types'
import type { ConnectionState, TabStatus } from '../conn/types'
import { terminalKey } from './terminalKey'

export function execExitStatus(
  reason: ExecExitReason,
  code: number | null,
): 'ok' | 'fail' | 'killed' | 'timeout' | 'lost' | 'error' {
  if (reason === 'exited') return code === 0 || code === null ? 'ok' : 'fail'
  if (reason === 'killed') return 'killed'
  if (reason === 'timeout') return 'timeout'
  if (reason === 'broker_offline') return 'lost'
  return 'error'
}

export type { ConnectionState, TabStatus }
export type AuthState = 'checking' | 'login' | 'authed'

export interface TerminalTab {
  /** 判别字段：终端标签（会话在设备上持续运行）。 */
  type: 'terminal'
  key: string
  deviceId: string
  session: string
  kind: SessionKind
  cwd: string
  displayName: string
  status: TabStatus
  channel: number | null
  /** 断线/恢复失败时的说明（已是人话）。 */
  notice?: string
}

/** 文件夹工作区标签：文件、编辑状态与 Git 由 EditorWorkspace 内部维护。 */
export interface EditorTab {
  type: 'editor'
  key: string
  deviceId: string
  /** 远端根目录。 */
  rootPath: string
  label: string
}

/** 独立对话标签：Phase B 先保留结构与占位界面，Phase C 接通 agent-host。 */
export interface ChatTab {
  type: 'chat'
  key: string
  deviceId: string
  chatId: string
  engine: ChatEngine
  cwd: string
  label: string
}

export type Tab = TerminalTab | EditorTab | ChatTab

export type ExecRunStatus = 'running' | 'ok' | 'fail' | 'killed' | 'timeout' | 'lost' | 'error'

export interface ExecOutputLine {
  stream: ExecStream | 'meta'
  text: string
}

export interface ExecRun {
  id: string
  clientId: string
  execId?: string
  deviceId: string
  cmd: string
  status: ExecRunStatus
  output: ExecOutputLine[]
  truncated: boolean
  startedAt: number
  finishedAt?: number
  code?: number | null
  signal?: string | null
}

export type PrefsPane =
  | 'general'
  | 'workspace'
  | 'updates'
  | 'scm'
  | 'advanced'
  | 'keys'
  | 'account'

export type ModalState =
  | { type: 'new-session'; deviceId?: string; error?: string; busyKind?: SessionKind }
  | { type: 'open-folder'; deviceId?: string; error?: string }
  | { type: 'close-editor'; key: string }
  | { type: 'device-info'; deviceId: string }
  | { type: 'add-device' }
  | { type: 'prefs'; pane: PrefsPane }
  | { type: 'project-scm'; key: string }
  | { type: 'end-session'; deviceId: string; session: string }
  | { type: 'rename-device'; deviceId: string }
  | { type: 'remove-device'; deviceId: string }
  | { type: 'remove-project'; key: string; dirty: boolean }
  | null

export type ToastTone = 'success' | 'error' | 'warn' | 'info'

export interface Toast {
  id: number
  message: string
  tone?: ToastTone
  actionLabel?: string
  action?: () => void
}

export interface AppState {
  auth: AuthState
  loginExpired: boolean
  knownDeviceIds: string[]
  newDeviceIds: string[]
  expanded: Record<string, boolean>
  sidebar: boolean
  panel: boolean
  execDevice: string | null
  execs: ExecRun[]
  execSelected: string | null
  gatewayInfo: GatewayInfoResponse | undefined
  config: import('@starhive/protocol').ConfigResponse | undefined
  updates: UpdateRecord[]
  artifacts: ArtifactInfo[]
  ackedUpdates: string[]
  connection: ConnectionState
  modal: ModalState
  paletteOpen: boolean
  toasts: Toast[]
  gatewayUpdating: boolean
  toastSeq: number
}

export const initialAppState: AppState = {
  auth: 'checking',
  loginExpired: false,
  knownDeviceIds: [],
  newDeviceIds: [],
  expanded: {},
  sidebar: true,
  panel: false,
  execDevice: null,
  execs: [],
  execSelected: null,
  gatewayInfo: undefined,
  config: undefined,
  updates: [],
  artifacts: [],
  ackedUpdates: [],
  connection: 'idle',
  modal: null,
  paletteOpen: false,
  toasts: [],
  gatewayUpdating: false,
  toastSeq: 0,
}

export type Action =
  | { type: 'auth'; auth: AuthState; expired?: boolean }
  | { type: 'devices'; devices: DeviceSummary[] }
  | { type: 'device'; device: DeviceSummary }
  | { type: 'remove-device'; deviceId: string }
  | { type: 'toggle-device'; deviceId: string }
  | { type: 'sidebar'; visible: boolean }
  | { type: 'panel'; open: boolean }
  | { type: 'exec-device'; deviceId: string | null }
  | { type: 'exec-start'; run: ExecRun }
  | { type: 'exec-id'; clientId: string; execId: string }
  | {
      type: 'exec-output'
      deviceId: string
      execId: string
      stream: ExecStream
      data: string
      truncated?: boolean
      at: number
    }
  | {
      type: 'exec-exit'
      deviceId: string
      execId: string
      code: number | null
      signal: string | null
      reason: ExecExitReason
      at: number
    }
  | { type: 'exec-select'; id: string | null }
  | { type: 'exec-status'; id: string; status: ExecRunStatus }
  | { type: 'gateway-info'; info: GatewayInfoResponse | undefined }
  | { type: 'config'; config: import('@starhive/protocol').ConfigResponse }
  | { type: 'updates'; updates: UpdateRecord[] }
  | { type: 'update'; update: UpdateRecord }
  | { type: 'artifacts'; artifacts: ArtifactInfo[] }
  | { type: 'artifact'; artifact: ArtifactInfo }
  | { type: 'ack-update'; updateId: string }
  | { type: 'clear-new'; deviceId: string }
  | { type: 'connection'; connection: ConnectionState }
  | { type: 'modal'; modal: ModalState }
  | { type: 'palette'; open: boolean }
  | { type: 'toast'; message: string; actionLabel?: string; action?: () => void; tone?: ToastTone }
  | { type: 'dismiss-toast'; id: number }
  | { type: 'gateway-updating'; value: boolean }
  | { type: 'reset' }

function mergeUpdate(updates: UpdateRecord[], update: UpdateRecord): UpdateRecord[] {
  return [update, ...updates.filter(item => item.updateId !== update.updateId)].sort((left, right) =>
    right.createdAt.localeCompare(left.createdAt),
  )
}

export function patchDeviceForUpdate(device: DeviceSummary, update: UpdateRecord): DeviceSummary {
  if (update.target !== device.deviceId) return device
  if (update.status !== 'succeeded') return device
  // 更新成功后旧的 updateAvailable 已过期；等下一次 device.status 带回最新判定。
  return { ...device, version: update.to, updateAvailable: undefined }
}

const MAX_EXEC_OUTPUT = 400
const MAX_TOASTS = 4

function appendOutput(run: ExecRun, line: ExecOutputLine): ExecRun {
  const output = [...run.output, line]
  return {
    ...run,
    output: output.length > MAX_EXEC_OUTPUT ? output.slice(output.length - MAX_EXEC_OUTPUT) : output,
  }
}

/** 终端标签 key（唯一实现见 state/terminalKey，调用方保持既有名字）。 */
export function tabKey(deviceId: string, session: string): string {
  return terminalKey(deviceId, session)
}

/** 编辑器标签 key：同一设备上的同一根目录只开一个标签。 */
export function editorTabKey(deviceId: string, rootPath: string): string {
  return `editor\u0000${deviceId}\u0000${rootPath}`
}

export function chatTabKey(deviceId: string, chatId: string): string {
  return `chat\u0000${deviceId}\u0000${chatId}`
}

/** 三类标签统一的显示名取值。 */
export function tabLabel(tab: Tab): string {
  return tab.type === 'terminal' ? tab.displayName : tab.label
}

export function reducer(state: AppState, action: Action): AppState {
  switch (action.type) {
    case 'auth':
      return { ...state, auth: action.auth, loginExpired: action.expired ?? false }
    case 'devices': {
      const expanded = { ...state.expanded }
      for (const device of action.devices) {
        if (expanded[device.deviceId] === undefined) expanded[device.deviceId] = device.status === 'online'
      }
      return {
        ...state,
        expanded,
        knownDeviceIds: action.devices.map(device => device.deviceId),
        newDeviceIds: state.newDeviceIds.filter(id =>
          action.devices.some(device => device.deviceId === id),
        ),
        execDevice:
          state.execDevice !== null && action.devices.some(d => d.deviceId === state.execDevice)
            ? state.execDevice
            : (action.devices.find(device => device.status === 'online')?.deviceId ?? null),
      }
    }
    case 'device': {
      const isNew = !state.knownDeviceIds.includes(action.device.deviceId)
      return {
        ...state,
        knownDeviceIds: isNew
          ? [...state.knownDeviceIds, action.device.deviceId]
          : state.knownDeviceIds,
        newDeviceIds: isNew ? [...state.newDeviceIds, action.device.deviceId] : state.newDeviceIds,
        expanded:
          isNew && state.expanded[action.device.deviceId] === undefined
            ? { ...state.expanded, [action.device.deviceId]: action.device.status === 'online' }
            : state.expanded,
      }
    }
    case 'remove-device': {
      const expanded = { ...state.expanded }
      delete expanded[action.deviceId]
      return {
        ...state,
        knownDeviceIds: state.knownDeviceIds.filter(id => id !== action.deviceId),
        newDeviceIds: state.newDeviceIds.filter(id => id !== action.deviceId),
        expanded,
        execDevice: state.execDevice === action.deviceId ? null : state.execDevice,
      }
    }
    case 'toggle-device':
      return {
        ...state,
        expanded: {
          ...state.expanded,
          [action.deviceId]: !(state.expanded[action.deviceId] ?? false),
        },
      }
    case 'sidebar':
      return { ...state, sidebar: action.visible }
    case 'panel':
      return { ...state, panel: action.open }
    case 'exec-device':
      return { ...state, execDevice: action.deviceId }
    case 'exec-start':
      return {
        ...state,
        execs: [...state.execs, action.run],
        execSelected: action.run.id,
        panel: true,
      }
    case 'exec-id': {
      const current = state.execs.find(run => run.id === action.clientId)
      if (current === undefined) return state
      const duplicate = state.execs.find(
        run => run.id !== current.id && run.execId === action.execId,
      )
      const merged: ExecRun =
        duplicate === undefined
          ? { ...current, execId: action.execId }
          : {
              ...current,
              execId: action.execId,
              output: duplicate.output.length > 0 ? duplicate.output : current.output,
              truncated: current.truncated || duplicate.truncated,
              status: duplicate.status === 'running' ? current.status : duplicate.status,
              code: duplicate.code ?? current.code,
              signal: duplicate.signal ?? current.signal,
              finishedAt: duplicate.finishedAt ?? current.finishedAt,
            }
      return {
        ...state,
        execs: state.execs
          .filter(run => duplicate === undefined || run.id !== duplicate.id)
          .map(run => (run.id === current.id ? merged : run)),
        execSelected: state.execSelected === duplicate?.id ? current.id : state.execSelected,
      }
    }
    case 'exec-output': {
      const target = state.execs.find(
        run => run.deviceId === action.deviceId && run.execId === action.execId,
      )
      const pending =
        target ??
        [...state.execs]
          .reverse()
          .find(
            run =>
              run.deviceId === action.deviceId &&
              run.execId === undefined &&
              run.status === 'running',
          )
      if (pending === undefined) {
        const created: ExecRun = {
          id: `event-${action.deviceId}-${action.execId}`,
          clientId: `event-${action.deviceId}-${action.execId}`,
          execId: action.execId,
          deviceId: action.deviceId,
          cmd: '（来自设备的命令）',
          status: 'running',
          output: [],
          truncated: false,
          startedAt: action.at,
        }
        return {
          ...state,
          execs: [
            ...state.execs,
            appendOutput(
              action.truncated === true ? { ...created, truncated: true } : created,
              { stream: action.stream, text: action.data },
            ),
          ],
          execSelected: created.id,
        }
      }
      const next = appendOutput(pending, { stream: action.stream, text: action.data })
      return {
        ...state,
        execs: state.execs.map(run =>
          run.id === pending.id
            ? {
                ...next,
                execId: run.execId ?? action.execId,
                truncated: run.truncated || action.truncated === true,
              }
            : run,
        ),
      }
    }
    case 'exec-exit': {
      const status = execExitStatus(action.reason, action.code)
      const target = state.execs.find(
        run => run.deviceId === action.deviceId && run.execId === action.execId,
      )
      const pending =
        target ??
        [...state.execs]
          .reverse()
          .find(
            run =>
              run.deviceId === action.deviceId &&
              run.execId === undefined &&
              run.status === 'running',
          )
      if (pending === undefined) {
        return {
          ...state,
          execs: [
            ...state.execs,
            {
              id: `event-${action.deviceId}-${action.execId}`,
              clientId: `event-${action.deviceId}-${action.execId}`,
              execId: action.execId,
              deviceId: action.deviceId,
              cmd: '（来自设备的命令）',
              status,
              output: [],
              truncated: false,
              startedAt: action.at,
              finishedAt: action.at,
              code: action.code,
              signal: action.signal,
            },
          ],
        }
      }
      return {
        ...state,
        execs: state.execs.map(run =>
          run.id === pending.id
            ? {
                ...run,
                execId: run.execId ?? action.execId,
                status,
                code: action.code,
                signal: action.signal,
                finishedAt: action.at,
              }
            : run,
        ),
      }
    }
    case 'exec-select':
      return { ...state, execSelected: action.id }
    case 'exec-status':
      return {
        ...state,
        execs: state.execs.map(run =>
          run.id === action.id
            ? { ...run, status: action.status, finishedAt: run.finishedAt ?? Date.now() }
            : run,
        ),
      }
    case 'gateway-info':
      return { ...state, gatewayInfo: action.info }
    case 'config':
      return { ...state, config: action.config }
    case 'updates':
      return { ...state, updates: action.updates }
    case 'update': {
      const next = mergeUpdate(state.updates, action.update)
      return {
        ...state,
        updates: next,
      }
    }
    case 'artifacts':
      return { ...state, artifacts: action.artifacts }
    case 'artifact':
      return {
        ...state,
        artifacts: [
          action.artifact,
          ...state.artifacts.filter(
            item =>
              !(item.kind === action.artifact.kind && item.version === action.artifact.version),
          ),
        ],
      }
    case 'ack-update':
      return {
        ...state,
        ackedUpdates: state.ackedUpdates.includes(action.updateId)
          ? state.ackedUpdates
          : [...state.ackedUpdates, action.updateId],
      }
    case 'clear-new':
      return {
        ...state,
        newDeviceIds: state.newDeviceIds.filter(id => id !== action.deviceId),
      }
    case 'connection':
      return { ...state, connection: action.connection }
    case 'modal':
      return { ...state, modal: action.modal }
    case 'palette':
      return { ...state, paletteOpen: action.open }
    case 'toast': {
      const toast: Toast = {
        id: state.toastSeq + 1,
        message: action.message,
        ...(action.tone !== undefined ? { tone: action.tone } : {}),
        actionLabel: action.actionLabel,
        action: action.action,
      }
      const deduped = state.toasts.filter(
        item => !(item.message === toast.message && item.actionLabel === toast.actionLabel),
      )
      const next = [...deduped, toast]
      return {
        ...state,
        toasts: next.length > MAX_TOASTS ? next.slice(next.length - MAX_TOASTS) : next,
        toastSeq: toast.id,
      }
    }
    case 'dismiss-toast':
      return { ...state, toasts: state.toasts.filter(toast => toast.id !== action.id) }
    case 'gateway-updating':
      return { ...state, gatewayUpdating: action.value }
    case 'reset':
      return { ...initialAppState, auth: 'login' }
  }
}

export function updateForTarget(state: AppState, target: string): UpdateRecord | undefined {
  return state.updates.find(update => update.target === target)
}

export function deviceUpdates(state: AppState, deviceId: string): UpdateRecord[] {
  return state.updates.filter(update => update.target === deviceId)
}

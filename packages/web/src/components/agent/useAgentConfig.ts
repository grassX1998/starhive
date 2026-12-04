import type {
  AgentConfig,
  AgentConfigDeviceStatus,
  AgentConfigSecretStatus,
  AgentConfigValidationError,
  EngineStatusMap,
  WorkspaceRole,
} from '@starhive/protocol'
import { validateAgentConfig } from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { isApiError } from '../../api/client'
import type { UiConnection } from '../../conn/UiConnection'
import { AGENT_UI } from '../../copy'
import { humanError } from '../../lib/errors'
import { changedKeys } from '../../state/agent'
import type { ToastTone } from '../../state/appState'
import type { AgentConfigApi } from './agentApi'

export type AgentConfigStatus = 'loading' | 'ready' | 'error'

export interface AgentConfigController {
  status: AgentConfigStatus
  loadError: string
  config: AgentConfig | undefined
  saved: AgentConfig | undefined
  secrets: Record<string, AgentConfigSecretStatus>
  deviceStatus: Record<string, AgentConfigDeviceStatus>
  deviceRoles: Record<string, WorkspaceRole>
  liveEngines: Record<string, EngineStatusMap>
  changes: string[]
  dirty: boolean
  saving: boolean
  reload: (options?: { replaceDraft?: boolean }) => Promise<void>
  patch: (mutate: (draft: AgentConfig) => AgentConfig | void) => void
  discard: () => void
  save: () => Promise<boolean>
  saveSecret: (secretId: string, value: string) => Promise<boolean>
  deleteSecret: (secretId: string) => Promise<boolean>
}

export interface UseAgentConfigOptions {
  api: AgentConfigApi
  connection: UiConnection | null
  onToast: (message: string, tone?: ToastTone) => void
}

function clone(config: AgentConfig): AgentConfig {
  return JSON.parse(JSON.stringify(config)) as AgentConfig
}

function loadErrorMessage(error: unknown): string {
  if (isApiError(error)) {
    if (error.status === 404) return '当前 starhive 服务还没有 Agent 配置功能，请更新服务后再试。'
    if (error.status === 503 || error.code === 'UNPROCESSABLE_ENTITY') {
      return 'starhive 服务暂时不可用，稍后再试。'
    }
  }
  return AGENT_UI.errors.loadBody
}

const LEGACY_V8_UNRECOGNIZED_KEY_RE =
  /Unrecognized key.*(?:devices|syncDeviceId|onlyDevices|env|syncedByDeviceId)/i

function formatValidationErrorHint(errors: readonly AgentConfigValidationError[]): string {
  const first = errors[0]
  if (first === undefined) return AGENT_UI.errors.saveInvalid
  const path = first.path
  if (/^skillSources\.\d+\.url$/.test(path)) {
    return 'Git 仓库源地址不能为空，且须为 https://、ssh:// 或 git@host:path 格式。'
  }
  if (/^skillSources\.\d+\.name$/.test(path)) {
    return 'Git 仓库源名称不能为空。'
  }
  if (/^skillSources\.\d+\.subdir$/.test(path)) {
    return 'Git 仓库源子目录须为相对路径（不能以 / 开头、不能包含 .. 或尾部 /）。'
  }
  if (/^skillSources\.\d+\.ref$/.test(path)) {
    return 'Git 仓库源分支 / Tag 不能包含空白字符或以 - 开头。'
  }
  const detail = path.length > 0 ? `${path}: ${first.message}` : first.message
  return `${AGENT_UI.errors.saveInvalid}（${detail}）`
}

function formatSaveErrorMessage(error: unknown): string {
  if (
    isApiError(error) &&
    error.status === 400 &&
    error.serverMessage !== undefined &&
    LEGACY_V8_UNRECOGNIZED_KEY_RE.test(error.serverMessage)
  ) {
    return '保存失败：当前连接的节点服务版本较旧，暂不支持 Skill 按设备订阅/跨节点拉取/环境变量配置，请先升级该节点后再保存（更改还在，可以重试）。'
  }
  const reason = humanError(error).replace(/[。．]+$/, '')
  return `保存失败：${reason}（更改还在，可以重试）。`
}

/** Agent 配置的数据控制：载入、乐观并发保存、密钥、实时事件。 */
export function useAgentConfig(options: UseAgentConfigOptions): AgentConfigController {
  const { api, connection } = options
  const [status, setStatus] = useState<AgentConfigStatus>('loading')
  const [loadError, setLoadError] = useState('')
  const [config, setConfig] = useState<AgentConfig | undefined>(undefined)
  const [saved, setSaved] = useState<AgentConfig | undefined>(undefined)
  const [secrets, setSecrets] = useState<Record<string, AgentConfigSecretStatus>>({})
  const [deviceStatus, setDeviceStatus] = useState<Record<string, AgentConfigDeviceStatus>>({})
  const [deviceRoles, setDeviceRoles] = useState<Record<string, WorkspaceRole>>({})
  const [liveEngines, setLiveEngines] = useState<Record<string, EngineStatusMap>>({})
  const [saving, setSaving] = useState(false)

  const configRef = useRef(config)
  configRef.current = config
  const savedRef = useRef(saved)
  savedRef.current = saved
  const dirty = useMemo(
    () => (saved === undefined || config === undefined ? false : changedKeys(saved, config).length > 0),
    [saved, config],
  )
  const dirtyRef = useRef(dirty)
  dirtyRef.current = dirty
  const savingRef = useRef(saving)
  savingRef.current = saving
  const toastRef = useRef(options.onToast)
  toastRef.current = options.onToast

  const reload = useCallback(async (options?: { replaceDraft?: boolean }): Promise<void> => {
    if (configRef.current === undefined) setStatus('loading')
    try {
      const response = await api.getAgentConfig()
      setSaved(response.config)
      setSecrets(response.secrets)
      setDeviceStatus(response.devices)
      const replaceDraft = options?.replaceDraft === true
      if (replaceDraft || configRef.current === undefined) {
        setConfig(clone(response.config))
      } else {
        setConfig(draft =>
          draft === undefined
            ? clone(response.config)
            : { ...draft, rev: response.config.rev, updatedAt: response.config.updatedAt },
        )
      }
      setStatus('ready')
      setLoadError('')
    } catch (error) {
      setStatus('error')
      setLoadError(loadErrorMessage(error))
    }
  }, [api])

  useEffect(() => {
    void reload({ replaceDraft: true })
  }, [reload])

  useEffect(() => {
    if (api.getWorkspaceStatus === undefined) return undefined
    let active = true
    void api
      .getWorkspaceStatus()
      .then(ws => {
        if (!active) return
        const roles: Record<string, WorkspaceRole> = {}
        for (const member of ws.members) {
          if (!member.revoked) roles[member.deviceId] = member.role
        }
        setDeviceRoles(roles)
      })
      .catch(() => undefined)
    return () => {
      active = false
    }
  }, [api])

  const reloadRef = useRef(reload)
  reloadRef.current = reload

  useEffect(() => {
    if (connection === null) return undefined
    return connection.subscribe(event => {
      if (event.type === 'agent-config-changed') {
        if (savingRef.current) return
        if (dirtyRef.current) toastRef.current(AGENT_UI.common.changedElsewhere)
        else void reloadRef.current({ replaceDraft: true })
        return
      }
      if (event.type === 'agent-config-device-status') {
        setDeviceStatus(current => {
          const appliedRev = event.appliedRev ?? current[event.deviceId]?.appliedRev
          return {
            ...current,
            [event.deviceId]: {
              ...(appliedRev === undefined ? {} : { appliedRev }),
              ...(event.pendingRev === undefined ? {} : { pendingRev: event.pendingRev }),
              ...(event.error === undefined
                ? {}
                : { error: { kind: event.error.kind, message: event.error.message } }),
            },
          }
        })
        return
      }
      if (event.type === 'engines-status') {
        setLiveEngines(current => ({ ...current, [event.deviceId]: event.engines }))
      }
    })
  }, [connection])

  const patch = useCallback((mutate: (draft: AgentConfig) => AgentConfig | void): void => {
    setConfig(current => {
      if (current === undefined) return current
      const next = clone(current)
      // 纯更新函数返回新配置；少量就地修改（附件数组）返回 void，沿用 draft。
      return mutate(next) ?? next
    })
  }, [])

  const discard = useCallback((): void => {
    const base = savedRef.current
    if (base === undefined) return
    setConfig(clone(base))
  }, [])

  const save = useCallback(async (): Promise<boolean> => {
    const draft = configRef.current
    const base = savedRef.current
    if (draft === undefined || base === undefined) return false
    const validation = validateAgentConfig(draft)
    if (!validation.ok) {
      toastRef.current(formatValidationErrorHint(validation.errors), 'warn')
      return false
    }
    savingRef.current = true
    setSaving(true)
    try {
      const response = await api.putAgentConfig({ rev: base.rev, config: draft })
      const next: AgentConfig = { ...draft, rev: response.rev, updatedAt: response.updatedAt }
      setConfig(next)
      setSaved(next)
      return true
    } catch (error) {
      if (isApiError(error) && error.status === 409) {
        toastRef.current(AGENT_UI.common.conflict)
        await reloadRef.current()
        return false
      }
      toastRef.current(formatSaveErrorMessage(error), 'error')
      return false
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }, [api])

  const saveSecret = useCallback(
    async (secretId: string, value: string): Promise<boolean> => {
      try {
        const response = await api.putAgentConfigSecret(secretId, value)
        setSecrets(current => ({
          ...current,
          [secretId]: { set: true, updatedAt: response.updatedAt },
        }))
        toastRef.current(AGENT_UI.common.savedSecret)
        return true
      } catch (error) {
        toastRef.current(formatSaveErrorMessage(error), 'error')
        return false
      }
    },
    [api],
  )

  const deleteSecret = useCallback(
    async (secretId: string): Promise<boolean> => {
      try {
        await api.deleteAgentConfigSecret(secretId)
        setSecrets(current => ({ ...current, [secretId]: { set: false } }))
        toastRef.current(AGENT_UI.common.clearedSecret)
        return true
      } catch (error) {
        toastRef.current(formatSaveErrorMessage(error), 'error')
        return false
      }
    },
    [api],
  )

  const changes = useMemo(
    () => (saved === undefined || config === undefined ? [] : changedKeys(saved, config)),
    [saved, config],
  )

  return {
    status,
    loadError,
    config,
    saved,
    secrets,
    deviceStatus,
    deviceRoles,
    liveEngines,
    changes,
    dirty,
    saving,
    reload,
    patch,
    discard,
    save,
    saveSecret,
    deleteSecret,
  }
}

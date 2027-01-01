import {
  DEFAULT_GITHUB_API_BASE_URL,
  type DeviceSummary,
  type GitHubReleasesResponse,
  type ReleaseSourceUpdateRequest,
  type UpdateRecord,
} from '@starhive/protocol'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'

import type { ApiClient } from '../../api/client'
import type { GatewayInfoResponse } from '../../api/types'
import { isUpdateStaleForDevice, updateHeadline } from '../../copy'
import { Icon } from '../../icons'
import { Button, StatusDot } from '../../ui'
import { humanError } from '../../lib/errors'
import { DesktopClientUpdateCard } from './DesktopClientUpdateCard'
import { ReleaseChangelogList } from './ReleaseChangelogList'
import { ReleaseSourceCard } from './ReleaseSourceCard'

export interface SettingsUpdatesPaneProps {
  devices: DeviceSummary[]
  gatewayInfo: GatewayInfoResponse | undefined
  updates: UpdateRecord[]
  api?: ApiClient
  canWrite: boolean
  now: number
  availableVersionFor: (device: DeviceSummary) => string | undefined
  onDeviceUpdate: (deviceId: string, version: string) => void
  onArtifactsSynced?: () => void
  onToast?: (message: string) => void
}

export function SettingsUpdatesPane(props: SettingsUpdatesPaneProps): ReactNode {
  const [githubState, setGithubState] = useState<GitHubReleasesResponse | undefined>(undefined)
  const [syncing, setSyncing] = useState(false)
  const [downloadingVersion, setDownloadingVersion] = useState<string | null>(null)
  const [configOpen, setConfigOpen] = useState(false)
  const [savingSource, setSavingSource] = useState(false)
  const [busyAutoTargets, setBusyAutoTargets] = useState<Record<string, boolean>>({})
  const [expandedTags, setExpandedTags] = useState<Record<string, boolean>>({})

  const [repoInput, setRepoInput] = useState('')
  const [pollMinutesInput, setPollMinutesInput] = useState('15')
  const [proxyInput, setProxyInput] = useState('')
  const [apiBaseUrlInput, setApiBaseUrlInput] = useState(DEFAULT_GITHUB_API_BASE_URL)
  const [tokenInput, setTokenInput] = useState('')
  const [clearToken, setClearToken] = useState(false)
  const [enabledInput, setEnabledInput] = useState(true)
  const [prereleaseInput, setPrereleaseInput] = useState(false)
  const configOpenRef = useRef(configOpen)
  configOpenRef.current = configOpen

  const syncFormFromSource = useCallback((state: GitHubReleasesResponse | undefined): void => {
    if (state === undefined) return
    setRepoInput(state.source.repo)
    setPollMinutesInput(String(Math.max(1, Math.round(state.source.pollIntervalMs / 60_000))))
    setProxyInput(state.source.proxyUrl ?? '')
    setApiBaseUrlInput(state.source.apiBaseUrl)
    setTokenInput('')
    setClearToken(false)
    setEnabledInput(state.source.enabled)
    setPrereleaseInput(state.source.includePrerelease)
  }, [])

  useEffect(() => {
    const api = props.api
    if (api === undefined) return
    let cancelled = false
    void api
      .getGitHubReleases()
      .then(result => {
        if (cancelled) return
        setGithubState(result)
        syncFormFromSource(result)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [props.api, syncFormFromSource])

  // 打开更新面板期间定时拉取最新检查时间与同步态（后端自动检查完成后界面实时刷新，不覆盖正在编辑的配置表单）。
  const backendSyncing = githubState?.syncing === true
  useEffect(() => {
    const api = props.api
    if (api === undefined) return
    let cancelled = false
    const intervalMs = backendSyncing ? 2_000 : 30_000
    const timer = window.setInterval(() => {
      void api
        .getGitHubReleases()
        .then(result => {
          if (cancelled || result === undefined) return
          setGithubState(result)
          if (!configOpenRef.current) syncFormFromSource(result)
        })
        .catch(() => undefined)
    }, intervalMs)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [props.api, backendSyncing, syncFormFromSource])

  const handleSync = (version?: string): void => {
    const api = props.api
    if (api === undefined) return
    if (version !== undefined) setDownloadingVersion(version)
    else setSyncing(true)
    void api
      .syncGitHubReleases(version !== undefined ? { version } : { force: true })
      .then(res => {
        setGithubState(res.state)
        if (!configOpenRef.current) syncFormFromSource(res.state)
        props.onArtifactsSynced?.()
        if (res.importedCount > 0) {
          props.onToast?.(`已从 GitHub 同步并校验 ${res.importedCount} 个新制品`)
        } else if (res.state.lastError !== undefined) {
          props.onToast?.(`同步完成但有告警：${res.state.lastError}`)
        } else {
          props.onToast?.('已检查 GitHub Releases，当前已是最新')
        }
      })
      .catch((error: unknown) => {
        props.onToast?.(humanError(error))
      })
      .finally(() => {
        setSyncing(false)
        setDownloadingVersion(null)
      })
  }

  const handleSaveSource = (): void => {
    const api = props.api
    if (api === undefined) return
    const minutes = Number(pollMinutesInput)
    const normalizedApiBase = apiBaseUrlInput.trim() || DEFAULT_GITHUB_API_BASE_URL
    const patch: ReleaseSourceUpdateRequest = {
      enabled: enabledInput,
      repo: repoInput.trim(),
      apiBaseUrl: normalizedApiBase,
      includePrerelease: prereleaseInput,
      proxyUrl: proxyInput.trim(),
      ...(Number.isFinite(minutes) && minutes >= 1
        ? { pollIntervalMs: Math.min(1440, Math.max(1, Math.round(minutes))) * 60_000 }
        : {}),
      ...(clearToken ? { token: '' } : tokenInput.trim() !== '' ? { token: tokenInput.trim() } : {}),
    }
    setSavingSource(true)
    void api
      .updateReleaseSource(patch)
      .then(res => {
        setGithubState(prev => (prev === undefined ? prev : { ...prev, source: res.source }))
        setApiBaseUrlInput(res.source.apiBaseUrl)
        setTokenInput('')
        setClearToken(false)
        setConfigOpen(false)
        props.onToast?.('GitHub 发布源设置已保存')
      })
      .catch((error: unknown) => {
        props.onToast?.(humanError(error))
      })
      .finally(() => setSavingSource(false))
  }

  const handleToggleAutoUpdate = (target: string, label: string, enabled: boolean): void => {
    const api = props.api
    if (api === undefined) return
    setBusyAutoTargets(prev => ({ ...prev, [target]: true }))
    void api
      .setAutoUpdate(target, enabled)
      .then(res => {
        setGithubState(prev => (prev === undefined ? prev : { ...prev, autoUpdate: res.autoUpdate }))
        props.onToast?.(enabled ? `已开启「${label}」自动更新` : `已关闭「${label}」自动更新`)
      })
      .catch((error: unknown) => {
        props.onToast?.(humanError(error))
      })
      .finally(() => {
        setBusyAutoTargets(prev => {
          const next = { ...prev }
          delete next[target]
          return next
        })
      })
  }

  return (
    <>
      <h3>版本与更新</h3>
      <DesktopClientUpdateCard {...(props.onToast !== undefined ? { onToast: props.onToast } : {})} />
      {githubState !== undefined ? (
        <ReleaseSourceCard
          githubState={githubState}
          now={props.now}
          canWrite={props.canWrite}
          syncing={syncing}
          configOpen={configOpen}
          savingSource={savingSource}
          repoInput={repoInput}
          pollMinutesInput={pollMinutesInput}
          proxyInput={proxyInput}
          apiBaseUrlInput={apiBaseUrlInput}
          tokenInput={tokenInput}
          clearToken={clearToken}
          enabledInput={enabledInput}
          prereleaseInput={prereleaseInput}
          onToggleConfig={() => setConfigOpen(open => !open)}
          onSync={() => handleSync()}
          onSaveSource={handleSaveSource}
          onRepoChange={setRepoInput}
          onPollMinutesChange={setPollMinutesInput}
          onProxyChange={setProxyInput}
          onApiBaseUrlChange={setApiBaseUrlInput}
          onTokenChange={value => {
            setTokenInput(value)
            if (value !== '') setClearToken(false)
          }}
          onClearTokenChange={checked => {
            setClearToken(checked)
            if (checked) setTokenInput('')
          }}
          onEnabledChange={setEnabledInput}
          onPrereleaseChange={setPrereleaseInput}
        />
      ) : null}

      {props.gatewayInfo?.workspace?.canWrite === false ? (
        <div className="grp" role="status">
          <div className="gi">
            <Icon name="shield" />
            <div className="l">
              当前为普通工作节点（只读）
              <small>可查看版本更新与日志，但仅 Root / Trusted 管理节点可修改发布源或触发更新。</small>
            </div>
          </div>
        </div>
      ) : null}

      <div className="grp">
        {props.devices.map(device => {
          const rawUpdate = props.updates.find(item => item.target === device.deviceId)
          const update = isUpdateStaleForDevice(rawUpdate, device.version) ? undefined : rawUpdate
          const running =
            update !== undefined && (update.status === 'pending' || update.status === 'running')
          const available = running ? undefined : props.availableVersionFor(device)
          const autoEnabled = githubState?.autoUpdate.devices[device.deviceId] ?? false
          const offline = device.status !== 'online'
          const reason = update?.detail?.trim() ?? ''
          const baseDetail = running
            ? update === undefined
              ? '正在更新…'
              : updateHeadline(update)
            : update?.status === 'rolled_back'
              ? reason !== ''
                ? `上次更新失败，已恢复 · ${reason}`
                : '上次更新失败，已恢复'
              : update?.status === 'failed'
                ? reason !== ''
                  ? `上次更新没有成功 · ${reason}`
                  : '上次更新没有成功'
                : update?.status === 'halted'
                  ? '需要处理'
                  : available === undefined
                    ? '已是最新'
                    : `可更新到 ${available}`
          const detail = offline && !running ? `设备离线 · ${baseDetail}` : baseDetail
          return (
            <div className="gi" key={device.deviceId}>
              <StatusDot tone={device.status === 'online' ? 'ok' : 'off'} />
              <div className="l">
                {device.hostname} · {device.version}
                <small>{detail}</small>
              </div>
              {githubState !== undefined ? (
                <label className="auto-toggle">
                  <input
                    type="checkbox"
                    aria-label={`${device.hostname} 自动更新`}
                    checked={autoEnabled}
                    disabled={!props.canWrite || busyAutoTargets[device.deviceId] === true}
                    onChange={e =>
                      handleToggleAutoUpdate(device.deviceId, device.hostname, e.target.checked)
                    }
                  />
                  自动更新
                </label>
              ) : null}
              {available !== undefined ? (
                <Button
                  size="sm"
                  disabled={!props.canWrite || offline}
                  title={offline ? '设备当前离线，上线后可更新' : undefined}
                  onClick={() => props.onDeviceUpdate(device.deviceId, available)}
                >
                  更新
                </Button>
              ) : null}
            </div>
          )
        })}
      </div>

      {githubState !== undefined ? (
        <ReleaseChangelogList
          releases={githubState.releases}
          now={props.now}
          canWrite={props.canWrite}
          syncing={syncing}
          downloadingVersion={downloadingVersion}
          expandedTags={expandedTags}
          onToggleTag={(tagName, nextExpanded) =>
            setExpandedTags(prev => ({ ...prev, [tagName]: nextExpanded }))
          }
          onSyncVersion={handleSync}
        />
      ) : null}

      <p className="muted small" style={{ marginTop: 14 }}>
        引擎版本与自动热更新在「Agent 配置 › Agents」里统一管理；这里只管 starhive 服务与设备端。
      </p>
    </>
  )
}

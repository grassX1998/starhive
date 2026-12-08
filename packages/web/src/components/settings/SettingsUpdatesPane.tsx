import {
  DEFAULT_GITHUB_API_BASE_URL,
  type ArtifactInfo,
  type DeviceSummary,
  type GitHubReleasesResponse,
  type ReleaseSourceUpdateRequest,
  type UpdateRecord,
} from '@starhive/protocol'
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type ReactNode,
} from 'react'

import type { ApiClient } from '../../api/client'
import type { GatewayInfoResponse } from '../../api/types'
import { isUpdateStaleForDevice, relativeTime, updateHeadline } from '../../copy'
import { Icon } from '../../icons'
import { Button, StatusDot } from '../../ui'
import { humanError } from '../../lib/errors'
import { DesktopClientUpdateCard } from './DesktopClientUpdateCard'
import { ReleaseChangelogList } from './ReleaseChangelogList'
import { ReleaseSourceCard } from './ReleaseSourceCard'

export interface UploadFiles {
  tgz: File
  manifest: File
  signature: File
}

type UploadSlot = keyof UploadFiles

const UPLOAD_ACCEPT = '.tgz,.json,.sig'
const ARTIFACT_FILE = /^starhive-(gateway|broker)-(.+?)(?:\.manifest\.json|\.manifest\.sig|\.tgz)$/i

function uploadSlot(file: File): UploadSlot | undefined {
  const name = file.name.toLowerCase()
  if (name.endsWith('.tgz') || name.endsWith('.tar.gz')) return 'tgz'
  if (name.endsWith('.sig')) return 'signature'
  if (name.endsWith('.json')) return 'manifest'
  return undefined
}

/** 已上传版本的人话标签；runtime 版本形如 `node-v22.22.0-linux-x64`。 */
function artifactLabel(artifact: ArtifactInfo): string {
  switch (artifact.kind) {
    case 'gateway':
      return `starhive 服务 ${artifact.version}`
    case 'broker':
      return `设备端 ${artifact.version}`
    case 'runtime': {
      const match = /^node-(v[^-]+)-(.+)$/.exec(artifact.version)
      const nodeVersion = match?.[1]
      const platform = match?.[2]
      return nodeVersion === undefined || platform === undefined
        ? `运行环境 ${artifact.version}`
        : `运行环境 Node ${nodeVersion}（${platform}）`
    }
    case 'launcher':
      return `启动器 ${artifact.version}`
  }
}

function artifactSummary(files: Partial<UploadFiles>): string | undefined {
  const file = files.tgz ?? files.manifest ?? files.signature
  if (file === undefined) return undefined
  const match = ARTIFACT_FILE.exec(file.name)
  if (match === null) return undefined
  const kind = match[1]?.toLowerCase() === 'gateway' ? 'starhive 服务' : '设备端'
  const version = match[2]
  return version === undefined ? kind : `${kind} ${version}`
}

export interface SettingsUpdatesPaneProps {
  devices: DeviceSummary[]
  gatewayInfo: GatewayInfoResponse | undefined
  gatewayUpdating: boolean
  updates: UpdateRecord[]
  artifacts: ArtifactInfo[]
  api?: ApiClient
  canWrite: boolean
  now: number
  availableVersionFor: (device: DeviceSummary) => string | undefined
  onGatewayUpdate: (version: string) => void
  onDeviceUpdate: (deviceId: string, version: string) => void
  onUpload: (files: UploadFiles) => Promise<void>
  onArtifactsSynced?: () => void
  onToast?: (message: string) => void
}

export function SettingsUpdatesPane(props: SettingsUpdatesPaneProps): ReactNode {
  const [files, setFiles] = useState<Partial<UploadFiles>>({})
  const [dragging, setDragging] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [uploadMessage, setUploadMessage] = useState('')
  const [uploadError, setUploadError] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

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

  const isZeroHub = props.gatewayInfo?.workspace !== undefined
  const gatewayVersion = props.gatewayInfo?.version
  const gatewayAvailable = props.gatewayInfo?.updateAvailable?.version
  const gatewayAutoUpdate = githubState?.autoUpdate.gateway ?? false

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

  const addFiles = (incoming: Iterable<File>): void => {
    setUploadError(false)
    setUploadMessage('')
    const next = { ...files }
    const unknown: string[] = []
    for (const file of incoming) {
      const slot = uploadSlot(file)
      if (slot === undefined) {
        unknown.push(file.name)
        continue
      }
      next[slot] = file
    }
    if (unknown.length > 0) {
      setUploadMessage(`无法识别 ${unknown.join('、')}，请选择 .tgz、.json 或 .sig 文件`)
      setUploadError(true)
    }
    setFiles(next)
  }

  const onDrop = (event: ReactDragEvent<HTMLDivElement>): void => {
    event.preventDefault()
    setDragging(false)
    addFiles(event.dataTransfer.files)
  }

  const upload = (): void => {
    if (files.tgz === undefined || files.manifest === undefined || files.signature === undefined) {
      return
    }
    const selected = { tgz: files.tgz, manifest: files.manifest, signature: files.signature }
    setUploading(true)
    setUploadMessage('正在上传并验证签名…')
    setUploadError(false)
    props
      .onUpload(selected)
      .then(() => {
        setUploadMessage('签名有效，已保存')
        setFiles({})
        if (inputRef.current !== null) inputRef.current.value = ''
      })
      .catch(() => {
        setUploadMessage('签名无效，未保存')
        setUploadError(true)
      })
      .finally(() => setUploading(false))
  }

  const selectedCount = [files.tgz, files.manifest, files.signature].filter(
    file => file !== undefined,
  ).length
  const artifact = artifactSummary(files)
  const missing = [
    files.tgz === undefined ? '制品包' : undefined,
    files.manifest === undefined ? '清单' : undefined,
    files.signature === undefined ? '签名' : undefined,
  ].filter((label): label is string => label !== undefined)
  const summary =
    selectedCount === 0
      ? '上传新版本'
      : `${artifact === undefined ? '' : `${artifact} · `}${selectedCount} 个文件已就绪`
  const hint =
    selectedCount === 0
      ? '制品包 .tgz、清单 .json、签名 .sig，可多选或拖放到这里'
      : missing.length > 0
        ? `还缺${missing.join('、')}`
        : '三个文件齐全，可以上传'
  const complete = files.tgz !== undefined && files.manifest !== undefined && files.signature !== undefined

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

      {isZeroHub && props.gatewayInfo?.workspace?.canWrite === false ? (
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

      {isZeroHub ? null : (
        <div className="grp">
          <div className="gi">
            <Icon name="server" />
            <div className="l">
              starhive 服务{gatewayVersion === undefined ? '' : ` · ${gatewayVersion}`}
              <small>
                {gatewayVersion === undefined
                  ? '运行版本暂时无法读取，不影响已上传版本的查看与更新。'
                  : props.gatewayUpdating
                    ? '正在更新…'
                    : gatewayAvailable !== undefined
                      ? `有可用更新 ${gatewayAvailable}。更新时页面会断开几十秒后自动恢复，终端会话不受影响。`
                      : '已是最新版本'}
              </small>
            </div>
            {githubState !== undefined ? (
              <label className="auto-toggle">
                <input
                  type="checkbox"
                  aria-label="starhive 服务自动更新"
                  checked={gatewayAutoUpdate}
                  disabled={!props.canWrite || busyAutoTargets.gateway === true}
                  onChange={e =>
                    handleToggleAutoUpdate('gateway', 'starhive 服务', e.target.checked)
                  }
                />
                自动更新
              </label>
            ) : null}
            {gatewayAvailable !== undefined ? (
              <Button
                variant="primary"
                size="sm"
                disabled={!props.canWrite || props.gatewayUpdating}
                onClick={() => props.onGatewayUpdate(gatewayAvailable)}
              >
                更新
              </Button>
            ) : null}
          </div>
        </div>
      )}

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
                  disabled={!props.canWrite || offline || props.gatewayUpdating}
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

      {isZeroHub ? null : (
        <>
          <div style={{ display: 'flex', alignItems: 'center', marginTop: 20 }}>
            <b style={{ flex: 1 }}>已上传的版本</b>
          </div>
          <div className="grp">
            {props.artifacts.length === 0 ? (
              <div className="gi">
                <div className="l">
                  还没有上传过版本
                  <small>选择设备端或服务端的制品包与签名文件上传，或从 GitHub Release 同步。</small>
                </div>
              </div>
            ) : (
              props.artifacts.map(item => (
                <div className="gi" key={`${item.kind}-${item.version}-${item.platform}`}>
                  <div className="l">
                    {artifactLabel(item)}
                    <small>
                      {relativeTime(item.uploadedAt, props.now)}上传 · 平台 {item.platform} · 签名有效
                    </small>
                  </div>
                </div>
              ))
            )}
          </div>
          <div
            className={`upload-drop${dragging ? ' over' : ''}`}
            role="group"
            aria-label="上传新版本"
            onDragOver={event => {
              event.preventDefault()
              setDragging(true)
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={onDrop}
          >
            <input
              ref={inputRef}
              type="file"
              multiple
              accept={UPLOAD_ACCEPT}
              aria-label="选择制品文件"
              style={{ display: 'none' }}
              onChange={event => {
                if (event.target.files !== null) addFiles(event.target.files)
                event.target.value = ''
              }}
            />
            <Icon name="upload" />
            <div className="l">
              <b>{summary}</b>
              <small>{hint}</small>
            </div>
            <Button size="sm" onClick={() => inputRef.current?.click()}>
              选择文件…
            </Button>
            <Button
              variant="primary"
              size="sm"
              loading={uploading}
              disabled={!complete || !props.canWrite}
              onClick={upload}
            >
              {uploading ? null : <Icon name="upload" />}
              上传
            </Button>
          </div>
          {uploadMessage === '' ? null : (
            <div className="gi">
              <div
                className={`l${uploadError ? ' mark-err' : ''}`}
                role={uploadError ? 'alert' : 'status'}
              >
                {uploadMessage}
              </div>
            </div>
          )}
        </>
      )}
      <p className="muted small" style={{ marginTop: 14 }}>
        引擎版本与自动热更新在「Agent 配置 › Agents」里统一管理；这里只管 starhive 服务与设备端。
      </p>
    </>
  )
}

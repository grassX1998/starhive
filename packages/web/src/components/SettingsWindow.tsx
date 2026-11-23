import type {
  ArtifactInfo,
  ConfigResponse,
  DeviceSummary,
  UpdateRecord,
} from '@starhive/protocol'
import { useEffect, useRef, useState, type DragEvent as ReactDragEvent, type ReactNode } from 'react'

import type { BrokerConfigParams, GatewayInfoResponse } from '../api/types'

import {
  APPEARANCE_UI,
  formatMegabytes,
  formatSeconds,
  relativeTime,
  updateHeadline,
  type ConnectionPhase,
} from '../copy'
import { Icon, type IconName } from '../icons'
import { isMac } from '../hooks/useHotkeys'
import { useSchemePref } from '../hooks/useScheme'
import type { PrefsPane } from '../state/appState'
import { setSchemePref } from '../state/appearance'
import type { SchemePref } from '../state/persistence'
import { Modal } from './Modal'

const MOD = isMac() ? '⌘' : 'Ctrl+'
const ALT = isMac() ? '⌥' : 'Alt+'

interface UploadFiles {
  tgz: File
  manifest: File
  signature: File
}

type UploadSlot = keyof UploadFiles

const UPLOAD_ACCEPT = '.tgz,.json,.sig'

function uploadSlot(file: File): UploadSlot | undefined {
  const name = file.name.toLowerCase()
  if (name.endsWith('.tgz') || name.endsWith('.tar.gz')) return 'tgz'
  if (name.endsWith('.sig')) return 'signature'
  if (name.endsWith('.json')) return 'manifest'
  return undefined
}

const ARTIFACT_FILE = /^starhive-(gateway|broker)-(.+?)(?:\.manifest\.json|\.manifest\.sig|\.tgz)$/i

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

export interface SettingsWindowProps {
  pane: PrefsPane
  devices: DeviceSummary[]
  config: ConfigResponse | undefined
  gatewayInfo: GatewayInfoResponse | undefined
  gatewayUpdating: boolean
  updates: UpdateRecord[]
  artifacts: ArtifactInfo[]
  connection: ConnectionPhase
  canWrite: boolean
  now: number
  availableVersionFor: (device: DeviceSummary) => string | undefined
  onClose: () => void
  onPane: (pane: PrefsPane) => void
  onApplyConfig: (params: BrokerConfigParams) => Promise<void>
  onReloadConfig: () => Promise<void>
  onGatewayUpdate: (version: string) => void
  onDeviceUpdate: (deviceId: string, version: string) => void
  onUpload: (files: UploadFiles) => Promise<void>
  onLogout: () => void
  onOpenAgentConfig: () => void
}

const NAV: Array<{ pane: PrefsPane; label: string; icon: IconName }> = [
  { pane: 'general', label: '通用', icon: 'gear' },
  { pane: 'updates', label: '版本与更新', icon: 'up' },
  { pane: 'keys', label: '快捷键', icon: 'kbd' },
  { pane: 'account', label: '账户', icon: 'key' },
]

const SCHEME_OPTIONS: Array<{ value: SchemePref; label: string }> = [
  { value: 'light', label: APPEARANCE_UI.light },
  { value: 'dark', label: APPEARANCE_UI.dark },
  { value: 'system', label: APPEARANCE_UI.system },
]

function envValue(value: number | undefined, convert: (value: number) => number): string {
  return value === undefined ? '' : String(Math.round(convert(value) * 10) / 10)
}

function GeneralPane(props: SettingsWindowProps): ReactNode {
  const params = props.config?.params
  const schemePref = useSchemePref()
  const [heartbeat, setHeartbeat] = useState(() => envValue(params?.heartbeatIntervalMs, ms => ms / 1000))
  const [offline, setOffline] = useState(() => envValue(params?.onlineTimeoutMs, ms => ms / 1000))
  const [buffer, setBuffer] = useState(() =>
    envValue(params?.maxWsBufferedBytes, bytes => bytes / (1024 * 1024)),
  )
  const [applying, setApplying] = useState(false)
  const [reloading, setReloading] = useState(false)

  useEffect(() => {
    setHeartbeat(envValue(props.config?.params.heartbeatIntervalMs, ms => ms / 1000))
    setOffline(envValue(props.config?.params.onlineTimeoutMs, ms => ms / 1000))
    setBuffer(envValue(props.config?.params.maxWsBufferedBytes, bytes => bytes / (1024 * 1024)))
  }, [props.config])

  const synced = props.devices.filter(device => device.configRev === props.config?.rev).length

  const apply = (): void => {
    const next: BrokerConfigParams = {}
    const hb = Number(heartbeat)
    const off = Number(offline)
    const buf = Number(buffer)
    if (heartbeat !== '' && Number.isFinite(hb) && hb > 0) next.heartbeatIntervalMs = Math.round(hb * 1000)
    if (offline !== '' && Number.isFinite(off) && off > 0) next.onlineTimeoutMs = Math.round(off * 1000)
    if (buffer !== '' && Number.isFinite(buf) && buf > 0) {
      next.maxWsBufferedBytes = Math.round(buf * 1024 * 1024)
    }
    setApplying(true)
    props
      .onApplyConfig(next)
      .catch(() => undefined)
      .finally(() => setApplying(false))
  }

  return (
    <>
      <h3>通用</h3>
      <p className="muted small">修改后立即生效，无需重启。</p>
      <div className="grp">
        <div className="gi">
          <div className="l">
            {APPEARANCE_UI.label}
            <small>{APPEARANCE_UI.hint}</small>
          </div>
          <div className="chips" role="group" aria-label={APPEARANCE_UI.optionsLabel}>
            {SCHEME_OPTIONS.map(item => (
              <button
                key={item.value}
                type="button"
                className={`chip${schemePref === item.value ? ' on' : ''}`}
                aria-pressed={schemePref === item.value}
                onClick={() => setSchemePref(item.value)}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>
      </div>
      <div className="grp">
        <div className="gi">
          <div className="l">
            设备报到间隔
            <small>设备多久向 starhive 报告一次状态</small>
          </div>
          <input
            className="num"
            type="number"
            min="1"
            value={heartbeat}
            aria-label="设备报到间隔（秒）"
            onChange={event => setHeartbeat(event.target.value)}
          />{' '}
          秒
        </div>
        <div className="gi">
          <div className="l">
            离线判定
            <small>超过这个时间没有报到，就显示为离线</small>
          </div>
          <input
            className="num"
            type="number"
            min="1"
            value={offline}
            aria-label="离线判定（秒）"
            onChange={event => setOffline(event.target.value)}
          />{' '}
          秒
        </div>
        <div className="gi">
          <div className="l">
            终端输出缓冲上限
            <small>输出太快超过上限时会断开，避免页面卡死</small>
          </div>
          <input
            className="num"
            type="number"
            min="1"
            value={buffer}
            aria-label="终端输出缓冲上限（MB）"
            onChange={event => setBuffer(event.target.value)}
          />{' '}
          MB
        </div>
      </div>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 14 }}>
        <button
          type="button"
          className="btn pri"
          onClick={apply}
          disabled={!props.canWrite || props.config === undefined || applying}
        >
          {applying ? <span className="spin" /> : null}
          应用
        </button>
        <button
          type="button"
          className="btn"
          disabled={!props.canWrite || reloading}
          onClick={() => {
            setReloading(true)
            props
              .onReloadConfig()
              .catch(() => undefined)
              .finally(() => setReloading(false))
          }}
        >
          <Icon name="refresh" />
          从配置文件重新载入
        </button>
        <span className="muted small" style={{ marginLeft: 'auto' }}>
          {props.config === undefined
            ? '设置暂时无法读取'
            : synced === props.devices.length
              ? '所有设备已同步'
              : `已同步 ${synced}/${props.devices.length} 台 · 离线设备上线后自动同步`}
        </span>
      </div>
      <p className="muted small" style={{ marginTop: 18 }}>
        监听地址和端口需要在服务器上修改，并重启 starhive。
      </p>
      {props.config === undefined ? (
        <p className="muted small">
          当前值：报到间隔与超时由服务端决定。设备报到后即可看到同步进度。
        </p>
      ) : (
        <p className="muted small">
          当前生效：报到间隔 {formatSeconds(props.config.params.heartbeatIntervalMs ?? 0)} · 缓冲上限{' '}
          {formatMegabytes(props.config.params.maxWsBufferedBytes ?? 0)}
        </p>
      )}
    </>
  )
}

function UpdatesPane(props: SettingsWindowProps): ReactNode {
  const [files, setFiles] = useState<Partial<UploadFiles>>({})
  const [dragging, setDragging] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [uploadMessage, setUploadMessage] = useState('')
  const [uploadError, setUploadError] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  const gatewayVersion = props.gatewayInfo?.version
  const gatewayAvailable = props.gatewayInfo?.updateAvailable?.version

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
          {gatewayAvailable !== undefined ? (
            <button
              type="button"
              className="btn pri sm"
              disabled={!props.canWrite || props.gatewayUpdating}
              onClick={() => props.onGatewayUpdate(gatewayAvailable)}
            >
              更新
            </button>
          ) : null}
        </div>
      </div>
      <div className="grp">
        {props.devices.map(device => {
          const update = props.updates.find(item => item.target === device.deviceId)
          const running =
            update !== undefined && (update.status === 'pending' || update.status === 'running')
          const available = running ? undefined : props.availableVersionFor(device)
          const detail = running
            ? update === undefined
              ? '正在更新…'
              : updateHeadline(update)
            : update?.status === 'rolled_back'
                ? '上次更新失败，已恢复'
                : update?.status === 'failed'
                  ? '上次更新没有成功'
                  : update?.status === 'halted'
                    ? '需要处理'
                    : available === undefined
                      ? '已是最新'
                      : `可更新到 ${available}`
          return (
            <div className="gi" key={device.deviceId}>
              <span className={`dot ${device.status === 'online' ? '' : 'off'}`} aria-hidden="true" />
              <div className="l">
                {device.hostname} · {device.version}
                <small>{detail}</small>
              </div>
              {available !== undefined ? (
                <button
                  type="button"
                  className="btn sm"
                  disabled={
                    !props.canWrite || device.status !== 'online' || props.gatewayUpdating
                  }
                  onClick={() => props.onDeviceUpdate(device.deviceId, available)}
                >
                  更新
                </button>
              ) : null}
            </div>
          )
        })}
      </div>
      <div style={{ display: 'flex', alignItems: 'center', marginTop: 20 }}>
        <b style={{ flex: 1 }}>已上传的版本</b>
      </div>
      <div className="grp">
        {props.artifacts.length === 0 ? (
          <div className="gi">
            <div className="l">
              还没有上传过版本
              <small>选择设备端或服务端的制品包与签名文件上传。</small>
            </div>
          </div>
        ) : (
          props.artifacts.map(artifact => (
            <div className="gi" key={`${artifact.kind}-${artifact.version}-${artifact.platform}`}>
              <div className="l">
                {artifactLabel(artifact)}
                <small>
                  {relativeTime(artifact.uploadedAt, props.now)}上传 · 平台 {artifact.platform} ·
                  签名有效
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
        <button type="button" className="btn sm" onClick={() => inputRef.current?.click()}>
          选择文件…
        </button>
        <button
          type="button"
          className="btn pri sm"
          disabled={!complete || uploading || !props.canWrite}
          onClick={upload}
        >
          {uploading ? <span className="spin" /> : <Icon name="upload" />}
          上传
        </button>
      </div>
      {uploadMessage === '' ? null : (
        <div className="gi">
          <div className={`l${uploadError ? ' mark-err' : ''}`} role={uploadError ? 'alert' : 'status'}>
            {uploadMessage}
          </div>
        </div>
      )}
      <p className="muted small" style={{ marginTop: 14 }}>
        引擎版本在「Agent 配置 › 引擎与版本」里统一管理；这里只管 starhive 服务与设备端。
      </p>
    </>
  )
}

function KeysPane(): ReactNode {
  const rows: Array<[string, string]> = [
    ['搜索与命令', `${MOD}K`],
    ['新建终端', `${ALT}T`],
    ['关闭标签（不结束会话）', `${ALT}W`],
    ['切换到第 1–9 个标签', `${ALT}1…9`],
    ['运行命令面板', `${ALT}J`],
    ['显示 / 隐藏侧边栏', `${ALT}B`],
    ['设置', `${MOD},`],
    ['关闭弹窗 / 菜单', 'Esc'],
  ]
  return (
    <>
      <h3>快捷键</h3>
      <div className="grp">
        {rows.map(([label, key]) => (
          <div className="gi" key={label}>
            <div className="l">{label}</div>
            <kbd>{key}</kbd>
          </div>
        ))}
      </div>
      <p className="muted small">
        浏览器会占用 {MOD}T / {MOD}W，因此默认使用 {ALT} 组合。
      </p>
    </>
  )
}

function groupedFingerprint(value: string): string {
  const hex = value.replace(/[^0-9a-fA-F]/g, '').toUpperCase()
  if (hex === '') return value
  return hex.match(/.{1,2}/g)?.join(':') ?? hex
}

function AccountPane(props: SettingsWindowProps): ReactNode {
  const tls = props.gatewayInfo?.tls
  const [copied, setCopied] = useState('复制')

  const copyFingerprint = (): void => {
    if (tls === undefined) return
    const write = navigator.clipboard?.writeText(tls.caFingerprint)
    if (write === undefined) {
      setCopied('复制失败')
      return
    }
    void write.then(
      () => setCopied('已复制'),
      () => setCopied('复制失败'),
    )
  }

  return (
    <>
      <h3>账户</h3>
      <div className="grp">
        <div className="gi">
          <div className="l">
            已登录<small>登录状态有效</small>
          </div>
          <button type="button" className="btn sm" onClick={props.onLogout}>
            <Icon name="out" />
            退出登录
          </button>
        </div>
      </div>

      <h3 style={{ marginTop: 18 }}>安全连接</h3>
      {tls === undefined ? (
        <div className="grp">
          <div className="gi">
            <div className="l">
              当前为本机明文连接（开发模式）
              <small>部署到内网并启用证书后，这里会显示连接信息。</small>
            </div>
          </div>
        </div>
      ) : (
        <>
          <div className="grp">
            <div className="gi">
              <Icon name="check" />
              <div className="l">
                已启用加密连接
                <small>浏览器与 starhive 之间的通信已加密。</small>
              </div>
            </div>
            <div className="gi">
              <div className="l">
                CA 指纹
                <small>用于核对下载的根证书是否来自这台 starhive。</small>
                <code
                  style={{
                    display: 'block',
                    marginTop: 6,
                    fontFamily: 'var(--mono)',
                    fontSize: 11,
                    overflowWrap: 'anywhere',
                  }}
                >
                  {groupedFingerprint(tls.caFingerprint)}
                </code>
              </div>
              <button type="button" className="btn sm" onClick={copyFingerprint}>
                <Icon name="copy" />
                {copied}
              </button>
            </div>
            <div className="gi">
              <div className="l">
                根证书
                <small>安装一次后，浏览器不再提示连接不安全。</small>
              </div>
              <a className="btn sm" href={tls.caUrl}>
                下载根证书
              </a>
            </div>
          </div>
          <div className="grp">
            <div className="gi">
              <div className="l">
                安装指引
                <small>macOS：双击证书，导入「钥匙串访问」并设为始终信任。</small>
                <small>Windows：双击证书，选择「安装证书」并放入「受信任的根证书颁发机构」。</small>
                <small>Linux：在浏览器设置中导入证书，勾选用于识别网站。</small>
              </div>
            </div>
          </div>
        </>
      )}
    </>
  )
}

export function SettingsWindow(props: SettingsWindowProps): ReactNode {
  let body: ReactNode
  if (props.pane === 'general') body = <GeneralPane {...props} />
  else if (props.pane === 'updates') body = <UpdatesPane {...props} />
  else if (props.pane === 'keys') body = <KeysPane />
  else body = <AccountPane {...props} />

  return (
    <Modal label="设置" className="prefs" onClose={props.onClose}>
      <nav className="pnav" aria-label="设置分栏">
        <h2>设置</h2>
        {NAV.map(item => (
          <button
            key={item.pane}
            type="button"
            className={`row${item.pane === props.pane ? ' sel' : ''}`}
            aria-current={item.pane === props.pane}
            onClick={() => props.onPane(item.pane)}
          >
            <Icon name={item.icon} />
            <span className="lbl">{item.label}</span>
          </button>
        ))}
        <button
          type="button"
          className="row"
          style={{ marginTop: 10, borderTop: '1px solid var(--line)' }}
          onClick={props.onOpenAgentConfig}
        >
          <Icon name="agent" />
          <span className="lbl">Agent 配置</span>
          <span className="meta">↗</span>
        </button>
      </nav>
      <div className="pc">
        <button
          type="button"
          className="ib"
          style={{ position: 'absolute', right: 12, top: 12 }}
          onClick={props.onClose}
          aria-label="关闭"
        >
          <Icon name="x" />
        </button>
        {body}
      </div>
    </Modal>
  )
}

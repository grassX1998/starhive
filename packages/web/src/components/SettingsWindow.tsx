import type {
  ArtifactInfo,
  ConfigResponse,
  DeviceSummary,
  UpdateRecord,
} from '@starhive/protocol'
import { useEffect, useState, type ReactNode } from 'react'

import type { ApiClient } from '../api/client'
import type { BrokerConfigParams, GatewayInfoResponse } from '../api/types'
import type { UiConnection } from '../conn/UiConnection'
import { formatMegabytes, formatSeconds, type ConnectionPhase } from '../copy'
import { Icon, type IconName } from '../icons'
import { isMac } from '../hooks/useHotkeys'
import type { PrefsPane } from '../state/appState'
import { resolveWorkspacePermissions } from '../state/workspacePermissions'
import { Button, IconButton } from '../ui'
import { Modal } from './Modal'
import { SettingsAccountPane } from './settings/SettingsAccountPane'
import { SettingsAdvancedPane } from './settings/SettingsAdvancedPane'
import { SettingsScmPane } from './settings/SettingsScmPane'
import { SettingsUpdatesPane, type UploadFiles } from './settings/SettingsUpdatesPane'
import { SettingsWorkspacePane } from './settings/SettingsWorkspacePane'
import { SettingsThemeSection } from './SettingsThemeSection'

const MOD = isMac() ? '⌘' : 'Ctrl+'
const ALT = isMac() ? '⌥' : 'Alt+'

export interface SettingsWindowProps {
  pane: PrefsPane
  devices: DeviceSummary[]
  config: ConfigResponse | undefined
  gatewayInfo: GatewayInfoResponse | undefined
  gatewayUpdating: boolean
  updates: UpdateRecord[]
  artifacts: ArtifactInfo[]
  connection: ConnectionPhase
  api?: ApiClient
  uiConnection?: UiConnection | null
  canWrite: boolean
  now: number
  availableVersionFor: (device: DeviceSummary) => string | undefined
  onClose: () => void
  onPane: (pane: PrefsPane) => void
  onApplyConfig?: (params: BrokerConfigParams) => Promise<void>
  onReloadConfig?: () => Promise<void>
  onGatewayUpdate: (version: string) => void
  onDeviceUpdate: (deviceId: string, version: string) => void
  onUpload?: (files: UploadFiles) => Promise<void>
  onArtifactsSynced?: () => void
  onLogout: () => void
  onOpenAgentConfig: () => void
  onOpenNetworkPolicy?: () => void
  onToast?: (message: string) => void
}

const NAV: Array<{ pane: PrefsPane; label: string; icon: IconName }> = [
  { pane: 'general', label: '通用', icon: 'gear' },
  { pane: 'updates', label: '版本与更新', icon: 'up' },
  { pane: 'scm', label: '远端仓库', icon: 'shield' },
  { pane: 'advanced', label: '高级', icon: 'brain' },
  { pane: 'keys', label: '快捷键', icon: 'kbd' },
  { pane: 'account', label: '账户', icon: 'key' },
]

function envValue(value: number | undefined, convert: (value: number) => number): string {
  return value === undefined ? '' : String(Math.round(convert(value) * 10) / 10)
}

function GeneralPane(props: SettingsWindowProps): ReactNode {
  const params = props.config?.params
  const [heartbeat, setHeartbeat] = useState(() =>
    envValue(params?.heartbeatIntervalMs, ms => ms / 1000),
  )
  const [offline, setOffline] = useState(() =>
    envValue(params?.onlineTimeoutMs, ms => ms / 1000),
  )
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

  const hasLegacyGatewayConfig =
    props.gatewayInfo?.workspace === undefined &&
    props.onApplyConfig !== undefined &&
    props.onReloadConfig !== undefined

  const apply = (): void => {
    if (props.onApplyConfig === undefined) return
    const next: BrokerConfigParams = {}
    const hb = Number(heartbeat)
    const off = Number(offline)
    const buf = Number(buffer)
    if (heartbeat !== '' && Number.isFinite(hb) && hb > 0) {
      next.heartbeatIntervalMs = Math.round(hb * 1000)
    }
    if (offline !== '' && Number.isFinite(off) && off > 0) {
      next.onlineTimeoutMs = Math.round(off * 1000)
    }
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
      <SettingsThemeSection />
      {hasLegacyGatewayConfig ? (
        <>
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
            <Button
              variant="primary"
              loading={applying}
              onClick={apply}
              disabled={!props.canWrite || props.config === undefined}
            >
              应用
            </Button>
            <Button
              loading={reloading}
              disabled={!props.canWrite}
              onClick={() => {
                if (props.onReloadConfig === undefined) return
                setReloading(true)
                props
                  .onReloadConfig()
                  .catch(() => undefined)
                  .finally(() => setReloading(false))
              }}
            >
              {reloading ? null : <Icon name="refresh" />}
              从配置文件重新载入
            </Button>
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
      ) : null}
    </>
  )
}

function KeysPane(): ReactNode {
  const rows: Array<[string, string]> = [
    ['搜索与命令', `${MOD}K / F1`],
    ['跳转下一待处理审批 / 提案', `${ALT}A`],
    ['切换到第 1–9 个项目', `${ALT}1…9`],
    ['显示 / 隐藏侧边栏', `${ALT}B`],
    ['显示 / 隐藏对话列', `${ALT}L`],
    ['聚焦对话输入框', `${ALT}I`],
    ['显示 / 隐藏文件树', `${ALT}E`],
    ['显示 / 隐藏底部终端（项目外为运行命令）', `${ALT}J`],
    ['新建终端', `${ALT}T`],
    ['关闭当前终端或文件标签', `${ALT}W`],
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

export function SettingsWindow(props: SettingsWindowProps): ReactNode {
  const workspacePerms = resolveWorkspacePermissions(props.gatewayInfo, props.canWrite)
  const hasWorkspace = workspacePerms.hasWorkspace
  const workspaceCanWrite = workspacePerms.canWriteWorkspace
  const navItems: Array<{ pane: PrefsPane; label: string; icon: IconName }> = hasWorkspace
    ? [
        { pane: 'general', label: '通用', icon: 'gear' },
        { pane: 'workspace', label: '工作区与角色', icon: 'shield' },
        { pane: 'updates', label: '版本与更新', icon: 'up' },
        { pane: 'scm', label: '远端仓库', icon: 'shield' },
        { pane: 'advanced', label: '高级', icon: 'brain' },
        { pane: 'keys', label: '快捷键', icon: 'kbd' },
        { pane: 'account', label: '账户', icon: 'key' },
      ]
    : NAV

  let body: ReactNode
  if (props.pane === 'general') body = <GeneralPane {...props} />
  else if (props.pane === 'workspace') {
    body = (
      <SettingsWorkspacePane
        {...(props.api !== undefined ? { api: props.api } : {})}
        canWrite={workspaceCanWrite}
        now={props.now}
        {...(props.onToast !== undefined ? { onToast: props.onToast } : {})}
      />
    )
  } else if (props.pane === 'updates') {
    body = <SettingsUpdatesPane {...props} canWrite={workspaceCanWrite} />
  } else if (props.pane === 'scm') {
    body = (
      <SettingsScmPane
        devices={props.devices}
        canWrite={props.canWrite}
        {...(props.uiConnection !== undefined ? { uiConnection: props.uiConnection } : {})}
        {...(props.onToast !== undefined ? { onToast: props.onToast } : {})}
      />
    )
  } else if (props.pane === 'advanced') {
    body = (
      <SettingsAdvancedPane
        devices={props.devices}
        canWrite={workspaceCanWrite}
        {...(props.api !== undefined ? { api: props.api } : {})}
        {...(props.uiConnection !== undefined ? { uiConnection: props.uiConnection } : {})}
        {...(props.onToast !== undefined ? { onToast: props.onToast } : {})}
      />
    )
  } else if (props.pane === 'keys') body = <KeysPane />
  else body = <SettingsAccountPane gatewayInfo={props.gatewayInfo} onLogout={props.onLogout} />

  return (
    <Modal label="设置" className="prefs" onClose={props.onClose}>
      <nav className="pnav" aria-label="设置分栏">
        <h2>设置</h2>
        {navItems.map(item => (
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
        {props.onOpenNetworkPolicy !== undefined ? (
          <button type="button" className="row" onClick={props.onOpenNetworkPolicy}>
            <Icon name="shield" />
            <span className="lbl">网络策略</span>
            <span className="meta">↗</span>
          </button>
        ) : null}
      </nav>
      <div className="pc">
        <IconButton
          label="关闭"
          style={{ position: 'absolute', right: 12, top: 12 }}
          onClick={props.onClose}
        >
          <Icon name="x" />
        </IconButton>
        {body}
      </div>
    </Modal>
  )
}

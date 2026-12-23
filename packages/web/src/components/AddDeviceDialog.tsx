import type {
  CreateJoinTokenRequest,
  CreateJoinTokenResponse,
  DeviceSummary,
  WorkspaceInviteResponse,
  WorkspaceStatusResponse,
} from '@starhive/protocol'

type WorkspacePendingJoinRequest = WorkspaceStatusResponse['pendingRequests'][number]
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import { isApiError } from '../api/client'
import type { GatewayTailnetEntry } from '../api/types'
import { apiErrorText } from '../copy'
import { Icon } from '../icons'
import { isMac } from '../hooks/useHotkeys'
import { copyTextToClipboard } from '../lib/clipboard'
import { humanError } from '../lib/errors'
import { buildQrSvgData } from '../lib/qrSvg'
import { Modal } from './Modal'

const MOD = isMac() ? '⌘' : 'Ctrl+'

function remainingSeconds(expiresAt: string): number {
  const expiry = Date.parse(expiresAt)
  if (Number.isNaN(expiry)) return 0
  return Math.max(0, Math.floor((expiry - Date.now()) / 1000))
}

function formatCountdown(seconds: number): string {
  const minutes = Math.floor(seconds / 60)
  return `${minutes}:${String(seconds % 60).padStart(2, '0')}`
}

function formatSasCode(raw: string): string {
  const digits = raw.replace(/\s+/g, '')
  return digits.length === 6 ? `${digits.slice(0, 3)} ${digits.slice(3)}` : raw
}

export interface AddDeviceDialogProps {
  devices: DeviceSummary[]
  tailnetEntries?: GatewayTailnetEntry[]
  createToken: (options?: CreateJoinTokenRequest) => Promise<CreateJoinTokenResponse>
  /** 生成桌面/手机客户端配对二维码与令牌（不传时在扫码标签页展示引导提示）。 */
  createClientInvite?: () => Promise<WorkspaceInviteResponse>
  /** 二维码弹窗期间轮询待审批入域申请，检测到新申请后原地切换为 SAS 核对审批卡。 */
  pollPendingRequests?: () => Promise<WorkspacePendingJoinRequest[]>
  onApproveJoinRequest?: (
    requestId: string,
    role: 'trusted' | 'untrusted',
    hostname: string,
  ) => Promise<void>
  onRejectJoinRequest?: (requestId: string, hostname: string) => Promise<void>
  isRoot?: boolean
  /** 跳转到「设置 → 工作区成员」审批待处理申请。 */
  onOpenWorkspaceSettings?: () => void
  initialTab?: 'node' | 'client'
  onClose: () => void
  onStartSession: (deviceId: string) => void
}

export function AddDeviceDialog(props: AddDeviceDialogProps): ReactNode {
  const entries = props.tailnetEntries ?? []
  const hasTailnet = entries.length > 0
  const [tab, setTab] = useState<'node' | 'client'>(props.initialTab ?? 'node')
  const [entry, setEntry] = useState<string>(() => entries[0]?.name ?? '')
  const [netOnly, setNetOnly] = useState(false)
  const [token, setToken] = useState<CreateJoinTokenResponse | null>(null)
  const [error, setError] = useState('')
  const [left, setLeft] = useState(0)
  const [copiedCmd, setCopiedCmd] = useState('复制')
  const [copiedAccess, setCopiedAccess] = useState('复制')
  const [baseline, setBaseline] = useState<string[]>(() => props.devices.map(d => d.deviceId))
  const [creating, setCreating] = useState(false)
  const [clientInvite, setClientInvite] = useState<WorkspaceInviteResponse | null>(null)
  const [clientBusy, setClientBusy] = useState(false)
  const [clientError, setClientError] = useState('')
  const [copiedClientToken, setCopiedClientToken] = useState('复制配对码')
  const [pendingJoinReq, setPendingJoinReq] = useState<WorkspacePendingJoinRequest | null>(null)
  const [joinActionBusy, setJoinActionBusy] = useState(false)
  const codeRef = useRef<HTMLElement>(null)
  const accessRef = useRef<HTMLElement>(null)
  const reqSeqRef = useRef(0)
  const [newDeviceId, setNewDeviceId] = useState<string | undefined>(undefined)

  const clientQrSvg = useMemo(() => {
    if (!clientInvite?.pairingToken) return null
    try {
      return buildQrSvgData(clientInvite.pairingToken)
    } catch {
      return null
    }
  }, [clientInvite?.pairingToken])

  const requestClientInvite = (): void => {
    if (props.createClientInvite === undefined) return
    setClientBusy(true)
    setClientError('')
    setCopiedClientToken('复制配对码')
    props
      .createClientInvite()
      .then(issued => setClientInvite(issued))
      .catch((cause: unknown) => setClientError(humanError(cause)))
      .finally(() => setClientBusy(false))
  }

  useEffect(() => {
    if (tab === 'client' && clientInvite === null && !clientBusy && props.createClientInvite !== undefined) {
      requestClientInvite()
    }
  }, [tab])

  // 客户端扫码页每 2s 轮询 pendingRequest，检测到申请后原地切换为 SAS 核对审批卡
  useEffect(() => {
    if (tab !== 'client' || clientInvite === null || props.pollPendingRequests === undefined) return
    let active = true
    const poll = (): void => {
      void props
        .pollPendingRequests?.()
        .then(list => {
          if (!active) return
          setPendingJoinReq(list[0] ?? null)
        })
        .catch(() => undefined)
    }
    const timer = setInterval(poll, 2_000)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [tab, clientInvite, props.pollPendingRequests])

  const requestToken = (nextEntry = entry, nextNetOnly = netOnly): void => {
    const seq = ++reqSeqRef.current
    setCreating(true)
    setError('')
    setToken(null)
    setCopiedCmd('复制')
    setCopiedAccess('复制')
    setBaseline(props.devices.map(d => d.deviceId))
    setNewDeviceId(undefined)
    const options: CreateJoinTokenRequest = {}
    if (hasTailnet && nextEntry !== '') options.entry = nextEntry
    if (hasTailnet && nextNetOnly) options.netOnly = true
    props
      .createToken(Object.keys(options).length === 0 ? undefined : options)
      .then(result => {
        if (seq !== reqSeqRef.current) return
        setToken(result)
        setLeft(result.expiresAt === undefined ? 0 : remainingSeconds(result.expiresAt))
      })
      .catch((cause: unknown) => {
        if (seq !== reqSeqRef.current) return
        setError(
          isApiError(cause)
            ? apiErrorText(cause.status, cause.code, cause.serverMessage)
            : apiErrorText(0, undefined),
        )
      })
      .finally(() => {
        if (seq === reqSeqRef.current) setCreating(false)
      })
  }

  useEffect(() => {
    requestToken()
    // 只在打开时生成一次；切换选项或点「重新生成」由事件触发。
  }, [])

  useEffect(() => {
    if (token === null || token.expiresAt === undefined) return
    const expiresAt = token.expiresAt
    const timer = setInterval(() => {
      setLeft(remainingSeconds(expiresAt))
    }, 1000)
    return () => clearInterval(timer)
  }, [token])

  useEffect(() => {
    if (token === null || netOnly) return
    const joined = props.devices.find(
      device => device.status === 'online' && !baseline.includes(device.deviceId),
    )
    if (joined !== undefined) setNewDeviceId(joined.deviceId)
  }, [props.devices, baseline, token, netOnly])

  const usingTailnet = token?.netCommand !== undefined && token.accessCode !== undefined
  const command =
    token === null
      ? ''
      : (token.netCommand ??
        token.installCommand ??
        `starhive-broker enroll --gateway ${window.location.origin} --token ${token.token ?? ''}`)
  const accessCode = token?.accessCode ?? ''
  const usingInstallCommand = token?.installCommand !== undefined

  const copyText = (
    text: string,
    node: HTMLElement | null,
    setLabel: (label: string) => void,
  ): void => {
    const select = (): void => {
      if (node === null) return
      const range = document.createRange()
      range.selectNodeContents(node)
      const selection = window.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(range)
      setLabel(`已选中，请按 ${MOD}C`)
    }
    void copyTextToClipboard(text).then(ok => {
      if (ok) setLabel('已复制')
      else select()
    })
  }

  const expired = token !== null && token.expiresAt !== undefined && left <= 0

  return (
    <Modal label="添加设备" onClose={props.onClose}>
      <div className="dh">
        <h2>添加设备</h2>
        <button type="button" className="ib" onClick={props.onClose} aria-label="关闭">
          <Icon name="x" />
        </button>
      </div>
      <div className="db" id="joinb">
        <div
          className="seg"
          role="tablist"
          aria-label="选择设备类型"
          data-testid="add-device-type-step"
          style={{ marginBottom: 14 }}
        >
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'node'}
            className={tab === 'node' ? 'on' : ''}
            data-testid="add-device-tab-node"
            onClick={() => setTab('node')}
          >
            计算节点（CLI）
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'client'}
            className={tab === 'client' ? 'on' : ''}
            data-testid="add-device-tab-client"
            onClick={() => setTab('client')}
          >
            桌面 / 手机客户端（扫码）
          </button>
        </div>

        {tab === 'client' ? (
          <div data-testid="add-device-client-panel" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            {pendingJoinReq !== null ? (
              <div data-testid="add-device-sas-card" style={{ textAlign: 'center' }}>
                <p style={{ margin: '0 0 10px' }}>
                  检测到 <b>{pendingJoinReq.hostname}</b>（{pendingJoinReq.os}/{pendingJoinReq.arch}）发起配对申请，请核对 6 位确认码一致后批准：
                </p>
                <div
                  data-testid="add-device-sas-code"
                  style={{
                    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                    fontSize: 32,
                    fontWeight: 700,
                    letterSpacing: '0.14em',
                    padding: '12px 10px',
                    margin: '0 0 14px',
                    borderRadius: 10,
                    border: '1px solid var(--line, rgba(128,128,128,0.28))',
                  }}
                >
                  {formatSasCode(pendingJoinReq.sasCode)}
                </div>
                <div style={{ display: 'flex', justifyContent: 'center', gap: 8, flexWrap: 'wrap' }}>
                  {props.onApproveJoinRequest !== undefined ? (
                    <button
                      type="button"
                      className="btn sm pri"
                      data-testid="add-device-sas-approve"
                      disabled={joinActionBusy}
                      onClick={() => {
                        setJoinActionBusy(true)
                        void props
                          .onApproveJoinRequest?.(pendingJoinReq.requestId, 'untrusted', pendingJoinReq.hostname)
                          .then(() => {
                            setPendingJoinReq(null)
                            props.onClose()
                          })
                          .finally(() => setJoinActionBusy(false))
                      }}
                    >
                      批准入域
                    </button>
                  ) : null}
                  {props.isRoot && props.onApproveJoinRequest !== undefined ? (
                    <button
                      type="button"
                      className="btn sm"
                      disabled={joinActionBusy}
                      onClick={() => {
                        setJoinActionBusy(true)
                        void props
                          .onApproveJoinRequest?.(pendingJoinReq.requestId, 'trusted', pendingJoinReq.hostname)
                          .then(() => {
                            setPendingJoinReq(null)
                            props.onClose()
                          })
                          .finally(() => setJoinActionBusy(false))
                      }}
                    >
                      批准为 Trusted
                    </button>
                  ) : null}
                  {props.onRejectJoinRequest !== undefined ? (
                    <button
                      type="button"
                      className="btn sm"
                      data-testid="add-device-sas-reject"
                      disabled={joinActionBusy}
                      onClick={() => {
                        setJoinActionBusy(true)
                        void props
                          .onRejectJoinRequest?.(pendingJoinReq.requestId, pendingJoinReq.hostname)
                          .then(() => setPendingJoinReq(null))
                          .finally(() => setJoinActionBusy(false))
                      }}
                    >
                      拒绝
                    </button>
                  ) : null}
                </div>
              </div>
            ) : (
              <>
                <p style={{ margin: 0 }}>
                  在桌面端（macOS / Windows）或 Android 客户端扫描下方二维码，或复制配对码粘贴；提交后此处会自动切换为 6 位 SAS 核对审批卡。
                </p>
            {props.createClientInvite === undefined ? (
              <div className="note info">
                <Icon name="info" />
                <div style={{ flex: 1 }}>请前往「设置 → 工作区与角色」生成一次性配对二维码并审批新设备。</div>
                {props.onOpenWorkspaceSettings !== undefined ? (
                  <button
                    type="button"
                    className="btn sm pri"
                    onClick={() => {
                      props.onClose()
                      props.onOpenWorkspaceSettings?.()
                    }}
                  >
                    前往工作区设置
                  </button>
                ) : null}
              </div>
            ) : clientError !== '' ? (
              <div className="note err" role="alert">
                <Icon name="alert" />
                <div style={{ flex: 1 }}>{clientError}</div>
                <button type="button" className="btn sm" disabled={clientBusy} onClick={requestClientInvite}>
                  重试
                </button>
              </div>
            ) : clientBusy || clientInvite === null ? (
              <div className="note info">
                <span className="spin" aria-hidden="true" />
                <div>正在生成客户端配对二维码…</div>
              </div>
            ) : (
              <div style={{ textAlign: 'center' }}>
                {clientQrSvg !== null ? (
                  <div
                    style={{
                      background: '#ffffff',
                      padding: 12,
                      borderRadius: 10,
                      display: 'inline-block',
                      marginBottom: 10,
                    }}
                  >
                    <svg
                      data-testid="add-device-client-qr"
                      width={240}
                      height={240}
                      viewBox={`0 0 ${clientQrSvg.viewBoxSize} ${clientQrSvg.viewBoxSize}`}
                      shapeRendering="crispEdges"
                      role="img"
                      aria-label="Starhive 客户端配对二维码"
                    >
                      <rect width={clientQrSvg.viewBoxSize} height={clientQrSvg.viewBoxSize} fill="#ffffff" />
                      <path d={clientQrSvg.path} fill="#000000" />
                    </svg>
                  </div>
                ) : clientInvite.pairingToken ? (
                  <div className="mark-err small" style={{ marginBottom: 10 }}>
                    配对令牌超出二维码容量，请点击下方复制配对码粘贴
                  </div>
                ) : null}
                <div className="muted small" style={{ marginBottom: 10 }}>
                  邀请码：<code>{clientInvite.inviteCode}</code> · 有效期至{' '}
                  {new Date(clientInvite.expiresAt).toLocaleTimeString()}
                </div>
                <div style={{ display: 'flex', justifyContent: 'center', gap: 8, flexWrap: 'wrap' }}>
                  {clientInvite.pairingToken ? (
                    <button
                      type="button"
                      className="btn sm pri"
                      onClick={() => {
                        void copyTextToClipboard(clientInvite.pairingToken ?? '').then(ok => {
                          setCopiedClientToken(ok ? '已复制配对码' : '复制失败')
                        })
                      }}
                    >
                      <Icon name="copy" />
                      <span>{copiedClientToken}</span>
                    </button>
                  ) : null}
                  <button type="button" className="btn sm" disabled={clientBusy} onClick={requestClientInvite}>
                    重新生成
                  </button>
                  {props.onOpenWorkspaceSettings !== undefined ? (
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() => {
                        props.onClose()
                        props.onOpenWorkspaceSettings?.()
                      }}
                    >
                      查看待审批申请
                    </button>
                  ) : null}
                </div>
              </div>
            )}
              </>
            )}
          </div>
        ) : newDeviceId !== undefined ? (
          <>
            <div className="note info" style={{ margin: 0 }}>
              <Icon name="check" />
              <div>
                <b>
                  {props.devices.find(d => d.deviceId === newDeviceId)?.hostname ?? '新设备'} 已接入
                </b>
                <p>现在可以在它上面开始会话了。</p>
              </div>
            </div>
            <div className="df" style={{ padding: '16px 0 0' }}>
              <button type="button" className="btn" onClick={props.onClose}>
                完成
              </button>
              <button
                type="button"
                className="btn pri"
                onClick={() => {
                  props.onStartSession(newDeviceId)
                }}
              >
                开始会话
              </button>
            </div>
          </>
        ) : (
          <>
            {hasTailnet ? (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 12,
                  flexWrap: 'wrap',
                }}
              >
                {entries.length > 1 ? (
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <span className="muted small">接入入口</span>
                    <select
                      value={entry}
                      disabled={creating}
                      onChange={event => {
                        const next = event.target.value
                        setEntry(next)
                        requestToken(next, netOnly)
                      }}
                    >
                      {entries.map(item => (
                        <option key={item.name} value={item.name}>
                          {item.label}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : null}
                <label
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    cursor: 'pointer',
                  }}
                >
                  <input
                    type="checkbox"
                    checked={netOnly}
                    disabled={creating}
                    onChange={event => {
                      const next = event.target.checked
                      setNetOnly(next)
                      requestToken(entry, next)
                    }}
                  />
                  <span className="small">只加入网络（不安装设备服务）</span>
                </label>
              </div>
            ) : null}

            <p style={{ margin: 0 }}>
              {usingTailnet
                ? netOnly
                  ? '1. 在目标机器上运行这条命令，让它加入私有网络：'
                  : '1. 在目标机器上运行这条命令，会自动入网并安装设备服务：'
                : usingInstallCommand
                  ? '在要接入的机器上运行这条命令（需要 curl、openssl、tmux），会自动安装并保持后台运行'
                  : '在要接入的机器上运行这条命令：'}
            </p>
            <div className="codebox">
              <code ref={codeRef}>{command || '正在生成…'}</code>
              <button
                type="button"
                className="btn sm"
                onClick={() => copyText(command, codeRef.current, setCopiedCmd)}
                disabled={token === null}
              >
                <Icon name="copy" />
                <span>{copiedCmd}</span>
              </button>
            </div>

            {usingTailnet ? (
              <>
                <p style={{ margin: 0 }}>2. 命令提示输入接入码时，粘贴这串内容并回车：</p>
                <div className="codebox">
                  <code ref={accessRef}>{accessCode}</code>
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => copyText(accessCode, accessRef.current, setCopiedAccess)}
                    disabled={token === null}
                  >
                    <Icon name="copy" />
                    <span>{copiedAccess}</span>
                  </button>
                </div>
              </>
            ) : null}

            <p className="muted small" style={{ margin: 0 }}>
              {token !== null && token.expiresAt === undefined ? (
                '接入码只能使用一次。关闭此窗口后不会再显示。'
              ) : (
                <>
                  {usingTailnet ? '接入码' : '命令'}只能使用一次，
                  <span>{expired ? '已过期' : formatCountdown(left)}</span> 后失效。关闭此窗口后不会再显示。
                </>
              )}
            </p>
            {error === '' ? null : (
              <div className="note err" role="alert">
                <Icon name="alert" />
                <div style={{ flex: 1 }}>{error}</div>
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => requestToken()}
                  disabled={creating}
                >
                  重新生成
                </button>
              </div>
            )}
            {expired ? (
              <div className="note info">
                <Icon name="info" />
                <div style={{ flex: 1 }}>
                  <b>{usingTailnet ? '接入码已过期' : '命令已过期'}</b>
                  <p className="small muted">重新生成即可继续。</p>
                </div>
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => requestToken()}
                  disabled={creating}
                >
                  重新生成
                </button>
              </div>
            ) : netOnly ? (
              <div className="note info">
                <Icon name="info" />
                <div>
                  {creating ? '正在生成…' : '加入网络后，这台机器可直接通过内网访问此页面。'}
                </div>
              </div>
            ) : (
              <div className="note info">
                <span className="spin" aria-hidden="true" />
                <div>{creating ? '正在生成命令…' : '等待新设备上线…'}</div>
              </div>
            )}
          </>
        )}
      </div>
    </Modal>
  )
}

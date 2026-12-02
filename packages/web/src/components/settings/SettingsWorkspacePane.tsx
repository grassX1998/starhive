import type { WorkspaceInviteResponse, WorkspaceStatusResponse } from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'

import type { ApiClient } from '../../api/client'
import { relativeTime } from '../../copy'
import { Icon } from '../../icons'
import { humanError } from '../../lib/errors'
import { buildQrSvgData } from '../../lib/qrSvg'
import { Button, StatusDot } from '../../ui'

export interface SettingsWorkspacePaneProps {
  api?: ApiClient
  canWrite: boolean
  now: number
  onToast?: (message: string) => void
}

function roleLabel(role: WorkspaceStatusResponse['role']): string {
  switch (role) {
    case 'root':
      return 'Root 管理员'
    case 'trusted':
      return 'Trusted 管理员'
    case 'untrusted':
      return '普通工作节点（只读）'
    case 'revoked':
      return '已吊销'
    default:
      return '未知角色'
  }
}

function memberRoleTag(role: 'root' | 'trusted' | 'untrusted'): string {
  switch (role) {
    case 'root':
      return 'Root'
    case 'trusted':
      return 'Trusted'
    default:
      return '工作节点'
  }
}

function memberKindTag(deviceKind?: 'node' | 'client'): string {
  return deviceKind === 'client' ? '桌面/移动客户端' : '计算节点'
}

export function SettingsWorkspacePane(props: SettingsWorkspacePaneProps): ReactNode {
  const [status, setStatus] = useState<WorkspaceStatusResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [errorText, setErrorText] = useState<string | null>(null)
  const [invite, setInvite] = useState<WorkspaceInviteResponse | null>(null)
  const [showQrModal, setShowQrModal] = useState(false)
  const [busyKey, setBusyKey] = useState<string | null>(null)

  const qrSvg = useMemo(() => {
    if (!showQrModal || !invite?.pairingToken) return null
    try {
      return buildQrSvgData(invite.pairingToken)
    } catch {
      return null
    }
  }, [invite?.pairingToken, showQrModal])

  const refresh = useCallback(async (): Promise<void> => {
    if (props.api === undefined) {
      setLoading(false)
      return
    }
    setLoading(true)
    setErrorText(null)
    try {
      const next = await props.api.getWorkspaceStatus()
      setStatus(next)
    } catch (error) {
      setErrorText(humanError(error))
    } finally {
      setLoading(false)
    }
  }, [props.api])

  useEffect(() => {
    void refresh()
  }, [refresh])

  useEffect(() => {
    if (!showQrModal) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setShowQrModal(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [showQrModal])

  const canManage = props.canWrite && status?.canWrite === true
  const isRoot = props.canWrite && status?.isRoot === true

  const handleGenerateInvite = async (): Promise<void> => {
    if (props.api === undefined || !canManage) return
    setBusyKey('invite')
    try {
      const issued = await props.api.createWorkspaceInvite()
      setInvite(issued)
      props.onToast?.('已生成一次性入域邀请码')
    } catch (error) {
      props.onToast?.(humanError(error))
    } finally {
      setBusyKey(null)
    }
  }

  const handleCopyInvite = (): void => {
    if (invite === null) return
    void navigator.clipboard
      ?.writeText(invite.inviteCode)
      .then(() => props.onToast?.('已复制邀请码'))
      .catch(() => props.onToast?.('复制失败，请手动复制'))
  }

  const handleCopyPairingToken = (): void => {
    if (!invite?.pairingToken) return
    void navigator.clipboard
      ?.writeText(invite.pairingToken)
      .then(() => props.onToast?.('已复制一体化配对令牌，可在桌面/移动端直接粘贴'))
      .catch(() => props.onToast?.('复制失败，请手动复制'))
  }

  const handleApprove = async (
    requestId: string,
    role: 'trusted' | 'untrusted',
    hostname: string,
  ): Promise<void> => {
    if (props.api === undefined) return
    setBusyKey(`approve:${requestId}:${role}`)
    try {
      await props.api.approveWorkspaceJoin(requestId, { role, label: hostname })
      props.onToast?.(
        role === 'trusted'
          ? `已批准 ${hostname} 成为 Trusted 管理员`
          : `已批准 ${hostname} 加入工作区`,
      )
      await refresh()
    } catch (error) {
      props.onToast?.(humanError(error))
    } finally {
      setBusyKey(null)
    }
  }

  const handleReject = async (requestId: string, hostname: string): Promise<void> => {
    if (props.api === undefined) return
    setBusyKey(`reject:${requestId}`)
    try {
      await props.api.rejectWorkspaceJoin(requestId, 'rejected_in_web')
      props.onToast?.(`已拒绝 ${hostname} 的入域申请`)
      await refresh()
    } catch (error) {
      props.onToast?.(humanError(error))
    } finally {
      setBusyKey(null)
    }
  }

  const handleRevoke = async (deviceId: string, label: string): Promise<void> => {
    if (props.api === undefined) return
    setBusyKey(`revoke:${deviceId}`)
    try {
      await props.api.revokeWorkspaceMember(deviceId, 'revoked_in_web')
      props.onToast?.(`已吊销设备 ${label} 的工作区凭据`)
      await refresh()
    } catch (error) {
      props.onToast?.(humanError(error))
    } finally {
      setBusyKey(null)
    }
  }

  return (
    <>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <h3 style={{ margin: 0, flex: 1 }}>工作区与角色</h3>
        <Button size="sm" loading={loading} onClick={() => void refresh()}>
          {loading ? null : <Icon name="refresh" />}
          刷新
        </Button>
      </div>
      <p className="muted small">
        Zero-Hub 去中心化工作区：成员身份、角色权限、Agent 配置与加密密钥经 mTLS 对等同步，仅 Root / Trusted 管理角色可修改权威配置与成员。
      </p>

      {errorText !== null ? (
        <div className="grp">
          <div className="gi">
            <div className="l mark-err" role="alert">
              无法加载工作区信息：{errorText}
            </div>
          </div>
        </div>
      ) : null}

      {status !== null ? (
        <>
          {!status.canWrite ? (
            <div className="grp" role="status">
              <div className="gi">
                <Icon name="shield" />
                <div className="l">
                  当前节点为普通工作节点（只读）
                  <small>
                    仅 Root / Trusted 管理节点可签发邀请码、审批或吊销成员，以及修改 Agent 配置、密钥与网络策略。
                  </small>
                </div>
              </div>
            </div>
          ) : null}

          <div className="grp">
            <div className="gi">
              <Icon name="shield" />
              <div className="l">
                工作区 ID · {status.workspaceId}
                <small>
                  本机节点 {status.deviceId} · 当前角色：{roleLabel(status.role)} · 权威纪元 Epoch{' '}
                  {status.configEpoch}
                </small>
              </div>
              <Button
                variant="primary"
                size="sm"
                loading={busyKey === 'invite'}
                disabled={!canManage}
                onClick={() => void handleGenerateInvite()}
              >
                生成入域邀请码
              </Button>
            </div>
            {invite !== null ? (
              <div className="gi" style={{ flexWrap: 'wrap', gap: 8 }}>
                <div className="l">
                  一次性邀请码：<code>{invite.inviteCode}</code>
                  <small>
                    过期时间：{new Date(invite.expiresAt).toLocaleString()} · 仅用于提交入域申请，仍需管理节点核对 6 位 SAS 验证码后批准
                  </small>
                </div>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  <Button size="sm" onClick={handleCopyInvite}>
                    复制邀请码
                  </Button>
                  {invite.pairingToken ? (
                    <>
                      <Button size="sm" variant="primary" onClick={handleCopyPairingToken}>
                        复制配对令牌
                      </Button>
                      <Button size="sm" onClick={() => setShowQrModal(true)}>
                        展示扫码二维码
                      </Button>
                    </>
                  ) : null}
                </div>
              </div>
            ) : null}
          </div>

          {showQrModal && invite?.pairingToken ? (
            <div
              role="dialog"
              aria-modal="true"
              aria-label="客户端配对二维码"
              style={{
                position: 'fixed',
                inset: 0,
                background: 'rgba(0,0,0,0.6)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                zIndex: 1000,
                padding: 16,
              }}
              onClick={() => setShowQrModal(false)}
            >
              <div
                className="card"
                style={{ maxWidth: 360, width: '100%', padding: 20, textAlign: 'center' }}
                onClick={e => e.stopPropagation()}
              >
                <h4 style={{ margin: '0 0 8px' }}>手机 / 桌面端扫码配对</h4>
                <p className="muted small" style={{ margin: '0 0 12px' }}>
                  使用 Android 客户端扫描此二维码（有效期至{' '}
                  {new Date(invite.expiresAt).toLocaleTimeString()}），提交后在下方核对 6 位 SAS 码批准。
                </p>
                {qrSvg !== null ? (
                  <div
                    style={{
                      background: '#ffffff',
                      padding: 12,
                      borderRadius: 10,
                      display: 'inline-block',
                      marginBottom: 12,
                    }}
                  >
                    <svg
                      data-testid="pairing-qr-svg"
                      width={220}
                      height={220}
                      viewBox={`0 0 ${qrSvg.viewBoxSize} ${qrSvg.viewBoxSize}`}
                      shapeRendering="crispEdges"
                      role="img"
                      aria-label="Starhive 配对二维码"
                    >
                      <rect width={qrSvg.viewBoxSize} height={qrSvg.viewBoxSize} fill="#ffffff" />
                      <path d={qrSvg.path} fill="#000000" />
                    </svg>
                  </div>
                ) : (
                  <div className="mark-err small">配对令牌超出二维码容量，请直接复制令牌粘贴</div>
                )}
                <div style={{ display: 'flex', justifyContent: 'center', gap: 8 }}>
                  <Button size="sm" onClick={handleCopyPairingToken}>
                    复制令牌
                  </Button>
                  <Button size="sm" variant="primary" onClick={() => setShowQrModal(false)}>
                    关闭
                  </Button>
                </div>
              </div>
            </div>
          ) : null}

          <div style={{ display: 'flex', alignItems: 'center', marginTop: 18 }}>
            <b style={{ flex: 1 }}>待审批入域申请（{status.pendingRequests.length}）</b>
          </div>
          <div className="grp">
            {status.pendingRequests.length === 0 ? (
              <div className="gi">
                <div className="l">
                  暂无待审批入域申请
                  <small>新设备使用邀请码提交申请后，会在此展示 6 位 SAS 核验码。</small>
                </div>
              </div>
            ) : (
              status.pendingRequests.map(req => (
                <div className="gi" key={req.requestId}>
                  <div className="l">
                    {req.hostname}（{req.os}/{req.arch} · {memberKindTag(req.deviceKind)}）· SAS 验证码：
                    <code>{req.sasCode}</code>
                    <small>
                      设备 ID {req.deviceId} · {relativeTime(req.createdAt, props.now)}提交
                    </small>
                  </div>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    <Button
                      variant="primary"
                      size="sm"
                      loading={busyKey === `approve:${req.requestId}:untrusted`}
                      disabled={!canManage || busyKey !== null}
                      onClick={() => void handleApprove(req.requestId, 'untrusted', req.hostname)}
                    >
                      {req.deviceKind === 'client' ? '批准入域' : '批准为工作节点'}
                    </Button>
                    <Button
                      size="sm"
                      loading={busyKey === `approve:${req.requestId}:trusted`}
                      disabled={!isRoot || busyKey !== null}
                      title={isRoot ? '授予 Trusted 管理角色' : '仅 Root 管理员可授予 Trusted 角色'}
                      onClick={() => void handleApprove(req.requestId, 'trusted', req.hostname)}
                    >
                      批准为 Trusted
                    </Button>
                    <Button
                      size="sm"
                      loading={busyKey === `reject:${req.requestId}`}
                      disabled={!canManage || busyKey !== null}
                      onClick={() => void handleReject(req.requestId, req.hostname)}
                    >
                      拒绝
                    </Button>
                  </div>
                </div>
              ))
            )}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', marginTop: 18 }}>
            <b style={{ flex: 1 }}>
              工作区成员（活跃 {status.members.filter(m => !m.revoked).length} / 已吊销{' '}
              {status.revokedCount}）
            </b>
          </div>
          <div className="grp">
            {status.members.map(member => {
              const isSelf = member.deviceId === status.deviceId
              const isPrivilegedTarget = member.role === 'root' || member.role === 'trusted'
              const canRevoke =
                !member.revoked &&
                !isSelf &&
                (isPrivilegedTarget ? isRoot : canManage)
              return (
                <div className="gi" key={member.deviceId}>
                  <StatusDot tone={member.revoked ? 'off' : 'ok'} />
                  <div className="l">
                    {member.label}
                    {isSelf ? '（本机）' : ''} · {memberRoleTag(member.role)} ·{' '}
                    <span
                      data-testid={`member-kind-${member.deviceId}`}
                      style={{
                        fontSize: 11,
                        padding: '1px 6px',
                        borderRadius: 999,
                        border: '1px solid var(--border, rgba(128,128,128,0.3))',
                      }}
                    >
                      {memberKindTag(member.deviceKind)}
                    </span>
                    {member.revoked ? ' · 已吊销' : ''}
                    <small>
                      {member.deviceId} · 审批者 {member.approvedBy} ·{' '}
                      {relativeTime(member.approvedAt, props.now)}入域
                    </small>
                  </div>
                  {!member.revoked && !isSelf ? (
                    <Button
                      size="sm"
                      loading={busyKey === `revoke:${member.deviceId}`}
                      disabled={!canRevoke || busyKey !== null}
                      title={
                        !canRevoke
                          ? isPrivilegedTarget
                            ? '吊销管理角色必须由 Root 管理员执行'
                            : '仅管理节点可吊销成员'
                          : '吊销设备凭据并自动轮换受影响密钥'
                      }
                      onClick={() => void handleRevoke(member.deviceId, member.label)}
                    >
                      吊销
                    </Button>
                  ) : null}
                </div>
              )
            })}
          </div>
        </>
      ) : null}
    </>
  )
}

import type { WorkspaceInviteResponse, WorkspaceStatusResponse } from '@starhive/protocol'
import { useCallback, useEffect, useState, type ReactNode } from 'react'

import type { ApiClient } from '../../api/client'
import { relativeTime } from '../../copy'
import { Icon } from '../../icons'
import { Button, StatusDot } from '../../ui'
import { humanError } from '../shell/appHelpers'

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

export function SettingsWorkspacePane(props: SettingsWorkspacePaneProps): ReactNode {
  const [status, setStatus] = useState<WorkspaceStatusResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [errorText, setErrorText] = useState<string | null>(null)
  const [invite, setInvite] = useState<WorkspaceInviteResponse | null>(null)
  const [busyKey, setBusyKey] = useState<string | null>(null)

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
              <div className="gi">
                <div className="l">
                  一次性邀请码：<code>{invite.inviteCode}</code>
                  <small>
                    过期时间：{new Date(invite.expiresAt).toLocaleString()} · 仅用于提交入域申请，仍需管理节点核对 6 位 SAS 验证码后批准
                  </small>
                </div>
                <Button size="sm" onClick={handleCopyInvite}>
                  复制
                </Button>
              </div>
            ) : null}
          </div>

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
                    {req.hostname}（{req.os}/{req.arch}）· SAS 验证码：<code>{req.sasCode}</code>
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
                      批准为工作节点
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
                    {isSelf ? '（本机）' : ''} · {memberRoleTag(member.role)}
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

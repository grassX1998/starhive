import type { CreateJoinTokenResponse, DeviceSummary } from '@starhive/protocol'
import { useEffect, useRef, useState, type ReactNode } from 'react'

import { isApiError } from '../api/client'
import { apiErrorText } from '../copy'
import { Icon } from '../icons'
import { isMac } from '../hooks/useHotkeys'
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

export interface AddDeviceDialogProps {
  devices: DeviceSummary[]
  createToken: () => Promise<CreateJoinTokenResponse>
  onClose: () => void
  onStartSession: (deviceId: string) => void
}

export function AddDeviceDialog(props: AddDeviceDialogProps): ReactNode {
  const [token, setToken] = useState<CreateJoinTokenResponse | null>(null)
  const [error, setError] = useState('')
  const [left, setLeft] = useState(0)
  const [copied, setCopied] = useState('复制')
  const [baseline, setBaseline] = useState<string[]>(() => props.devices.map(d => d.deviceId))
  const [creating, setCreating] = useState(false)
  const codeRef = useRef<HTMLElement>(null)
  const [newDeviceId, setNewDeviceId] = useState<string | undefined>(undefined)

  const requestToken = (): void => {
    setCreating(true)
    setError('')
    setToken(null)
    setBaseline(props.devices.map(d => d.deviceId))
    setNewDeviceId(undefined)
    props
      .createToken()
      .then(result => {
        setToken(result)
        setLeft(remainingSeconds(result.expiresAt ?? ''))
      })
      .catch((cause: unknown) => {
        setError(
          isApiError(cause) ? apiErrorText(cause.status, cause.code) : apiErrorText(0, undefined),
        )
      })
      .finally(() => setCreating(false))
  }

  useEffect(() => {
    requestToken()
    // 只在打开时生成一次；「重新生成」走按钮。
  }, [])

  useEffect(() => {
    if (token === null) return
    const timer = setInterval(() => {
      setLeft(remainingSeconds(token.expiresAt ?? ''))
    }, 1000)
    return () => clearInterval(timer)
  }, [token])

  useEffect(() => {
    if (token === null) return
    const joined = props.devices.find(
      device => device.status === 'online' && !baseline.includes(device.deviceId),
    )
    if (joined !== undefined) setNewDeviceId(joined.deviceId)
  }, [props.devices, baseline, token])

  const command =
    token === null
      ? ''
      : (token.installCommand ??
        `starhive-broker enroll --gateway ${window.location.origin} --token ${token.token ?? ''}`)
  const usingInstallCommand = token?.installCommand !== undefined

  const copy = (): void => {
    const write = navigator.clipboard?.writeText(command)
    if (write === undefined) {
      selectCode()
      return
    }
    void write.then(
      () => setCopied('已复制'),
      () => selectCode(),
    )
  }

  const selectCode = (): void => {
    const node = codeRef.current
    if (node === null) return
    const range = document.createRange()
    range.selectNodeContents(node)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
    setCopied(`已选中，请按 ${MOD}C`)
  }

  const expired = token !== null && left <= 0

  return (
    <Modal label="添加设备" onClose={props.onClose}>
      <div className="dh">
        <h2>添加设备</h2>
        <button type="button" className="ib" onClick={props.onClose} aria-label="关闭">
          <Icon name="x" />
        </button>
      </div>
      <div className="db" id="joinb">
        {newDeviceId !== undefined ? (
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
            <p style={{ margin: 0 }}>
              {usingInstallCommand
                ? '在要接入的机器上运行这条命令（需要 curl、openssl、tmux），会自动安装并保持后台运行'
                : '在要接入的机器上运行这条命令：'}
            </p>
            <div className="codebox">
              <code ref={codeRef}>{command || '正在生成…'}</code>
              <button type="button" className="btn sm" onClick={copy} disabled={token === null}>
                <Icon name="copy" />
                <span>{copied}</span>
              </button>
            </div>
            <p className="muted small" style={{ margin: 0 }}>
              命令只能使用一次，
              <span>{expired ? '已过期' : formatCountdown(left)}</span> 后失效。关闭此窗口后不会再显示。
            </p>
            {error === '' ? null : (
              <div className="note err" role="alert">
                <Icon name="alert" />
                <div style={{ flex: 1 }}>{error}</div>
                <button type="button" className="btn sm" onClick={requestToken} disabled={creating}>
                  重新生成
                </button>
              </div>
            )}
            {expired ? (
              <div className="note info">
                <Icon name="info" />
                <div style={{ flex: 1 }}>
                  <b>命令已过期</b>
                  <p className="small muted">重新生成一条新命令即可继续。</p>
                </div>
                <button type="button" className="btn sm" onClick={requestToken} disabled={creating}>
                  重新生成
                </button>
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

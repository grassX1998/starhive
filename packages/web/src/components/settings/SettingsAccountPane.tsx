import { useState, type ReactNode } from 'react'

import type { GatewayInfoResponse } from '../../api/types'
import { Icon } from '../../icons'
import { Button } from '../../ui'

function groupedFingerprint(value: string): string {
  const hex = value.replace(/[^0-9a-fA-F]/g, '').toUpperCase()
  if (hex === '') return value
  return hex.match(/.{1,2}/g)?.join(':') ?? hex
}

export interface SettingsAccountPaneProps {
  gatewayInfo: GatewayInfoResponse | undefined
  onLogout: () => void
}

export function SettingsAccountPane({ gatewayInfo, onLogout }: SettingsAccountPaneProps): ReactNode {
  const tls = gatewayInfo?.tls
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
          <Button size="sm" onClick={onLogout}>
            <Icon name="out" />
            退出登录
          </Button>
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
              <Button size="sm" onClick={copyFingerprint}>
                <Icon name="copy" />
                {copied}
              </Button>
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

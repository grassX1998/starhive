import { useState, type ReactNode } from 'react'

import type { ApiClient } from '../api/client'
import { Icon } from '../icons'
import { Button } from '../ui'
import { SshOnboardingPanel } from './bot/SshOnboardingPanel'
import { Modal } from './Modal'
import { SettingsWorkspacePane } from './settings/SettingsWorkspacePane'

export type AddDeviceWizardTab = 'ssh' | 'pairing'

export interface AddDeviceWizardModalProps {
  api: ApiClient
  canWrite: boolean
  workspaceCanWrite: boolean
  isRoot?: boolean
  now: number
  initialTab?: AddDeviceWizardTab
  onClose: () => void
  onToast?: (message: string) => void
  onDevicesChanged?: () => void
}

/**
 * 统一「添加设备」双 Tab 向导：
 * - Tab 1: SSH 一键纳管（只读探测 + 内存态一次性凭据 + 自动签发 Member Bundle，仅 Root 可用）
 * - Tab 2: 配对码与成员包接入（一次性邀请码 / 扫码配对 / 6 位 SAS 审批 / 离线成员包 CLI）
 */
export function AddDeviceWizardModal(props: AddDeviceWizardModalProps): ReactNode {
  const isRoot = props.isRoot !== false
  const [tab, setTab] = useState<AddDeviceWizardTab>(
    props.initialTab ?? (isRoot ? 'ssh' : 'pairing'),
  )

  return (
    <Modal label="添加设备" onClose={props.onClose}>
      <div className="dh">
        <h2>添加设备</h2>
        <button type="button" className="ib" onClick={props.onClose} aria-label="关闭">
          <Icon name="x" />
        </button>
      </div>
      <div className="db" data-testid="add-device-wizard-modal" style={{ maxHeight: '72vh', overflowY: 'auto' }}>
        <div
          role="tablist"
          aria-label="节点纳管方式"
          style={{
            display: 'flex',
            gap: 6,
            marginBottom: 14,
            padding: 4,
            borderRadius: 8,
            border: '1px solid var(--line, rgba(127,127,127,0.22))',
            background: 'var(--panel, rgba(255,255,255,0.03))',
          }}
        >
          <Button
            role="tab"
            aria-selected={tab === 'ssh'}
            variant={tab === 'ssh' ? 'primary' : 'default'}
            data-testid="add-device-tab-ssh"
            style={{ flex: 1, justifyContent: 'center' }}
            onClick={() => setTab('ssh')}
          >
            SSH 一键纳管
          </Button>
          <Button
            role="tab"
            aria-selected={tab === 'pairing'}
            variant={tab === 'pairing' ? 'primary' : 'default'}
            data-testid="add-device-tab-pairing"
            style={{ flex: 1, justifyContent: 'center' }}
            onClick={() => setTab('pairing')}
          >
            配对码与离线接入
          </Button>
        </div>

        {tab === 'ssh' ? (
          <div data-testid="add-device-ssh-panel" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <p className="muted small" style={{ margin: 0 }}>
              输入目标机器 SSH 地址即可自动只读探测硬件与网络环境，确认后签发一次性离线接入文件完成入域并拉起服务；临时密码/私钥仅存 Root 内存态，绝不落盘。
            </p>
            <SshOnboardingPanel
              botsApi={props.api.bots}
              canWrite={props.canWrite && props.workspaceCanWrite}
              isRoot={isRoot}
              onToast={props.onToast ?? (() => undefined)}
              onDeployed={() => {
                props.onDevicesChanged?.()
              }}
            />
          </div>
        ) : (
          <div data-testid="add-device-pairing-panel" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <SettingsWorkspacePane
              api={props.api}
              canWrite={props.workspaceCanWrite}
              now={props.now}
              {...(props.onToast !== undefined ? { onToast: props.onToast } : {})}
            />
            <div className="grp">
              <div className="gi" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 6 }}>
                <div className="l">
                  离线接入文件（手动导入）
                  <small>
                    如目标机器无法由本机直连 SSH，可在 Root 节点导出一次性离线接入文件后拷贝至目标节点导入：
                  </small>
                </div>
                <div className="codebox" style={{ width: '100%', overflowX: 'auto' }}>
                  <code style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>
                    starhive-broker export-member --device-id &lt;id&gt; --out member.bundle.json
                  </code>
                </div>
                <div className="codebox" style={{ width: '100%', overflowX: 'auto' }}>
                  <code style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>
                    starhive-broker apply-bundle --in member.bundle.json
                  </code>
                </div>
              </div>
            </div>
          </div>
        )}
      </div>
    </Modal>
  )
}

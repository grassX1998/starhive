import {
  DEFAULT_ENGINE,
  type AccountClusterStatus,
  type ChatEngine,
  type DeviceSummary,
  type Project,
} from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import { engineState, pickerEngines } from '../components/chat/chatCache'
import { useSubscriptionAccountsContext } from '../components/chat/SubscriptionAccountsContext'
import { KIND_LABEL } from '../copy'
import { selectableAccountsForDeviceEngine } from '../hooks/useSubscriptionAccounts'
import { Button } from '../ui'
import { MobileBottomSheet } from './MobileBottomSheet'

export interface MobileNewChatSheetProps {
  open: boolean
  devices: readonly DeviceSummary[]
  projects: readonly Project[]
  defaultDeviceId?: string
  enabledEnginesByDevice?: Readonly<Record<string, ReadonlySet<ChatEngine>>>
  subscriptionAccounts?: readonly AccountClusterStatus[]
  onClose: () => void
  onCreateChat: (
    deviceId: string,
    cwd: string,
    engine: ChatEngine,
    firstMessage: string,
    accountOptions?: { accountId?: string; accountPinned?: boolean },
  ) => Promise<void>
}

/** 移动端「新建任务 / 对话」底部抽屉，供「待办」与「任务」Tab 复用。 */
export function MobileNewChatSheet(props: MobileNewChatSheetProps): ReactNode {
  const contextAccounts = useSubscriptionAccountsContext()
  const allAccounts = props.subscriptionAccounts ?? contextAccounts
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>('')
  const [selectedCwd, setSelectedCwd] = useState<string>('')
  const [selectedEngine, setSelectedEngine] = useState<ChatEngine>(DEFAULT_ENGINE)
  const [selectedAccountId, setSelectedAccountId] = useState<string>('')
  const [firstPrompt, setFirstPrompt] = useState('')
  const [creating, setCreating] = useState(false)

  const onlineDevices = props.devices.filter(d => d.status === 'online')
  const preferredDeviceId =
    selectedDeviceId ||
    (props.defaultDeviceId !== undefined &&
    onlineDevices.some(d => d.deviceId === props.defaultDeviceId)
      ? props.defaultDeviceId
      : '')
  const activeDevId = onlineDevices.some(d => d.deviceId === preferredDeviceId)
    ? preferredDeviceId
    : (onlineDevices[0]?.deviceId ?? '')
  const activeDevice = onlineDevices.find(d => d.deviceId === activeDevId)
  const deviceProjects = props.projects.filter(p => p.deviceId === activeDevId)
  const activeCwd = selectedCwd || deviceProjects[0]?.path || activeDevice?.home || '~'

  const deviceEnabled = activeDevId ? props.enabledEnginesByDevice?.[activeDevId] : undefined
  const candidates = pickerEngines(activeDevice, deviceEnabled)
  const availableEngines =
    activeDevice?.engines !== undefined
      ? candidates.filter(engine => engineState(activeDevice, engine) === 'ready')
      : candidates
  const effectiveEngine: ChatEngine | '' = availableEngines.includes(selectedEngine)
    ? selectedEngine
    : (availableEngines[0] ?? '')
  const selectableAccounts =
    activeDevId && effectiveEngine !== ''
      ? selectableAccountsForDeviceEngine(allAccounts, activeDevId, effectiveEngine)
      : []
  const effectiveAccountId = selectableAccounts.some(item => item.account.id === selectedAccountId)
    ? selectedAccountId
    : ''

  const handleSubmit = async (): Promise<void> => {
    if (!activeDevId || !effectiveEngine || creating) return
    setCreating(true)
    try {
      const accountOptions =
        effectiveAccountId !== ''
          ? { accountId: effectiveAccountId, accountPinned: true }
          : undefined
      await props.onCreateChat(
        activeDevId,
        activeCwd,
        effectiveEngine,
        firstPrompt.trim(),
        ...(accountOptions !== undefined ? [accountOptions] : []),
      )
      setFirstPrompt('')
      setSelectedAccountId('')
      props.onClose()
    } catch {
      // 错误已由上层 Toast 提示，保持弹窗开启便于重试。
    } finally {
      setCreating(false)
    }
  }

  return (
    <MobileBottomSheet open={props.open} title="新建任务 / 对话" onClose={props.onClose}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <label>
          <span className="small muted" style={{ display: 'block', marginBottom: 4 }}>
            目标计算节点
          </span>
          <select
            aria-label="选择设备"
            value={activeDevId}
            onChange={e => {
              setSelectedDeviceId(e.target.value)
              setSelectedCwd('')
            }}
            style={{ width: '100%', minHeight: 40 }}
          >
            {onlineDevices.map(d => (
              <option key={d.deviceId} value={d.deviceId}>
                {d.hostname} ({d.os}/{d.arch})
              </option>
            ))}
          </select>
        </label>

        <label>
          <span className="small muted" style={{ display: 'block', marginBottom: 4 }}>
            项目路径
          </span>
          {deviceProjects.length > 0 ? (
            <select
              aria-label="选择项目"
              value={activeCwd}
              onChange={e => setSelectedCwd(e.target.value)}
              style={{ width: '100%', minHeight: 40 }}
            >
              {deviceProjects.map(p => (
                <option key={p.path} value={p.path}>
                  {p.path}
                </option>
              ))}
            </select>
          ) : (
            <input
              aria-label="工作目录"
              type="text"
              value={activeCwd}
              onChange={e => setSelectedCwd(e.target.value)}
              style={{ width: '100%', minHeight: 40 }}
            />
          )}
        </label>

        <label>
          <span className="small muted" style={{ display: 'block', marginBottom: 4 }}>
            Agent 引擎
          </span>
          <select
            aria-label="选择引擎"
            value={effectiveEngine}
            disabled={availableEngines.length === 0}
            onChange={e => {
              setSelectedEngine(e.target.value as ChatEngine)
              setSelectedAccountId('')
            }}
            style={{ width: '100%', minHeight: 40 }}
          >
            {availableEngines.length === 0 ? (
              <option value="">当前节点暂无可用引擎</option>
            ) : (
              availableEngines.map(engine => (
                <option key={engine} value={engine}>
                  {KIND_LABEL[engine]}
                </option>
              ))
            )}
          </select>
        </label>

        {selectableAccounts.length >= 2 ? (
          <label>
            <span className="small muted" style={{ display: 'block', marginBottom: 4 }}>
              订阅账号（可选覆盖）
            </span>
            <select
              aria-label="选择订阅账号"
              data-testid="mobile-new-chat-account-select"
              value={effectiveAccountId}
              onChange={e => setSelectedAccountId(e.target.value)}
              style={{ width: '100%', minHeight: 40 }}
            >
              <option value="">自动调度（按 Quota 优先）</option>
              {selectableAccounts.map(item => (
                <option key={item.account.id} value={item.account.id}>
                  {`${item.account.label} (${item.hostHostname})`}
                </option>
              ))}
            </select>
          </label>
        ) : null}

        <label>
          <span className="small muted" style={{ display: 'block', marginBottom: 4 }}>
            首条指令（可选）
          </span>
          <textarea
            aria-label="首条指令"
            rows={3}
            value={firstPrompt}
            onChange={e => setFirstPrompt(e.target.value)}
            placeholder="描述要执行的任务…"
            style={{ width: '100%' }}
          />
        </label>

        <Button
          variant="primary"
          style={{ minHeight: 44 }}
          loading={creating}
          disabled={!activeDevId || !effectiveEngine}
          onClick={() => void handleSubmit()}
        >
          创建并进入对话
        </Button>
      </div>
    </MobileBottomSheet>
  )
}

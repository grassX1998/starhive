import type { AccountClusterStatus, ChatEngine } from '@starhive/protocol'
import { createContext, useContext, type ReactNode } from 'react'

import { selectableAccountsForDeviceEngine } from '../../hooks/useSubscriptionAccounts'
import type { ComposerAccountOption } from './ComposerBar'

const SubscriptionAccountsContext = createContext<readonly AccountClusterStatus[]>([])

export const SubscriptionAccountsProvider = SubscriptionAccountsContext.Provider

export function useSubscriptionAccountsContext(): readonly AccountClusterStatus[] {
  return useContext(SubscriptionAccountsContext)
}

export interface ChatAccountSelectorConfig {
  options: readonly ComposerAccountOption[]
  selectedAccountId?: string
  activeAccountLabel?: string
  activeAccountTitle?: string
  onSelectAccount?: (accountId: string | undefined) => void
}

/** 计算桌面 `ComposerBar` 底栏账号 pill 的展示与交互状态；无需展示时返回 undefined。 */
export function resolveComposerAccountBadge(
  selector: ChatAccountSelectorConfig | undefined,
): { label: string; title: string; interactive: boolean } | undefined {
  if (selector === undefined) return undefined
  const interactive = selector.onSelectAccount !== undefined && selector.options.length >= 2
  if (!interactive && selector.activeAccountLabel === undefined) return undefined
  const label =
    selector.onSelectAccount !== undefined
      ? selector.selectedAccountId !== undefined
        ? `账号：${selector.options.find(o => o.id === selector.selectedAccountId)?.label ?? selector.selectedAccountId}`
        : '账号：自动'
      : (selector.activeAccountLabel ?? '账号：自动')
  const title =
    selector.activeAccountTitle ?? '切换本次对话使用的订阅账号（默认自动按 Quota 调度）'
  return { interactive, label, title }
}

/**
 * 为已创建的对话（桌面 `ChatView` / 移动端 `MobileChatPage`）构造轻量账号展示配置：
 * - 当对话已绑定 `accountId` 或目标节点存在 `>= 2` 个可用同引擎账号时展示当前账号；
 * - 单账号且未显式绑定时返回 `undefined`（D5：零打扰，不占主视野）。
 */
export function resolveActiveChatAccountSelector(params: {
  accounts: readonly AccountClusterStatus[]
  deviceId: string
  engine: ChatEngine
  accountId?: string
  accountPinned?: boolean
}): ChatAccountSelectorConfig | undefined {
  const { accounts, deviceId, engine, accountId, accountPinned } = params
  const selectable = selectableAccountsForDeviceEngine(accounts, deviceId, engine)
  const matched =
    accountId !== undefined
      ? accounts.find(item => item.account.id === accountId)
      : undefined
  if (matched === undefined && selectable.length < 2) return undefined

  const options: ComposerAccountOption[] = selectable.map(item => ({
    id: item.account.id,
    label: item.account.label,
    subtitle: `${item.hostHostname}${item.account.accountEmail ? ` · ${item.account.accountEmail}` : ''}`,
  }))
  const activeAccountLabel =
    matched !== undefined
      ? `账号：${matched.account.label}${accountPinned === true ? '（锁定）' : ''}`
      : '账号：自动'
  const activeAccountTitle =
    matched !== undefined
      ? [
          `当前运行账号：${matched.account.label}`,
          matched.account.accountEmail !== undefined ? `邮箱：${matched.account.accountEmail}` : undefined,
          `宿主机：${matched.hostHostname}`,
          accountPinned === true ? '已锁定此账号（不自动故障转移）' : '自动调度（触发限流/过期时自动切换）',
        ]
          .filter(Boolean)
          .join('\n')
      : `自动调度（当前节点可用 ${selectable.length} 个账号，新建对话时可手动指定）`

  return {
    options,
    ...(accountId !== undefined ? { selectedAccountId: accountId } : {}),
    activeAccountLabel,
    activeAccountTitle,
  }
}

/** 桌面新建对话 / Task 时的轻量账号选择器（仅当可用账号 >= 2 时展示）。 */
export function DraftAccountSelect(props: {
  accounts: readonly AccountClusterStatus[]
  deviceId: string
  engine: ChatEngine
  value: string
  disabled: boolean
  onChange: (accountId: string) => void
}): ReactNode {
  const selectable = selectableAccountsForDeviceEngine(props.accounts, props.deviceId, props.engine)
  if (selectable.length < 2) return null
  return (
    <label className="draft-account-picker" data-testid="draft-account-picker">
      <span>账号</span>
      <select
        className="sel"
        aria-label="订阅账号"
        data-testid="draft-account-select"
        disabled={props.disabled}
        value={selectable.some(item => item.account.id === props.value) ? props.value : ''}
        onChange={event => props.onChange(event.target.value)}
      >
        <option value="">自动调度</option>
        {selectable.map(item => (
          <option key={item.account.id} value={item.account.id}>
            {`${item.account.label} (${item.hostHostname})`}
          </option>
        ))}
      </select>
    </label>
  )
}

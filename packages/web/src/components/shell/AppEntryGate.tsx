import type {
  BotDefinition,
  ChatEngine,
  ChatSummary,
  DeviceSummary,
  HostAgentSummary,
  Project,
  SessionInfo,
} from '@starhive/protocol'
import { Suspense, type ReactNode } from 'react'

import type { ApiClient } from '../../api/client'
import type { GatewayInfoResponse } from '../../api/types'
import type { UiConnection } from '../../conn/UiConnection'
import type { ConnectionPhase } from '../../copy'
import type { BootstrapRetryState } from '../../hooks/useAppConnection'
import type { ViewportMode } from '../../hooks/useViewportMode'
import { lazyWithRecovery } from '../../lazy'
import { detectHostKind } from '../../lib/clientBridge'
import { MobileConnectRecovery } from '../../mobile/MobileConnectRecovery'
import type { Toast } from '../../state/appState'
import { Login } from '../Login'
import { ClientOnboarding } from '../onboarding/ClientOnboarding'
import type { InboxChatApprovalPreview } from '../sidebar/SidebarAttentionInbox'
import type { UnifiedAttentionItem } from '../sidebar/taskQueue'
import { ToastList } from '../Toasts'

const MobileShell = lazyWithRecovery(() =>
  import('../../mobile/MobileShell').then(module => ({ default: module.MobileShell })),
)

export interface AppEntryGateProps {
  auth: 'checking' | 'login' | 'authed'
  viewportMode: ViewportMode
  loginExpired: boolean
  loginBusy: boolean
  loginError: string
  bootstrapRetry?: BootstrapRetryState
  onRetryBootstrap?: () => void
  onLogin: (token: string) => void
  api: ApiClient
  connection: UiConnection | null
  connectionPhase: ConnectionPhase
  gatewayInfo: GatewayInfoResponse | undefined
  devices: readonly DeviceSummary[]
  projects: readonly Project[]
  chatsByDevice: Record<string, readonly ChatSummary[]>
  sessionsByDevice: Record<string, readonly SessionInfo[]>
  bots?: readonly BotDefinition[]
  botSummaries?: Readonly<Record<string, HostAgentSummary>>
  offlineBotIds?: ReadonlySet<string>
  onActiveBotChange?: (botId: string | null) => void
  unifiedAttention?: readonly UnifiedAttentionItem[]
  chatApprovalPreviews?: Readonly<Record<string, InboxChatApprovalPreview>>
  enabledEnginesByDevice?: Readonly<Record<string, ReadonlySet<ChatEngine>>>
  canWrite: boolean
  clock: number
  toasts: Toast[]
  onDismissToast: (id: number) => void
  onRefreshGatewayInfo: () => void
  onRefreshDevices?: () => void
  onCreateShell: (deviceId: string, cwd: string) => void
  onRefreshChats: (deviceId: string) => void
  onToast: (message: string) => void
  onLogout: () => void
}

/**
 * 应用顶层入口门禁：处理连接检测、密码登录、Zero-Hub 客户端配对向导与移动端壳层懒加载分流。
 * 返回 `null` 时继续渲染标准桌面端三栏工作台。
 */
export function renderAppEntryGate(props: AppEntryGateProps): ReactNode | null {
  const isAndroidHost = detectHostKind() === 'android'
  const fallbackRetry: BootstrapRetryState = props.bootstrapRetry ?? {
    attempt: 0,
    retrying: false,
    nextRetryAt: null,
    lastError: props.loginError,
  }

  if (props.auth === 'checking') {
    if (isAndroidHost && fallbackRetry.attempt > 0) {
      return (
        <>
          <MobileConnectRecovery
            api={props.api}
            bootstrapRetry={fallbackRetry}
            onRetryNow={props.onRetryBootstrap ?? props.onRefreshGatewayInfo}
            onPaired={props.onRefreshGatewayInfo}
            onToast={props.onToast}
          />
          <ToastList toasts={props.toasts} onDismiss={props.onDismissToast} />
        </>
      )
    }
    return (
      <div className="login">
        <div className="card" role="status">
          <span className="spin" aria-hidden="true" /> 正在连接 starhive…
        </div>
      </div>
    )
  }

  if (props.auth === 'login') {
    if (isAndroidHost) {
      return (
        <>
          <MobileConnectRecovery
            api={props.api}
            bootstrapRetry={fallbackRetry}
            onRetryNow={props.onRetryBootstrap ?? props.onRefreshGatewayInfo}
            onPaired={props.onRefreshGatewayInfo}
            onToast={props.onToast}
          />
          <ToastList toasts={props.toasts} onDismiss={props.onDismissToast} />
        </>
      )
    }
    return (
      <>
        <Login
          expired={props.loginExpired}
          busy={props.loginBusy}
          error={props.loginError}
          onSubmit={props.onLogin}
        />
        <ToastList toasts={props.toasts} onDismiss={props.onDismissToast} />
      </>
    )
  }

  if (props.gatewayInfo?.clientMode === 'unpaired') {
    return (
      <>
        <ClientOnboarding
          api={props.api}
          onPaired={props.onRefreshGatewayInfo}
          onToast={props.onToast}
        />
        <ToastList toasts={props.toasts} onDismiss={props.onDismissToast} />
      </>
    )
  }

  if (props.viewportMode === 'mobile') {
    return (
      <>
        <Suspense fallback={null}>
          <MobileShell
            api={props.api}
            connection={props.connection}
            connectionPhase={props.connectionPhase}
            gatewayInfo={props.gatewayInfo}
            {...(props.bootstrapRetry !== undefined ? { bootstrapRetry: props.bootstrapRetry } : {})}
            {...(props.onRetryBootstrap !== undefined ? { onRetryBootstrap: props.onRetryBootstrap } : {})}
            onPaired={props.onRefreshGatewayInfo}
            devices={props.devices}
            projects={props.projects}
            chatsByDevice={props.chatsByDevice}
            sessionsByDevice={props.sessionsByDevice}
            {...(props.bots !== undefined ? { bots: props.bots } : {})}
            {...(props.botSummaries !== undefined ? { botSummaries: props.botSummaries } : {})}
            {...(props.offlineBotIds !== undefined ? { offlineBotIds: props.offlineBotIds } : {})}
            {...(props.onActiveBotChange !== undefined ? { onActiveBotChange: props.onActiveBotChange } : {})}
            {...(props.unifiedAttention !== undefined ? { unifiedAttention: props.unifiedAttention } : {})}
            {...(props.chatApprovalPreviews !== undefined ? { chatApprovalPreviews: props.chatApprovalPreviews } : {})}
            {...(props.enabledEnginesByDevice !== undefined ? { enabledEnginesByDevice: props.enabledEnginesByDevice } : {})}
            canWrite={props.canWrite}
            now={props.clock}
            onCreateShell={props.onCreateShell}
            onRefreshChats={props.onRefreshChats}
            {...(props.onRefreshDevices !== undefined ? { onRefreshDevices: props.onRefreshDevices } : {})}
            onToast={props.onToast}
            onLogout={props.onLogout}
          />
        </Suspense>
        <ToastList toasts={props.toasts} onDismiss={props.onDismissToast} />
      </>
    )
  }

  return null
}

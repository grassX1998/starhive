import type { ChatEngine, ChatSummary, DeviceSummary, HostAgentScope, Project, SessionInfo } from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import type { ApiClient } from '../api/client'
import type { GatewayInfoResponse } from '../api/types'
import type { UnifiedAttentionItem } from '../components/sidebar/taskQueue'
import type { UiConnection } from '../conn/UiConnection'
import { getClientBridge } from '../lib/clientBridge'
import { chatOwnerProject, projectForCwd } from '../state/projects'
import { MobileBackStackProvider } from './mobileBackStack'
import { MobileChatPage } from './MobileChatPage'
import { MobileDevicesView } from './MobileDevicesView'
import { MobileInboxView } from './MobileInboxView'
import { MobileProjectDetail } from './MobileProjectDetail'
import { MobileProjectsView } from './MobileProjectsView'
import { MobileSettingsView } from './MobileSettingsView'
import { MobileTerminalPage } from './MobileTerminalPage'
import './mobile.css'

export type MobileTab = 'inbox' | 'projects' | 'devices' | 'settings'

type MobileRoute =
  | { kind: 'tabs' }
  | { kind: 'project'; project: Project }
  | { kind: 'chat'; deviceId: string; chat: ChatSummary }
  | { kind: 'terminal'; deviceId: string; sessionName?: string }

export interface MobileShellProps {
  api: ApiClient
  connection: UiConnection | null
  connectionPhase: string
  gatewayInfo: GatewayInfoResponse | undefined
  devices: readonly DeviceSummary[]
  projects: readonly Project[]
  chatsByDevice: Record<string, readonly ChatSummary[]>
  sessionsByDevice: Record<string, readonly SessionInfo[]>
  unifiedAttention?: readonly UnifiedAttentionItem[]
  canWrite: boolean
  now: number
  onCreateShell: (deviceId: string, cwd: string) => void
  onRefreshChats: (deviceId: string) => void
  onToast: (message: string) => void
  onLogout: () => void
}

function blurFocusedInput(): boolean {
  const el = document.activeElement
  if (
    el instanceof HTMLInputElement ||
    el instanceof HTMLTextAreaElement ||
    el instanceof HTMLSelectElement
  ) {
    el.blur()
    return true
  }
  return false
}

/**
 * Android / 移动端独立根壳层（按需懒加载，零 `monaco-editor` 引入）：
 * - 底部 4-Tab（任务 / 项目 / 设备 / 设置）+ 推入式二级详情页栈（全路由带稳定 `key`）；
 * - 严格按优先级消费 Android 返回键：
 *   `关闭 Bottom Sheet / 弹窗 → 收起软键盘 → 二级页退栈 → 切回任务首页 → 2 秒内双击退出`；
 * - 顶部 2px 细条重连指示器，前后台切回仅在 `idle` 态安全唤醒重连。
 */
export function MobileShell(props: MobileShellProps): ReactNode {
  const { onToast } = props
  const bridge = useMemo(() => getClientBridge(), [])
  const [tab, setTab] = useState<MobileTab>('inbox')
  const [stack, setStack] = useState<MobileRoute[]>([])
  const lastBackAtRef = useRef(0)
  const backStackApiRef = useRef<{ register: (h: () => boolean) => () => void; dispatch: () => boolean } | null>(
    null,
  )

  const stateRef = useRef({ stackLen: 0, tab: 'inbox' as MobileTab, onToast })
  stateRef.current = { stackLen: stack.length, tab, onToast }

  const currentRoute: MobileRoute = stack[stack.length - 1] ?? { kind: 'tabs' }

  const pushRoute = useCallback((route: MobileRoute): void => {
    setStack(prev => [...prev, route])
  }, [])

  const popRoute = useCallback((): void => {
    setStack(prev => prev.slice(0, -1))
  }, [])

  // Android 返回键统一消费栈（仅注册一次，通过 ref 读取最新状态防止流式刷新反复解绑）
  useEffect(() => {
    return bridge.onBackButton(() => {
      if (backStackApiRef.current?.dispatch()) return true
      if (blurFocusedInput()) return true
      if (stateRef.current.stackLen > 0) {
        popRoute()
        return true
      }
      if (stateRef.current.tab !== 'inbox') {
        setTab('inbox')
        return true
      }
      const nowMs = Date.now()
      if (nowMs - lastBackAtRef.current < 2_000) {
        bridge.exitApp()
        return true
      }
      lastBackAtRef.current = nowMs
      stateRef.current.onToast('再按一次返回退出 Starhive')
      return true
    })
  }, [bridge, popRoute])

  // 前后台切回静默重连（仅在 idle 状态触发，避免并发孤儿 socket）
  const connRef = useRef(props.connection)
  connRef.current = props.connection
  useEffect(() => {
    return bridge.onAppResume(() => {
      const conn = connRef.current
      if (conn && conn.state === 'idle') {
        conn.connect()
      }
    })
  }, [bridge])

  const devMap = useMemo(
    () => new Map(props.devices.map(d => [d.deviceId, d])),
    [props.devices],
  )

  const defaultCwdFor = (deviceId: string): string => devMap.get(deviceId)?.home ?? '~'

  const pendingApprovalsTotal = useMemo(() => {
    let total = 0
    for (const chats of Object.values(props.chatsByDevice)) {
      for (const c of chats) {
        if (!c.archived) total += c.pendingApprovals ?? 0
      }
    }
    return total
  }, [props.chatsByDevice])

  const handleApproveJoinRequest = async (requestId: string, hostname: string): Promise<void> => {
    try {
      await props.api.approveWorkspaceJoin(requestId, { role: 'untrusted', label: hostname })
      bridge.haptic('success')
      props.onToast(`已批准 ${hostname} 加入工作区`)
    } catch (error) {
      props.onToast(error instanceof Error ? error.message : '批准入域失败')
      throw error
    }
  }

  const handleRejectJoinRequest = async (requestId: string, hostname: string): Promise<void> => {
    try {
      await props.api.rejectWorkspaceJoin(requestId, 'rejected_in_mobile')
      bridge.haptic('warning')
      props.onToast(`已拒绝 ${hostname} 的入域申请`)
    } catch (error) {
      props.onToast(error instanceof Error ? error.message : '拒绝入域失败')
      throw error
    }
  }

  const handleApproveProposal = async (
    deviceId: string,
    scope: HostAgentScope,
    proposalId: string,
  ): Promise<void> => {
    if (props.connection === null) return
    try {
      await props.connection.hostAgent.approveProposal(deviceId, { scope, proposalId })
      bridge.haptic('success')
      props.onToast('已批准自动化提案')
    } catch (error) {
      props.onToast(error instanceof Error ? error.message : '批准提案失败')
      throw error
    }
  }

  const handleDismissProposal = async (
    deviceId: string,
    scope: HostAgentScope,
    proposalId: string,
  ): Promise<void> => {
    if (props.connection === null) return
    try {
      await props.connection.hostAgent.rejectProposal(deviceId, { scope, proposalId })
      bridge.haptic('light')
      props.onToast('已忽略该提案')
    } catch (error) {
      props.onToast(error instanceof Error ? error.message : '忽略提案失败')
      throw error
    }
  }

  const handleQuickApproveChat = async (
    deviceId: string,
    chat: ChatSummary,
    decision: 'once' | 'reject',
  ): Promise<void> => {
    const conn = props.connection
    if (conn === null) return
    let requestId: string | null = null
    const unsub = conn.subscribe(event => {
      if (event.type !== 'chat-event' || event.deviceId !== deviceId || event.chatId !== chat.chatId) return
      const payload = event.event
      if (payload.type === 'snapshot' && requestId === null) {
        const first = payload.pending[0]
        if (first !== undefined) requestId = first.requestId
      } else if (payload.type === 'approval_req' && requestId === null) {
        requestId = payload.requestId
      } else if (payload.type === 'approval_res' && payload.requestId === requestId) {
        requestId = null
      }
    })
    try {
      await conn.subscribeChat(deviceId, chat.chatId, 0)
      if (requestId === null) {
        await new Promise(resolve => setTimeout(resolve, 180))
      }
      if (requestId === null) {
        pushRoute({ kind: 'chat', deviceId, chat })
        props.onToast('该待处理项需在对话内查看上下文后确认')
        return
      }
      await conn.approveChat(deviceId, chat.chatId, requestId, decision)
      bridge.haptic(decision === 'once' ? 'success' : 'warning')
      props.onToast(decision === 'once' ? '已放行本次审批' : '已拒绝该审批')
      props.onRefreshChats(deviceId)
    } catch (error) {
      props.onToast(error instanceof Error ? error.message : '快捷审批失败')
      throw error
    } finally {
      unsub()
      void conn.unsubscribeChat(deviceId, chat.chatId).catch(() => undefined)
    }
  }

  const handleCreateChat = async (
    deviceId: string,
    cwd: string,
    engine: ChatEngine,
    firstMessage: string,
  ): Promise<void> => {
    if (props.connection === null) {
      props.onToast('连接尚未就绪，请稍候重试')
      throw new Error('connection unavailable')
    }
    try {
      const created = await props.connection.createChat(deviceId, engine, cwd)
      if (firstMessage) {
        await props.connection.sendChat(deviceId, created.chatId, firstMessage)
      }
      props.onRefreshChats(deviceId)
      const nowIso = new Date().toISOString()
      pushRoute({
        kind: 'chat',
        deviceId,
        chat: {
          chatId: created.chatId,
          engine,
          cwd,
          mode: 'default',
          turnState: firstMessage ? 'running' : 'idle',
          pendingApprovals: 0,
          lastSeq: 0,
          title: firstMessage.slice(0, 48) || undefined,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      })
    } catch (error) {
      props.onToast(error instanceof Error ? error.message : String(error))
      throw error
    }
  }

  return (
    <MobileBackStackProvider apiRef={backStackApiRef}>
      <div className="m-shell" data-testid="mobile-shell">
        {props.connectionPhase !== 'open' ? (
          <div className="m-reconnect-bar" role="status" aria-label="正在重连" />
        ) : null}

        {currentRoute.kind === 'chat' ? (
          <MobileChatPage
            key={`chat:${currentRoute.deviceId}:${currentRoute.chat.chatId}`}
            connection={props.connection}
            deviceId={currentRoute.deviceId}
            deviceHostname={devMap.get(currentRoute.deviceId)?.hostname ?? currentRoute.deviceId}
            projectPath={currentRoute.chat.cwd}
            summary={currentRoute.chat}
            connectionOpen={props.connectionPhase === 'open'}
            deviceOnline={devMap.get(currentRoute.deviceId)?.status === 'online'}
            onBack={popRoute}
            onOpenTerminal={() => pushRoute({ kind: 'terminal', deviceId: currentRoute.deviceId })}
            onToast={props.onToast}
          />
        ) : currentRoute.kind === 'terminal' ? (
          <MobileTerminalPage
            key={`term:${currentRoute.deviceId}:${currentRoute.sessionName ?? ''}`}
            connection={props.connection}
            deviceId={currentRoute.deviceId}
            deviceHostname={devMap.get(currentRoute.deviceId)?.hostname ?? currentRoute.deviceId}
            sessions={props.sessionsByDevice[currentRoute.deviceId] ?? []}
            initialSessionName={currentRoute.sessionName}
            onBack={popRoute}
            onCreateShell={() =>
              props.onCreateShell(currentRoute.deviceId, defaultCwdFor(currentRoute.deviceId))
            }
            onToast={props.onToast}
          />
        ) : currentRoute.kind === 'project' ? (
          (() => {
            const projDev = devMap.get(currentRoute.project.deviceId)
            const projChats = (props.chatsByDevice[currentRoute.project.deviceId] ?? []).filter(
              c =>
                !c.archived &&
                chatOwnerProject(props.projects, currentRoute.project.deviceId, c, projDev?.home)?.path ===
                  currentRoute.project.path,
            )
            const taskWorktreePaths = new Set(
              projChats.filter(c => c.kind === 'task').map(c => c.cwd),
            )
            const projSessions = (props.sessionsByDevice[currentRoute.project.deviceId] ?? []).filter(
              s =>
                projectForCwd(props.projects, currentRoute.project.deviceId, s.cwd, projDev?.home)?.path ===
                  currentRoute.project.path || taskWorktreePaths.has(s.cwd),
            )
            return (
              <MobileProjectDetail
                key={`proj:${currentRoute.project.deviceId}:${currentRoute.project.path}`}
                project={currentRoute.project}
                device={projDev}
                chats={projChats}
                sessions={projSessions}
                connection={props.connection}
                now={props.now}
                onBack={popRoute}
                onOpenChat={chat =>
                  pushRoute({ kind: 'chat', deviceId: currentRoute.project.deviceId, chat })
                }
                onOpenTerminal={sessionName =>
                  pushRoute({
                    kind: 'terminal',
                    deviceId: currentRoute.project.deviceId,
                    ...(sessionName !== undefined ? { sessionName } : {}),
                  })
                }
                onCreateShell={() =>
                  props.onCreateShell(currentRoute.project.deviceId, currentRoute.project.path)
                }
              />
            )
          })()
        ) : (
          <>
            {tab === 'inbox' ? (
              <MobileInboxView
                devices={props.devices}
                projects={props.projects}
                chatsByDevice={props.chatsByDevice}
                {...(props.unifiedAttention !== undefined ? { attentionItems: props.unifiedAttention } : {})}
                canWrite={props.canWrite}
                now={props.now}
                connectionPhase={props.connectionPhase}
                onOpenChat={(deviceId, chat) => pushRoute({ kind: 'chat', deviceId, chat })}
                onCreateChat={handleCreateChat}
                onApproveJoinRequest={handleApproveJoinRequest}
                onRejectJoinRequest={handleRejectJoinRequest}
                onApproveProposal={handleApproveProposal}
                onDismissProposal={handleDismissProposal}
                onQuickApproveChat={handleQuickApproveChat}
              />
            ) : tab === 'projects' ? (
              <MobileProjectsView
                devices={props.devices}
                projects={props.projects}
                chatsByDevice={props.chatsByDevice}
                onOpenProject={project => pushRoute({ kind: 'project', project })}
              />
            ) : tab === 'devices' ? (
              <MobileDevicesView
                devices={props.devices}
                sessionsByDevice={props.sessionsByDevice}
                onOpenTerminal={deviceId => pushRoute({ kind: 'terminal', deviceId })}
                onCreateShell={deviceId => props.onCreateShell(deviceId, defaultCwdFor(deviceId))}
              />
            ) : (
              <MobileSettingsView
                api={props.api}
                gatewayInfo={props.gatewayInfo}
                canWrite={props.canWrite}
                now={props.now}
                onToast={props.onToast}
                onLogout={props.onLogout}
              />
            )}

            <nav className="m-tabbar" aria-label="主导航">
              <button
                type="button"
                className={`m-tab${tab === 'inbox' ? ' active' : ''}`}
                onClick={() => setTab('inbox')}
              >
                <span>任务</span>
                {pendingApprovalsTotal > 0 ? (
                  <span className="m-badge" style={{ position: 'absolute', top: 4, right: '22%' }}>
                    {pendingApprovalsTotal}
                  </span>
                ) : null}
              </button>
              <button
                type="button"
                className={`m-tab${tab === 'projects' ? ' active' : ''}`}
                onClick={() => setTab('projects')}
              >
                <span>项目</span>
              </button>
              <button
                type="button"
                className={`m-tab${tab === 'devices' ? ' active' : ''}`}
                onClick={() => setTab('devices')}
              >
                <span>设备</span>
              </button>
              <button
                type="button"
                className={`m-tab${tab === 'settings' ? ' active' : ''}`}
                onClick={() => setTab('settings')}
              >
                <span>设置</span>
              </button>
            </nav>
          </>
        )}
      </div>
    </MobileBackStackProvider>
  )
}

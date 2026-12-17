import {
  isHiddenSystemWorkspacePath,
  type ChatSummary,
  type DeviceSummary,
  type HostAgentReplyContext,
  type HostAgentScope,
  type Project,
} from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import type { UiConnection } from '../../conn/UiConnection'
import type { ArchivedChatEntry } from '../../hooks/useProjectChatActions'
import { PreviewOverlayScopeProvider, Splitter } from '../../layout'
import { MAX_PREVIEW_IMAGE_BYTES } from '../../lib/filePreviewUtils'
import { WORKSPACE_LIMITS, keyForProject } from '../../state/workspaceState'
import type { BotDisplayTabId } from '../bot/display/BotDisplayShell'
import { buildNewCustomPagePrompt } from '../bot/display/useBotDisplayPages'
import { loadChatImagePreview } from '../chat/chatImages'
import {
  HostAgentFilePreviewModal,
  useHostAgentFilePreview,
} from './HostAgentFilePreviewModal'
import { HostAgentView } from './HostAgentView'
import type { HostCanvasTabId } from './HostCanvasView'
import type { HostDeviceOperations } from './HostOverviewPanel'
import { HostWorkspaceRightPane } from './HostWorkspaceRightPane'
import { useHostAgentSession } from './useHostAgentSession'

const DEVICE_HOST_SCOPE: HostAgentScope = { kind: 'device' }

export interface DeviceHostWorkspaceProps {
  device: DeviceSummary
  projects: readonly Project[]
  deviceChats?: readonly ChatSummary[]
  initialFocusProjectPath?: string | null
  connection: UiConnection | null
  connectionOpen: boolean
  sidebarVisible: boolean
  onShowSidebar: () => void
  onOpenUpdates: () => void
  onOpenProjectChat?: (projectKey: string, chatId: string) => void
  onOpenProject?: (projectPath: string, nodeId?: string) => void
  onOpenProjectFile?: (projectKey: string, filePath: string, line?: number) => void
  onArchiveProjectChat?: (projectKey: string, chat: ChatSummary) => void
  onTasksArchived?: (entries: readonly ArchivedChatEntry[]) => void
  deviceOps?: HostDeviceOperations
  onToast: (message: string) => void
}

/**
 * 单机唯一 Host Agent 三栏联动工作区：
 * - 左栏：HostAgentView（对话流 + 顶部待确认任务锚点条 + 引用回复 + DecisionDeck）
 * - 中栏：HostControlPanel / HostGovernancePanel（跨项目筛选、待确认 KPI、任务快捷操作、全机定时任务与分层记忆）
 * - 右栏：HostCanvasView（单预览画布：设备态势总览 / 当前选中任务进展 / 提案审阅 / 分层 memory.md / 定时任务配置）
 */
export function DeviceHostWorkspace(props: DeviceHostWorkspaceProps): ReactNode {
  const { device, connection, connectionOpen, onToast } = props
  const ready = connection !== null && connectionOpen && device.status === 'online'

  const session = useHostAgentSession({
    enabled: ready,
    connection,
    deviceId: device.deviceId,
    scope: DEVICE_HOST_SCOPE,
    onToast,
  })

  const [focusedProjectPath, setFocusedProjectPath] = useState<string | null>(
    props.initialFocusProjectPath ?? null,
  )
  const [activeDisplayTab, setActiveDisplayTab] = useState<BotDisplayTabId>('overview')
  const [canvasTab, setCanvasTab] = useState<HostCanvasTabId>('overview')
  const [chatWidth, setChatWidth] = useState<number>(440)
  const [chatCollapsed, setChatCollapsed] = useState<boolean>(false)
  const [narrow, setNarrow] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth < 960 : false,
  )
  const [mobilePane, setMobilePane] = useState<'chat' | 'panel'>('chat')
  const [previewOverlayHost, setPreviewOverlayHost] = useState<HTMLDivElement | null>(null)

  const [focusedDecisionKey, setFocusedDecisionKey] = useState<{ key: string; seq: number } | null>(
    null,
  )
  const [externalReply, setExternalReply] = useState<{
    replyTo: HostAgentReplyContext
    seq: number
  } | null>(null)
  const [externalJumpSeq, setExternalJumpSeq] = useState<{ seq: number; nonce: number } | null>(
    null,
  )
  const [externalPrefill, setExternalPrefill] = useState<{ text: string; seq: number } | null>(null)
  const seqRef = useRef(0)

  useEffect(() => {
    setFocusedProjectPath(props.initialFocusProjectPath ?? null)
  }, [device.deviceId, props.initialFocusProjectPath])

  useEffect(() => {
    setActiveDisplayTab('overview')
    setCanvasTab('overview')
  }, [device.deviceId])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const onResize = (): void => {
      setNarrow(window.innerWidth < 960)
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  const deviceProjects = useMemo(
    () => props.projects.filter(p => p.deviceId === device.deviceId),
    [props.projects, device.deviceId],
  )
  const managedPaths = useMemo(() => deviceProjects.map(p => p.path), [deviceProjects])

  const findProjectKey = useCallback(
    (projectPath: string, targetDeviceId?: string): string | undefined => {
      const norm = projectPath.replace(/[\\/]+$/, '')
      const effectiveDeviceId = targetDeviceId ?? device.deviceId
      const found = props.projects.find(
        p => p.deviceId === effectiveDeviceId && p.path.replace(/[\\/]+$/, '') === norm,
      )
      return found !== undefined ? keyForProject(found) : undefined
    },
    [props.projects, device.deviceId],
  )

  const handleEnterTask = useCallback(
    (chatId: string, projectPath: string, targetDeviceId?: string): void => {
      const taskDigest = session.board?.activeTasks.find(t => t.chatId === chatId)
      const resolvedDeviceId = targetDeviceId ?? taskDigest?.deviceId
      const resolvedPath =
        projectPath.trim() !== ''
          ? projectPath
          : taskDigest?.projectPath ??
            props.deviceChats?.find(c => c.chatId === chatId)?.cwd ??
            ''
      if (resolvedPath !== '' && isHiddenSystemWorkspacePath(resolvedPath)) {
        setActiveDisplayTab('overview')
        setCanvasTab(`task:${chatId}`)
        if (narrow) setMobilePane('panel')
        return
      }
      const key = resolvedPath !== '' ? findProjectKey(resolvedPath, resolvedDeviceId) : undefined
      if (key !== undefined && props.onOpenProjectChat !== undefined) {
        props.onOpenProjectChat(key, chatId)
      } else if (resolvedPath !== '' && props.onOpenProject !== undefined) {
        props.onOpenProject(resolvedPath, resolvedDeviceId ?? device.deviceId)
      } else {
        onToast(`未找到对应的托管项目：${resolvedPath || chatId}`)
      }
    },
    [
      device.deviceId,
      findProjectKey,
      narrow,
      props.deviceChats,
      props.onOpenProject,
      props.onOpenProjectChat,
      session.board?.activeTasks,
      onToast,
    ],
  )

  const preview = useHostAgentFilePreview({
    resetKey: device.deviceId,
    resolveBaseDir: projectPath => projectPath ?? focusedProjectPath ?? device.home,
  })

  const loadImage = useCallback(
    (path: string, mimeType: string): Promise<string> => {
      if (connection === null || !connectionOpen) {
        return Promise.reject(new Error('not connected'))
      }
      return loadChatImagePreview(
        connection,
        device.deviceId,
        path,
        mimeType,
        MAX_PREVIEW_IMAGE_BYTES,
      )
    },
    [connection, connectionOpen, device.deviceId],
  )

  const handleOpenFile = preview.openFile

  const handleArchiveTask = useCallback(
    (chatId: string, projectPath: string, targetDeviceId?: string): void => {
      const effectiveDeviceId = targetDeviceId ?? device.deviceId
      if (isHiddenSystemWorkspacePath(projectPath)) {
        if (connection === null) {
          onToast('当前未连接到节点，无法归档任务')
          return
        }
        void session.runAction(async () => {
          const res = await connection.archiveTask(effectiveDeviceId, chatId, false)
          if (res.archived === false) {
            onToast(res.blocked?.reason ?? '归档被门禁拦截')
          } else {
            onToast('已安全归档任务（保留工作区目录）')
          }
        })
        return
      }
      const key = findProjectKey(projectPath, targetDeviceId)
      const chat = props.deviceChats?.find(c => c.chatId === chatId)
      if (key !== undefined && chat !== undefined && props.onArchiveProjectChat !== undefined) {
        props.onArchiveProjectChat(key, chat)
      }
    },
    [connection, device.deviceId, findProjectKey, onToast, props.deviceChats, props.onArchiveProjectChat, session],
  )

  const triggerFocusDecision = useCallback(
    (key: string) => {
      seqRef.current += 1
      setFocusedDecisionKey({ key, seq: seqRef.current })
      setChatCollapsed(false)
      if (narrow) setMobilePane('chat')
    },
    [narrow],
  )

  const triggerLocateReport = useCallback(
    (seq: number) => {
      seqRef.current += 1
      setExternalJumpSeq({ seq, nonce: seqRef.current })
      setChatCollapsed(false)
      if (narrow) setMobilePane('chat')
    },
    [narrow],
  )

  const triggerQuickReply = useCallback(
    (replyTo: HostAgentReplyContext) => {
      seqRef.current += 1
      setExternalReply({ replyTo, seq: seqRef.current })
      setChatCollapsed(false)
      if (narrow) setMobilePane('chat')
    },
    [narrow],
  )

  const triggerAskHostAdvice = useCallback(
    (text: string) => {
      seqRef.current += 1
      setExternalPrefill({ text, seq: seqRef.current })
      setChatCollapsed(false)
      if (narrow) setMobilePane('chat')
    },
    [narrow],
  )

  const handleRequestNewPage = useCallback(() => {
    triggerAskHostAdvice(buildNewCustomPagePrompt(device.hostname))
  }, [device.hostname, triggerAskHostAdvice])

  return (
    <PreviewOverlayScopeProvider container={previewOverlayHost}>
      <section
        className={`proj-ws${narrow ? ' narrow' : ''}`}
        data-testid="device-host-workspace"
        style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}
      >
      {narrow ? (
        <div className="seg" role="tablist" aria-label="设备 Host 工作区视图">
          <button
            type="button"
            role="tab"
            aria-selected={mobilePane === 'chat'}
            className={mobilePane === 'chat' ? 'on' : ''}
            onClick={() => setMobilePane('chat')}
          >
            对话与待确认
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mobilePane === 'panel'}
            className={mobilePane === 'panel' ? 'on' : ''}
            onClick={() => setMobilePane('panel')}
          >
            总控与画布
          </button>
        </div>
      ) : null}

      <div
        style={{
          display: 'flex',
          flex: 1,
          minHeight: 0,
          minWidth: 0,
          overflow: 'hidden',
        }}
      >
        {(!narrow && !chatCollapsed) || (narrow && mobilePane === 'chat') ? (
          <div
            data-testid="device-chat-pane"
            style={{
              width: narrow ? '100%' : chatWidth,
              minWidth: narrow ? 0 : WORKSPACE_LIMITS.chatWidth.min,
              maxWidth: narrow ? '100%' : '56%',
              flexShrink: 0,
              display: 'flex',
              flexDirection: 'column',
              minHeight: 0,
              overflow: 'hidden',
              borderRight: narrow ? 'none' : '1px solid var(--line)',
            }}
          >
            <HostAgentView
              variant="column"
              deviceId={device.deviceId}
              device={device}
              scope={DEVICE_HOST_SCOPE}
              title={device.hostname}
              connection={connection}
              connectionOpen={connectionOpen}
              session={session}
              focusedDecisionKey={focusedDecisionKey}
              focusedProjectPath={focusedProjectPath}
              externalReply={externalReply}
              externalJumpSeq={externalJumpSeq}
              externalPrefill={externalPrefill}
              sidebarVisible={props.sidebarVisible}
              onShowSidebar={props.onShowSidebar}
              onOpenUpdates={props.onOpenUpdates}
              onOpenTask={handleEnterTask}
              {...(props.onOpenProject !== undefined
                ? { onOpenProject: props.onOpenProject }
                : {})}
              onOpenFile={(path, line) => handleOpenFile(path, line)}
              onInspectTask={chatId => {
                setActiveDisplayTab('overview')
                setCanvasTab(`task:${chatId}`)
                if (narrow) setMobilePane('panel')
              }}
              onOpenGovernance={() => {
                setActiveDisplayTab('overview')
                setCanvasTab('overview')
                if (narrow) setMobilePane('panel')
              }}
              {...(props.deviceOps !== undefined ? { deviceOps: props.deviceOps } : {})}
              onToast={onToast}
            />
          </div>
        ) : null}

        {!narrow && !chatCollapsed ? (
          <Splitter
            orientation="vertical"
            value={chatWidth}
            min={WORKSPACE_LIMITS.chatWidth.min}
            max={WORKSPACE_LIMITS.chatWidth.max}
            onChange={setChatWidth}
            label="调整 Host 对话列宽度"
          />
        ) : null}

        {!narrow || mobilePane === 'panel' ? (
          <div style={{ flex: 1, minWidth: 0, minHeight: 0, display: 'flex' }}>
            <HostWorkspaceRightPane
              projectName={device.hostname}
              deviceId={device.deviceId}
              device={device}
              {...(device.home !== undefined ? { deviceHome: device.home } : {})}
              {...(props.deviceOps !== undefined ? { deviceOps: props.deviceOps } : {})}
              scope={DEVICE_HOST_SCOPE}
              managedProjects={managedPaths}
              {...(props.deviceChats !== undefined ? { deviceChats: props.deviceChats } : {})}
              focusedProjectPath={focusedProjectPath}
              onFocusedProjectChange={setFocusedProjectPath}
              {...(props.onOpenProject !== undefined
                ? { onEnterProject: (path: string) => props.onOpenProject?.(path, device.deviceId) }
                : {})}
              onOpenUpdates={props.onOpenUpdates}
              connection={connection}
              connectionOpen={connectionOpen}
              deviceOnline={device.status === 'online'}
              ready={ready}
              session={session}
              canvasTab={canvasTab}
              onCanvasTabChange={setCanvasTab}
              chatCollapsed={chatCollapsed}
              onToggleChatCollapsed={() => setChatCollapsed(v => !v)}
              sidebarVisible={props.sidebarVisible}
              onShowSidebar={props.onShowSidebar}
              narrow={narrow}
              activeTabId={activeDisplayTab}
              onSelectTab={setActiveDisplayTab}
              onRequestNewPage={handleRequestNewPage}
              onFocusDecision={triggerFocusDecision}
              onLocateReport={triggerLocateReport}
              onQuickReplyTask={triggerQuickReply}
              onAskHostAdvice={triggerAskHostAdvice}
              onEnterTask={handleEnterTask}
              onArchiveTask={handleArchiveTask}
              {...(props.onTasksArchived !== undefined
                ? { onTasksArchived: props.onTasksArchived }
                : {})}
              onOpenFile={handleOpenFile}
              onToast={onToast}
              previewOverlayHostRef={setPreviewOverlayHost}
            />
          </div>
        ) : null}
      </div>

      {preview.active !== undefined ? (
        <HostAgentFilePreviewModal
          connection={connection}
          connectionOpen={connectionOpen}
          deviceId={device.deviceId}
          target={preview.active}
          canGoBack={preview.canGoBack}
          loadImage={loadImage}
          onOpenFile={(path, line) => handleOpenFile(path, line)}
          onGoBack={preview.goBack}
          onClose={preview.close}
          onToast={onToast}
        />
      ) : null}
      </section>
    </PreviewOverlayScopeProvider>
  )
}

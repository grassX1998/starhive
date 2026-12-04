import type {
  ChatAttachment,
  ChatSummary,
  DeviceSummary,
  TaskRemoteStatus,
} from '@starhive/protocol'
import type { MutableRefObject, ReactNode } from 'react'

import type { UiConnection } from '../../conn/UiConnection'
import { APP_UI } from '../../copy'
import type { AgentRuntimeSnapshot } from '../../state/chat/types'
import {
  buildWorkspaceScopePatch,
  readWorkspaceScope,
  type WorkspacePatch,
  type WorkspaceState,
} from '../../state/workspaceState'
import type { ChatColumnHandle } from '../chat/ChatColumn'
import { EditorWorkspace, type EditorGuard, type EditorWorkspaceHandle } from '../editor/EditorWorkspace'
import { HostWorkspaceRightPane } from '../hostAgent/HostWorkspaceRightPane'
import type { ProjectHostBridge } from './useProjectHostMode'
import { editorSceneToScopePartial, scopeSceneToEditorScene } from './workspaceSceneHelpers'

export interface ProjectUpperEditorProps {
  projectKey: string
  projectName: string
  projectPath: string
  deviceId: string
  device: DeviceSummary | undefined
  active: boolean
  connection: UiConnection | null
  connectionOpen: boolean
  canWrite: boolean
  narrow: boolean
  treeCollapsed: boolean
  treeWidth: number
  workspace: WorkspaceState
  mountedRoots: readonly string[]
  effectiveRoot: string
  activeChat: ChatSummary | undefined
  activeWorktree: { path: string; branch: string; baseBranch: string } | undefined
  agentRuntime: AgentRuntimeSnapshot | null
  allDevices?: readonly DeviceSummary[]
  allProjectChats?: Record<string, ChatSummary[]>
  allDeviceChats?: Record<string, ChatSummary[]>
  loadedChatDevices?: ReadonlySet<string>
  hostMode: ProjectHostBridge
  editorRefs: MutableRefObject<Map<string, EditorWorkspaceHandle>>
  chatRef: MutableRefObject<ChatColumnHandle | null>
  getLatestScene: () => WorkspaceState
  onPatch: (patch: WorkspacePatch) => void
  onSetLayout: (partial: WorkspacePatch['layout']) => void
  onSetMobile: (tab: 'chat' | 'files' | 'term') => void
  onOpenProjectChat?: (projectKey: string, chatId: string) => void
  onOpenProjectSettings?: () => void
  onArchiveChat?: (chat: ChatSummary) => void
  onArchiveProjectChat?: (projectKey: string, chat: ChatSummary) => void
  onScopeDirty: (root: string, dirty: boolean) => void
  onScopeGuard: (root: string, guard: EditorGuard | null) => void
  onToast: (message: string) => void
}

export function ProjectUpperEditor(props: ProjectUpperEditorProps): ReactNode {
  const { workspace, mountedRoots, effectiveRoot, activeChat, activeWorktree, hostMode } = props

  const editorNodes = (
    <>
      {mountedRoots.map(root => {
        const scopeScene = readWorkspaceScope(workspace, root, props.projectPath)
        const isRootActive = root === effectiveRoot
        const rootTabKey =
          root === props.projectPath ? props.projectKey : `${props.projectKey}\u0000wt:${root}`
        const rootBaseBranch =
          isRootActive && activeWorktree !== undefined ? activeWorktree.baseBranch : undefined
        const chatRemoteStatus: TaskRemoteStatus | undefined = activeChat?.remoteStatus
        return (
          <EditorWorkspace
            key={root}
            ref={handle => {
              if (handle === null) props.editorRefs.current.delete(root)
              else props.editorRefs.current.set(root, handle)
            }}
            tab={{
              type: 'editor',
              key: rootTabKey,
              deviceId: props.deviceId,
              rootPath: root,
              label:
                root === props.projectPath
                  ? props.projectName
                  : `${props.projectName} · ${activeWorktree?.branch ?? 'worktree'}`,
            }}
            active={props.active && isRootActive}
            connection={props.connection}
            connectionOpen={props.connectionOpen}
            device={props.device}
            canWrite={props.canWrite}
            treeCollapsed={props.treeCollapsed}
            treeWidth={props.treeWidth}
            hideActivityBar={hostMode.active}
            onTreeWidth={width => props.onSetLayout({ treeWidth: width })}
            onShowTree={() => props.onSetLayout({ treeCollapsed: false })}
            onToggleTree={() => props.onSetLayout({ treeCollapsed: !props.treeCollapsed })}
            agentRuntime={isRootActive ? props.agentRuntime : null}
            activeChat={isRootActive ? (activeChat ?? null) : null}
            {...(props.allDevices === undefined ? {} : { allDevices: props.allDevices })}
            {...(props.allProjectChats === undefined
              ? {}
              : { allProjectChats: props.allProjectChats })}
            {...(props.allDeviceChats === undefined
              ? {}
              : { allDeviceChats: props.allDeviceChats })}
            {...(props.loadedChatDevices === undefined
              ? {}
              : { loadedChatDevices: props.loadedChatDevices })}
            {...(props.onOpenProjectChat === undefined
              ? {}
              : { onOpenProjectChat: props.onOpenProjectChat })}
            onSyncSubtaskSummary={text => {
              props.chatRef.current?.prefillInput(text)
              if (props.narrow) props.onSetMobile('chat')
            }}
            {...(props.onArchiveChat === undefined
              ? {}
              : { onRequestArchiveChat: props.onArchiveChat })}
            {...(props.onArchiveProjectChat === undefined
              ? {}
              : { onRequestArchiveProjectChat: props.onArchiveProjectChat })}
            {...(rootBaseBranch === undefined ? {} : { baseBranch: rootBaseBranch })}
            {...(isRootActive && activeChat !== undefined
              ? {
                  chatId: activeChat.chatId,
                  ...(activeChat.title !== undefined ? { chatTitle: activeChat.title } : {}),
                  ...(chatRemoteStatus !== undefined ? { remoteStatus: chatRemoteStatus } : {}),
                }
              : {})}
            {...(props.onOpenProjectSettings !== undefined
              ? { onOpenProjectSettings: props.onOpenProjectSettings }
              : {})}
            onOpenChildSession={(childRef, title) => {
              if (props.agentRuntime !== null && isRootActive) {
                props.editorRefs.current.get(root)?.openChildSession({
                  chatId: props.agentRuntime.chatId,
                  childRef,
                  title,
                  engine: props.agentRuntime.engine,
                })
                if (props.narrow) props.onSetMobile('files')
                return
              }
              props.chatRef.current?.openChildSession(childRef, title)
              if (props.narrow) props.onSetMobile('chat')
            }}
            onFocusTool={toolId => {
              props.chatRef.current?.focusTool(toolId)
              if (props.narrow) props.onSetMobile('chat')
            }}
            onStopTask={(toolId, childRef) => {
              props.chatRef.current?.stopTask(toolId, childRef)
            }}
            initialScene={scopeSceneToEditorScene(scopeScene)}
            onSceneChange={scene =>
              props.onPatch(
                buildWorkspaceScopePatch(
                  props.getLatestScene(),
                  root,
                  props.projectPath,
                  editorSceneToScopePartial(scene),
                ),
              )
            }
            onDirtyChange={(_key, dirty) => props.onScopeDirty(root, dirty)}
            registerGuard={(_key, guard) => props.onScopeGuard(root, guard)}
            onToast={props.onToast}
            onReferenceFile={(attachment: ChatAttachment | null) => {
              if (attachment === null) {
                props.onToast(APP_UI.referenceUnavailable)
                return
              }
              props.chatRef.current?.attach(attachment)
            }}
          />
        )
      })}
    </>
  )

  if (!hostMode.active) {
    return editorNodes
  }

  return (
    <HostWorkspaceRightPane
      projectName={props.projectName}
      deviceId={props.deviceId}
      scope={hostMode.scope}
      connection={props.connection}
      ready={hostMode.ready}
      session={hostMode.session}
      sideTab={hostMode.sideTab}
      canvasTab={hostMode.canvasTab}
      treeCollapsed={props.treeCollapsed}
      treeWidth={props.treeWidth}
      onSideTabChange={hostMode.setSideTab}
      onCanvasTabChange={hostMode.setCanvasTab}
      onTreeWidth={width => props.onSetLayout({ treeWidth: width })}
      onToggleTree={() => props.onSetLayout({ treeCollapsed: !props.treeCollapsed })}
      onShowTree={() => props.onSetLayout({ treeCollapsed: false })}
      onFocusDecision={key => {
        hostMode.focusDecision(key)
        if (props.narrow) props.onSetMobile('chat')
      }}
      onEnterTask={chatId => {
        hostMode.enterTask(chatId)
        if (props.narrow) props.onSetMobile('chat')
      }}
      onArchiveTask={hostMode.archiveTaskById}
      onOpenFile={path => hostMode.openFileInEditor(path)}
      onToast={props.onToast}
      editorSlot={editorNodes}
    />
  )
}

import type { ChatEngine, DeviceSummary } from '@starhive/protocol'

import { ConnectionError, type FsEntry, type GitChange } from '../../conn/types'
import type { UiConnection } from '../../conn/UiConnection'
import { APP_UI, DEVICE_NEEDS_UPDATE_TEXT, apiErrorText } from '../../copy'
import {
  remoteBasename,
  type ChildSessionDoc,
  type FileDoc,
  type OpenDoc,
  type SubtaskDoc,
} from './editorTypes'

/** 工作区指向：v1 用编辑器标签 key，v2 用 projectKey；只依赖设备与根目录。 */
export interface ProjectFilesTarget {
  key: string
  deviceId: string
  rootPath: string
}

export type LeftPaneView = 'files' | 'scm' | 'agent' | 'task'

/**
 * 工作区的可序列化现场：只存描述符，不存正文、冲突、channel 或临时响应式折叠。
 * 用于 v2 按项目分键持久化，以及卸载后恢复。
 */
export interface ProjectFilesScene {
  version: 1
  view: LeftPaneView
  /** 关闭时激活的文件路径（若无则为 null）。 */
  activePath: string | null
  /** 打开的文件路径，按标签顺序。 */
  openFiles: string[]
}

export interface SceneRestoreResult {
  /** 成功读入的文件数（含只读大文件）。 */
  opened: number
  /** 明确 NOT_FOUND（或已变成目录）而剔除的路径。 */
  pruned: string[]
  /** 超时/离线/权限等暂态失败、按现场保留的路径。 */
  retained: string[]
}

export interface UseProjectFilesOptions {
  project: ProjectFilesTarget
  connection: UiConnection | null
  connectionOpen: boolean
  device: DeviceSummary | undefined
  onToast: (message: string) => void
}

export interface OpenFileOptions {
  /** 指定跳转行号（例如从 `file://...#L10-L20` 打开）。 */
  line?: number
  /** 对 Markdown / HTML 文件优先以渲染预览方式打开（例如从对话链接点击）。 */
  preview?: boolean
}

export interface OpenChildSessionOptions {
  chatId: string
  childRef: string
  title: string
  engine: ChatEngine
}

export interface OpenSubtaskOptions {
  targetNodeId: string
  targetChatId: string
  targetProjectKey: string
  targetProjectName: string
  targetProjectPath: string
  title: string
  worktreePath?: string
  branch?: string
  baseBranch?: string
  engine: ChatEngine
  viewTab?: 'process' | 'diff'
}

export interface ProjectFilesApi {
  /** 设备是否声明 fs / git；缺能力时只封锁对应 RPC 与入口。 */
  hasFs: boolean
  hasGit: boolean

  view: LeftPaneView
  setView: (view: LeftPaneView) => void

  entries: Record<string, FsEntry[] | undefined>
  expanded: Record<string, boolean>
  /** 已加载目录里出现过的文件路径，供对话输入区 @ 提及补全。 */
  knownFilePaths: () => string[]
  loadDir: (path: string, reportError: boolean) => Promise<void>
  toggleDir: (path: string) => void
  gitKinds: Record<string, string>
  gitCount: number
  setGitCount: (count: number) => void
  gitToken: number
  onGitStatus: (changes: GitChange[]) => void

  docs: OpenDoc[]
  activeDocId: string | null
  effectiveActiveDocId: string | null
  activeDoc: OpenDoc | undefined
  dirty: boolean
  saving: boolean

  setActiveDocId: (id: string | null) => void
  openFile: (path: string, options?: OpenFileOptions) => Promise<void>
  openChildSession: (options: OpenChildSessionOptions) => void
  openSubtask: (options: OpenSubtaskOptions) => void
  setSubtaskDocTab: (id: string, tab: 'process' | 'diff') => void
  closeDoc: (id: string) => void
  updateDocContent: (id: string, content: string) => void
  revertDoc: (id: string) => void
  saveDoc: (id: string) => Promise<boolean>
  saveAll: () => Promise<boolean>
  hasDirty: () => boolean
  toggleDiffMode: (id: string) => void
  toggleFileViewMode: (id: string) => void
  externalViewDiff: (id: string) => void
  externalReload: (id: string) => void
  externalKeep: (id: string) => void
  resolveMine: (id: string) => Promise<boolean>
  resolveTheirs: (id: string) => void
  openDiff: (
    relativePath: string,
    ref: 'HEAD' | 'INDEX' | 'MERGE_BASE',
    baseRef?: string,
  ) => Promise<void>
  openNonGitDiff: (
    relativePath: string,
    opts?: { patch?: string; status?: string; baseRootPath?: string },
  ) => Promise<void>

  createFile: (path: string) => Promise<void>
  createDir: (path: string) => Promise<void>
  rename: (from: string, to: string) => Promise<void>
  remove: (path: string) => Promise<void>
  downloadFile: (path: string) => Promise<void>
  downloadingPaths: ReadonlySet<string>

  captureScene: () => ProjectFilesScene
  restoreScene: (scene: ProjectFilesScene | null | undefined) => Promise<SceneRestoreResult>
}

export function fileId(path: string): string {
  return `file:${path}`
}

export function childSessionDocId(chatId: string, childRef: string): string {
  return `child:${chatId}:${childRef}`
}

export function childSessionDoc(options: OpenChildSessionOptions): ChildSessionDoc {
  const id = childSessionDocId(options.chatId, options.childRef)
  return {
    kind: 'child-session',
    id,
    path: id,
    name: options.title,
    chatId: options.chatId,
    childRef: options.childRef,
    engine: options.engine,
  }
}

export function subtaskDocId(targetNodeId: string, targetChatId: string): string {
  return `subtask:${targetNodeId}:${targetChatId}`
}

export function subtaskDoc(options: OpenSubtaskOptions): SubtaskDoc {
  const id = subtaskDocId(options.targetNodeId, options.targetChatId)
  return {
    kind: 'subtask',
    id,
    path: id,
    name: options.title,
    targetNodeId: options.targetNodeId,
    targetChatId: options.targetChatId,
    targetProjectKey: options.targetProjectKey,
    targetProjectName: options.targetProjectName,
    targetProjectPath: options.targetProjectPath,
    ...(options.worktreePath === undefined ? {} : { worktreePath: options.worktreePath }),
    ...(options.branch === undefined ? {} : { branch: options.branch }),
    ...(options.baseBranch === undefined ? {} : { baseBranch: options.baseBranch }),
    engine: options.engine,
    viewTab: options.viewTab ?? 'process',
  }
}

export function operationError(error: unknown): string {
  if (error instanceof ConnectionError) {
    if (error.code === 'UNSUPPORTED_BY_DEVICE') return DEVICE_NEEDS_UPDATE_TEXT
    if (error.code === 'CONFLICT') return APP_UI.saveFailed
    return apiErrorText(0, error.code)
  }
  return APP_UI.operationFailed
}

export function isUnder(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith('/') ? root : `${root}/`)
}

/** 现场恢复时暂态失败的文件：保留标签，可再次打开重试。 */
export const SCENE_UNAVAILABLE_TEXT = '暂时无法读取，连接恢复后可重新打开'

export function readOnlyDoc(path: string, reason: string): FileDoc {
  return {
    kind: 'file',
    id: fileId(path),
    path,
    name: remoteBasename(path),
    content: '',
    savedContent: '',
    baseSha256: null,
    readOnly: true,
    readOnlyReason: reason,
    externalChanged: false,
  }
}

export function pendingDoc(path: string): FileDoc {
  return { ...readOnlyDoc(path, SCENE_UNAVAILABLE_TEXT), pendingRead: true }
}

export function imageDoc(path: string, imageUrl: string, imageSize: number): FileDoc {
  return {
    kind: 'file',
    id: fileId(path),
    path,
    name: remoteBasename(path),
    content: '',
    savedContent: '',
    baseSha256: null,
    readOnly: true,
    viewMode: 'preview',
    imageUrl,
    imageSize,
    externalChanged: false,
  }
}

export function editableDoc(
  path: string,
  content: string,
  sha256: string | null,
  extra?: Pick<FileDoc, 'viewMode' | 'revealLine'>,
): FileDoc {
  return {
    kind: 'file',
    id: fileId(path),
    path,
    name: remoteBasename(path),
    content,
    savedContent: content,
    baseSha256: sha256,
    readOnly: false,
    externalChanged: false,
    ...(extra?.viewMode === undefined ? {} : { viewMode: extra.viewMode }),
    ...(extra?.revealLine === undefined ? {} : { revealLine: extra.revealLine }),
  }
}

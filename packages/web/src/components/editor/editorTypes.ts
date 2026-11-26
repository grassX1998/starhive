import type { ChatEngine } from '@starhive/protocol'

export interface FileConflict {
  remoteContent: string
  remoteSha256: string | null
}

export interface FileDoc {
  kind: 'file'
  id: string
  path: string
  name: string
  content: string
  savedContent: string
  baseSha256: string | null
  readOnly: boolean
  /** 只读说明（大文件/二进制）。 */
  readOnlyReason?: string
  /** Markdown 等文档视图模式：预览或源码编辑。 */
  viewMode?: 'edit' | 'preview'
  /** 图片文件预览的 object URL。 */
  imageUrl?: string
  /** 图片文件字节大小（用于路径条展示）。 */
  imageSize?: number
  /** 从对话链接（如 `#L12`）跳转时的目标行号。 */
  revealLine?: { line: number; seq: number }
  /** 现场恢复时暂态失败：保留标签，再次打开会重试读取。 */
  pendingRead?: boolean
  externalChanged: boolean
  conflict?: FileConflict
}

export interface DiffDoc {
  kind: 'diff'
  id: string
  path: string
  name: string
  baseContent: string
  modifiedContent: string
  mode: 'inline' | 'side'
  /** 每次打开或再次点击该差异文件时递增，用于自动滚动到第一处改动。 */
  revealSeq?: number
  /** 冲突对比会额外给出解决按钮。 */
  conflict?: boolean
}

export interface ChildSessionDoc {
  kind: 'child-session'
  id: string
  /** 仅用于内部标识，不写入文件现场持久化。 */
  path: string
  name: string
  chatId: string
  childRef: string
  engine: ChatEngine
}

export interface SubtaskDoc {
  kind: 'subtask'
  id: string
  /** 仅用于内部标识，不写入文件现场持久化。 */
  path: string
  name: string
  targetNodeId: string
  targetChatId: string
  targetProjectKey: string
  targetProjectName: string
  targetProjectPath: string
  worktreePath?: string
  branch?: string
  baseBranch?: string
  engine: ChatEngine
  viewTab: 'process' | 'diff'
}

export type OpenDoc = FileDoc | DiffDoc | ChildSessionDoc | SubtaskDoc

export function isFileDirty(doc: OpenDoc): boolean {
  return doc.kind === 'file' && !doc.readOnly && doc.content !== doc.savedContent
}

export function joinRemotePath(base: string, name: string): string {
  if (name.startsWith('/')) return name
  if (base.endsWith('/')) return `${base}${name}`
  return `${base}/${name}`
}

export function remoteBasename(path: string): string {
  const trimmed = path.replace(/\/+$/, '')
  const name = trimmed.split('/').pop()
  return name === undefined || name === '' ? path : name
}

export function remoteDirname(path: string): string {
  const trimmed = path.replace(/\/+$/, '')
  const index = trimmed.lastIndexOf('/')
  if (index <= 0) return '/'
  return trimmed.slice(0, index)
}

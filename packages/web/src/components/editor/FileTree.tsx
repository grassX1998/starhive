import type { ReactNode } from 'react'
import { useRef, useState } from 'react'

import type { FsEntry } from '../../conn/UiConnection'
import { FILE_TREE_UI, gitChangeMark } from '../../copy'
import { Icon } from '../../icons'
import { joinRemotePath, remoteBasename, remoteDirname } from './editorTypes'

export { joinRemotePath, remoteBasename, remoteDirname }

/** 与 VS Code 默认 `files.exclude` 一致：版本库元数据与系统杂项不进文件树。 */
const HIDDEN_ENTRY_NAMES = new Set(['.git', '.svn', '.hg', 'CVS', '.DS_Store', 'Thumbs.db'])

export function visibleEntries(entries: FsEntry[]): FsEntry[] {
  return entries.filter(entry => !HIDDEN_ENTRY_NAMES.has(entry.name))
}

export interface FileTreeProps {
  rootPath: string
  entries: Record<string, FsEntry[] | undefined>
  expanded: Record<string, boolean>
  /** 绝对路径 → Git 变更类型。 */
  gitKinds: Record<string, string>
  onToggleDir: (path: string) => void
  onOpenFile: (path: string) => void
  onRefresh: (path: string) => void
  onCreateFile: (path: string) => Promise<void>
  onCreateDir: (path: string) => Promise<void>
  onRename: (from: string, to: string) => Promise<void>
  onDelete: (path: string) => Promise<void>
  onDownload?: (path: string) => Promise<void> | void
  downloadingPaths?: ReadonlySet<string>
  onError: (message: string) => void
}

interface CreateState {
  kind: 'file' | 'dir'
  value: string
}

interface RenameState {
  path: string
  value: string
}

function GitMark({ kind }: { kind: string | undefined }): ReactNode {
  const mark = gitChangeMark(kind)
  if (mark === undefined) return null
  return (
    <span className={`git-mark ${mark.tone}`} title={FILE_TREE_UI.changeMark(mark.letter)} aria-label={FILE_TREE_UI.changeMark(mark.letter)}>
      {mark.letter}
    </span>
  )
}

export function FileTree(props: FileTreeProps): ReactNode {
  const [creating, setCreating] = useState<CreateState | null>(null)
  const [renaming, setRenaming] = useState<RenameState | null>(null)
  const [deleting, setDeleting] = useState<string | null>(null)
  const submittingRef = useRef(false)

  const submitCreate = async (): Promise<void> => {
    if (submittingRef.current) return
    if (creating === null || creating.value.trim() === '') {
      setCreating(null)
      return
    }
    submittingRef.current = true
    const target = joinRemotePath(props.rootPath, creating.value.trim())
    const kind = creating.kind
    setCreating(null)
    try {
      if (kind === 'file') await props.onCreateFile(target)
      else await props.onCreateDir(target)
    } catch {
      props.onError(FILE_TREE_UI.createFailed)
    } finally {
      submittingRef.current = false
    }
  }

  const submitRename = async (): Promise<void> => {
    if (submittingRef.current) return
    if (renaming === null) return
    const from = renaming.path
    const value = renaming.value.trim()
    setRenaming(null)
    if (value === '' || value === remoteBasename(from)) return
    submittingRef.current = true
    try {
      await props.onRename(from, joinRemotePath(remoteDirname(from), value))
    } catch {
      props.onError(FILE_TREE_UI.renameFailed)
    } finally {
      submittingRef.current = false
    }
  }

  const submitDelete = async (path: string): Promise<void> => {
    setDeleting(null)
    try {
      await props.onDelete(path)
    } catch {
      props.onError(FILE_TREE_UI.deleteFailed)
    }
  }

  const hasGitUnder = (dirPath: string): boolean => {
    const prefix = dirPath.endsWith('/') ? dirPath : `${dirPath}/`
    return Object.keys(props.gitKinds).some(path => path.startsWith(prefix))
  }

  const renderEntries = (dir: string, depth: number): ReactNode => {
    const loaded = props.entries[dir]
    const entries = loaded === undefined ? undefined : visibleEntries(loaded)
    if (entries === undefined) {
      return (
        <div className="ft-status" style={{ paddingLeft: 22 + depth * 14 }} role="treeitem" aria-label={FILE_TREE_UI.loading}>
          {FILE_TREE_UI.loading}
        </div>
      )
    }
    if (entries.length === 0) {
      return (
        <div className="ft-status" style={{ paddingLeft: 22 + depth * 14 }} role="treeitem" aria-label={FILE_TREE_UI.empty}>
          {FILE_TREE_UI.empty}
        </div>
      )
    }
    return entries.map(entry => {
      const path = joinRemotePath(dir, entry.name)
      const isDir = entry.type === 'dir'
      const open = props.expanded[path] === true
      if (renaming !== null && renaming.path === path) {
        return (
          <div key={path} className="ft-row" style={{ paddingLeft: 10 + depth * 14 }}>
            <input
              className="ft-input"
              aria-label={FILE_TREE_UI.renameInput}
              autoFocus
              value={renaming.value}
              onChange={event => setRenaming({ path, value: event.target.value })}
              onKeyDown={event => {
                if (event.key === 'Enter') void submitRename()
                if (event.key === 'Escape') setRenaming(null)
              }}
              onBlur={() => void submitRename()}
            />
          </div>
        )
      }
      if (deleting === path) {
        return (
          <div key={path} className="ft-row ft-confirm" style={{ paddingLeft: 10 + depth * 14 }}>
            <span className="ft-confirm-text">{FILE_TREE_UI.removeConfirm(entry.name)}</span>
            <button type="button" className="btn sm danger" onClick={() => void submitDelete(path)}>
              {FILE_TREE_UI.remove}
            </button>
            <button type="button" className="btn sm" onClick={() => setDeleting(null)}>
              {FILE_TREE_UI.cancel}
            </button>
          </div>
        )
      }
      const gitMark = !isDir ? gitChangeMark(props.gitKinds[path]) : undefined
      const isDownloading = props.downloadingPaths?.has(path) === true
      return (
        <div key={path} className="ft-item">
          <div
            className={`ft-row${isDir ? ' dir' : ''}${isDownloading ? ' downloading' : ''}${gitMark === undefined ? '' : ` git-${gitMark.tone}`}`}
            style={{ paddingLeft: 10 + depth * 14 }}
            role="treeitem"
            aria-expanded={isDir ? open : undefined}
            aria-selected={false}
            tabIndex={0}
            title={path}
            onClick={() => {
              if (isDir) props.onToggleDir(path)
              else props.onOpenFile(path)
            }}
            onKeyDown={event => {
              if (event.key === 'Enter') {
                if (isDir) props.onToggleDir(path)
                else props.onOpenFile(path)
              }
            }}
          >
            {isDir ? (
              <Icon name="chev" className={`chev${open ? ' open' : ''}`} />
            ) : (
              <span className="chev-space" />
            )}
            <Icon name={isDir ? 'folder' : 'file'} className="ft-icon" />
            <span className="ft-name">{entry.name}</span>
            <span className="ft-acts">
              {!isDir && props.onDownload !== undefined ? (
                <button
                  type="button"
                  className="ib"
                  disabled={isDownloading}
                  title={isDownloading ? FILE_TREE_UI.downloading : FILE_TREE_UI.download}
                  aria-label={`${isDownloading ? FILE_TREE_UI.downloading : FILE_TREE_UI.download} ${entry.name}`}
                  onClick={event => {
                    event.stopPropagation()
                    void props.onDownload?.(path)
                  }}
                >
                  <Icon
                    name={isDownloading ? 'refresh' : 'download'}
                    {...(isDownloading ? { className: 'spin' } : {})}
                  />
                </button>
              ) : null}
              <button
                type="button"
                className="ib"
                title={FILE_TREE_UI.rename}
                aria-label={`${FILE_TREE_UI.rename} ${entry.name}`}
                onClick={event => {
                  event.stopPropagation()
                  setRenaming({ path, value: entry.name })
                }}
              >
                <Icon name="kbd" />
              </button>
              <button
                type="button"
                className="ib"
                title={FILE_TREE_UI.remove}
                aria-label={`${FILE_TREE_UI.remove} ${entry.name}`}
                onClick={event => {
                  event.stopPropagation()
                  setDeleting(path)
                }}
              >
                <Icon name="trash" />
              </button>
            </span>
            {isDir && hasGitUnder(path) ? <span className="git-dot" title={FILE_TREE_UI.containsChanges} /> : null}
            {!isDir ? <GitMark kind={props.gitKinds[path]} /> : null}
          </div>
          {isDir && open ? renderEntries(path, depth + 1) : null}
        </div>
      )
    })
  }

  return (
    <div className="file-tree" aria-label={FILE_TREE_UI.label}>
      <div className="ft-head">
        <Icon name="folder" />
        <span className="ft-root" title={props.rootPath}>
          {remoteBasename(props.rootPath)}
        </span>
        <span className="grow" />
        <button
          type="button"
          className="ib"
          title={FILE_TREE_UI.newFile}
          aria-label={FILE_TREE_UI.newFile}
          onClick={() => setCreating({ kind: 'file', value: '' })}
        >
          <Icon name="plus" />
        </button>
        <button
          type="button"
          className="ib"
          title={FILE_TREE_UI.newDir}
          aria-label={FILE_TREE_UI.newDir}
          onClick={() => setCreating({ kind: 'dir', value: '' })}
        >
          <Icon name="folder" />
        </button>
        <button
          type="button"
          className="ib"
          title={FILE_TREE_UI.refresh}
          aria-label={FILE_TREE_UI.refresh}
          onClick={() => props.onRefresh(props.rootPath)}
        >
          <Icon name="refresh" />
        </button>
      </div>
      {creating === null ? null : (
        <div className="ft-create">
          <input
            className="ft-input"
            aria-label={creating.kind === 'file' ? FILE_TREE_UI.newFilePath : FILE_TREE_UI.newDirPath}
            autoFocus
            placeholder={creating.kind === 'file' ? FILE_TREE_UI.newFilePlaceholder : FILE_TREE_UI.newDirPlaceholder}
            value={creating.value}
            onChange={event => setCreating({ kind: creating.kind, value: event.target.value })}
            onKeyDown={event => {
              if (event.key === 'Enter') void submitCreate()
              if (event.key === 'Escape') setCreating(null)
            }}
            onBlur={() => void submitCreate()}
          />
        </div>
      )}
      <div className="ft-body" role="tree" aria-label={FILE_TREE_UI.treeLabel(remoteBasename(props.rootPath))}>
        {renderEntries(props.rootPath, 0)}
      </div>
    </div>
  )
}

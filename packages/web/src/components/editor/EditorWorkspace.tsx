import { deviceHasCap, MAX_EDITABLE_FILE_BYTES } from '@starhive/protocol'
import type { DeviceSummary } from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import { ConnectionError, type FsEntry, type GitChange, type UiConnection } from '../../conn/UiConnection'
import {
  APP_UI,
  CHAT_PLACEHOLDER_TEXT,
  DEVICE_NEEDS_UPDATE_TEXT,
  EDITOR_PANE_UI,
  EDITOR_FILE_TOO_LARGE_TEXT,
  EDITOR_OFFLINE_SAVE_TEXT,
  SCM_UI,
  apiErrorText,
  formatMegabytes,
} from '../../copy'
import { isMac } from '../../hooks/useHotkeys'
import type { EditorTab } from '../../state/appState'
import {
  readDockPrefs,
  writeDockPrefs,
  type DockPrefs,
} from '../../state/persistence'
import { DockChatPane } from './DockChatPane'
import {
  EditorArea,
  isFileDirty,
  type DiffDoc,
  type FileConflict,
  type FileDoc,
  type OpenDoc,
} from './EditorArea'
import { FileTree, joinRemotePath, remoteBasename, remoteDirname } from './FileTree'
import { ScmView } from './ScmView'

export interface EditorGuard {
  hasDirty: () => boolean
  saveAll: () => Promise<boolean>
  discardAll: () => void
  toggleDock: () => void
}

export interface EditorWorkspaceProps {
  tab: EditorTab
  active: boolean
  connection: UiConnection | null
  connectionOpen: boolean
  device: DeviceSummary | undefined
  canWrite: boolean
  onDirtyChange: (key: string, dirty: boolean) => void
  registerGuard: (key: string, guard: EditorGuard | null) => void
  onToast: (message: string) => void
}

function fileId(path: string): string {
  return `file:${path}`
}

function operationError(error: unknown): string {
  if (error instanceof ConnectionError) {
    if (error.code === 'UNSUPPORTED_BY_DEVICE') return DEVICE_NEEDS_UPDATE_TEXT
    if (error.code === 'CONFLICT') return APP_UI.saveFailed
    return apiErrorText(0, error.code)
  }
  return APP_UI.operationFailed
}

function isUnder(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith('/') ? root : `${root}/`)
}

export function EditorWorkspace(props: EditorWorkspaceProps): ReactNode {
  const { tab, connection, connectionOpen, device, canWrite, onToast, onDirtyChange, registerGuard } =
    props
  const [view, setView] = useState<'files' | 'scm'>('files')
  const [entries, setEntries] = useState<Record<string, FsEntry[] | undefined>>({})
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [gitKinds, setGitKinds] = useState<Record<string, string>>({})
  const [gitCount, setGitCount] = useState(0)
  const [gitToken, setGitToken] = useState(0)
  const [docs, setDocs] = useState<OpenDoc[]>([])
  const [activeDocId, setActiveDocId] = useState<string | null>(null)
  const [dock, setDock] = useState<DockPrefs>(() => readDockPrefs(tab.key))

  const docsRef = useRef(docs)
  docsRef.current = docs
  const watchedRef = useRef(new Set<string>())
  const saveRef = useRef<(id: string) => Promise<boolean>>(async () => false)
  const dockRef = useRef(dock)
  dockRef.current = dock

  const rootPath = tab.rootPath
  const deviceId = tab.deviceId
  const chatAvailable = deviceHasCap(device?.caps, 'chat')

  const updateDoc = useCallback((id: string, patch: Partial<FileDoc>): void => {
    setDocs(current => current.map(doc => (doc.id === id && doc.kind === 'file' ? { ...doc, ...patch } : doc)))
  }, [])

  const loadDir = useCallback(
    async (path: string, reportError: boolean): Promise<void> => {
      if (connection === null || !connectionOpen) return
      setEntries(current => ({ ...current, [path]: current[path] }))
      try {
        const list = await connection.listDirectory(deviceId, path)
        setEntries(current => ({ ...current, [path]: list }))
      } catch (error) {
        if (reportError) onToast(operationError(error))
      }
    },
    [connection, connectionOpen, deviceId, onToast],
  )

  useEffect(() => {
    if (!connectionOpen) return
    if (entries[rootPath] !== undefined) return
    void loadDir(rootPath, false)
    // 只按连接与根目录触发；目录内容由文件操作后主动刷新。
  }, [connectionOpen, loadDir, rootPath])

  const readRemote = useCallback(
    async (path: string): Promise<{ content: string; sha256: string | null }> => {
      if (connection === null) throw new ConnectionError('INTERNAL', 'connection is not open')
      const stat = await connection.statFile(deviceId, path)
      if (stat.isBinary || stat.size > MAX_EDITABLE_FILE_BYTES) {
        return { content: '', sha256: stat.sha256 ?? null }
      }
      const result = await connection.readFile(deviceId, path)
      return { content: result.content, sha256: stat.sha256 ?? null }
    },
    [connection, deviceId],
  )

  const addWatch = useCallback(
    async (path: string): Promise<void> => {
      if (connection === null) return
      try {
        await connection.watchFile(deviceId, path)
        watchedRef.current.add(path)
      } catch {
        // 监听失败不影响编辑；保存时仍以 sha256 冲突检测兜底。
      }
    },
    [connection, deviceId],
  )

  const openFile = useCallback(
    async (path: string): Promise<void> => {
      const existing = docsRef.current.find(doc => doc.kind === 'file' && doc.path === path)
      if (existing !== undefined) {
        setActiveDocId(existing.id)
        return
      }
      if (connection === null || !connectionOpen) {
        onToast(EDITOR_OFFLINE_SAVE_TEXT)
        return
      }
      try {
        const stat = await connection.statFile(deviceId, path)
        if (stat.type === 'dir') {
          setExpanded(current => ({ ...current, [path]: !(current[path] ?? false) }))
          return
        }
        const id = fileId(path)
        if (stat.isBinary || stat.size > MAX_EDITABLE_FILE_BYTES || stat.sha256 === undefined) {
          const doc: FileDoc = {
            kind: 'file',
            id,
            path,
            name: remoteBasename(path),
            content: '',
            savedContent: '',
            baseSha256: stat.sha256 ?? null,
            readOnly: true,
            readOnlyReason: `${EDITOR_FILE_TOO_LARGE_TEXT}（${formatMegabytes(stat.size)}）`,
            externalChanged: false,
          }
          setDocs(current => [...current, doc])
          setActiveDocId(id)
          return
        }
        const result = await connection.readFile(deviceId, path)
        const doc: FileDoc = {
          kind: 'file',
          id,
          path,
          name: remoteBasename(path),
          content: result.content,
          savedContent: result.content,
          baseSha256: stat.sha256,
          readOnly: false,
          externalChanged: false,
        }
        setDocs(current => [...current, doc])
        setActiveDocId(id)
        void addWatch(path)
      } catch (error) {
        onToast(operationError(error))
      }
    },
    [addWatch, connection, connectionOpen, deviceId, onToast],
  )

  useEffect(() => {
    if (connection === null) return
    return connection.subscribe(event => {
      if (event.type === 'fs-changed' && event.deviceId === deviceId) {
        const tracked = docsRef.current.some(
          doc => doc.kind === 'file' && doc.path === event.path && !doc.readOnly,
        )
        if (tracked && event.kind !== 'deleted') {
          // 以设备上的实际内容为准：sha256 与基线一致即自身保存的回声（或无实质变化），
          // 不依赖时间窗口，一次保存产生多个事件也不会误报。
          void connection
            .statFile(deviceId, event.path)
            .then(stat => stat.sha256 ?? null, () => undefined)
            .then(remoteSha => {
              setDocs(current =>
                current.map(doc =>
                  doc.kind === 'file' &&
                  doc.path === event.path &&
                  !doc.readOnly &&
                  (remoteSha === undefined || remoteSha === null || remoteSha !== doc.baseSha256)
                    ? { ...doc, externalChanged: true }
                    : doc,
                ),
              )
            })
        }
        setGitToken(token => token + 1)
      }
      if (event.type === 'fs-watch-failed' && event.deviceId === deviceId) {
        onToast(APP_UI.watchUnavailable)
      }
    })
  }, [connection, deviceId, onToast])

  const saveDoc = useCallback(
    async (id: string): Promise<boolean> => {
      const doc = docsRef.current.find(item => item.id === id)
      if (doc === undefined || doc.kind !== 'file') return true
      if (doc.readOnly) return false
      if (connection === null || !connectionOpen) {
        onToast(EDITOR_OFFLINE_SAVE_TEXT)
        return false
      }
      try {
        const result = await connection.writeFile(deviceId, doc.path, doc.content, doc.baseSha256)
        updateDoc(id, {
          savedContent: doc.content,
          baseSha256: result.sha256,
          externalChanged: false,
          conflict: undefined,
        })
        setGitToken(token => token + 1)
        onToast(APP_UI.saved)
        return true
      } catch (error) {
        if (error instanceof ConnectionError && error.code === 'CONFLICT') {
          try {
            const remote = await readRemote(doc.path)
            const conflict: FileConflict = {
              remoteContent: remote.content,
              remoteSha256: remote.sha256,
            }
            updateDoc(id, { conflict })
            onToast(APP_UI.saveFailed)
          } catch {
            onToast(APP_UI.saveFailed)
          }
          return false
        }
        onToast(operationError(error))
        return false
      }
    },
    [connection, connectionOpen, deviceId, onToast, readRemote, updateDoc],
  )
  saveRef.current = saveDoc

  const resolveMine = useCallback(
    async (id: string): Promise<boolean> => {
      const doc = docsRef.current.find(item => item.id === id)
      if (doc === undefined || doc.kind !== 'file' || doc.conflict === undefined) return false
      if (connection === null || !connectionOpen) {
        onToast(EDITOR_OFFLINE_SAVE_TEXT)
        return false
      }
      if (doc.conflict.remoteSha256 === null) {
        onToast(APP_UI.remoteShaUnknown)
        return false
      }
      try {
        const result = await connection.writeFile(
          deviceId,
          doc.path,
          doc.content,
          doc.conflict.remoteSha256,
        )
        updateDoc(id, {
          savedContent: doc.content,
          baseSha256: result.sha256,
          externalChanged: false,
          conflict: undefined,
        })
        setGitToken(token => token + 1)
        onToast(APP_UI.saved)
        return true
      } catch (error) {
        onToast(operationError(error))
        return false
      }
    },
    [connection, connectionOpen, deviceId, onToast, updateDoc],
  )

  const resolveTheirs = useCallback(
    (id: string): void => {
      const doc = docsRef.current.find(item => item.id === id)
      if (doc === undefined || doc.kind !== 'file' || doc.conflict === undefined) return
      updateDoc(id, {
        content: doc.conflict.remoteContent,
        savedContent: doc.conflict.remoteContent,
        baseSha256: doc.conflict.remoteSha256,
        externalChanged: false,
        conflict: undefined,
      })
      onToast(APP_UI.adoptedRemote)
    },
    [onToast, updateDoc],
  )

  const externalReload = useCallback(
    (id: string): void => {
      const doc = docsRef.current.find(item => item.id === id)
      if (doc === undefined || doc.kind !== 'file') return
      void readRemote(doc.path)
        .then(remote => {
          updateDoc(id, {
            content: remote.content,
            savedContent: remote.content,
            baseSha256: remote.sha256,
            externalChanged: false,
            conflict: undefined,
          })
          onToast(APP_UI.reloadedRemote)
        })
        .catch(error => onToast(operationError(error)))
    },
    [onToast, readRemote, updateDoc],
  )

  const externalViewDiff = useCallback(
    (id: string): void => {
      const doc = docsRef.current.find(item => item.id === id)
      if (doc === undefined || doc.kind !== 'file') return
      void readRemote(doc.path)
        .then(remote => {
          const diff: DiffDoc = {
            kind: 'diff',
            id: `diff:DEVICE:${doc.path}`,
            path: doc.path,
            name: EDITOR_PANE_UI.deviceCompare(doc.name),
            baseContent: remote.content,
            modifiedContent: doc.content,
            mode: 'side',
          }
          setDocs(current => {
            const others = current.filter(item => item.id !== diff.id)
            return [...others, diff]
          })
          setActiveDocId(diff.id)
        })
        .catch(error => onToast(operationError(error)))
    },
    [onToast, readRemote],
  )

  const openDiff = useCallback(
    async (relativePath: string, ref: 'HEAD' | 'INDEX'): Promise<void> => {
      if (connection === null || !connectionOpen) return
      const path = joinRemotePath(rootPath, relativePath)
      const id = `diff:${ref}:${path}`
      try {
        const base = await connection.gitDiffBase(deviceId, rootPath, relativePath, ref)
        const open = docsRef.current.find(item => item.kind === 'file' && item.path === path)
        let modified = open?.kind === 'file' ? open.content : ''
        if (open === undefined) {
          try {
            modified = (await connection.readFile(deviceId, path)).content
          } catch {
            modified = ''
          }
        }
        const diff: DiffDoc = {
          kind: 'diff',
          id,
          path,
          name: remoteBasename(path),
          baseContent: base,
          modifiedContent: modified,
          mode: 'inline',
        }
        setDocs(current => [...current.filter(item => item.id !== id), diff])
        setActiveDocId(id)
      } catch (error) {
        onToast(operationError(error))
      }
    },
    [connection, connectionOpen, deviceId, onToast, rootPath],
  )

  const refreshParents = useCallback(
    (path: string): void => {
      const parent = remoteDirname(path)
      void loadDir(parent, true)
      if (parent !== rootPath) void loadDir(rootPath, false)
    },
    [loadDir, rootPath],
  )

  const createFile = useCallback(
    async (path: string): Promise<void> => {
      if (connection === null || !connectionOpen) {
        onToast(EDITOR_OFFLINE_SAVE_TEXT)
        return
      }
      await connection.writeFile(deviceId, path, '', null)
      refreshParents(path)
      await openFile(path)
      setGitToken(token => token + 1)
    },
    [connection, connectionOpen, deviceId, onToast, openFile, refreshParents],
  )

  const createDir = useCallback(
    async (path: string): Promise<void> => {
      if (connection === null || !connectionOpen) {
        onToast(EDITOR_OFFLINE_SAVE_TEXT)
        return
      }
      await connection.makeDirectory(deviceId, path)
      refreshParents(path)
      setGitToken(token => token + 1)
    },
    [connection, connectionOpen, deviceId, onToast, refreshParents],
  )

  const rename = useCallback(
    async (from: string, to: string): Promise<void> => {
      if (connection === null || !connectionOpen) {
        onToast(EDITOR_OFFLINE_SAVE_TEXT)
        return
      }
      await connection.renamePath(deviceId, from, to)
      const wasWatched = watchedRef.current.has(from)
      if (wasWatched) {
        await connection.unwatchFile(deviceId, from)
        watchedRef.current.delete(from)
      }
      const activeBefore = docsRef.current.find(item => item.id === activeDocId)
      setDocs(current =>
        current.map(doc => {
          if (!isUnder(doc.path, from)) return doc
          const nextPath = `${to}${doc.path.slice(from.length)}`
          const nextId =
            doc.kind === 'file' ? fileId(nextPath) : doc.id.replace(doc.path, nextPath)
          return { ...doc, path: nextPath, id: nextId, name: remoteBasename(nextPath) }
        }),
      )
      if (activeBefore !== undefined && isUnder(activeBefore.path, from)) {
        const nextPath = `${to}${activeBefore.path.slice(from.length)}`
        setActiveDocId(
          activeBefore.kind === 'file'
            ? fileId(nextPath)
            : activeBefore.id.replace(activeBefore.path, nextPath),
        )
      }
      if (wasWatched) void addWatch(to)
      refreshParents(from)
      refreshParents(to)
      setGitToken(token => token + 1)
    },
    [activeDocId, addWatch, connection, connectionOpen, deviceId, onToast, refreshParents],
  )

  const remove = useCallback(
    async (path: string): Promise<void> => {
      if (connection === null || !connectionOpen) {
        onToast(EDITOR_OFFLINE_SAVE_TEXT)
        return
      }
      const dirty = docsRef.current.some(doc => isFileDirty(doc) && isUnder(doc.path, path))
      if (dirty) {
        onToast(APP_UI.deleteDirty)
        return
      }
      await connection.deletePath(deviceId, path, true)
      for (const watched of [...watchedRef.current]) {
        if (isUnder(watched, path)) {
          void connection.unwatchFile(deviceId, watched).catch(() => undefined)
          watchedRef.current.delete(watched)
        }
      }
      const next = docsRef.current.filter(doc => !isUnder(doc.path, path))
      setDocs(next)
      if (!next.some(item => item.id === activeDocId)) {
        setActiveDocId(next.at(-1)?.id ?? null)
      }
      refreshParents(path)
      setGitToken(token => token + 1)
    },
    [activeDocId, connection, connectionOpen, deviceId, onToast, refreshParents],
  )

  const closeDoc = useCallback(
    (id: string): void => {
      const doc = docsRef.current.find(item => item.id === id)
      if (doc !== undefined && doc.kind === 'file' && watchedRef.current.has(doc.path) && connection !== null) {
        void connection.unwatchFile(deviceId, doc.path).catch(() => undefined)
        watchedRef.current.delete(doc.path)
      }
      setDocs(current => {
        const next = current.filter(item => item.id !== id)
        setActiveDocId(active => (next.some(item => item.id === active) ? active : (next.at(-1)?.id ?? null)))
        return next
      })
    },
    [connection, deviceId],
  )

  const dirty = docs.some(isFileDirty)

  useEffect(() => {
    onDirtyChange(tab.key, dirty)
  }, [dirty, onDirtyChange, tab.key])

  const guard = useMemo<EditorGuard>(
    () => ({
      hasDirty: () => docsRef.current.some(isFileDirty),
      saveAll: async () => {
        for (const doc of docsRef.current) {
          if (!isFileDirty(doc)) continue
          const ok = await saveRef.current(doc.id)
          if (!ok) return false
        }
        return true
      },
      discardAll: () => undefined,
      toggleDock: () => {
        const open = !dockRef.current.open
        const next = { ...dockRef.current, open }
        dockRef.current = next
        setDock(next)
        writeDockPrefs(tab.key, next)
      },
    }),
    [tab.key],
  )

  useEffect(() => {
    registerGuard(tab.key, guard)
    return () => {
      registerGuard(tab.key, null)
      if (connection !== null) {
        for (const path of watchedRef.current) {
          void connection.unwatchFile(deviceId, path).catch(() => undefined)
        }
        watchedRef.current.clear()
      }
    }
    // 只在标签生命周期内注册一次；guard 内部读 ref，不会拿到过期状态。
  }, [guard, registerGuard, tab.key, connection, deviceId])

  const toggleDock = useCallback((): void => {
    const next = { ...dockRef.current, open: !dockRef.current.open }
    dockRef.current = next
    setDock(next)
    writeDockPrefs(tab.key, next)
  }, [tab.key])

  const setDockWidth = useCallback(
    (width: number): void => {
      const next = { ...dockRef.current, width }
      dockRef.current = next
      setDock(next)
      writeDockPrefs(tab.key, next)
    },
    [tab.key],
  )

  useEffect(() => {
    if (!props.active) return
    const handler = (event: KeyboardEvent): void => {
      const mac = isMac()
      const mod = mac ? event.metaKey : event.ctrlKey
      if (mod && event.code === 'KeyS') {
        const doc = docsRef.current.find(item => item.id === activeDocId)
        if (doc === undefined || doc.kind !== 'file' || !isFileDirty(doc)) return
        event.preventDefault()
        void saveRef.current(doc.id)
        return
      }
      if (event.altKey && !event.metaKey && !event.ctrlKey && event.code === 'KeyL') {
        event.preventDefault()
        toggleDock()
      }
    }
    document.addEventListener('keydown', handler, true)
    return () => document.removeEventListener('keydown', handler, true)
  }, [activeDocId, props.active, toggleDock])

  const effectiveActiveId =
    activeDocId !== null && docs.some(doc => doc.id === activeDocId)
      ? activeDocId
      : (docs.at(-1)?.id ?? null)
  const activeDoc = docs.find(doc => doc.id === effectiveActiveId)

  const onGitStatus = useCallback((changes: GitChange[]): void => {
    const map: Record<string, string> = {}
    for (const change of changes) {
      map[joinRemotePath(rootPath, change.path)] = change.kind
      if (change.origPath !== undefined) map[joinRemotePath(rootPath, change.origPath)] = change.kind
    }
    setGitKinds(map)
  }, [rootPath])

  return (
    <div className={`editor-pane${props.active ? '' : ' hidden'}`} aria-label={EDITOR_PANE_UI.paneLabel(tab.label)}>
      <div className="editor-body">
        <aside className="ed-side" aria-label={EDITOR_PANE_UI.sideLabel}>
          <div className="ed-switch" role="tablist" aria-label={EDITOR_PANE_UI.viewLabel}>
            <button
              type="button"
              role="tab"
              aria-selected={view === 'files'}
              className={`ed-switch-btn${view === 'files' ? ' on' : ''}`}
              onClick={() => setView('files')}
            >
              {EDITOR_PANE_UI.files}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={view === 'scm'}
              className={`ed-switch-btn${view === 'scm' ? ' on' : ''}`}
              onClick={() => setView('scm')}
            >
              {EDITOR_PANE_UI.changes(gitCount)}
            </button>
          </div>
          <div className={`ed-side-pane${view === 'files' ? '' : ' hidden'}`}>
            <FileTree
              rootPath={rootPath}
              entries={entries}
              expanded={expanded}
              gitKinds={gitKinds}
              onToggleDir={path => {
                const open = expanded[path] !== true
                setExpanded(current => ({ ...current, [path]: open }))
                if (open && entries[path] === undefined) void loadDir(path, true)
              }}
              onOpenFile={path => void openFile(path)}
              onRefresh={path => void loadDir(path, true)}
              onCreateFile={createFile}
              onCreateDir={createDir}
              onRename={rename}
              onDelete={remove}
              onError={onToast}
            />
          </div>
          <div className={`ed-side-pane${view === 'scm' ? '' : ' hidden'}`}>
            <ScmView
              connection={connection}
              connectionOpen={connectionOpen}
              deviceId={deviceId}
              rootPath={rootPath}
              canWrite={canWrite}
              refreshToken={gitToken}
              onOpenDiff={(path, ref) => void openDiff(path, ref)}
              onChangeCount={setGitCount}
              onStatus={onGitStatus}
            />
          </div>
        </aside>

        <EditorArea
          rootPath={rootPath}
          docs={docs}
          activeDocId={effectiveActiveId}
          connectionOpen={connectionOpen}
          canWrite={canWrite}
          dockOpen={dock.open}
          onActivateDoc={setActiveDocId}
          onCloseDoc={closeDoc}
          onChangeDoc={(id, content) => updateDoc(id, { content })}
          onSaveDoc={saveDoc}
          onRevertDoc={id => {
            const doc = docsRef.current.find(item => item.id === id)
            if (doc !== undefined && doc.kind === 'file') updateDoc(id, { content: doc.savedContent })
          }}
          onToggleDiffMode={id =>
            setDocs(current =>
              current.map(doc =>
                doc.id === id && doc.kind === 'diff'
                  ? { ...doc, mode: doc.mode === 'inline' ? 'side' : 'inline' }
                  : doc,
              ),
            )
          }
          onExternalViewDiff={externalViewDiff}
          onExternalReload={externalReload}
          onExternalKeep={id => updateDoc(id, { externalChanged: false })}
          onResolveConflictMine={resolveMine}
          onResolveConflictTheirs={resolveTheirs}
          onToggleDock={toggleDock}
          onReferenceFile={() => {
            if (!dockRef.current.open) toggleDock()
            onToast(APP_UI.referenceHint)
          }}
        />

        {dock.open ? (
          <DockChatPane
            width={dock.width}
            deviceChatAvailable={chatAvailable}
            onWidth={setDockWidth}
            onClose={toggleDock}
          />
        ) : null}
      </div>
    </div>
  )
}

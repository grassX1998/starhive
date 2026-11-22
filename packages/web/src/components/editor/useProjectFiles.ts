import { deviceHasCap, MAX_EDITABLE_FILE_BYTES } from '@starhive/protocol'
import type { DeviceSummary } from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { ConnectionError, type FsEntry, type GitChange, type UiConnection } from '../../conn/UiConnection'
import {
  APP_UI,
  DEVICE_NEEDS_UPDATE_TEXT,
  EDITOR_FILE_TOO_LARGE_TEXT,
  EDITOR_OFFLINE_SAVE_TEXT,
  EDITOR_PANE_UI,
  apiErrorText,
  formatMegabytes,
} from '../../copy'
import {
  isFileDirty,
  type DiffDoc,
  type FileConflict,
  type FileDoc,
  type OpenDoc,
} from './EditorArea'
import { joinRemotePath, remoteBasename, remoteDirname } from './FileTree'

/** 工作区指向：v1 用编辑器标签 key，v2 用 projectKey；只依赖设备与根目录。 */
export interface ProjectFilesTarget {
  key: string
  deviceId: string
  rootPath: string
}

export type LeftPaneView = 'files' | 'scm'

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

/** 现场恢复时暂态失败的文件：保留标签，可再次打开重试。 */
const SCENE_UNAVAILABLE_TEXT = '暂时无法读取，连接恢复后可重新打开'

function readOnlyDoc(path: string, reason: string): FileDoc {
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

function pendingDoc(path: string): FileDoc {
  return { ...readOnlyDoc(path, SCENE_UNAVAILABLE_TEXT), pendingRead: true }
}

function editableDoc(path: string, content: string, sha256: string | null): FileDoc {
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
  }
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
  openFile: (path: string) => Promise<void>
  closeDoc: (id: string) => void
  updateDocContent: (id: string, content: string) => void
  revertDoc: (id: string) => void
  saveDoc: (id: string) => Promise<boolean>
  saveAll: () => Promise<boolean>
  hasDirty: () => boolean
  toggleDiffMode: (id: string) => void
  externalViewDiff: (id: string) => void
  externalReload: (id: string) => void
  externalKeep: (id: string) => void
  resolveMine: (id: string) => Promise<boolean>
  resolveTheirs: (id: string) => void
  openDiff: (relativePath: string, ref: 'HEAD' | 'INDEX') => Promise<void>

  createFile: (path: string) => Promise<void>
  createDir: (path: string) => Promise<void>
  rename: (from: string, to: string) => Promise<void>
  remove: (path: string) => Promise<void>

  captureScene: () => ProjectFilesScene
  restoreScene: (scene: ProjectFilesScene | null | undefined) => Promise<SceneRestoreResult>
}

/**
 * 文件夹工作区的文件 / 编辑 / Git 状态容器。
 *
 * 组件只负责渲染；打开文件、正文、保存基线、外部修改、冲突与 Git 刷新都在这里。
 * 不在本 hook 里的：对话停靠偏好（v2 会换成项目布局）、shell channel（属连接层）。
 */
export function useProjectFiles(options: UseProjectFilesOptions): ProjectFilesApi {
  const { project, connection, connectionOpen, device, onToast } = options
  const rootPath = project.rootPath
  const deviceId = project.deviceId
  const hasFs = deviceHasCap(device?.caps, 'fs')
  const hasGit = deviceHasCap(device?.caps, 'git')

  const [view, setView] = useState<LeftPaneView>('files')
  const [entries, setEntries] = useState<Record<string, FsEntry[] | undefined>>({})
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [gitKinds, setGitKinds] = useState<Record<string, string>>({})
  const [gitCount, setGitCount] = useState(0)
  const [gitToken, setGitToken] = useState(0)
  const [docs, setDocs] = useState<OpenDoc[]>([])
  const [activeDocId, setActiveDocId] = useState<string | null>(null)
  const [savingCount, setSavingCount] = useState(0)

  const docsRef = useRef(docs)
  docsRef.current = docs
  const entriesRef = useRef(entries)
  entriesRef.current = entries
  const expandedRef = useRef(expanded)
  expandedRef.current = expanded
  const watchedRef = useRef(new Set<string>())

  const effectiveActiveDocId =
    activeDocId !== null && docs.some(doc => doc.id === activeDocId)
      ? activeDocId
      : (docs.at(-1)?.id ?? null)
  const activeDoc = docs.find(doc => doc.id === effectiveActiveDocId)
  const dirty = docs.some(isFileDirty)

  const updateDoc = useCallback((id: string, patch: Partial<FileDoc>): void => {
    setDocs(current =>
      current.map(doc => (doc.id === id && doc.kind === 'file' ? { ...doc, ...patch } : doc)),
    )
  }, [])

  const loadDir = useCallback(
    async (path: string, reportError: boolean): Promise<void> => {
      if (connection === null || !connectionOpen || !hasFs) return
      setEntries(current => ({ ...current, [path]: current[path] }))
      try {
        const list = await connection.listDirectory(deviceId, path)
        setEntries(current => ({ ...current, [path]: list }))
      } catch (error) {
        if (reportError) onToast(operationError(error))
      }
    },
    [connection, connectionOpen, deviceId, hasFs, onToast],
  )

  useEffect(() => {
    if (!connectionOpen || !hasFs) return
    if (entries[rootPath] !== undefined) return
    void loadDir(rootPath, false)
    // 只按连接与根目录触发；目录内容由文件操作后主动刷新。
  }, [connectionOpen, hasFs, loadDir, rootPath])

  const toggleDir = useCallback(
    (path: string): void => {
      const open = expandedRef.current[path] !== true
      setExpanded(current => ({ ...current, [path]: open }))
      if (open && entriesRef.current[path] === undefined) void loadDir(path, true)
    },
    [loadDir],
  )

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
      if (connection === null || !hasFs) return
      try {
        await connection.watchFile(deviceId, path)
        watchedRef.current.add(path)
      } catch {
        // 监听失败不影响编辑；保存时仍以 sha256 冲突检测兜底。
      }
    },
    [connection, deviceId, hasFs],
  )

  const openFile = useCallback(
    async (path: string): Promise<void> => {
      const existing = docsRef.current.find(doc => doc.kind === 'file' && doc.path === path)
      if (existing !== undefined && existing.kind === 'file' && existing.pendingRead !== true) {
        setActiveDocId(existing.id)
        return
      }
      if (!hasFs) return
      if (connection === null || !connectionOpen) {
        onToast(EDITOR_OFFLINE_SAVE_TEXT)
        return
      }
      try {
        const stat = await connection.statFile(deviceId, path)
        if (stat.type === 'dir') {
          toggleDir(path)
          return
        }
        const id = fileId(path)
        if (stat.isBinary || stat.size > MAX_EDITABLE_FILE_BYTES || stat.sha256 === undefined) {
          const doc = readOnlyDoc(
            path,
            `${EDITOR_FILE_TOO_LARGE_TEXT}（${formatMegabytes(stat.size)}）`,
          )
          setDocs(current => [...current.filter(item => item.id !== id), doc])
          setActiveDocId(id)
          return
        }
        const result = await connection.readFile(deviceId, path)
        const sha = stat.sha256
        setDocs(current => [
          ...current.filter(item => item.id !== id),
          editableDoc(path, result.content, sha),
        ])
        setActiveDocId(id)
        void addWatch(path)
      } catch (error) {
        onToast(operationError(error))
      }
    },
    [addWatch, connection, connectionOpen, deviceId, hasFs, onToast, toggleDir],
  )

  useEffect(() => {
    if (connection === null || !hasFs) return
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
  }, [connection, deviceId, hasFs, onToast])

  // 解绑所有 watch；连接重建时也按旧连接清理（与 v1 行为一致）。
  useEffect(() => {
    if (connection === null) return
    return () => {
      for (const path of watchedRef.current) {
        void connection.unwatchFile(deviceId, path).catch(() => undefined)
      }
      watchedRef.current.clear()
    }
  }, [connection, deviceId])

  const saveDoc = useCallback(
    async (id: string): Promise<boolean> => {
      const doc = docsRef.current.find(item => item.id === id)
      if (doc === undefined || doc.kind !== 'file') return true
      if (doc.readOnly) return false
      if (!hasFs) return false
      if (connection === null || !connectionOpen) {
        onToast(EDITOR_OFFLINE_SAVE_TEXT)
        return false
      }
      setSavingCount(count => count + 1)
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
      } finally {
        setSavingCount(count => Math.max(0, count - 1))
      }
    },
    [connection, connectionOpen, deviceId, hasFs, onToast, readRemote, updateDoc],
  )

  const resolveMine = useCallback(
    async (id: string): Promise<boolean> => {
      const doc = docsRef.current.find(item => item.id === id)
      if (doc === undefined || doc.kind !== 'file' || doc.conflict === undefined) return false
      if (!hasFs) return false
      if (connection === null || !connectionOpen) {
        onToast(EDITOR_OFFLINE_SAVE_TEXT)
        return false
      }
      if (doc.conflict.remoteSha256 === null) {
        onToast(APP_UI.remoteShaUnknown)
        return false
      }
      setSavingCount(count => count + 1)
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
      } finally {
        setSavingCount(count => Math.max(0, count - 1))
      }
    },
    [connection, connectionOpen, deviceId, hasFs, onToast, updateDoc],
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
      if (doc === undefined || doc.kind !== 'file' || !hasFs) return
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
    [hasFs, onToast, readRemote, updateDoc],
  )

  const externalViewDiff = useCallback(
    (id: string): void => {
      const doc = docsRef.current.find(item => item.id === id)
      if (doc === undefined || doc.kind !== 'file' || !hasFs) return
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
    [hasFs, onToast, readRemote],
  )

  const openDiff = useCallback(
    async (relativePath: string, ref: 'HEAD' | 'INDEX'): Promise<void> => {
      if (connection === null || !connectionOpen || !hasFs || !hasGit) return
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
    [connection, connectionOpen, deviceId, hasFs, hasGit, onToast, rootPath],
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
      if (!hasFs) return
      if (connection === null || !connectionOpen) {
        onToast(EDITOR_OFFLINE_SAVE_TEXT)
        return
      }
      await connection.writeFile(deviceId, path, '', null)
      refreshParents(path)
      await openFile(path)
      setGitToken(token => token + 1)
    },
    [connection, connectionOpen, deviceId, hasFs, onToast, openFile, refreshParents],
  )

  const createDir = useCallback(
    async (path: string): Promise<void> => {
      if (!hasFs) return
      if (connection === null || !connectionOpen) {
        onToast(EDITOR_OFFLINE_SAVE_TEXT)
        return
      }
      await connection.makeDirectory(deviceId, path)
      refreshParents(path)
      setGitToken(token => token + 1)
    },
    [connection, connectionOpen, deviceId, hasFs, onToast, refreshParents],
  )

  const rename = useCallback(
    async (from: string, to: string): Promise<void> => {
      if (!hasFs) return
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
          const nextId = doc.kind === 'file' ? fileId(nextPath) : doc.id.replace(doc.path, nextPath)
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
    [activeDocId, addWatch, connection, connectionOpen, deviceId, hasFs, onToast, refreshParents],
  )

  const remove = useCallback(
    async (path: string): Promise<void> => {
      if (!hasFs) return
      if (connection === null || !connectionOpen) {
        onToast(EDITOR_OFFLINE_SAVE_TEXT)
        return
      }
      const dirtyNow = docsRef.current.some(doc => isFileDirty(doc) && isUnder(doc.path, path))
      if (dirtyNow) {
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
    [activeDocId, connection, connectionOpen, deviceId, hasFs, onToast, refreshParents],
  )

  const closeDoc = useCallback(
    (id: string): void => {
      const doc = docsRef.current.find(item => item.id === id)
      if (
        doc !== undefined &&
        doc.kind === 'file' &&
        watchedRef.current.has(doc.path) &&
        connection !== null
      ) {
        void connection.unwatchFile(deviceId, doc.path).catch(() => undefined)
        watchedRef.current.delete(doc.path)
      }
      setDocs(current => {
        const next = current.filter(item => item.id !== id)
        setActiveDocId(active =>
          next.some(item => item.id === active) ? active : (next.at(-1)?.id ?? null),
        )
        return next
      })
    },
    [connection, deviceId],
  )

  const saveAll = useCallback(async (): Promise<boolean> => {
    for (const doc of docsRef.current) {
      if (!isFileDirty(doc)) continue
      const ok = await saveDoc(doc.id)
      if (!ok) return false
    }
    return true
  }, [saveDoc])

  const hasDirty = useCallback((): boolean => docsRef.current.some(isFileDirty), [])

  const revertDoc = useCallback(
    (id: string): void => {
      const doc = docsRef.current.find(item => item.id === id)
      if (doc !== undefined && doc.kind === 'file') updateDoc(id, { content: doc.savedContent })
    },
    [updateDoc],
  )

  const updateDocContent = useCallback(
    (id: string, content: string): void => updateDoc(id, { content }),
    [updateDoc],
  )

  const toggleDiffMode = useCallback((id: string): void => {
    setDocs(current =>
      current.map(doc =>
        doc.id === id && doc.kind === 'diff'
          ? { ...doc, mode: doc.mode === 'inline' ? 'side' : 'inline' }
          : doc,
      ),
    )
  }, [])

  const externalKeep = useCallback(
    (id: string): void => updateDoc(id, { externalChanged: false }),
    [updateDoc],
  )

  const onGitStatus = useCallback(
    (changes: GitChange[]): void => {
      const map: Record<string, string> = {}
      for (const change of changes) {
        map[joinRemotePath(rootPath, change.path)] = change.kind
        if (change.origPath !== undefined) map[joinRemotePath(rootPath, change.origPath)] = change.kind
      }
      setGitKinds(map)
    },
    [rootPath],
  )

  const captureScene = useCallback((): ProjectFilesScene => {
    const current = docsRef.current
    return {
      version: 1,
      view,
      activePath: current.find(doc => doc.id === effectiveActiveDocId)?.path ?? null,
      openFiles: current.filter((doc): doc is FileDoc => doc.kind === 'file').map(doc => doc.path),
    }
  }, [effectiveActiveDocId, view])

  const restoreScene = useCallback(
    async (scene: ProjectFilesScene | null | undefined): Promise<SceneRestoreResult> => {
      const result: SceneRestoreResult = { opened: 0, pruned: [], retained: [] }
      if (scene === null || scene === undefined) return result
      setView(scene.view === 'scm' ? 'scm' : 'files')
      const wanted = [...new Set(scene.openFiles.filter(path => typeof path === 'string' && path !== ''))]
      const known = docsRef.current.filter((doc): doc is FileDoc => doc.kind === 'file')
      const alreadyOpen = new Set(
        known.filter(doc => doc.pendingRead !== true).map(doc => doc.path),
      )
      // 上次恢复留下的暂态占位也重新尝试，成功则替换、明确 NOT_FOUND 则剔除。
      const pending = wanted.filter(path => !alreadyOpen.has(path))
      if (pending.length === 0) {
        if (scene.activePath !== null) {
          const activeId = fileId(scene.activePath)
          if (docsRef.current.some(doc => doc.id === activeId)) setActiveDocId(activeId)
        }
        return result
      }

      if (!hasFs || connection === null || !connectionOpen) {
        // 离线或设备缺 fs：按现场保留（可再次恢复），不做剔除。
        const placeholders = pending.map(pendingDoc)
        setDocs(current => {
          const ids = new Set(placeholders.map(doc => doc.id))
          return [...current.filter(doc => !ids.has(doc.id)), ...placeholders]
        })
        result.retained.push(...pending)
        if (scene.activePath !== null) {
          const activeId = fileId(scene.activePath)
          if (
            placeholders.some(doc => doc.id === activeId) ||
            docsRef.current.some(doc => doc.id === activeId)
          ) {
            setActiveDocId(activeId)
          }
        }
        return result
      }

      const restored: OpenDoc[] = []
      for (const path of pending) {
        try {
          const stat = await connection.statFile(deviceId, path)
          if (stat.type === 'dir') {
            result.pruned.push(path)
            continue
          }
          if (stat.isBinary || stat.size > MAX_EDITABLE_FILE_BYTES || stat.sha256 === undefined) {
            restored.push(
              readOnlyDoc(path, `${EDITOR_FILE_TOO_LARGE_TEXT}（${formatMegabytes(stat.size)}）`),
            )
            result.opened += 1
            continue
          }
          const read = await connection.readFile(deviceId, path)
          restored.push(editableDoc(path, read.content, stat.sha256))
          result.opened += 1
        } catch (error) {
          if (error instanceof ConnectionError && error.code === 'NOT_FOUND') {
            result.pruned.push(path)
            continue
          }
          // 超时/离线/权限等：保留现场，不剔除。
          restored.push(pendingDoc(path))
          result.retained.push(path)
        }
      }

      if (restored.length > 0) {
        setDocs(current => {
          const ids = new Set(restored.map(doc => doc.id))
          return [...current.filter(doc => !ids.has(doc.id)), ...restored]
        })
        for (const doc of restored) {
          if (doc.kind === 'file' && doc.readOnly !== true) void addWatch(doc.path)
        }
      }
      const prunedSet = new Set(result.pruned)
      if (prunedSet.size > 0) {
        setDocs(current => current.filter(doc => !prunedSet.has(doc.path)))
      }

      const activeId = scene.activePath === null ? null : fileId(scene.activePath)
      const activeKnown =
        activeId !== null &&
        !prunedSet.has(scene.activePath ?? '') &&
        (restored.some(doc => doc.id === activeId) ||
          docsRef.current.some(doc => doc.id === activeId && !prunedSet.has(doc.path)))
      const remaining = docsRef.current.filter(doc => !prunedSet.has(doc.path))
      setActiveDocId(
        activeId !== null && activeKnown
          ? activeId
          : (restored.at(-1)?.id ?? remaining.at(-1)?.id ?? null),
      )
      return result
    },
    [addWatch, connection, connectionOpen, deviceId, hasFs],
  )

  const knownFilePaths = useCallback((): string[] => {
    const paths = new Set<string>()
    const join = (dir: string, name: string): string =>
      dir.endsWith('/') ? `${dir}${name}` : `${dir}/${name}`
    for (const [dir, list] of Object.entries(entriesRef.current)) {
      for (const entry of list ?? []) {
        if (entry.type === 'file') paths.add(join(dir, entry.name))
      }
    }
    for (const doc of docsRef.current) {
      if (doc.kind === 'file') paths.add(doc.path)
    }
    return [...paths]
  }, [])

  return useMemo<ProjectFilesApi>(
    () => ({
      hasFs,
      hasGit,
      view,
      setView,
      entries,
      expanded,
      knownFilePaths,
      loadDir,
      toggleDir,
      gitKinds,
      gitCount,
      setGitCount,
      gitToken,
      onGitStatus,
      docs,
      activeDocId: effectiveActiveDocId,
      effectiveActiveDocId,
      activeDoc,
      dirty,
      saving: savingCount > 0,
      setActiveDocId,
      openFile,
      closeDoc,
      updateDocContent,
      revertDoc,
      saveDoc,
      saveAll,
      hasDirty,
      toggleDiffMode,
      externalViewDiff,
      externalReload,
      externalKeep,
      resolveMine,
      resolveTheirs,
      openDiff,
      createFile,
      createDir,
      rename,
      remove,
      captureScene,
      restoreScene,
    }),
    [
      activeDoc,
      captureScene,
      closeDoc,
      createDir,
      createFile,
      dirty,
      docs,
      effectiveActiveDocId,
      entries,
      expanded,
      externalKeep,
      externalReload,
      externalViewDiff,
      gitCount,
      gitKinds,
      gitToken,
      hasDirty,
      hasFs,
      hasGit,
      knownFilePaths,
      loadDir,
      onGitStatus,
      openDiff,
      openFile,
      remove,
      rename,
      resolveMine,
      resolveTheirs,
      restoreScene,
      revertDoc,
      saveAll,
      saveDoc,
      savingCount,
      toggleDiffMode,
      toggleDir,
      updateDocContent,
      view,
    ],
  )
}

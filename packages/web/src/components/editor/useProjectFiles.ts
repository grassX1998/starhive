import { deviceHasCap, MAX_EDITABLE_FILE_BYTES } from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { ConnectionError, type FsEntry, type GitChange } from '../../conn/types'
import {
  APP_UI,
  EDITOR_FILE_TOO_LARGE_TEXT,
  EDITOR_OFFLINE_SAVE_TEXT,
  formatMegabytes,
} from '../../copy'
import { loadChatImagePreview } from '../chat/chatImages'
import { isFileDirty, joinRemotePath, type FileDoc, type OpenDoc } from './editorTypes'
import {
  MAX_PREVIEW_IMAGE_BYTES,
  imageMimeForPath,
  isPreviewableDocPath,
} from '../../lib/filePreviewUtils'
import {
  childSessionDoc,
  childSessionDocId,
  editableDoc,
  fileId,
  imageDoc,
  isUnder,
  operationError,
  readOnlyDoc,
  subtaskDoc,
  subtaskDocId,
  type LeftPaneView,
  type OpenChildSessionOptions,
  type OpenFileOptions,
  type OpenSubtaskOptions,
  type ProjectFilesApi,
  type UseProjectFilesOptions,
} from './projectFilesHelpers'
import { useProjectFileOps } from './useProjectFileOps'
import { useProjectScene } from './useProjectScene'

export type {
  LeftPaneView,
  ProjectFilesApi,
  ProjectFilesScene,
  ProjectFilesTarget,
  SceneRestoreResult,
  UseProjectFilesOptions,
} from './projectFilesHelpers'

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

  const bumpGitToken = useCallback((): void => {
    setGitToken(token => token + 1)
  }, [])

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

  const openChildSession = useCallback((opts: OpenChildSessionOptions): void => {
    const id = childSessionDocId(opts.chatId, opts.childRef)
    const nextDoc = childSessionDoc(opts)
    setDocs(current => {
      const exists = current.some(item => item.id === id)
      return exists
        ? current.map(item => (item.id === id ? nextDoc : item))
        : [...current, nextDoc]
    })
    setActiveDocId(id)
  }, [])

  const openSubtask = useCallback((opts: OpenSubtaskOptions): void => {
    const id = subtaskDocId(opts.targetNodeId, opts.targetChatId)
    const nextDoc = subtaskDoc(opts)
    setDocs(current => {
      const exists = current.some(item => item.id === id)
      return exists
        ? current.map(item => (item.id === id ? nextDoc : item))
        : [...current, nextDoc]
    })
    setActiveDocId(id)
  }, [])

  const setSubtaskDocTab = useCallback((id: string, viewTab: 'process' | 'diff'): void => {
    setDocs(current =>
      current.map(doc => (doc.id === id && doc.kind === 'subtask' ? { ...doc, viewTab } : doc)),
    )
  }, [])

  const openFile = useCallback(
    async (path: string, options?: OpenFileOptions): Promise<void> => {
      const existing = docsRef.current.find(doc => doc.kind === 'file' && doc.path === path)
      if (existing !== undefined && existing.kind === 'file' && existing.pendingRead !== true) {
        if (options?.line !== undefined || (options?.preview === true && isPreviewableDocPath(path))) {
          updateDoc(existing.id, {
            ...(options.line !== undefined
              ? {
                  viewMode: 'edit',
                  revealLine: { line: options.line, seq: (existing.revealLine?.seq ?? 0) + 1 },
                }
              : { viewMode: 'preview' }),
          })
        }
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
        const imageMime = imageMimeForPath(path)
        if (imageMime !== undefined && (stat.isBinary || imageMime !== 'image/svg+xml')) {
          if (stat.size <= MAX_PREVIEW_IMAGE_BYTES) {
            const url = await loadChatImagePreview(
              connection,
              deviceId,
              path,
              imageMime,
              MAX_PREVIEW_IMAGE_BYTES,
            )
            setDocs(current => [...current.filter(item => item.id !== id), imageDoc(path, url, stat.size)])
            setActiveDocId(id)
            return
          }
          const doc = readOnlyDoc(
            path,
            `${EDITOR_FILE_TOO_LARGE_TEXT}（${formatMegabytes(stat.size)}）`,
          )
          setDocs(current => [...current.filter(item => item.id !== id), doc])
          setActiveDocId(id)
          return
        }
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
        const viewMode = isPreviewableDocPath(path)
          ? options?.line !== undefined
            ? 'edit'
            : options?.preview === true || !isUnder(path, rootPath)
              ? 'preview'
              : 'edit'
          : undefined
        const revealLine = options?.line === undefined ? undefined : { line: options.line, seq: 1 }
        setDocs(current => [
          ...current.filter(item => item.id !== id),
          editableDoc(path, result.content, sha, {
            ...(viewMode === undefined ? {} : { viewMode }),
            ...(revealLine === undefined ? {} : { revealLine }),
          }),
        ])
        setActiveDocId(id)
        void addWatch(path)
      } catch (error) {
        onToast(operationError(error))
      }
    },
    [addWatch, connection, connectionOpen, deviceId, hasFs, onToast, rootPath, toggleDir, updateDoc],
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
            .then(
              stat => stat.sha256 ?? null,
              () => undefined,
            )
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
        bumpGitToken()
      }
      if (event.type === 'fs-watch-failed' && event.deviceId === deviceId) {
        onToast(APP_UI.watchUnavailable)
      }
    })
  }, [bumpGitToken, connection, deviceId, hasFs, onToast])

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

  const fileOps = useProjectFileOps({
    connection,
    connectionOpen,
    deviceId,
    rootPath,
    hasFs,
    hasGit,
    activeDocId,
    docsRef,
    watchedRef,
    setDocs,
    setActiveDocId,
    setSavingCount,
    bumpGitToken,
    updateDoc,
    readRemote,
    loadDir,
    openFile,
    addWatch,
    onToast,
  })

  const { captureScene, restoreScene } = useProjectScene({
    connection,
    connectionOpen,
    deviceId,
    rootPath,
    hasFs,
    view,
    setView,
    effectiveActiveDocId,
    setActiveDocId,
    docsRef,
    setDocs,
    addWatch,
  })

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

  const toggleFileViewMode = useCallback((id: string): void => {
    setDocs(current =>
      current.map(doc =>
        doc.id === id && doc.kind === 'file' && !doc.readOnly
          ? { ...doc, viewMode: doc.viewMode === 'preview' ? 'edit' : 'preview' }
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
        if (change.origPath !== undefined) {
          map[joinRemotePath(rootPath, change.origPath)] = change.kind
        }
      }
      setGitKinds(map)
    },
    [rootPath],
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
      openChildSession,
      openSubtask,
      setSubtaskDocTab,
      closeDoc,
      updateDocContent,
      revertDoc,
      saveDoc: fileOps.saveDoc,
      saveAll: fileOps.saveAll,
      hasDirty,
      toggleDiffMode,
      toggleFileViewMode,
      externalViewDiff: fileOps.externalViewDiff,
      externalReload: fileOps.externalReload,
      externalKeep,
      resolveMine: fileOps.resolveMine,
      resolveTheirs: fileOps.resolveTheirs,
      openDiff: fileOps.openDiff,
      openNonGitDiff: fileOps.openNonGitDiff,
      createFile: fileOps.createFile,
      createDir: fileOps.createDir,
      rename: fileOps.rename,
      remove: fileOps.remove,
      downloadFile: fileOps.downloadFile,
      downloadingPaths: fileOps.downloadingPaths,
      captureScene,
      restoreScene,
    }),
    [
      activeDoc,
      captureScene,
      closeDoc,
      dirty,
      docs,
      effectiveActiveDocId,
      entries,
      expanded,
      externalKeep,
      fileOps.createDir,
      fileOps.createFile,
      fileOps.downloadFile,
      fileOps.downloadingPaths,
      fileOps.externalReload,
      fileOps.externalViewDiff,
      fileOps.openDiff,
      fileOps.openNonGitDiff,
      fileOps.remove,
      fileOps.rename,
      fileOps.resolveMine,
      fileOps.resolveTheirs,
      fileOps.saveAll,
      fileOps.saveDoc,
      gitCount,
      gitKinds,
      gitToken,
      hasDirty,
      hasFs,
      hasGit,
      knownFilePaths,
      loadDir,
      onGitStatus,
      openChildSession,
      openFile,
      openSubtask,
      restoreScene,
      revertDoc,
      savingCount,
      setSubtaskDocTab,
      toggleDiffMode,
      toggleFileViewMode,
      toggleDir,
      updateDocContent,
      view,
    ],
  )
}

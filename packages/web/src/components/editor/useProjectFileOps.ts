import { useCallback, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react'

import { ConnectionError } from '../../conn/types'
import type { UiConnection } from '../../conn/UiConnection'
import {
  APP_UI,
  EDITOR_OFFLINE_SAVE_TEXT,
  EDITOR_PANE_UI,
  FILE_TREE_UI,
  formatMegabytes,
} from '../../copy'
import { extractFileUnifiedPatch, reconstructBaseFromUnifiedPatch } from '../../lib/unifiedDiff'
import {
  isFileDirty,
  joinRemotePath,
  remoteBasename,
  remoteDirname,
  type DiffDoc,
  type FileConflict,
  type FileDoc,
  type OpenDoc,
} from './editorTypes'
import {
  DirectoryDownloadUnsupportedError,
  FileTooLargeToDownloadError,
  downloadRemoteFile,
} from './fileDownload'
import { fileId, isUnder, operationError } from './projectFilesHelpers'

export interface UseProjectFileOpsOptions {
  connection: UiConnection | null
  connectionOpen: boolean
  deviceId: string
  rootPath: string
  hasFs: boolean
  hasGit: boolean
  activeDocId: string | null
  docsRef: MutableRefObject<OpenDoc[]>
  watchedRef: MutableRefObject<Set<string>>
  setDocs: Dispatch<SetStateAction<OpenDoc[]>>
  setActiveDocId: Dispatch<SetStateAction<string | null>>
  setSavingCount: Dispatch<SetStateAction<number>>
  bumpGitToken: () => void
  updateDoc: (id: string, patch: Partial<FileDoc>) => void
  readRemote: (path: string) => Promise<{ content: string; sha256: string | null }>
  loadDir: (path: string, reportError: boolean) => Promise<void>
  openFile: (path: string) => Promise<void>
  addWatch: (path: string) => Promise<void>
  onToast: (message: string) => void
}

/** 文件保存、冲突解决、Diff 视图与远程 FS CRUD 操作。 */
export function useProjectFileOps(options: UseProjectFileOpsOptions) {
  const {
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
  } = options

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
        bumpGitToken()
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
    [
      bumpGitToken,
      connection,
      connectionOpen,
      deviceId,
      docsRef,
      hasFs,
      onToast,
      readRemote,
      setSavingCount,
      updateDoc,
    ],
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
        bumpGitToken()
        onToast(APP_UI.saved)
        return true
      } catch (error) {
        onToast(operationError(error))
        return false
      } finally {
        setSavingCount(count => Math.max(0, count - 1))
      }
    },
    [
      bumpGitToken,
      connection,
      connectionOpen,
      deviceId,
      docsRef,
      hasFs,
      onToast,
      setSavingCount,
      updateDoc,
    ],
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
    [docsRef, onToast, updateDoc],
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
    [docsRef, hasFs, onToast, readRemote, updateDoc],
  )

  const externalViewDiff = useCallback(
    (id: string): void => {
      const doc = docsRef.current.find(item => item.id === id)
      if (doc === undefined || doc.kind !== 'file' || !hasFs) return
      void readRemote(doc.path)
        .then(remote => {
          const diffId = `diff:DEVICE:${doc.path}`
          const existing = docsRef.current.find(item => item.id === diffId)
          const revealSeq = (existing?.kind === 'diff' ? (existing.revealSeq ?? 0) : 0) + 1
          const diff: DiffDoc = {
            kind: 'diff',
            id: diffId,
            path: doc.path,
            name: EDITOR_PANE_UI.deviceCompare(doc.name),
            baseContent: remote.content,
            modifiedContent: doc.content,
            mode: 'side',
            revealSeq,
          }
          setDocs(current => {
            const others = current.filter(item => item.id !== diff.id)
            return [...others, diff]
          })
          setActiveDocId(diff.id)
        })
        .catch(error => onToast(operationError(error)))
    },
    [docsRef, hasFs, onToast, readRemote, setActiveDocId, setDocs],
  )

  const openDiff = useCallback(
    async (
      relativePath: string,
      ref: 'HEAD' | 'INDEX' | 'MERGE_BASE',
      baseRef?: string,
    ): Promise<void> => {
      if (connection === null || !connectionOpen || !hasFs || !hasGit) return
      const path = joinRemotePath(rootPath, relativePath)
      const id =
        ref === 'MERGE_BASE' ? `diff:MERGE_BASE:${baseRef ?? ''}:${path}` : `diff:${ref}:${path}`
      try {
        let base = ''
        let baseMissing = false
        try {
          base = await connection.gitDiffBase(deviceId, rootPath, relativePath, ref, baseRef)
        } catch (error) {
          if (error instanceof ConnectionError && error.code === 'BAD_REQUEST') {
            // 非 Git 目录优雅退化为直接打开原文件，不弹泛化报错。
            await openFile(path)
            return
          }
          if (!(error instanceof ConnectionError && error.code === 'NOT_FOUND')) throw error
          // 新增/未跟踪文件在 HEAD / INDEX / MERGE_BASE 中尚无基准内容：按空基线对比。
          base = ''
          baseMissing = true
        }
        const open = docsRef.current.find(item => item.kind === 'file' && item.path === path)
        let modified = open?.kind === 'file' ? open.content : ''
        if (open === undefined) {
          try {
            modified = (await connection.readFile(deviceId, path)).content
          } catch (error) {
            if (baseMissing) throw error
            modified = ''
          }
        }
        const existing = docsRef.current.find(item => item.id === id)
        const revealSeq = (existing?.kind === 'diff' ? (existing.revealSeq ?? 0) : 0) + 1
        const baseName = remoteBasename(path)
        const diff: DiffDoc = {
          kind: 'diff',
          id,
          path,
          name:
            ref === 'MERGE_BASE' && baseRef !== undefined ? `${baseName} (vs ${baseRef})` : baseName,
          baseContent: base,
          modifiedContent: modified,
          mode: 'inline',
          revealSeq,
        }
        setDocs(current => [...current.filter(item => item.id !== id), diff])
        setActiveDocId(id)
      } catch (error) {
        onToast(operationError(error))
      }
    },
    [connection, connectionOpen, deviceId, docsRef, hasFs, hasGit, onToast, openFile, rootPath, setActiveDocId, setDocs],
  )

  const openNonGitDiff = useCallback(
    async (
      relativePath: string,
      opts?: { patch?: string; status?: string; baseRootPath?: string },
    ): Promise<void> => {
      if (connection === null || !connectionOpen || !hasFs) return
      const path = joinRemotePath(rootPath, relativePath)
      const id = `diff:NONGIT:${path}`
      try {
        const filePatch = opts?.patch ? extractFileUnifiedPatch(opts.patch, relativePath) || opts.patch : ''
        const status = opts?.status
        const open = docsRef.current.find(item => item.kind === 'file' && item.path === path)
        let modified = open?.kind === 'file' ? open.content : ''
        if (open === undefined && status !== 'deleted') {
          try {
            modified = (await connection.readFile(deviceId, path)).content
          } catch {
            modified = ''
          }
        }
        let base = ''
        if (status !== 'added' && status !== 'untracked') {
          if (opts?.baseRootPath !== undefined && opts.baseRootPath !== rootPath) {
            try {
              base = (await connection.readFile(deviceId, joinRemotePath(opts.baseRootPath, relativePath))).content
            } catch {
              base = reconstructBaseFromUnifiedPatch(modified, filePatch, status)
            }
          } else {
            base = reconstructBaseFromUnifiedPatch(modified, filePatch, status)
          }
        }
        const existing = docsRef.current.find(item => item.id === id)
        const revealSeq = (existing?.kind === 'diff' ? (existing.revealSeq ?? 0) : 0) + 1
        const diff: DiffDoc = {
          kind: 'diff',
          id,
          path,
          name: `${remoteBasename(path)} (非 Git 对比)`,
          baseContent: base,
          modifiedContent: modified,
          mode: 'side',
          revealSeq,
        }
        setDocs(current => [...current.filter(item => item.id !== id), diff])
        setActiveDocId(id)
      } catch (error) {
        onToast(operationError(error))
      }
    },
    [connection, connectionOpen, deviceId, docsRef, hasFs, onToast, rootPath, setActiveDocId, setDocs],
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
      bumpGitToken()
    },
    [bumpGitToken, connection, connectionOpen, deviceId, hasFs, onToast, openFile, refreshParents],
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
      bumpGitToken()
    },
    [bumpGitToken, connection, connectionOpen, deviceId, hasFs, onToast, refreshParents],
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
      bumpGitToken()
    },
    [
      activeDocId,
      addWatch,
      bumpGitToken,
      connection,
      connectionOpen,
      deviceId,
      docsRef,
      hasFs,
      onToast,
      refreshParents,
      setActiveDocId,
      setDocs,
      watchedRef,
    ],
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
      bumpGitToken()
    },
    [
      activeDocId,
      bumpGitToken,
      connection,
      connectionOpen,
      deviceId,
      docsRef,
      hasFs,
      onToast,
      refreshParents,
      setActiveDocId,
      setDocs,
      watchedRef,
    ],
  )

  const downloadingRef = useRef(new Set<string>())
  const [downloadingPaths, setDownloadingPaths] = useState<ReadonlySet<string>>(() => new Set())

  const downloadFile = useCallback(
    async (path: string): Promise<void> => {
      if (!hasFs) return
      if (connection === null || !connectionOpen) {
        onToast(FILE_TREE_UI.downloadOffline)
        return
      }
      if (downloadingRef.current.has(path)) return
      downloadingRef.current.add(path)
      setDownloadingPaths(new Set(downloadingRef.current))
      try {
        const filename = await downloadRemoteFile(connection, deviceId, path)
        onToast(FILE_TREE_UI.downloadStarted(filename))
      } catch (error) {
        if (error instanceof DirectoryDownloadUnsupportedError) {
          onToast(FILE_TREE_UI.downloadDirUnsupported)
        } else if (error instanceof FileTooLargeToDownloadError) {
          onToast(FILE_TREE_UI.downloadTooLarge(formatMegabytes(error.limitBytes)))
        } else {
          onToast(operationError(error))
        }
      } finally {
        downloadingRef.current.delete(path)
        setDownloadingPaths(new Set(downloadingRef.current))
      }
    },
    [connection, connectionOpen, deviceId, hasFs, onToast],
  )

  const saveAll = useCallback(async (): Promise<boolean> => {
    for (const doc of docsRef.current) {
      if (!isFileDirty(doc)) continue
      const ok = await saveDoc(doc.id)
      if (!ok) return false
    }
    return true
  }, [docsRef, saveDoc])

  return {
    saveDoc,
    saveAll,
    resolveMine,
    resolveTheirs,
    externalReload,
    externalViewDiff,
    openDiff,
    openNonGitDiff,
    createFile,
    createDir,
    rename,
    remove,
    downloadFile,
    downloadingPaths,
  }
}

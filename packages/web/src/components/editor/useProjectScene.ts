import { MAX_EDITABLE_FILE_BYTES } from '@starhive/protocol'
import { useCallback, type Dispatch, type MutableRefObject, type SetStateAction } from 'react'

import { ConnectionError } from '../../conn/types'
import type { UiConnection } from '../../conn/UiConnection'
import { EDITOR_FILE_TOO_LARGE_TEXT, formatMegabytes } from '../../copy'
import { loadChatImagePreview } from '../chat/chatImages'
import type { FileDoc, OpenDoc } from './editorTypes'
import {
  MAX_PREVIEW_IMAGE_BYTES,
  imageMimeForPath,
  isPreviewableDocPath,
} from '../../lib/filePreviewUtils'
import {
  editableDoc,
  fileId,
  imageDoc,
  isUnder,
  pendingDoc,
  readOnlyDoc,
  type LeftPaneView,
  type ProjectFilesScene,
  type SceneRestoreResult,
} from './projectFilesHelpers'

export interface UseProjectSceneOptions {
  connection: UiConnection | null
  connectionOpen: boolean
  deviceId: string
  rootPath: string
  hasFs: boolean
  view: LeftPaneView
  setView: Dispatch<SetStateAction<LeftPaneView>>
  effectiveActiveDocId: string | null
  setActiveDocId: Dispatch<SetStateAction<string | null>>
  docsRef: MutableRefObject<OpenDoc[]>
  setDocs: Dispatch<SetStateAction<OpenDoc[]>>
  addWatch: (path: string) => Promise<void>
}

export function useProjectScene(options: UseProjectSceneOptions): {
  captureScene: () => ProjectFilesScene
  restoreScene: (scene: ProjectFilesScene | null | undefined) => Promise<SceneRestoreResult>
} {
  const {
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
  } = options

  const captureScene = useCallback((): ProjectFilesScene => {
    const current = docsRef.current
    const openFileDocs = current.filter((doc): doc is FileDoc => doc.kind === 'file')
    const active = current.find(doc => doc.id === effectiveActiveDocId)
    return {
      version: 1,
      view,
      activePath:
        active?.kind === 'file'
          ? active.path
          : (openFileDocs.at(-1)?.path ?? null),
      openFiles: openFileDocs.map(doc => doc.path),
    }
  }, [docsRef, effectiveActiveDocId, view])

  const restoreScene = useCallback(
    async (scene: ProjectFilesScene | null | undefined): Promise<SceneRestoreResult> => {
      const result: SceneRestoreResult = { opened: 0, pruned: [], retained: [] }
      if (scene === null || scene === undefined) return result
      setView(
        scene.view === 'scm'
          ? 'scm'
          : scene.view === 'agent'
            ? 'agent'
            : scene.view === 'task'
              ? 'task'
              : 'files',
      )
      const wanted = [
        ...new Set(scene.openFiles.filter(path => typeof path === 'string' && path !== '')),
      ]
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
              restored.push(imageDoc(path, url, stat.size))
              result.opened += 1
              continue
            }
          }
          if (stat.isBinary || stat.size > MAX_EDITABLE_FILE_BYTES || stat.sha256 === undefined) {
            restored.push(
              readOnlyDoc(path, `${EDITOR_FILE_TOO_LARGE_TEXT}（${formatMegabytes(stat.size)}）`),
            )
            result.opened += 1
            continue
          }
          const read = await connection.readFile(deviceId, path)
          const viewMode =
            isPreviewableDocPath(path) && !isUnder(path, rootPath) ? 'preview' : undefined
          restored.push(
            editableDoc(
              path,
              read.content,
              stat.sha256,
              viewMode === undefined ? undefined : { viewMode },
            ),
          )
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
    [
      addWatch,
      connection,
      connectionOpen,
      deviceId,
      docsRef,
      hasFs,
      rootPath,
      setActiveDocId,
      setDocs,
      setView,
    ],
  )

  return { captureScene, restoreScene }
}

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'

import { APP_UI, DEVICE_NEEDS_UPDATE_TEXT, EDITOR_PANE_UI } from '../../copy'
import type { UiConnection } from '../../conn/UiConnection'
import { isMac } from '../../hooks/useHotkeys'
import type { EditorTab } from '../../state/appState'
import { readDockPrefs, writeDockPrefs, type DockPrefs } from '../../state/persistence'
import { deviceHasCap, type DeviceSummary } from '@starhive/protocol'
import { DockChatPane } from './DockChatPane'
import { EditorArea, isFileDirty, type EditorAreaHandle } from './EditorArea'
import { FileTree } from './FileTree'
import { ScmView } from './ScmView'
import { useProjectFiles } from './useProjectFiles'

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

/**
 * v1 文件夹工作区外壳：状态在 useProjectFiles，组件只负责渲染与焦点区域内快捷键。
 * v2 会用它拼进 ProjectWorkspace 网格；DockChatPane 暂留。
 */
export function EditorWorkspace(props: EditorWorkspaceProps): ReactNode {
  const { tab, connection, connectionOpen, device, canWrite, onToast, onDirtyChange, registerGuard } =
    props
  const files = useProjectFiles({ project: tab, connection, connectionOpen, device, onToast })
  const [dock, setDock] = useState<DockPrefs>(() => readDockPrefs(tab.key))
  const dockRef = useRef(dock)
  dockRef.current = dock
  const areaRef = useRef<EditorAreaHandle>(null)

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
    onDirtyChange(tab.key, files.dirty)
  }, [files.dirty, onDirtyChange, tab.key])

  const guard = useMemo<EditorGuard>(
    () => ({
      hasDirty: files.hasDirty,
      saveAll: files.saveAll,
      discardAll: () => undefined,
      toggleDock,
    }),
    [files.hasDirty, files.saveAll, toggleDock],
  )

  useEffect(() => {
    registerGuard(tab.key, guard)
    return () => registerGuard(tab.key, null)
    // 只在标签生命周期内注册一次；guard 内部读 ref，不会拿到过期状态。
  }, [guard, registerGuard, tab.key])

  /**
   * 快捷键只在焦点位于本编辑器区域时处理（事件从容器内冒泡/capture 到此处）。
   * 保存 ⌘S/Ctrl+S；Alt/⌥+L 切换对话面板。
   * 不拦截 Ctrl+W：浏览器不把它交给网页。关闭文件由 v2 全局 ⌥W 按焦点区域分派（requestCloseActive）。
   */
  const onKeyDownCapture = useCallback(
    (event: KeyboardEvent<HTMLDivElement>): void => {
      if (!props.active) return
      const mac = isMac()
      const mod = mac ? event.metaKey : event.ctrlKey
      if (mod && event.code === 'KeyS') {
        const doc = files.activeDoc
        if (doc === undefined || doc.kind !== 'file' || !isFileDirty(doc)) return
        event.preventDefault()
        void files.saveDoc(doc.id)
        return
      }
      if (event.altKey && !event.metaKey && !event.ctrlKey && event.code === 'KeyL') {
        event.preventDefault()
        toggleDock()
      }
    },
    [files.activeDoc, files.saveDoc, props.active, toggleDock],
  )

  return (
    <div
      className={`editor-pane${props.active ? '' : ' hidden'}`}
      aria-label={EDITOR_PANE_UI.paneLabel(tab.label)}
      onKeyDownCapture={onKeyDownCapture}
    >
      <div className="editor-body">
        <aside className="ed-side" aria-label={EDITOR_PANE_UI.sideLabel}>
          <div className="ed-switch" role="tablist" aria-label={EDITOR_PANE_UI.viewLabel}>
            <button
              type="button"
              role="tab"
              aria-selected={files.view === 'files'}
              className={`ed-switch-btn${files.view === 'files' ? ' on' : ''}`}
              onClick={() => files.setView('files')}
            >
              {EDITOR_PANE_UI.files}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={files.view === 'scm'}
              className={`ed-switch-btn${files.view === 'scm' ? ' on' : ''}`}
              disabled={!files.hasGit}
              title={files.hasGit ? undefined : DEVICE_NEEDS_UPDATE_TEXT}
              onClick={() => files.setView('scm')}
            >
              {EDITOR_PANE_UI.changes(files.gitCount)}
            </button>
          </div>
          <div className={`ed-side-pane${files.view === 'files' ? '' : ' hidden'}`}>
            {files.hasFs ? (
              <FileTree
                rootPath={tab.rootPath}
                entries={files.entries}
                expanded={files.expanded}
                gitKinds={files.gitKinds}
                onToggleDir={files.toggleDir}
                onOpenFile={path => void files.openFile(path)}
                onRefresh={path => void files.loadDir(path, true)}
                onCreateFile={files.createFile}
                onCreateDir={files.createDir}
                onRename={files.rename}
                onDelete={files.remove}
                onError={onToast}
              />
            ) : (
              <p className="muted small">{DEVICE_NEEDS_UPDATE_TEXT}</p>
            )}
          </div>
          <div className={`ed-side-pane${files.view === 'scm' ? '' : ' hidden'}`}>
            {files.hasGit ? (
              <ScmView
                connection={connection}
                connectionOpen={connectionOpen}
                deviceId={tab.deviceId}
                rootPath={tab.rootPath}
                canWrite={canWrite}
                refreshToken={files.gitToken}
                onOpenDiff={(path, ref) => void files.openDiff(path, ref)}
                onChangeCount={files.setGitCount}
                onStatus={files.onGitStatus}
              />
            ) : (
              <p className="muted small">{DEVICE_NEEDS_UPDATE_TEXT}</p>
            )}
          </div>
        </aside>

        <EditorArea
          ref={areaRef}
          rootPath={tab.rootPath}
          docs={files.docs}
          activeDocId={files.effectiveActiveDocId}
          connectionOpen={connectionOpen}
          canWrite={canWrite}
          dockOpen={dock.open}
          onActivateDoc={files.setActiveDocId}
          onCloseDoc={files.closeDoc}
          onChangeDoc={files.updateDocContent}
          onSaveDoc={files.saveDoc}
          onRevertDoc={files.revertDoc}
          onToggleDiffMode={files.toggleDiffMode}
          onExternalViewDiff={files.externalViewDiff}
          onExternalReload={files.externalReload}
          onExternalKeep={files.externalKeep}
          onResolveConflictMine={files.resolveMine}
          onResolveConflictTheirs={files.resolveTheirs}
          onToggleDock={toggleDock}
          onReferenceFile={() => {
            if (!dockRef.current.open) toggleDock()
            onToast(APP_UI.referenceHint)
          }}
        />

        {dock.open ? (
          <DockChatPane
            width={dock.width}
            deviceChatAvailable={deviceHasCap(device?.caps, 'chat')}
            onWidth={setDockWidth}
            onClose={toggleDock}
          />
        ) : null}
      </div>
    </div>
  )
}

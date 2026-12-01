import type { DeviceSummary } from '@starhive/protocol'

import { PROJECT_UI } from '../../copy'
import type { ProjectFilesScene } from '../editor/projectFilesHelpers'
import type { LocalWorkspaceReason, ScopeScene } from '../../state/workspaceState'

/** 将持久化 ScopeScene 映射为 EditorWorkspace 初始现场。 */
export function scopeSceneToEditorScene(scopeScene: ScopeScene): ProjectFilesScene | null {
  if (
    scopeScene.openFiles.length === 0 &&
    scopeScene.activeFile === null &&
    scopeScene.treeView === 'files'
  ) {
    return null
  }
  return {
    version: 1,
    view:
      scopeScene.treeView === 'changes'
        ? 'scm'
        : scopeScene.treeView === 'agent'
          ? 'agent'
          : 'files',
    activePath: scopeScene.activeFile,
    openFiles: scopeScene.openFiles.map(file => file.path),
  }
}

/** 将 EditorWorkspace 现场变更转换为 ScopeScene 部分补丁。 */
export function editorSceneToScopePartial(scene: ProjectFilesScene): Partial<ScopeScene> {
  return {
    openFiles: scene.openFiles.map(filePath => ({ path: filePath })),
    activeFile: scene.activePath,
    treeView:
      scene.view === 'scm'
        ? 'changes'
        : scene.view === 'agent'
          ? 'agent'
          : 'files',
  }
}

export function projectWorkspaceBanner(
  localReason: LocalWorkspaceReason | undefined,
  device: DeviceSummary | undefined,
): { banner: string | undefined; tone: 'err' | 'warn' } {
  const banner =
    localReason === 'device-deleted'
      ? PROJECT_UI.deviceDeletedBanner
      : localReason === 'removed'
        ? PROJECT_UI.removedBanner
        : device !== undefined && device.status !== 'online'
          ? PROJECT_UI.deviceOfflineBanner
          : undefined
  return {
    banner,
    tone: localReason === 'device-deleted' ? 'err' : 'warn',
  }
}

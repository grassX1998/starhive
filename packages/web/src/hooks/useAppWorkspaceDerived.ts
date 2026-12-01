import { useAppHotkeysAndMenus, type UseAppHotkeysAndMenusParams } from './useAppHotkeysAndMenus'
import { useWorkspaceViewModel, type UseWorkspaceViewModelParams } from './useWorkspaceViewModel'

export type UseAppWorkspaceDerivedParams = UseWorkspaceViewModelParams &
  Omit<UseAppHotkeysAndMenusParams, 'projectOrder' | 'sessionEntries'>

/**
 * 兼容门面：组合纯派生 {@link useWorkspaceViewModel} 与交互 {@link useAppHotkeysAndMenus}。
 */
export function useAppWorkspaceDerived(params: UseAppWorkspaceDerivedParams) {
  const viewModel = useWorkspaceViewModel(params)
  const menus = useAppHotkeysAndMenus({
    ...params,
    projectOrder: viewModel.projectOrder,
    sessionEntries: viewModel.sessionEntries,
  })
  return {
    ...viewModel,
    ...menus,
  }
}

import { useAppHotkeysAndMenus, type UseAppHotkeysAndMenusParams } from './useAppHotkeysAndMenus'
import { useWorkspaceViewModel, type UseWorkspaceViewModelParams } from './useWorkspaceViewModel'

export type UseAppWorkspaceDerivedParams = UseWorkspaceViewModelParams &
  Omit<UseAppHotkeysAndMenusParams, 'projectOrder' | 'botOrder' | 'sidebarTab'>

/**
 * 兼容门面：组合纯派生 {@link useWorkspaceViewModel} 与交互 {@link useAppHotkeysAndMenus}。
 */
export function useAppWorkspaceDerived(params: UseAppWorkspaceDerivedParams) {
  const viewModel = useWorkspaceViewModel(params)
  const menus = useAppHotkeysAndMenus({
    ...params,
    sidebarTab: params.sidebarTab ?? 'scenarios',
    botOrder: viewModel.botOrder,
    projectOrder: viewModel.projectOrder,
  })
  return {
    ...viewModel,
    ...menus,
  }
}

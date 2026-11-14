/**
 * 插件中心 / 插件管理 —— 把 stock 插件页接进 v3 壳。
 *
 * stock `@deepseek-ai/dsh-client-ui-plugin-manager` 注册 keyed `main=plugins`
 * 整页面板，入口原本在 stock 侧栏（v3 已隐藏）。本模块不复制插件页：
 *
 * - rail 上两个按钮把中央面板切到 `plugins`：「插件管理」= 已安装标签，
 *   「插件中心」= `plugins.tab` 里 `@deepseek-ai/dsh-client-ui-plugin-market`
 *   贡献的「发现」标签（id `discover`）。
 * - 插件页没有公开的「切到某标签」API（`pluginNavigation` 只有 openList /
 *   openBundle），因此先 `openList()` 复位到列表，再点击页头 SegmentedTabs
 *   里 id 以 `-discover` 结尾的 tab。
 * - `main=plugins` 激活期间，starhive 面板不在场，rail 由 `shell.overlay`
 *   里的浮动副 rail 代替（返回工作台 / 插件中心 / 插件管理），并把 stock 网格
 *   左列让出 56px，避免遮住插件页。
 */
import { useSyncExternalStore } from 'react'
import { Icon } from '@starhive/web-icons'
import type { LayoutService } from '../client-context'

/** stock 插件页的 keyed main id（`dsh-client-ui-plugin-manager` 的 PANEL_ID）。 */
export const PLUGINS_PANEL = 'plugins'

export type PluginsMode = 'discover' | 'installed'

/** `ctx.pluginNavigation`（stock 插件页提供；无权限时不存在）。 */
export interface PluginNavigationService {
  openList(): void
  openBundle(packageName: string): void
}

export interface PluginsController {
  /** 当前由 rail 选中的插件模式；插件页不在前台时为 null。 */
  getSnapshot(): PluginsMode | null
  subscribe(listener: () => void): () => void
  open(mode: PluginsMode): void
  /** 回到 starhive 工作台。 */
  close(): void
  /** 跟随中央面板的真实变化（由 panelInfo 订阅调用）。 */
  syncPanel(activePanelId: string | null): void
  dispose(): void
}

const ROOT_ATTR = 'starhivePlugins'

export function createPluginsController(options: {
  layout: () => LayoutService | undefined
  navigation: () => PluginNavigationService | undefined
  win: Window
}): PluginsController {
  const { layout, navigation, win } = options
  const listeners = new Set<() => void>()
  let mode: PluginsMode | null = null
  let tabTimer: number | undefined

  const setMode = (next: PluginsMode | null): void => {
    const root = win.document.documentElement
    if (next === null) delete root.dataset[ROOT_ATTR]
    else root.dataset[ROOT_ATTR] = next
    if (next === mode) return
    mode = next
    for (const listener of [...listeners]) listener()
  }

  const stopTabSelection = (): void => {
    if (tabTimer !== undefined) win.clearTimeout(tabTimer)
    tabTimer = undefined
  }

  /** 插件页渲染完成后点击目标标签；页头只有存在贡献标签时才渲染 tabs。 */
  const selectTab = (target: PluginsMode, attempt = 0): void => {
    stopTabSelection()
    const tabs = win.document.querySelectorAll<HTMLElement>(
      '[data-plugin-header-part="tabs"] [role="tab"]',
    )
    const button = [...tabs].find((tab) => tab.id.endsWith(`-${target}`))
    if (button !== undefined) {
      if (button.getAttribute('aria-selected') !== 'true') button.click()
      return
    }
    if (attempt < 40) {
      tabTimer = win.setTimeout(() => selectTab(target, attempt + 1), 50)
      return
    }
    if (target === 'discover') {
      console.warn('[starhive-web-shell] 插件中心（发现）标签不存在：自定义插件索引组合包可能未启用')
    }
  }

  return {
    getSnapshot: () => mode,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    open(target) {
      const service = layout()
      if (service === undefined) return
      try {
        const nav = navigation()
        // openList 同时选中面板、切回「已安装」并复位到列表视图。
        if (nav !== undefined) nav.openList()
        else service.selectPanel(PLUGINS_PANEL)
      } catch (error) {
        console.error('[starhive-web-shell] 打开插件页失败', error)
        win.alert('插件页不可用：当前连接没有插件管理权限，或插件管理界面未加载。')
        return
      }
      setMode(target)
      if (target === 'discover') selectTab('discover')
      else stopTabSelection()
    },
    close() {
      stopTabSelection()
      setMode(null)
      try {
        layout()?.selectPanel('starhive')
      } catch (error) {
        console.error('[starhive-web-shell] 返回工作台失败', error)
      }
    },
    syncPanel(activePanelId) {
      if (activePanelId === PLUGINS_PANEL) {
        if (mode === null) setMode('installed')
        return
      }
      stopTabSelection()
      setMode(null)
    },
    dispose() {
      stopTabSelection()
      listeners.clear()
      delete win.document.documentElement.dataset[ROOT_ATTR]
    },
  }
}

const RAIL_ITEMS: readonly { mode: PluginsMode; label: string; icon: string }[] = [
  { mode: 'discover', label: '插件中心', icon: 'market' },
  { mode: 'installed', label: '插件管理', icon: 'plugin' },
]

/** 主 rail 上的两个插件入口。 */
export function PluginRailButtons({
  controller,
  active,
}: {
  controller: PluginsController
  active: PluginsMode | null
}) {
  return (
    <>
      {RAIL_ITEMS.map((item) => (
        <button
          key={item.mode}
          type="button"
          className="sh-rail-button"
          data-starhive-action={`open-plugins-${item.mode}`}
          title={item.label}
          aria-label={item.label}
          aria-pressed={active === item.mode}
          onClick={() => controller.open(item.mode)}
        >
          <Icon id={item.icon} size={20} />
        </button>
      ))}
    </>
  )
}

/** `shell.overlay` 占位：插件页在前台时显示的浮动副 rail。 */
export function createPluginsOverlay(controller: PluginsController) {
  return function StarhivePluginsOverlay() {
    const mode = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot)
    if (mode === null) return null
    return (
      <aside className="sh-shell sh-plugins-rail" data-starhive-plugins-rail aria-label="插件导航">
        <div className="sh-rail">
          <button
            type="button"
            className="sh-rail-button"
            data-starhive-action="close-plugins"
            title="返回工作台"
            aria-label="返回工作台"
            onClick={() => controller.close()}
          >
            <Icon id="back" size={20} />
          </button>
          <div className="sh-rail-divider" aria-hidden="true" />
          <PluginRailButtons controller={controller} active={mode} />
        </div>
      </aside>
    )
  }
}

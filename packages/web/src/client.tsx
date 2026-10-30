/**
 * starhive-web-shell — v3 layout for the DSH web client.
 *
 * The stock `ui-layout` root stays in place; no stock registration is removed.
 * This module only injects one keyed `main` entry (`key: 'starhive'`) and
 * always selects it. The keyed panel owns the whole product surface:
 *
 *   56px rail │ 25% (min 260px) conversation column │ four-view workspace
 *
 * The stock sidebar is collapsed through `layout.toggleSidebar()` and hidden by
 * scoped CSS; its registrations (sessions, settings, etc.) remain intact. The
 * stock conversation panel is never selected, but its `conversation.content`
 * factory is reused embedded inside the permanent conversation column. The old
 * overlay topbar and the lower terminal region are not registered: v3 has no
 * terminal entry (the web-term implementation stays in the bundle for P1).
 *
 * The bundle also registers `@starhive/web-icons`; this module requires it and
 * mounts it as a child plugin, keeping the icon entry free of shell imports.
 */
import * as icons from '@starhive/web-icons'
import type {
  ClientContext,
  ConnectionService,
  LayoutService,
  SessionsService,
  SlotComponentProps,
} from './client-context'
import { createStarhiveApi } from './api/client'
import { StarhivePanel } from './shell/AppShell'
import { StarhiveErrorBoundary } from './shell/ErrorBoundary'
import { createRouteStore, panelForRoute } from './shell/routes'
import { shellStyles } from './styles'

export const name = 'starhive-web-shell'

export const inject: string[] = ['slots', 'layout', 'sessions', 'connection']

export function apply(ctx: ClientContext): void {
  console.info('[starhive-web-shell] client apply() start')

  // Independent icon plugin: materialized from the same bundle registration,
  // then mounted as a child fiber so its own lifecycle/inject apply.
  ctx.plugin(icons)
  console.info('[starhive-web-shell] mounted child plugin starhive-web-icons')

  const connection = ctx.get('connection') as ConnectionService | undefined
  if (connection === undefined) {
    throw new Error('starhive-web-shell requires the stock "connection" service')
  }
  const sessions = ctx.get('sessions') as SessionsService | undefined
  if (sessions === undefined) {
    throw new Error('starhive-web-shell requires the stock "sessions" service')
  }
  const api = createStarhiveApi(connection.rpc)

  // Styles live on document.head, independent of any injected region: the
  // panel boundary may replace the panel with an error card.
  ctx.effect(() => {
    const existing = document.querySelector('style[data-starhive-styles="v3"]')
    if (existing !== null) return () => {}
    const tag = document.createElement('style')
    tag.dataset.starhiveStyles = 'v3'
    tag.textContent = shellStyles
    document.head.appendChild(tag)
    return () => tag.remove()
  }, 'starhive-web-shell: styles')

  const routeStore = createRouteStore(window)
  const layout = (): LayoutService | undefined => ctx.get('layout') as LayoutService | undefined

  const selectForRoute = (attempt = 0): void => {
    const service = layout()
    if (service === undefined) return
    const panel = panelForRoute(routeStore.getSnapshot())
    try {
      service.selectPanel(panel)
    } catch (error) {
      // The keyed main registration is injected asynchronously; retry briefly.
      if (attempt < 40) {
        window.setTimeout(() => selectForRoute(attempt + 1), 50)
        return
      }
      console.error('[starhive-web-shell] selectPanel failed', error)
    }
  }

  // v3 has no stock sidebar: collapse it once the layout frame is mounted.
  // CSS also hides `[data-slot="sidebar"]` so a re-expanded sidebar cannot
  // steal width from the rail + work grid.
  ctx.effect(() => {
    let timer: number | undefined
    let attempts = 0
    const collapse = (): void => {
      const service = layout()
      if (service?.toggleSidebar === undefined) return
      const frame = document.querySelector('[data-shell-overlay]')?.parentElement
      if (frame === null || frame === undefined) {
        if (attempts < 60) {
          attempts += 1
          timer = window.setTimeout(collapse, 100)
        }
        return
      }
      if (!frame.hasAttribute('data-sidebar-collapsed')) service.toggleSidebar()
    }
    timer = window.setTimeout(collapse, 100)
    return () => {
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, 'starhive-web-shell: collapse stock sidebar')

  ctx.effect(() => () => routeStore.dispose(), 'starhive-web-shell: hash routing')
  ctx.effect(
    () => routeStore.subscribe(() => selectForRoute()),
    'starhive-web-shell: route → layout',
  )

  const MainPanelSeat = (props: SlotComponentProps) => (
    <StarhiveErrorBoundary scope="工作台">
      <StarhivePanel
        {...props}
        routeStore={routeStore}
        api={api}
        sessions={sessions}
      />
    </StarhiveErrorBoundary>
  )

  // Keyed main entry: coexists with the stock main=conversation registration,
  // which stays registered but is never selected.
  ctx.effect(
    () =>
      ctx.slots.inject('main', function* () {
        yield ctx.slots.register(
          {
            name: 'main',
            key: 'starhive',
          },
          MainPanelSeat,
        )
        console.info('[starhive-web-shell] registered keyed main=starhive')
        selectForRoute()
      }),
    'starhive-web-shell: keyed main panel',
  )
}

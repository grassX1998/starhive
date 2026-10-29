/**
 * starhive-web-shell — R1 wiring for the DSH web client (M0).
 *
 * The stock `ui-layout` root stays in place. This module only injects:
 *   - a keyed `main` entry (`key: 'starhive'`) with its own child slots
 *     `starhive.upper` / `starhive.lower` (no stock child slots are declared);
 *   - a topbar into the stock `shell.overlay` list slot.
 *
 * Hash routes decide whether `ctx.layout.selectPanel(null)` returns to the
 * stock conversation or selects the starhive panel. Only `null` and
 * `'starhive'` are ever passed to `selectPanel` (unregistered keys throw).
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
import { LowerRegion, StarhivePanel, TopBar, UpperRegion } from './shell/AppShell'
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
  // topbar boundary may replace the topbar with an error card.
  ctx.effect(() => {
    const existing = document.querySelector('style[data-starhive-styles="m0-r1"]')
    if (existing !== null) return () => {}
    const tag = document.createElement('style')
    tag.dataset.starhiveStyles = 'm0-r1'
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
      if (panel !== null && attempt < 40) {
        window.setTimeout(() => selectForRoute(attempt + 1), 50)
        return
      }
      console.error('[starhive-web-shell] selectPanel failed', error)
    }
  }

  ctx.effect(() => () => routeStore.dispose(), 'starhive-web-shell: hash routing')
  ctx.effect(
    () => routeStore.subscribe(() => selectForRoute()),
    'starhive-web-shell: route → layout',
  )

  const MainPanelSeat = (props: SlotComponentProps) => (
    <StarhivePanel {...props} routeStore={routeStore} />
  )
  const UpperSeat = (props: SlotComponentProps) => (
    <UpperRegion
      routeStore={routeStore}
      api={api}
      sessions={sessions}
      renderFactorySlot={props.renderFactorySlot}
    />
  )
  const LowerSeat = () => <LowerRegion api={api} />
  const TopBarSeat = () => (
    <StarhiveErrorBoundary scope="顶栏"><TopBar routeStore={routeStore} /></StarhiveErrorBoundary>
  )

  // Keyed main entry: coexists with the stock main=conversation registration.
  ctx.effect(
    () =>
      ctx.slots.inject('main', function* () {
        yield ctx.slots.register(
          {
            name: 'main',
            key: 'starhive',
            children: {
              'starhive.upper': { kind: 'single', scope: 'session-maybe' },
              'starhive.lower': { kind: 'single', scope: 'root' },
            },
          },
          MainPanelSeat,
        )
        console.info('[starhive-web-shell] registered keyed main=starhive')
        selectForRoute()
      }),
    'starhive-web-shell: keyed main panel',
  )

  // Occupants of the panel's own child slots.
  ctx.effect(
    () =>
      ctx.slots.inject('starhive.upper', () =>
        ctx.slots.register({ name: 'starhive.upper' }, UpperSeat),
      ),
    'starhive-web-shell: upper region',
  )
  ctx.effect(
    () =>
      ctx.slots.inject('starhive.lower', () =>
        ctx.slots.register({ name: 'starhive.lower' }, LowerSeat),
      ),
    'starhive-web-shell: lower region',
  )

  // Topbar in the stock overlay list slot.
  ctx.effect(
    () =>
      ctx.slots.inject('shell.overlay', function* () {
        yield ctx.slots.register(
          { name: 'shell.overlay', id: 'starhive-topbar', order: 100 },
          TopBarSeat,
        )
        console.info('[starhive-web-shell] registered shell.overlay topbar')
      }),
    'starhive-web-shell: overlay topbar',
  )
}

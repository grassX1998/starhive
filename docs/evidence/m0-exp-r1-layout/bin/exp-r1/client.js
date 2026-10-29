/**
 * M0 experiment client entry (one-off, not a product artifact).
 *
 * Proves the R1 injection route against the stock DSH layout:
 *   - keep the stock root (ui-layout), register a keyed main entry `starhive`
 *   - register a topbar into the list slot `shell.overlay`
 *   - inside the starhive main panel, render the stock Conversation body via
 *     the public `conversation.content` slot factory (embedded variant), and a
 *     placeholder terminal region in the same screen (E2 layout admission).
 *
 * Plain React.createElement on purpose: no build step, so the evidence bundle
 * stays self-contained and auditable.
 */
window.__ModuleLoader__.load({
  id: '@starhive/m0-exp-r1',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    const React = require('react')
    const h = React.createElement

    const TAG = '[m0-exp-r1]'
    const inject = ['slots', 'layout', 'sessions']

    /** Local slot component: the stock transcript view (chat). */
    function ViewSeat(props) {
      return props.renderSlot('conversation.session', { view: 'chat' })
    }

    /** Upper region: stock Conversation body, embedded variant (same path ui-subagent uses). */
    function UpperRegion(props) {
      const stock = props.renderFactorySlot(
        'conversation.content',
        { variant: 'embedded', phase: 'active', hero: false },
        { slots: { views: ViewSeat } },
      )
      return h(
        'div',
        {
          'data-m0exp': 'upper',
          style: {
            flex: '1 1 65%',
            minHeight: 0,
            overflow: 'hidden',
            borderBottom: '2px solid #334155',
            position: 'relative',
          },
        },
        stock,
      )
    }

    /** Lower region: placeholder terminal seat (real web-term arrives later). */
    function LowerRegion() {
      return h(
        'div',
        {
          'data-m0exp': 'lower',
          'data-m0exp-terminal-placeholder': '1',
          style: {
            flex: '0 0 35%',
            minHeight: 0,
            overflow: 'auto',
            background: '#020617',
            color: '#7dd3fc',
            font: '12px/1.6 ui-monospace, SFMono-Regular, Menlo, monospace',
            padding: '10px 14px',
          },
        },
        h('div', { 'data-m0exp': 'terminal' }, '$ starhive placeholder terminal'),
        h('div', null, '下区终端占位 · upper = stock conversation.content (embedded)'),
      )
    }

    /** Keyed main=starhive occupant. Declares its own children, never stock slots. */
    function MainPanel(props) {
      return h(
        'div',
        {
          'data-m0exp': 'panel',
          'data-m0exp-panel': 'starhive',
          style: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 },
        },
        props.renderSlot('m0exp.upper', {}),
        props.renderSlot('m0exp.lower', {}),
      )
    }

    /** shell.overlay (list) entry: a top strip with panel switches. */
    function TopBar(props) {
      const button = (id, label, panelId) =>
        h(
          'button',
          {
            type: 'button',
            'data-m0exp': id,
            onClick: () => props.selectPanel(panelId),
            style: {
              pointerEvents: 'auto',
              cursor: 'pointer',
              border: '1px solid #475569',
              borderRadius: 6,
              background: '#1e293b',
              color: '#e2e8f0',
              font: '12px system-ui, sans-serif',
              padding: '4px 10px',
            },
          },
          label,
        )
      return h(
        'div',
        {
          'data-m0exp': 'topbar',
          style: {
            position: 'absolute',
            top: 0,
            left: 0,
            right: 0,
            height: 44,
            boxSizing: 'border-box',
            display: 'flex',
            alignItems: 'center',
            gap: 12,
            padding: '0 16px',
            background: '#0f172a',
            color: '#e2e8f0',
            borderBottom: '1px solid #334155',
            font: '13px system-ui, sans-serif',
            zIndex: 30,
          },
        },
        h('strong', { style: { color: '#38bdf8' } }, 'starhive M0 · R1 注入实验'),
        h('span', { style: { color: '#94a3b8' } }, 'stock root + keyed main + shell.overlay'),
        h('span', { style: { flex: 1 } }),
        button('tab-starhive', 'starhive 面板', 'starhive'),
        button('tab-conversation', 'stock 对话', null),
      )
    }

    function apply(ctx) {
      console.info(TAG, 'client apply() start')
      const slots = ctx.slots

      // A real session for the embedded stock Conversation. `mainView` is the
      // stock source label used by the main conversation selection.
      ctx.effect(() => {
        let reference
        let retaining = false
        const pick = () => {
          // retain() publishes a list mutation, which re-enters this subscriber
          // synchronously before it returns; guard the re-entrancy.
          if (reference !== undefined || retaining) return
          const list = ctx.sessions.list.getSnapshot()
          if (list.phase !== 'ready' || list.ids.length === 0) return
          retaining = true
          try {
            reference = ctx.sessions.retain(list.ids[0], { source: 'mainView' })
            console.info(TAG, 'retained session', list.ids[0])
          } finally {
            retaining = false
          }
        }
        const off = ctx.sessions.list.subscribe(pick)
        pick()
        return () => {
          off()
          reference?.release()
        }
      }, 'm0-exp-r1: retain session')

      // Keyed main entry: coexist with stock main=conversation.
      ctx.effect(
        () =>
          ctx.slots.inject('main', function* () {
            yield slots.register(
              {
                name: 'main',
                key: 'starhive',
                children: {
                  'm0exp.upper': { kind: 'single', scope: 'session-maybe' },
                  'm0exp.lower': { kind: 'single', scope: 'root' },
                },
              },
              MainPanel,
            )
            console.info(TAG, 'registered keyed main entry starhive')
          }),
        'm0-exp-r1: main panel',
      )

      // Components for the panel's own declared child slots.
      ctx.effect(
        () =>
          ctx.slots.inject('m0exp.upper', () =>
            ctx.slots.register({ name: 'm0exp.upper' }, UpperRegion),
          ),
        'm0-exp-r1: upper region',
      )
      ctx.effect(
        () =>
          ctx.slots.inject('m0exp.lower', () =>
            ctx.slots.register({ name: 'm0exp.lower' }, LowerRegion),
          ),
        'm0-exp-r1: lower region',
      )

      // Topbar injection into the stock overlay layer.
      ctx.effect(
        () =>
          ctx.slots.inject('shell.overlay', function* () {
            yield slots.register(
              {
                name: 'shell.overlay',
                id: 'm0exp-topbar',
                order: 100,
                inject: () => ({
                  selectPanel: (id) => {
                    const layout = ctx.get('layout')
                    if (layout === undefined) throw new Error('layout service unavailable')
                    layout.selectPanel(id)
                  },
                }),
              },
              TopBar,
            )
            console.info(TAG, 'registered shell.overlay topbar')
          }),
        'm0-exp-r1: overlay topbar',
      )

      // Deterministic headless switch: ?m0exp=starhive selects our keyed panel.
      const mode = new URLSearchParams(window.location.search).get('m0exp')
      if (mode === 'starhive') {
        let tries = 0
        const timer = setInterval(() => {
          try {
            ctx.get('layout').selectPanel('starhive')
            clearInterval(timer)
            console.info(TAG, 'selected main=starhive')
          } catch (error) {
            tries += 1
            if (tries >= 50) {
              clearInterval(timer)
              console.error(TAG, 'selectPanel(starhive) failed', error)
            }
          }
        }, 100)
        ctx.effect(() => () => clearInterval(timer), 'm0-exp-r1: auto-select timer')
      }
    }

    exports.inject = inject
    exports.apply = apply
    return module.exports
  },
})

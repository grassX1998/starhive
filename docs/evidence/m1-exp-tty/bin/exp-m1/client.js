/**
 * M1 experiment client entry (one-off, not a product artifact).
 *
 * Same-screen layout proof:
 *   - keyed main entry `starhive` on the stock root
 *   - upper: stock Conversation body via the `conversation.content` factory
 *     (`variant:"embedded"`), the reusable unit established by M0 E2
 *   - lower: real xterm.js terminal wired to bin/tty-bridge.mjs over WS
 *
 * xterm assets are vendored under ../../vendor and served by the experiment
 * bridge; this is allowed for a one-off experiment (see vendor/SOURCE.json).
 *
 * Plain React.createElement throughout, no build step.
 */
window.__ModuleLoader__.load({
  id: '@starhive/m1-exp-tty',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    const React = require('react')
    const h = React.createElement

    const TAG = '[m1-exp-tty]'
    const query = new URLSearchParams(window.location.search)
    const bridgeBase = (query.get('m1bridge') || 'http://127.0.0.1:3099').replace(/\/+$/, '')
    const wsUrl = `${bridgeBase.replace(/^http/, 'ws')}/ws`

    const probe = (window.__m1exp = {
      ready: false,
      status: 'idle',
      streamId: null,
      generation: null,
      frameCount: 0,
      snapshotCount: 0,
      connectCount: 0,
      errors: [],
      bridgeBase,
      wsUrl,
      term: null,
      getText() {
        const term = probe.term
        if (term === null) return ''
        const buffer = term.buffer.active
        const lines = []
        for (let i = 0; i < buffer.length; i += 1) {
          const line = buffer.getLine(i)
          lines.push(line ? line.translateToString(true) : '')
        }
        return lines.join('\n')
      },
      sendInput(text) {
        probe.rawSocket?.send(JSON.stringify({ type: 'input', data: text }))
      },
      reconnect() {
        try {
          probe.rawSocket?.close()
        } catch {
          /* ignore */
        }
        probe.connectFn?.()
      },
      stats() {
        return {
          status: probe.status,
          ready: probe.ready,
          streamId: probe.streamId,
          generation: probe.generation,
          frameCount: probe.frameCount,
          snapshotCount: probe.snapshotCount,
          connectCount: probe.connectCount,
          errors: probe.errors.slice(),
          textLength: probe.getText().length,
        }
      },
    })

    // ------------------------------------------------------------------ assets
    let assetPromise = null
    function loadStyles() {
      if (document.querySelector('link[data-m1exp-xterm-css]')) return
      const link = document.createElement('link')
      link.rel = 'stylesheet'
      link.href = `${bridgeBase}/vendor/xterm.css`
      link.setAttribute('data-m1exp-xterm-css', '1')
      document.head.appendChild(link)
    }
    function loadScript(src) {
      return new Promise((resolve, reject) => {
        const existing = document.querySelector(`script[data-m1exp-src="${src}"]`)
        if (existing) {
          if (existing.dataset.loaded === '1') resolve()
          else {
            existing.addEventListener('load', () => resolve())
            existing.addEventListener('error', () => reject(new Error(`failed: ${src}`)))
          }
          return
        }
        const script = document.createElement('script')
        script.src = src
        script.async = false
        script.setAttribute('data-m1exp-src', src)
        script.addEventListener('load', () => {
          script.dataset.loaded = '1'
          resolve()
        })
        script.addEventListener('error', () => reject(new Error(`failed: ${src}`)))
        document.head.appendChild(script)
      })
    }
    function ensureAssets() {
      if (window.Terminal && window.FitAddon) return Promise.resolve()
      if (assetPromise) return assetPromise
      loadStyles()
      assetPromise = loadScript(`${bridgeBase}/vendor/xterm.js`).then(() =>
        loadScript(`${bridgeBase}/vendor/addon-fit.js`),
      )
      return assetPromise
    }

    // ------------------------------------------------------------------ terminal
    function TerminalRegion() {
      const ref = React.useRef(null)
      React.useEffect(() => {
        const element = ref.current
        if (!element) return undefined
        let disposed = false
        let term = null
        let fit = null
        let socket = null
        let observer = null
        let fitTimer = null

        const doFit = () => {
          if (disposed || term === null) return
          try {
            fit?.fit()
          } catch {
            /* hidden panel / zero size */
          }
          if (socket !== null && socket.readyState === 1) {
            socket.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }))
          }
        }

        const requestSnapshot = () => {
          if (socket !== null && socket.readyState === 1) {
            socket.send(JSON.stringify({ type: 'snapshot' }))
          }
        }

        const connect = () => {
          if (disposed) return
          probe.status = 'connecting'
          const ws = new WebSocket(wsUrl)
          socket = ws
          probe.rawSocket = ws
          probe.connectCount += 1
          ws.addEventListener('open', () => {
            probe.status = 'open'
            doFit()
            setTimeout(() => {
              if (!disposed) requestSnapshot()
            }, 250)
          })
          ws.addEventListener('message', (event) => {
            let message
            try {
              message = JSON.parse(event.data)
            } catch {
              probe.errors.push('bad bridge message')
              return
            }
            if (message.type === 'hello') {
              probe.ready = true
              probe.streamId = message.streamId
              probe.generation = message.generation
            } else if (message.type === 'snapshot') {
              probe.snapshotCount += 1
              if (term !== null) {
                term.reset()
                term.write(message.data)
              }
            } else if (message.type === 'output') {
              probe.frameCount += 1
              term?.write(message.data)
            } else if (message.type === 'exit') {
              probe.status = 'tmux-exit'
              term?.write(`\r\n[bridge] session ended: ${message.reason || '(no reason)'}`)
            }
          })
          ws.addEventListener('error', () => {
            probe.status = 'ws-error'
            probe.errors.push('ws error')
          })
          ws.addEventListener('close', () => {
            if (!disposed && probe.status !== 'closing') probe.status = 'closed'
          })
        }

        probe.connectFn = connect

        ensureAssets()
          .then(() => {
            if (disposed) return
            term = new window.Terminal({
              convertEol: false,
              cursorBlink: true,
              fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
              fontSize: 13,
              lineHeight: 1.15,
              scrollback: 2000,
              theme: {
                background: '#020617',
                foreground: '#e2e8f0',
                cursor: '#38bdf8',
                selectionBackground: '#334155',
              },
            })
            probe.term = term
            fit = new window.FitAddon.FitAddon()
            term.loadAddon(fit)
            term.open(element)
            term.onData((data) => {
              if (socket !== null && socket.readyState === 1) {
                socket.send(JSON.stringify({ type: 'input', data }))
              }
            })
            observer = new ResizeObserver(() => {
              clearTimeout(fitTimer)
              fitTimer = setTimeout(doFit, 80)
            })
            observer.observe(element)
            doFit()
            connect()
          })
          .catch((error) => {
            probe.status = 'asset-error'
            probe.errors.push(String(error))
            console.info(TAG, 'xterm asset load failed', String(error))
          })

        return () => {
          disposed = true
          clearTimeout(fitTimer)
          observer?.disconnect()
          try {
            socket?.close()
          } catch {
            /* ignore */
          }
          try {
            term?.dispose()
          } catch {
            /* ignore */
          }
          probe.term = null
          probe.rawSocket = null
          probe.connectFn = null
        }
      }, [])

      return h(
        'div',
        {
          'data-m1exp': 'terminal',
          style: {
            position: 'relative',
            width: '100%',
            height: '100%',
            minHeight: 0,
            background: '#020617',
            padding: '6px 8px',
            boxSizing: 'border-box',
          },
        },
        h('div', { ref, style: { width: '100%', height: '100%' } }),
      )
    }

    // ------------------------------------------------------------------ layout
    const inject = ['slots', 'layout', 'sessions']

    function ViewSeat(props) {
      return props.renderSlot('conversation.session', { view: 'chat' })
    }

    /** Upper: stock Conversation body, embedded variant (M0 E2 reusable unit). */
    function UpperRegion(props) {
      const stock = props.renderFactorySlot(
        'conversation.content',
        { variant: 'embedded', phase: 'active', hero: false },
        { slots: { views: ViewSeat } },
      )
      return h(
        'div',
        {
          'data-m1exp': 'upper',
          style: {
            flex: '1 1 62%',
            minHeight: 0,
            overflow: 'hidden',
            borderBottom: '2px solid #334155',
            position: 'relative',
          },
        },
        stock,
      )
    }

    function LowerRegion() {
      return h(
        'div',
        {
          'data-m1exp': 'lower',
          style: {
            flex: '0 0 38%',
            minHeight: 0,
            display: 'flex',
            flexDirection: 'column',
            background: '#020617',
          },
        },
        h(
          'div',
          {
            'data-m1exp': 'terminal-header',
            style: {
              flex: '0 0 auto',
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              padding: '4px 10px',
              borderBottom: '1px solid #1e293b',
              color: '#7dd3fc',
              font: '11px ui-monospace, SFMono-Regular, Menlo, monospace',
              background: '#0b1220',
            },
          },
          h('span', { 'data-m1exp': 'status-dot' }, '●'),
          h('span', null, 'web-term · xterm.js → tmux control mode'),
          h('span', { style: { flex: 1 } }),
          h('span', { 'data-m1exp': 'bridge-url' }, bridgeBase),
        ),
        h(
          'div',
          { style: { flex: '1 1 auto', minHeight: 0 } },
          h(TerminalRegion, null),
        ),
      )
    }

    function MainPanel(props) {
      return h(
        'div',
        {
          'data-m1exp': 'panel',
          'data-m1exp-panel': 'starhive',
          style: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 },
        },
        props.renderSlot('m1exp.upper', {}),
        props.renderSlot('m1exp.lower', {}),
      )
    }

    function TopBar() {
      return h(
        'div',
        {
          'data-m1exp': 'topbar',
          style: {
            position: 'absolute',
            top: 0,
            left: 0,
            right: 0,
            height: 40,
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
        h('strong', { style: { color: '#38bdf8' } }, 'starhive M1 · tty 实验'),
        h('span', { style: { color: '#94a3b8' } }, 'upper: stock conversation · lower: xterm + tmux -C'),
      )
    }

    function apply(ctx) {
      console.info(TAG, 'client apply() start', { bridgeBase, wsUrl })
      const slots = ctx.slots

      ctx.effect(() => {
        let reference
        let retaining = false
        const pick = () => {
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
      }, 'm1-exp-tty: retain session')

      ctx.effect(
        () =>
          ctx.slots.inject('main', function* () {
            yield slots.register(
              {
                name: 'main',
                key: 'starhive',
                children: {
                  'm1exp.upper': { kind: 'single', scope: 'session-maybe' },
                  'm1exp.lower': { kind: 'single', scope: 'root' },
                },
              },
              MainPanel,
            )
            console.info(TAG, 'registered keyed main entry starhive')
          }),
        'm1-exp-tty: main panel',
      )

      ctx.effect(
        () =>
          ctx.slots.inject('m1exp.upper', () =>
            ctx.slots.register({ name: 'm1exp.upper' }, UpperRegion),
          ),
        'm1-exp-tty: upper region',
      )
      ctx.effect(
        () =>
          ctx.slots.inject('m1exp.lower', () =>
            ctx.slots.register({ name: 'm1exp.lower' }, LowerRegion),
          ),
        'm1-exp-tty: lower region',
      )

      ctx.effect(
        () =>
          ctx.slots.inject('shell.overlay', function* () {
            yield slots.register(
              { name: 'shell.overlay', id: 'm1exp-topbar', order: 100 },
              TopBar,
            )
            console.info(TAG, 'registered shell.overlay topbar')
          }),
        'm1-exp-tty: overlay topbar',
      )

      const mode = new URLSearchParams(window.location.search).get('m1exp')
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
              console.info(TAG, 'selectPanel(starhive) failed', String(error))
            }
          }
        }, 100)
        ctx.effect(() => () => clearInterval(timer), 'm1-exp-tty: auto-select timer')
      }
    }

    exports.inject = inject
    exports.apply = apply
    return module.exports
  },
})

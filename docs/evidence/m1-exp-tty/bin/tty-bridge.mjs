#!/usr/bin/env node
/**
 * M1 tty experiment bridge (one-off, not product code).
 *
 * Owns one tmux control-mode client and exposes it to the browser:
 *   - GET /health                      bridge + tmux state, frame stats
 *   - GET /vendor/{xterm.js,css,fit}   one-off vendored xterm assets
 *   - WS  /ws                          terminal stream
 *
 * Browser -> bridge:
 *   {type:"input", data:"..."}         literal text / key escape sequences
 *   {type:"key", key:"Enter"}          named key
 *   {type:"resize", cols, rows}
 *   {type:"snapshot"}                  ask for a reset snapshot
 *
 * Bridge -> browser:
 *   {type:"hello", streamId, generation, paneId}
 *   {type:"snapshot", seq, data, ...}  full screen / recent history with ANSI
 *   {type:"output", streamId, generation, paneId, seq, data}
 *   {type:"exit", reason}
 *
 * Frame design under test: streamId/sessionGeneration/paneId + monotonic seq,
 * a reset+snapshot on attach, and a per-client attach queue so frames already
 * folded into the snapshot are dropped (seq <= snapshot.seq) and later frames
 * are flushed in order.
 *
 * Usage: node tty-bridge.mjs --port 3099 [--socket m1exp-...] [--session m1exp]
 */
import http from 'node:http'
import { spawn, execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { dirname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'
import { TmuxControlParser, quoteTmuxArgument } from './tmux-control-parser.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const VENDOR_DIR = join(HERE, '..', 'vendor')
const ROOT = join(HERE, '..', '..', '..', '..')

const argv = process.argv.slice(2)
const opts = { port: 3099, socket: null, session: 'm1exp', host: '127.0.0.1' }
while (argv.length) {
  const flag = argv.shift()
  const value = argv.shift()
  if (flag === '--port') opts.port = Number(value)
  else if (flag === '--socket') opts.socket = value
  else if (flag === '--session') opts.session = value
  else if (flag === '--host') opts.host = value
  else {
    console.error(`unknown flag: ${flag}`)
    process.exit(2)
  }
}
const SOCKET = opts.socket ?? `m1exp-bridge-${process.pid}`

// Reuse the workspace's installed `ws` (transitive dev dep) for this one-off.
function loadWs() {
  const require = createRequire(join(ROOT, 'package.json'))
  const pnpmDir = join(ROOT, 'node_modules', '.pnpm')
  const candidates = readdirSync(pnpmDir)
    .filter((name) => /^ws@\d/.test(name))
    .sort()
  if (candidates.length === 0) throw new Error('no ws package found under node_modules/.pnpm')
  return require(join(pnpmDir, candidates[candidates.length - 1], 'node_modules', 'ws'))
}
const WebSocket = loadWs()
const { WebSocketServer } = WebSocket

const log = (...parts) => {
  console.log(`${new Date().toISOString()} ${parts.join(' ')}`)
}

const state = {
  ready: false,
  generation: 1,
  sessionId: null,
  paneId: null,
  clients: new Set(),
  seq: 0,
  snapshotSeq: 0,
  frames: 0,
  outputBytes: 0,
  snapshots: 0,
  inputCommands: 0,
  inputBytes: 0,
  maxBufferedAmount: 0,
  backpressureWarnings: 0,
  lastNotification: null,
  exitReason: null,
  startedAt: new Date().toISOString(),
}

const clientRefs = new Set() // { ws, attaching, queue }
const pendingCommands = []

function tmuxKillServer() {
  try {
    execFileSync('tmux', ['-L', SOCKET, 'kill-server'], { stdio: 'ignore' })
  } catch {
    /* already gone */
  }
}

tmuxKillServer()
const control = spawn(
  'tmux',
  [
    '-u',
    '-L',
    SOCKET,
    '-f',
    '/dev/null',
    '-C',
    'new-session',
    '-s',
    opts.session,
    '-x',
    '120',
    '-y',
    '30',
    'env PS1="m1exp$ " bash --noprofile --norc -i',
  ],
  { stdio: ['pipe', 'pipe', 'pipe'] },
)

let parseError = null
const parser = new TmuxControlParser({
  onNotification(notification) {
    state.lastNotification = notification.raw
    if (notification.type === 'exit') {
      state.ready = false
      state.exitReason = notification.args.join(' ')
      broadcast({ type: 'exit', reason: state.exitReason })
      log('tmux exit notification', JSON.stringify(notification.raw))
    }
  },
  onOutput({ paneId, data }) {
    state.seq += 1
    state.frames += 1
    state.outputBytes += Buffer.byteLength(data)
    broadcast({
      type: 'output',
      streamId: streamId(),
      generation: state.generation,
      paneId,
      seq: state.seq,
      data,
    })
  },
})
parser.write = (line) => control.stdin.write(`${line}\n`)

control.stdout.on('data', (chunk) => {
  try {
    parser.feed(chunk)
  } catch (error) {
    parseError = error.stack ?? String(error)
    log('parser error', parseError)
  }
})
control.stderr.setEncoding('utf8')
control.stderr.on('data', (chunk) => log('tmux stderr', JSON.stringify(chunk)))
control.on('close', (code, signal) => {
  state.ready = false
  broadcast({ type: 'exit', reason: `control-close:${code ?? signal}` })
  log('control client closed', code, signal)
})

function streamId() {
  return `tty:${state.sessionId ?? '?'}:${state.paneId ?? '?'}`
}

function command(line, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`bridge command timeout: ${line}`)), timeoutMs)
    timer.unref?.()
    parser.sendCommand(line).then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

function sendFrame(ref, frame) {
  const { ws } = ref
  if (ws.readyState !== WebSocket.OPEN) return
  ws.send(JSON.stringify(frame))
  if (ws.bufferedAmount > state.maxBufferedAmount) state.maxBufferedAmount = ws.bufferedAmount
  if (ws.bufferedAmount > 4 * 1024 * 1024) state.backpressureWarnings += 1
}

function broadcast(frame) {
  for (const ref of clientRefs) {
    if (ref.attaching) {
      ref.queue.push(frame)
      continue
    }
    sendFrame(ref, frame)
  }
}

async function captureSnapshot({ history = 500 } = {}) {
  const seqAtRequest = state.seq
  const args = ['capture-pane', '-p', '-e', '-t', state.paneId]
  if (history > 0) args.push('-S', `-${history}`)
  const raw = await command(args.join(' '))
  const lines = raw.split('\n')
  // capture-pane pads the visible pane with blank lines; drop trailing blanks.
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  const text = lines.join('\n')
  const data = text.replace(/\n/g, '\r\n')
  return {
    data,
    lines: lines.length,
    bytes: Buffer.byteLength(data),
    historyLines: history,
    seq: seqAtRequest,
    seqAtCompletion: state.seq,
    windowFrames: state.seq - seqAtRequest,
  }
}

async function attachClient(ref) {
  ref.attaching = true
  sendFrame(ref, {
    type: 'hello',
    streamId: streamId(),
    generation: state.generation,
    paneId: state.paneId,
    cols: 120,
    rows: 30,
  })
  const snapshot = await captureSnapshot()
  state.snapshots += 1
  const snapshotSeq = snapshot.seq
  sendFrame(ref, {
    type: 'snapshot',
    streamId: streamId(),
    generation: state.generation,
    paneId: state.paneId,
    seq: snapshotSeq,
    ...snapshot,
  })
  ref.attaching = false
  const queued = ref.queue
  ref.queue = []
  let flushed = 0
  let dropped = 0
  for (const frame of queued) {
    if (frame.type === 'output' && frame.seq <= snapshotSeq) {
      dropped += 1
      continue
    }
    sendFrame(ref, frame)
    flushed += 1
  }
  log(
    'client attached',
    JSON.stringify({ snapshotSeq, snapshotLines: snapshot.lines, queued: queued.length, flushed, dropped }),
  )
}

const KEY_SEQUENCES = [
  ['\x1b[A', 'Up'],
  ['\x1b[B', 'Down'],
  ['\x1b[C', 'Right'],
  ['\x1b[D', 'Left'],
  ['\x1b[H', 'Home'],
  ['\x1b[F', 'End'],
  ['\x1b[3~', 'DC'],
  ['\x1b[2~', 'IC'],
]
const SINGLE_KEYS = new Map([
  ['\r', 'Enter'],
  ['\n', 'Enter'],
  ['\x7f', 'BSpace'],
  ['\x08', 'BSpace'],
  ['\x03', 'C-c'],
  ['\x04', 'C-d'],
  ['\x1b', 'Escape'],
  ['\t', 'Tab'],
])

async function sendLiteral(text) {
  if (text.length === 0) return
  await command(`send-keys -t ${state.paneId} -l -- ${quoteTmuxArgument(text)}`)
  state.inputCommands += 1
  state.inputBytes += Buffer.byteLength(text)
}

async function sendNamedKey(key) {
  const allowed = new Set([
    'Enter',
    'BSpace',
    'Tab',
    'Escape',
    'Up',
    'Down',
    'Left',
    'Right',
    'Home',
    'End',
    'DC',
    'IC',
    'C-c',
    'C-d',
  ])
  if (!allowed.has(key)) throw new Error(`key not whitelisted: ${key}`)
  await command(`send-keys -t ${state.paneId} ${key}`)
  state.inputCommands += 1
}

async function handleInput(data) {
  let literal = ''
  const flush = async () => {
    if (literal.length > 0) {
      await sendLiteral(literal)
      literal = ''
    }
  }
  for (let i = 0; i < data.length; ) {
    const pair = KEY_SEQUENCES.find(([sequence]) => data.startsWith(sequence, i))
    if (pair) {
      await flush()
      await sendNamedKey(pair[1])
      i += pair[0].length
      continue
    }
    const char = data[i]
    const named = SINGLE_KEYS.get(char)
    if (named !== undefined) {
      await flush()
      await sendNamedKey(named)
      i += 1
      continue
    }
    literal += char
    i += 1
  }
  await flush()
}

async function resize(cols, rows) {
  const c = Math.max(20, Math.min(400, Number(cols) || 120))
  const r = Math.max(5, Math.min(200, Number(rows) || 30))
  await command(`refresh-client -C ${c}x${r}`)
  log('resized client', `${c}x${r}`)
}

// ------------------------------------------------------------------ HTTP + WS
const MIME = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
}

function health() {
  return {
    ready: state.ready,
    generation: state.generation,
    sessionId: state.sessionId,
    paneId: state.paneId,
    streamId: streamId(),
    clients: clientRefs.size,
    seq: state.seq,
    snapshots: state.snapshots,
    frames: state.frames,
    outputBytes: state.outputBytes,
    inputCommands: state.inputCommands,
    inputBytes: state.inputBytes,
    maxBufferedAmount: state.maxBufferedAmount,
    backpressureWarnings: state.backpressureWarnings,
    lastNotification: state.lastNotification,
    exitReason: state.exitReason,
    parserCounts: parser.counts,
    parseError,
    startedAt: state.startedAt,
    socket: SOCKET,
    tmuxPid: control.pid,
  }
}

const server = http.createServer((request, response) => {
  const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`)
  const headers = {
    'access-control-allow-origin': '*',
    'cache-control': 'no-store',
  }
  if (url.pathname === '/health') {
    response.writeHead(200, { ...headers, 'content-type': MIME['.json'] })
    response.end(JSON.stringify(health(), null, 2))
    return
  }
  if (url.pathname.startsWith('/vendor/')) {
    const relative = normalize(url.pathname.slice('/vendor/'.length))
    const file = join(VENDOR_DIR, relative)
    if (!file.startsWith(VENDOR_DIR) || !existsSync(file)) {
      response.writeHead(404, headers)
      response.end('not found')
      return
    }
    const type = MIME[file.slice(file.lastIndexOf('.'))] ?? 'application/octet-stream'
    response.writeHead(200, { ...headers, 'content-type': type })
    response.end(readFileSync(file))
    return
  }
  response.writeHead(200, { ...headers, 'content-type': 'text/plain; charset=utf-8' })
  response.end('starhive M1 tty experiment bridge\nendpoints: /health /vendor/* /ws\n')
})

const wss = new WebSocketServer({ server, path: '/ws' })
wss.on('connection', (ws) => {
  const ref = { ws, attaching: true, queue: [] }
  clientRefs.add(ref)
  log('ws connection', JSON.stringify({ clients: clientRefs.size }))
  ws.on('message', (raw) => {
    let message
    try {
      message = JSON.parse(String(raw))
    } catch {
      log('bad ws message')
      return
    }
    const run = async () => {
      if (message.type === 'input') await handleInput(String(message.data ?? ''))
      else if (message.type === 'key') await sendNamedKey(String(message.key ?? ''))
      else if (message.type === 'resize') await resize(message.cols, message.rows)
      else if (message.type === 'snapshot') {
        const snapshot = await captureSnapshot()
        state.snapshots += 1
        sendFrame(ref, {
          type: 'snapshot',
          streamId: streamId(),
          generation: state.generation,
          paneId: state.paneId,
          seq: snapshot.seq,
          ...snapshot,
        })
      } else log('unknown ws message type', JSON.stringify(message.type))
    }
    run().catch((error) => log('ws message error', error.message))
  })
  ws.on('close', () => {
    clientRefs.delete(ref)
    log('ws closed', JSON.stringify({ clients: clientRefs.size }))
  })
  attachClient(ref).catch((error) => log('attach failed', error.stack ?? String(error)))
})

async function boot() {
  const deadline = Date.now() + 15000
  while (Date.now() < deadline) {
    if (parser.notifications.some((notification) => notification.type === 'session-changed')) break
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  if (!parser.notifications.some((notification) => notification.type === 'session-changed')) {
    throw new Error('tmux control client never reported %session-changed')
  }
  const identity = await command(
    "display-message -p '#{session_id} #{pane_id} #{pane_width}x#{pane_height}'",
  )
  const [sessionId, paneId] = identity.split(' ')
  state.sessionId = sessionId
  state.paneId = paneId
  state.ready = true
  log('bridge ready', JSON.stringify({ sessionId, paneId, streamId: streamId(), socket: SOCKET }))
}

server.listen(opts.port, opts.host, () => {
  log('http listening', `http://${opts.host}:${opts.port}`)
  boot().catch((error) => {
    log('boot failed', error.stack ?? String(error))
    process.exitCode = 1
    shutdown()
  })
})

let shuttingDown = false
function shutdown(code = 0) {
  if (shuttingDown) return
  shuttingDown = true
  try {
    wss.close()
  } catch {
    /* ignore */
  }
  try {
    control.kill('SIGTERM')
  } catch {
    /* ignore */
  }
  tmuxKillServer()
  server.close(() => process.exit(code))
  setTimeout(() => process.exit(code), 1500).unref?.()
}

process.on('SIGTERM', () => shutdown(0))
process.on('SIGINT', () => shutdown(0))

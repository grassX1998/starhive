#!/usr/bin/env node
/**
 * M1 experiment goal 1: tmux control-mode decoding evidence (one-off).
 *
 * Spawns `tmux -C` on its own socket (-L), drives a pane with send-keys, and
 * checks:
 *   1. pane output stream tracking + alignment with `capture-pane -p`
 *   2. send-keys injection is echoed and executed
 *   3. %output escaping (octal/UTF-8) and arbitrary chunk splits decode cleanly
 *   4. command block terminators are paired by cmdnum (fake `%end` in pane text)
 *   5. detach/reattach: no output replay; snapshot via capture-pane has history
 *   6. kill-session produces %exit
 *   7. backpressure: pause-after / %pause / %extended-output (informational)
 *
 * Usage:
 *   node tmux-control-probe.mjs --json ../logs/g1-control.json [--log ../logs/g1-control.log]
 *
 * Exit 0 only when every gate check passes.
 */
import { spawn, execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { TmuxControlParser, quoteTmuxArgument } from './tmux-control-parser.mjs'

const args = process.argv.slice(2)
const opts = { json: null, log: null, keep: false }
while (args.length) {
  const flag = args.shift()
  const value = args.shift()
  if (flag === '--json') opts.json = value
  else if (flag === '--log') opts.log = value
  else if (flag === '--keep') opts.keep = true
  else {
    console.error(`unknown flag: ${flag}`)
    process.exit(2)
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const ANSI =
  /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b[()][A-Z0-9]|\x1b[@-Z\\-_]/g
const stripAnsi = (value) => value.replace(ANSI, '')

const RUN_SOCKET = `m1probe-${process.pid}`
const SESSION = 'probe'
const record = {
  startedAt: new Date().toISOString(),
  tmuxVersion: safeExec(['-V']),
  sockets: { probe: RUN_SOCKET },
  observations: {},
  checks: {},
  gates: {},
  notes: [],
}

function safeExec(argv) {
  try {
    return execFileSync('tmux', argv, { encoding: 'utf8' }).trim()
  } catch (error) {
    return `ERROR: ${error.message}`
  }
}

function killServer(socket) {
  try {
    execFileSync('tmux', ['-L', socket, 'kill-server'], { stdio: 'ignore' })
  } catch {
    /* already gone */
  }
}

class ControlClient {
  static start(socket, commandArgs, label) {
    const child = spawn(
      'tmux',
      ['-L', socket, '-f', '/dev/null', '-C', ...commandArgs],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    )
    return new ControlClient(child, label)
  }

  constructor(child, label) {
    this.child = child
    this.label = label
    this.closed = false
    this.stderr = ''
    this.output = '' // decoded pane output accumulator
    this.perPane = new Map()
    this.rawOutputLines = []
    this.parser = new TmuxControlParser({
      onNotification: (notification) => {
        if (notification.type === 'exit') this.exitNotification = notification
      },
      onOutput: ({ paneId, data, raw }) => {
        this.output += data
        this.perPane.set(paneId, (this.perPane.get(paneId) ?? '') + data)
        this.rawOutputLines.push(raw)
      },
      onStray: (line) => {
        this.stray = (this.stray ?? []).concat(line)
      },
    })
    this.parser.write = (line) => child.stdin.write(`${line}\n`)
    child.stdout.on('data', (chunk) => {
      if (process.env.M1_DEBUG) console.error(`[${label}] stdout`, JSON.stringify(String(chunk).slice(0, 120)))
      this.parser.feed(chunk)
      for (const notification of this.parser.notifications) {
        if (notification.type === 'exit') this.exitNotification = notification
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      this.stderr += chunk
    })
    this.closedPromise = new Promise((resolve) => {
      child.on('close', (code, signal) => {
        this.closed = true
        this.exitCode = code
        this.exitSignal = signal
        try {
          this.parser.flush()
        } catch {
          /* already flushed */
        }
        resolve()
      })
    })
  }

  async command(command, timeoutMs = 8000) {
    let timer
    try {
      return await Promise.race([
        this.parser.sendCommand(command),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`timeout waiting for command: ${command}`)),
            timeoutMs,
          )
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  /** Type literal text through send-keys -l (tmux-quoted; $ is escaped for tmux). */
  typeText(text) {
    return this.command(`send-keys -t %0 -l -- ${quoteTmuxArgument(text)}`)
  }

  sendKey(key) {
    return this.command(`send-keys -t %0 ${key}`)
  }

  async typeLine(text) {
    await this.typeText(text)
    await this.sendKey('Enter')
  }

  notificationsOfType(type) {
    return this.parser.notifications.filter((notification) => notification.type === type)
  }

  kill() {
    try {
      this.child.kill('SIGKILL')
    } catch {
      /* gone */
    }
  }
}

async function waitFor(predicate, { timeout = 8000, interval = 100, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout
  for (;;) {
    let value
    try {
      value = predicate()
    } catch {
      value = false
    }
    if (value) return value
    if (Date.now() > deadline) throw new Error(`timeout: ${label}`)
    await sleep(interval)
  }
}

function normalizeLines(text) {
  return stripAnsi(text)
    .replace(/\r/g, '')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/, ''))
    .filter((line) => line.length > 0)
}

function capture(socket, pane, extra = []) {
  return execFileSync(
    'tmux',
    ['-L', socket, 'capture-pane', '-p', '-t', pane, ...extra],
    { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
  )
}

async function goal1() {
  const client = ControlClient.start(
    RUN_SOCKET,
    [
      'new-session',
      '-s',
      SESSION,
      '-x',
      '100',
      '-y',
      '30',
      'env PS1="m1probe$ " bash --noprofile --norc -i',
    ],
    'probe-new',
  )
  record.observations.initialNotifications = []

  try {
    try {
      await waitFor(
        () => client.parser.notifications.some((notification) => notification.type === 'session-changed'),
        { label: 'session-changed' },
      )
    } catch (error) {
      throw new Error(
        `session-changed timeout (stderr=${JSON.stringify(client.stderr)} exit=${client.exitCode} stray=${JSON.stringify(client.parser.strayLines)} notifications=${JSON.stringify(client.parser.notifications)} counts=${JSON.stringify(client.parser.counts)})`,
      )
    }
    record.observations.initialNotifications = client.parser.notifications.map((n) => n.raw)
    record.checks.sessionTracking = true

    const identity = await client.command(
      "display-message -p '#{session_id} #{pane_id} #{pane_width}x#{pane_height}'",
    )
    const [sessionId, paneId, size] = identity.split(' ')
    record.observations.identity = { sessionId, paneId, size }
    record.sockets.probePane = paneId

    await waitFor(() => client.output.includes('m1probe$ '), { label: 'shell prompt' })

    // ---------------------------------------------------------------- 1. output track + alignment
    await client.typeLine('echo m1-marker-abc')
    await waitFor(() => client.output.includes('m1-marker-abc'), { label: 'marker output' })
    await sleep(300)
    const visibleCapture = capture(RUN_SOCKET, paneId)
    const streamLines = normalizeLines(client.output)
    const capturedLines = normalizeLines(visibleCapture)
    const streamSet = new Set(streamLines)
    const matched = capturedLines.filter((line) => streamSet.has(line)).length
    record.observations.outputAlignment = {
      streamLineCount: streamLines.length,
      capturedLineCount: capturedLines.length,
      matched,
      ratio: capturedLines.length === 0 ? 0 : Number((matched / capturedLines.length).toFixed(3)),
      capturedSample: capturedLines.slice(-6),
      streamTail: streamLines.slice(-6),
    }
    record.checks.outputTracking = client.output.includes('m1-marker-abc')
    record.checks.captureMatches =
      visibleCapture.includes('m1-marker-abc') && matched > 0
    record.gates.captureAlignment =
      record.checks.outputTracking &&
      record.checks.captureMatches &&
      record.observations.outputAlignment.ratio >= 0.8

    // ---------------------------------------------------------------- 2. send-keys echo
    record.checks.sendKeysEcho =
      client.output.includes('echo m1-marker-abc') && client.output.includes('m1-marker-abc')
    record.gates.sendKeysEcho = record.checks.sendKeysEcho

    // Literal quoting: double quote, backslash, $, #{} and ; must reach the shell as typed.
    const literal = `echo 'lit: a"b\\c$d #{} ;x'`
    await client.typeLine(literal)
    await waitFor(() => client.output.includes(`lit: a"b\\c$d #{} ;x`), { label: 'literal output' })
    const typedEcho = stripAnsi(client.output).includes(literal)
    record.observations.literalQuoting = {
      payload: literal,
      typedEcho,
      outputPresent: client.output.includes(`lit: a"b\\c$d #{} ;x`),
    }
    record.gates.literalQuoting = typedEcho && record.observations.literalQuoting.outputPresent

    // ---------------------------------------------------------------- 3. escaping
    const rawBefore = client.rawOutputLines.length
    await client.typeLine(`printf 'ESC:\\033[31mRED\\033[0m TAB:\\t BS:\\\\ UNI:中文→✓\\n'`)
    await waitFor(() => client.output.includes('UNI:中文→✓'), { label: 'escape output' })
    await sleep(200)
    const escapeRaw = client.rawOutputLines.slice(rawBefore)
    const rawDecodedForSearch = escapeRaw.map((line) => Buffer.from(line, 'latin1').toString('utf8'))
    const has = (needle) => rawDecodedForSearch.some((line) => line.includes(needle))
    record.observations.escaping = {
      rawEscapeFrames: escapeRaw.filter((line) => /\\\d{3}/.test(line)).slice(0, 8),
      sawEscOctal: has('\\033'),
      sawTabOctal: has('\\011'),
      sawBackslashOctal: has('\\134'),
      sawCrLfOctal: has('\\015\\012'),
      sawRawUtf8: has('中文→✓'),
      decodedHasEsc: client.output.includes('\x1b[31mRED'),
      decodedHasTab: client.output.includes('TAB:\t'),
      decodedHasBackslash: client.output.includes('BS:\\'),
      decodedHasUnicode: client.output.includes('UNI:中文→✓'),
    }
    record.gates.escaping =
      record.observations.escaping.sawEscOctal &&
      record.observations.escaping.sawBackslashOctal &&
      record.observations.escaping.sawRawUtf8 &&
      record.observations.escaping.decodedHasEsc &&
      record.observations.escaping.decodedHasUnicode

    // ---------------------------------------------------------------- 4. chunk-split decoding
    const rawStream = Buffer.from(`${client.rawOutputLines.join('\n')}\n`, 'latin1')
    const splitResults = []
    for (const size of [1, 2, 3, 5, 7, 11, 64]) {
      const replay = new TmuxControlParser()
      const chunks = []
      for (let i = 0; i < rawStream.length; i += size) chunks.push(rawStream.subarray(i, i + size))
      for (const chunk of chunks) replay.feed(chunk)
      replay.flush()
      splitResults.push({
        size,
        frames: replay.counts.output + replay.counts.extendedOutput,
        spoofedTerminators: replay.spoofedTerminators,
        strayLines: replay.strayLines.length,
      })
    }

    const syntheticMultiByte = Buffer.concat([
      Buffer.from('%output %0 '),
      Buffer.from('中文→✓', 'utf8'),
      Buffer.from('\n'),
    ])
    let syntheticText = ''
    const syntheticParser = new TmuxControlParser({ onOutput: ({ data }) => (syntheticText += data) })
    for (const byte of syntheticMultiByte) syntheticParser.feed(Buffer.from([byte]))
    syntheticParser.flush()

    const syntheticExtended = Buffer.from('%extended-output %0 0 : \\015\\012OK\n', 'latin1')
    let extendedText = ''
    const extendedParser = new TmuxControlParser({ onOutput: ({ data }) => (extendedText += data) })
    extendedParser.feed(syntheticExtended)
    extendedParser.flush()

    const splitConsistent = splitResults.every(
      (result) =>
        result.frames === client.parser.counts.output + client.parser.counts.extendedOutput &&
        result.strayLines === 0,
    )
    record.observations.splitDecoding = {
      rawBytes: rawStream.length,
      results: splitResults,
      syntheticMultibyte: { decoded: syntheticText, ok: syntheticText === '中文→✓' },
      syntheticExtended: { decoded: extendedText, ok: extendedText === '\r\nOK' },
    }
    record.gates.splitDecoding =
      splitConsistent &&
      record.observations.splitDecoding.syntheticMultibyte.ok &&
      record.observations.splitDecoding.syntheticExtended.ok

    // ---------------------------------------------------------------- 5. terminator pairing (fake %end)
    await client.typeLine('echo %end 1 2 3')
    await waitFor(() => client.output.includes('%end 1 2 3'), { label: 'fake terminator typed' })
    const spoofCapture = await client.command(`capture-pane -p -t ${paneId}`)
    record.observations.terminatorPairing = {
      spoofedTerminatorLines: client.parser.spoofedTerminators,
      captureContainsFakeLine: spoofCapture.includes('%end 1 2 3'),
      commandStillWorks: spoofCapture.length > 0,
      strayLines: client.parser.strayLines.slice(0, 5),
    }
    record.gates.terminatorPairing =
      record.observations.terminatorPairing.spoofedTerminatorLines >= 1 &&
      record.observations.terminatorPairing.captureContainsFakeLine &&
      record.observations.terminatorPairing.commandStillWorks

    // ---------------------------------------------------------------- 6. history + detach/reattach
    await client.typeLine(`printf '\\033[31mREDLINE\\033[0m\\n'`)
    await waitFor(() => client.output.includes('REDLINE'), { label: 'colored line' })
    await client.typeLine('for i in $(seq 1 60); do echo line-$i; done')
    await waitFor(
      () => capture(RUN_SOCKET, paneId, ['-S', '-']).includes('line-60'),
      { label: 'line-60 in history' },
    )
    const visibleBefore = capture(RUN_SOCKET, paneId)
    const fullHistory = capture(RUN_SOCKET, paneId, ['-S', '-'])
    const fullHistoryEscaped = capture(RUN_SOCKET, paneId, ['-S', '-', '-e'])
    const metadata = (
      await client.command(
        "display-message -p '#{cursor_x},#{cursor_y} #{pane_width}x#{pane_height} #{history_size} #{history_limit}'",
      )
    ).trim()
    record.observations.snapshot = {
      visible: {
        lines: visibleBefore.split('\n').length,
        hasLine1: visibleBefore.includes('line-1'),
        hasLine60: visibleBefore.includes('line-60'),
      },
      fullHistory: {
        bytes: Buffer.byteLength(fullHistory),
        lines: fullHistory.split('\n').length,
        hasLine1: fullHistory.includes('line-1'),
        hasLine60: fullHistory.includes('line-60'),
      },
      fullHistoryEscaped: {
        bytes: Buffer.byteLength(fullHistoryEscaped),
        hasAnsi: fullHistoryEscaped.includes('\x1b'),
        redLine: fullHistoryEscaped
          .split('\n')
          .filter((line) => line.includes('REDLINE'))
          .map((line) => JSON.stringify(line)),
      },
      metadata,
    }

    client.kill()
    await client.closedPromise
    execFileSync('tmux', [
      '-L',
      RUN_SOCKET,
      'send-keys',
      '-t',
      SESSION,
      '-l',
      '--',
      'echo while-detached-777',
    ])
    execFileSync('tmux', ['-L', RUN_SOCKET, 'send-keys', '-t', SESSION, 'Enter'])
    await sleep(400)

    const reattached = ControlClient.start(RUN_SOCKET, ['attach', '-t', SESSION], 'probe-reattach')
    await waitFor(
      () => reattached.parser.notifications.some((notification) => notification.type === 'session-changed'),
      { label: 'reattach session-changed' },
    )
    await sleep(1000)
    const replayStream = stripAnsi(reattached.output)
    record.observations.reattach = {
      reattachedOutputBytes: Buffer.byteLength(reattached.output),
      replayedLine1: replayStream.includes('line-1'),
      replayedDetachedOutput: replayStream.includes('while-detached-777'),
      notifications: reattached.parser.notifications.map((notification) => notification.raw),
    }
    const snapshotAfterReattach = capture(RUN_SOCKET, paneId, ['-S', '-'])
    record.observations.reattach.snapshotHasLine1 = snapshotAfterReattach.includes('line-1')
    record.observations.reattach.snapshotHasDetachedOutput =
      snapshotAfterReattach.includes('while-detached-777')

    record.gates.reattachNoReplay =
      !record.observations.reattach.replayedLine1 &&
      !record.observations.reattach.replayedDetachedOutput
    record.gates.snapshotHasHistory =
      record.observations.snapshot.fullHistory.hasLine1 &&
      record.observations.snapshot.fullHistory.hasLine60 &&
      !record.observations.snapshot.visible.hasLine1 &&
      record.observations.reattach.snapshotHasLine1 &&
      record.observations.reattach.snapshotHasDetachedOutput

    // ---------------------------------------------------------------- 7. kill notification
    execFileSync('tmux', ['-L', RUN_SOCKET, 'kill-session', '-t', SESSION])
    await Promise.race([reattached.closedPromise, sleep(4000)])
    record.observations.kill = {
      exitNotification: reattached.exitNotification ?? null,
      notificationSequence: reattached.parser.notifications.map((notification) => notification.raw),
      exitCode: reattached.exitCode ?? null,
      exitSignal: reattached.exitSignal ?? null,
      stderr: reattached.stderr,
    }
    record.gates.killNotification =
      reattached.exitNotification !== undefined &&
      reattached.parser.notifications.some((notification) => notification.type === 'sessions-changed') &&
      reattached.exitNotification.raw.startsWith('%exit')
  } finally {
    client.kill()
    killServer(RUN_SOCKET)
  }

  record.parserCounts = client.parser.counts
}

async function backpressure() {
  const socket = `${RUN_SOCKET}-bp`
  const session = 'bp'
  record.sockets.backpressure = socket
  try {
    execFileSync('tmux', [
      '-L',
      socket,
      '-f',
      '/dev/null',
      'new-session',
      '-d',
      '-s',
      session,
      '-x',
      '100',
      '-y',
      '30',
      'env PS1="m1bp$ " bash --noprofile --norc -i',
    ])
    const client = ControlClient.start(socket, ['attach', '-t', session], 'bp-attach')
    await waitFor(
      () => client.parser.notifications.some((notification) => notification.type === 'session-changed'),
      { label: 'bp session-changed' },
    )
    const identity = await client.command(
      "display-message -p '#{session_id} #{pane_id} #{pane_width}x#{pane_height}'",
    )
    const paneId = identity.split(' ')[1]
    let pauseAfterAccepted = false
    try {
      await client.command('refresh-client -f pause-after=1')
      pauseAfterAccepted = true
    } catch (error) {
      record.notes.push(`pause-after flag rejected: ${error.message}`)
    }

    client.child.stdout.pause()
    execFileSync('tmux', ['-L', socket, 'send-keys', '-t', session, '-l', '--', 'seq 1 400000'])
    execFileSync('tmux', ['-L', socket, 'send-keys', '-t', session, 'Enter'])
    await sleep(2500)
    client.child.stdout.resume()
    await sleep(2000)

    const pauseCount = client.notificationsOfType('pause').length
    const continueCount = client.notificationsOfType('continue').length
    const extendedSamples = client.parser.rawOutputLines
      .filter((line) => line.startsWith('%extended-output'))
      .slice(0, 5)
    const ages = new Set()
    for (const line of client.parser.rawOutputLines) {
      if (!line.startsWith('%extended-output')) continue
      const ages2 = /^%extended-output \S+ (\d+)/.exec(line)
      if (ages2) ages.add(ages2[1])
    }

    let continueAfterExplicit = null
    if (pauseCount > 0) {
      try {
        await client.command(`refresh-client -A ${paneId}:continue`)
      } catch (error) {
        record.notes.push(`refresh-client -A failed: ${error.message}`)
      }
      await sleep(1200)
      continueAfterExplicit = client.notificationsOfType('continue').length
    }

    record.observations.backpressure = {
      pauseAfterAccepted,
      pauseNotifications: pauseCount,
      extendedOutputFrames: client.parser.counts.extendedOutput,
      ordinaryOutputFrames: client.parser.counts.output,
      continueNotifications: continueCount,
      continueAfterExplicit,
      agesObserved: [...ages].slice(0, 10),
      extendedSamples,
      stderr: client.stderr,
      observed: pauseCount > 0,
    }
    // Informational: flow control is a design input, not a pass/fail gate.
    record.gates.backpressureObserved = pauseCount > 0
    client.kill()
    await Promise.race([client.closedPromise, sleep(1000)])
  } finally {
    killServer(socket)
  }
}

async function historyBound() {
  const socket = `${RUN_SOCKET}-hist`
  const session = 'hist'
  record.sockets.historyBound = socket
  try {
    execFileSync('tmux', [
      '-L',
      socket,
      '-f',
      '/dev/null',
      'new-session',
      '-d',
      '-s',
      session,
      '-x',
      '80',
      '-y',
      '12',
      'env PS1="m1hist$ " bash --noprofile --norc -i',
    ])
    execFileSync('tmux', [
      '-L',
      socket,
      'send-keys',
      '-t',
      session,
      '-l',
      '--',
      'for i in $(seq 1 2500); do echo line-$i; done',
    ])
    execFileSync('tmux', ['-L', socket, 'send-keys', '-t', session, 'Enter'])
    const deadline = Date.now() + 12000
    let captured = ''
    while (Date.now() < deadline) {
      captured = capture(socket, session, ['-S', '-'])
      if (/\nline-2500\n/.test(captured)) break
      await sleep(200)
    }
    const lines = captured.split('\n')
    const metadata = execFileSync(
      'tmux',
      ['-L', socket, 'display-message', '-p', '-t', session, '#{history_size} #{history_limit}'],
      { encoding: 'utf8' },
    ).trim()
    record.observations.historyBound = {
      producedLines: 2500,
      metadata,
      capturedLines: lines.length,
      capturedBytes: Buffer.byteLength(captured),
      firstLine: lines[0],
      hasLine1: /\nline-1\n/.test(captured),
      hasLine500: /\nline-500\n/.test(captured),
      hasLine2500: /\nline-2500\n/.test(captured),
    }
    record.gates.historyBoundObserved = record.observations.historyBound.hasLine2500
  } finally {
    killServer(socket)
  }
}

let exitCode = 1
try {
  await goal1()
  await backpressure()
  await historyBound()
  record.pass = Object.values(record.gates).every(Boolean)
  // backpressureObserved is informational only.
  record.gatePass = Object.entries(record.gates)
    .filter(([name]) => name !== 'backpressureObserved')
    .every(([, value]) => value)
  record.finishedAt = new Date().toISOString()
  exitCode = record.gatePass ? 0 : 1
} catch (error) {
  record.error = error.stack ?? String(error)
  record.pass = false
  record.gatePass = false
  exitCode = 1
} finally {
  killServer(RUN_SOCKET)
  killServer(`${RUN_SOCKET}-bp`)
}

const report = JSON.stringify(record, null, 2)
if (opts.json) {
  mkdirSync(dirname(opts.json), { recursive: true })
  writeFileSync(opts.json, report)
}
if (opts.log) {
  mkdirSync(dirname(opts.log), { recursive: true })
  writeFileSync(
    opts.log,
    Object.entries(record.gates)
      .map(([name, value]) => `${value ? 'ok  ' : 'FAIL'} ${name}`)
      .join('\n') + '\n',
  )
}
console.log(
  JSON.stringify(
    {
      pass: record.gatePass,
      gates: record.gates,
      observations: {
        identity: record.observations.identity,
        outputAlignment: record.observations.outputAlignment,
        snapshot: record.observations.snapshot,
        reattach: record.observations.reattach,
        kill: record.observations.kill
          ? {
              exitNotification: record.observations.kill.exitNotification,
              sequence: record.observations.kill.notificationSequence,
            }
          : null,
        backpressure: record.observations.backpressure,
        historyBound: record.observations.historyBound,
      },
      parserCounts: record.parserCounts,
      error: record.error,
    },
    null,
    2,
  ),
)
process.exit(exitCode)

/**
 * Minimal tmux control-mode parser (one-off M1 experiment artifact).
 *
 * Wire format facts this parser is built around (verified against tmux 3.4,
 * see logs/g1-control.json and REPORT.md):
 *
 *   - Notifications are newline-delimited. `%output <pane-id> <data>` carries
 *     pane bytes with every byte < 0x20, 0x7f and `\` escaped as three-digit
 *     octal (`\015`, `\033`, `\134`). Multibyte UTF-8 is passed through raw.
 *   - A UTF-8 sequence may be split across two %output frames, so decoding is
 *     streaming per pane (TextDecoder { stream: true }).
 *   - Command responses are `%begin <time> <cmdnum> <flags>` ... `%end|%error`
 *     with the same time/cmdnum/flags. Block content is raw text: it is NOT
 *     escaped, so a captured pane line can literally read `%end 1 2 3`.
 *     Terminators are therefore matched against the %begin cmdnum, and
 *     mismatching look-alikes are kept as block data.
 *   - With `refresh-client -f pause-after=N`, tmux may send `%extended-output
 *     <pane-id> <age> ... : <data>` instead of `%output`, plus %pause/%continue.
 *
 * The parser takes Buffer chunks (never assume a line or a UTF-8 char lands in
 * one chunk) and exposes a serialized command queue.
 */
import { TextDecoder } from 'node:util'

const LF = 0x0a
const CR = 0x0d
const SPACE = 0x20
const BACKSLASH = 0x5c

const TERMINATOR = /^%(end|error) (\d+) (\d+) (\d+)$/

function isOctal(byte) {
  return byte >= 0x30 && byte <= 0x37
}

/** Decode tmux %output escaping at byte level. Unknown escapes keep the backslash. */
export function unescapeTmuxOutput(bytes) {
  const out = Buffer.allocUnsafe(bytes.length)
  let o = 0
  for (let i = 0; i < bytes.length; i += 1) {
    const byte = bytes[i]
    if (byte !== BACKSLASH) {
      out[o++] = byte
      continue
    }
    if (
      i + 3 < bytes.length &&
      isOctal(bytes[i + 1]) &&
      isOctal(bytes[i + 2]) &&
      isOctal(bytes[i + 3])
    ) {
      out[o++] = ((bytes[i + 1] - 0x30) << 6) | ((bytes[i + 2] - 0x30) << 3) | (bytes[i + 3] - 0x30)
      i += 3
    } else if (bytes[i + 1] === BACKSLASH) {
      out[o++] = BACKSLASH
      i += 1
    } else {
      out[o++] = BACKSLASH
    }
  }
  return out.subarray(0, o)
}

/** Escape one literal argument for the tmux command language (double-quoted form). */
export function quoteTmuxArgument(value) {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\$/g, '\\$')}"`
}

export class TmuxControlParser {
  /**
   * @param {{
   *   onNotification?: (n: {type: string, args: string[], raw: string}) => void,
   *   onOutput?: (o: {paneId: string, data: string, raw: string}) => void,
   *   onBlock?: (b: {command: string, output: string, error: boolean}) => void,
   *   onStray?: (line: string) => void,
   * }} handlers
   */
  constructor(handlers = {}) {
    this.handlers = handlers
    this.pending = Buffer.alloc(0)
    this.block = null // { command, cmdNum, lines }
    this.pendingCommands = [] // FIFO of { command, resolve, reject }
    this.decoders = new Map() // paneId -> TextDecoder (streaming)
    this.notifications = []
    this.rawOutputLines = []
    this.strayLines = []
    this.spoofedTerminators = 0
    this.counts = {
      output: 0,
      extendedOutput: 0,
      notifications: 0,
      commands: 0,
      errors: 0,
      bytes: 0,
    }
    this.closed = false
  }

  get inBlock() {
    return this.block !== null
  }

  feed(chunk) {
    if (this.closed) throw new Error('parser already flushed')
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    this.pending = this.pending.length === 0 ? bytes : Buffer.concat([this.pending, bytes])
    for (;;) {
      const index = this.pending.indexOf(LF)
      if (index < 0) break
      let line = this.pending.subarray(0, index)
      this.pending = this.pending.subarray(index + 1)
      if (line.length > 0 && line[line.length - 1] === CR) line = line.subarray(0, line.length - 1)
      this.handleLine(line)
    }
  }

  flush() {
    if (this.pending.length > 0) {
      this.handleLine(this.pending)
      this.pending = Buffer.alloc(0)
    }
    for (const decoder of this.decoders.values()) decoder.decode()
    this.closed = true
  }

  /** Send one command line; resolves when the matching %end / %error arrives. */
  sendCommand(command) {
    if (this.closed) return Promise.reject(new Error('parser closed'))
    return new Promise((resolve, reject) => {
      this.pendingCommands.push({ command, resolve, reject })
      this.write(command)
    })
  }

  /** Hook for subclasses that own the child stdin. */
  write() {
    throw new Error('write() not implemented')
  }

  handleLine(line) {
    const ascii = line.toString('latin1')
    if (this.block) {
      const terminator = TERMINATOR.exec(ascii)
      if (terminator && terminator[3] === this.block.cmdNum) {
        const error = terminator[1] === 'error'
        const finished = this.block
        this.block = null
        this.counts.commands += 1
        if (error) this.counts.errors += 1
        this.handlers.onBlock?.({
          command: finished.command,
          output: finished.lines.join('\n'),
          error,
        })
        const pending = this.pendingCommands.shift()
        if (pending) {
          if (error) {
            pending.reject(
              Object.assign(new Error(finished.lines.join('\n')), {
                command: finished.command,
                block: true,
              }),
            )
          } else {
            pending.resolve(finished.lines.join('\n'))
          }
        }
        return
      }
      if (terminator) this.spoofedTerminators += 1
      this.block.lines.push(line.toString('utf8'))
      return
    }

    if (line.length === 0) return

    if (ascii.startsWith('%output ')) {
      this.handleOutput(line, false)
      return
    }
    if (ascii.startsWith('%extended-output ')) {
      this.handleOutput(line, true)
      return
    }

    if (ascii.startsWith('%begin ')) {
      const parts = ascii.split(' ')
      const cmdNum = parts[2] ?? ''
      const pending = this.pendingCommands[0]
      this.block = { command: pending?.command ?? '', cmdNum, lines: [] }
      return
    }

    if (ascii.startsWith('%')) {
      this.counts.notifications += 1
      const space = ascii.indexOf(' ')
      const type = space < 0 ? ascii.slice(1) : ascii.slice(1, space)
      const rest = space < 0 ? '' : ascii.slice(space + 1)
      const args = rest.length === 0 ? [] : rest.split(' ')
      const notification = { type, args, raw: ascii }
      this.notifications.push(notification)
      this.handlers.onNotification?.(notification)
      return
    }

    this.strayLines.push(ascii)
    this.handlers.onStray?.(ascii)
  }

  handleOutput(line, extended) {
    // Header is ASCII: "%output <pane-id> " or "%extended-output <pane-id> <age> ... : ".
    let cursor = extended ? '%extended-output '.length : '%output '.length
    const paneStart = cursor
    while (cursor < line.length && line[cursor] !== SPACE) cursor += 1
    const paneId = line.subarray(paneStart, cursor).toString('latin1')
    cursor += 1 // skip the space

    if (extended) {
      // Skip future-use arguments up until a single ':' token, then one space.
      for (;;) {
        let tokenEnd = cursor
        while (tokenEnd < line.length && line[tokenEnd] !== SPACE) tokenEnd += 1
        const token = line.subarray(cursor, tokenEnd).toString('latin1')
        cursor = tokenEnd + 1
        if (token === ':') break
        if (cursor >= line.length) {
          // Malformed; treat the rest as data.
          break
        }
      }
    }

    const dataBytes = line.subarray(cursor)
    const decodedBytes = unescapeTmuxOutput(dataBytes)
    let decoder = this.decoders.get(paneId)
    if (decoder === undefined) {
      decoder = new TextDecoder('utf-8')
      this.decoders.set(paneId, decoder)
    }
    const data = decoder.decode(decodedBytes, { stream: true })
    this.counts.bytes += decodedBytes.length
    if (extended) this.counts.extendedOutput += 1
    else this.counts.output += 1
    if (this.rawOutputLines.length < 20000) this.rawOutputLines.push(line.toString('latin1'))
    this.handlers.onOutput?.({ paneId, data, raw: line.toString('latin1') })
  }
}

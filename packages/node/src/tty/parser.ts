/**
 * tmux control-mode parser, evolved from `docs/evidence/m1-exp-tty/bin/tmux-control-parser.mjs`.
 *
 * Wire facts pinned by the M1 experiment (tmux 3.4):
 * - Notifications are newline-delimited. `%output <pane-id> <data>` carries pane
 *   bytes with every byte < 0x20, 0x7f and `\` escaped as three-digit octal;
 *   multibyte UTF-8 is passed through raw and may be split across frames.
 * - Command responses are `%begin <time> <cmdnum> <flags>` …
 *   `%end|%error <time> <cmdnum> <flags>`. Block content is NOT escaped, so a
 *   pane line can literally read `%end 1 2 3`; terminators must match cmdnum.
 * - `refresh-client -f pause-after=N` switches output to
 *   `%extended-output <pane-id> <age> … : <data>`; both forms are normalized.
 *
 * The parser takes Buffer chunks; it never assumes a line or a UTF-8 character
 * lands in one chunk.
 *
 * @module @starhive/node/tty/parser
 */
const LF = 0x0a
const CR = 0x0d
const SPACE = 0x20
const BACKSLASH = 0x5c

const TERMINATOR = /^%(end|error) (\d+) (\d+) (\d+)$/

export interface TmuxNotification {
  type: string
  args: string[]
  raw: string
}

export interface TmuxOutput {
  paneId: string
  /** Decoded UTF-8 chunk; a split multibyte sequence yields an empty chunk first. */
  data: string
  extended: boolean
  raw: string
}

export interface TmuxCommandBlock {
  command: string
  output: string
  error: boolean
}

export interface TmuxControlHandlers {
  onNotification?: (notification: TmuxNotification) => void
  onOutput?: (output: TmuxOutput) => void
  onBlock?: (block: TmuxCommandBlock) => void
  onStray?: (line: string) => void
}

export interface TmuxControlParserOptions {
  handlers?: TmuxControlHandlers
  /** Hook that writes one command line to the control client's stdin. */
  write: (line: string) => void
}

export interface TmuxParserCounts {
  output: number
  extendedOutput: number
  notifications: number
  commands: number
  errors: number
  bytes: number
}

interface PendingCommand {
  command: string
  resolve: (output: string) => void
  reject: (error: Error) => void
}

interface OpenBlock {
  command: string
  cmdNum: string
  lines: string[]
}

function isOctal(byte: number): boolean {
  return byte >= 0x30 && byte <= 0x37
}

/** Decode tmux `%output` escaping at byte level. Unknown escapes keep the backslash. */
export function unescapeTmuxOutput(bytes: Buffer): Buffer {
  const out = Buffer.allocUnsafe(bytes.length)
  let offset = 0
  for (let index = 0; index < bytes.length; index += 1) {
    const byte = bytes[index] as number
    if (byte !== BACKSLASH) {
      out[offset++] = byte
      continue
    }
    if (
      index + 3 < bytes.length &&
      isOctal(bytes[index + 1] as number) &&
      isOctal(bytes[index + 2] as number) &&
      isOctal(bytes[index + 3] as number)
    ) {
      out[offset++] =
        ((bytes[index + 1]! - 0x30) << 6) |
        ((bytes[index + 2]! - 0x30) << 3) |
        (bytes[index + 3]! - 0x30)
      index += 3
    } else if (bytes[index + 1] === BACKSLASH) {
      out[offset++] = BACKSLASH
      index += 1
    } else {
      out[offset++] = BACKSLASH
    }
  }
  return out.subarray(0, offset)
}

/**
 * Escape one literal argument for the tmux command language (double-quoted form).
 * tmux expands `$VAR` and `#{format}` at the command layer, so `\` `"` and `$`
 * must be escaped; callers add `--` before the argument where supported.
 */
export function quoteTmuxArgument(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\$/g, '\\$')}"`
}

export class TmuxControlParser {
  readonly counts: TmuxParserCounts = {
    output: 0,
    extendedOutput: 0,
    notifications: 0,
    commands: 0,
    errors: 0,
    bytes: 0,
  }
  readonly notifications: TmuxNotification[] = []
  readonly strayLines: string[] = []
  spoofedTerminators = 0

  private readonly handlers: TmuxControlHandlers
  private readonly writeLine: (line: string) => void
  private pending: Buffer = Buffer.alloc(0)
  private block: OpenBlock | null = null
  private readonly pendingCommands: PendingCommand[] = []
  private readonly decoders = new Map<string, TextDecoder>()
  private closed = false

  constructor(options: TmuxControlParserOptions) {
    this.handlers = options.handlers ?? {}
    this.writeLine = options.write
  }

  get inBlock(): boolean {
    return this.block !== null
  }

  feed(chunk: Buffer | string): void {
    if (this.closed) throw new Error('parser already closed')
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    this.pending =
      this.pending.length === 0 ? bytes : Buffer.concat([this.pending, bytes])
    for (;;) {
      const index = this.pending.indexOf(LF)
      if (index < 0) break
      let line = this.pending.subarray(0, index)
      this.pending = this.pending.subarray(index + 1)
      if (line.length > 0 && line[line.length - 1] === CR) {
        line = line.subarray(0, line.length - 1)
      }
      this.handleLine(line)
    }
  }

  /** Flush a trailing unterminated line and streaming decoders. */
  flush(): void {
    if (this.closed) return
    if (this.pending.length > 0) {
      this.handleLine(this.pending)
      this.pending = Buffer.alloc(0)
    }
    for (const decoder of this.decoders.values()) decoder.decode()
    this.closed = true
  }

  close(error = new Error('tmux control parser closed')): void {
    if (this.closed) return
    this.closed = true
    for (const pending of this.pendingCommands.splice(0)) pending.reject(error)
    this.block = null
    this.pending = Buffer.alloc(0)
  }

  /** Send one command line; resolves when the matching `%end` / `%error` arrives. */
  sendCommand(command: string): Promise<string> {
    if (this.closed) return Promise.reject(new Error('parser closed'))
    return new Promise((resolve, reject) => {
      this.pendingCommands.push({ command, resolve, reject })
      this.writeLine(command)
    })
  }

  private handleLine(line: Buffer): void {
    const ascii = line.toString('latin1')

    if (this.block !== null) {
      const terminator = TERMINATOR.exec(ascii)
      if (terminator !== null && terminator[3] === this.block.cmdNum) {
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
        if (pending !== undefined) {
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
      // A look-alike terminator with a different cmdnum is block data (spoof).
      if (terminator !== null) this.spoofedTerminators += 1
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
      const pending = this.pendingCommands[0]
      this.block = {
        command: pending?.command ?? '',
        cmdNum: parts[2] ?? '',
        lines: [],
      }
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

    const stray = ascii
    this.strayLines.push(stray)
    this.handlers.onStray?.(stray)
  }

  private handleOutput(line: Buffer, extended: boolean): void {
    let cursor = extended ? '%extended-output '.length : '%output '.length
    const paneStart = cursor
    while (cursor < line.length && line[cursor] !== SPACE) cursor += 1
    const paneId = line.subarray(paneStart, cursor).toString('latin1')
    cursor += 1 // skip the space

    if (extended) {
      // `%extended-output <pane-id> <age> … : <data>`: skip tokens up to ':'.
      for (;;) {
        let tokenEnd = cursor
        while (tokenEnd < line.length && line[tokenEnd] !== SPACE) tokenEnd += 1
        const token = line.subarray(cursor, tokenEnd).toString('latin1')
        cursor = tokenEnd + 1
        if (token === ':') break
        if (cursor >= line.length) break
      }
    }

    const decodedBytes = unescapeTmuxOutput(line.subarray(cursor))
    let decoder = this.decoders.get(paneId)
    if (decoder === undefined) {
      decoder = new TextDecoder('utf-8')
      this.decoders.set(paneId, decoder)
    }
    const data = decoder.decode(decodedBytes, { stream: true })
    this.counts.bytes += decodedBytes.length
    if (extended) this.counts.extendedOutput += 1
    else this.counts.output += 1
    this.handlers.onOutput?.({
      paneId,
      data,
      extended,
      raw: line.toString('latin1'),
    })
  }
}

/**
 * xterm `onData` → node structured input whitelist (the active WP10 mapping).
 *
 * Unknown CSI sequences are swallowed, never forwarded raw. NUL is dropped.
 * This module replaced the dormant `TerminalRegion.tsx`; its tests moved here.
 *
 * @module @starhive/web/views/device/terminal-input
 */
import type { TtyInputOpView } from '../../api/types'

const ESCAPE_KEYS: ReadonlyArray<readonly [string, TtyInputOpView]> = [
  ['\x1b[A', { op: 'key', key: 'Up' }],
  ['\x1b[B', { op: 'key', key: 'Down' }],
  ['\x1b[C', { op: 'key', key: 'Right' }],
  ['\x1b[D', { op: 'key', key: 'Left' }],
  ['\x1b[H', { op: 'key', key: 'Home' }],
  ['\x1b[F', { op: 'key', key: 'End' }],
  ['\x1b[1~', { op: 'key', key: 'Home' }],
  ['\x1b[4~', { op: 'key', key: 'End' }],
  ['\x1b[2~', { op: 'key', key: 'IC' }],
  ['\x1b[3~', { op: 'key', key: 'DC' }],
  ['\x1bOA', { op: 'key', key: 'Up' }],
  ['\x1bOB', { op: 'key', key: 'Down' }],
  ['\x1bOC', { op: 'key', key: 'Right' }],
  ['\x1bOD', { op: 'key', key: 'Left' }],
  ['\x1bOH', { op: 'key', key: 'Home' }],
  ['\x1bOF', { op: 'key', key: 'End' }],
]

export function toBase64(text: string): string {
  const bytes = new TextEncoder().encode(text)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

export function fromBase64(data: string): Uint8Array {
  const binary = atob(data)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

/** Map xterm `onData` to the node-side structured whitelist (same as M3). */
export function mapTerminalInput(data: string): TtyInputOpView[] {
  const ops: TtyInputOpView[] = []
  let literal = ''
  const flush = (): void => {
    if (literal.length === 0) return
    ops.push({ op: 'input', data: toBase64(literal) })
    literal = ''
  }
  let index = 0
  while (index < data.length) {
    const rest = data.slice(index)
    if (rest.startsWith('\x1b')) {
      const match = ESCAPE_KEYS.find(([sequence]) => rest.startsWith(sequence))
      if (match !== undefined) {
        flush()
        ops.push(match[1])
        index += match[0].length
        continue
      }
      const csi = /^\x1b\[[0-9;?]*[A-Za-z~]/.exec(rest)
      flush()
      if (csi !== null) index += csi[0].length
      else if (rest.length === 1) {
        ops.push({ op: 'key', key: 'Escape' })
        index += 1
      } else index += 1
      continue
    }
    const char = rest[0] as string
    if (char === '\r' || char === '\n') {
      flush()
      ops.push({ op: 'key', key: 'Enter' })
    } else if (char === '\x7f' || char === '\b') {
      flush()
      ops.push({ op: 'key', key: 'BSpace' })
    } else if (char === '\t') {
      flush()
      ops.push({ op: 'key', key: 'Tab' })
    } else if (char === '\x03') {
      flush()
      ops.push({ op: 'key', key: 'C-c' })
    } else if (char === '\x04') {
      flush()
      ops.push({ op: 'key', key: 'C-d' })
    } else if (char !== '\0') literal += char
    index += 1
  }
  flush()
  return ops
}

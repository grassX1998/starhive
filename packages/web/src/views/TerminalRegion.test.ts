import { describe, expect, it } from 'vitest'
import { mapTerminalInput } from './TerminalRegion'

const b64 = (text: string): string => Buffer.from(text, 'utf8').toString('base64')

describe('mapTerminalInput', () => {
  it('sends printable runs as one literal op', () => {
    expect(mapTerminalInput('echo hi')).toEqual([{ op: 'input', data: b64('echo hi') }])
  })

  it('maps Enter and editing keys to the whitelist', () => {
    expect(mapTerminalInput('\r')).toEqual([{ op: 'key', key: 'Enter' }])
    expect(mapTerminalInput('\x7f')).toEqual([{ op: 'key', key: 'BSpace' }])
    expect(mapTerminalInput('\t')).toEqual([{ op: 'key', key: 'Tab' }])
    expect(mapTerminalInput('\x03')).toEqual([{ op: 'key', key: 'C-c' }])
    expect(mapTerminalInput('\x04')).toEqual([{ op: 'key', key: 'C-d' }])
  })

  it('splits literal text around Enter and never emits CR/LF bytes', () => {
    const ops = mapTerminalInput('echo hi\r')
    expect(ops).toEqual([
      { op: 'input', data: b64('echo hi') },
      { op: 'key', key: 'Enter' },
    ])
    for (const op of ops) {
      if (op.op === 'input') {
        const raw = Buffer.from(op.data, 'base64').toString('utf8')
        expect(raw).not.toMatch(/[\r\n\0]/)
      }
    }
  })

  it('maps arrows, Home/End, insert/delete and Escape', () => {
    expect(mapTerminalInput('\x1b[A')).toEqual([{ op: 'key', key: 'Up' }])
    expect(mapTerminalInput('\x1b[B')).toEqual([{ op: 'key', key: 'Down' }])
    expect(mapTerminalInput('\x1b[C')).toEqual([{ op: 'key', key: 'Right' }])
    expect(mapTerminalInput('\x1b[D')).toEqual([{ op: 'key', key: 'Left' }])
    expect(mapTerminalInput('\x1b[H')).toEqual([{ op: 'key', key: 'Home' }])
    expect(mapTerminalInput('\x1b[F')).toEqual([{ op: 'key', key: 'End' }])
    expect(mapTerminalInput('\x1b[2~')).toEqual([{ op: 'key', key: 'IC' }])
    expect(mapTerminalInput('\x1b[3~')).toEqual([{ op: 'key', key: 'DC' }])
    expect(mapTerminalInput('\x1b')).toEqual([{ op: 'key', key: 'Escape' }])
  })

  it('swallows unknown CSI sequences instead of forwarding raw input', () => {
    expect(mapTerminalInput('\x1b[1;5A')).toEqual([])
    expect(mapTerminalInput('\x1b[200~')).toEqual([])
  })

  it('encodes non-ASCII text as UTF-8 base64', () => {
    expect(mapTerminalInput('你好')).toEqual([{ op: 'input', data: b64('你好') }])
  })
})

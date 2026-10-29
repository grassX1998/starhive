import { describe, expect, it } from 'vitest'
import {
  TmuxControlParser,
  quoteTmuxArgument,
  unescapeTmuxOutput,
  type TmuxOutput,
} from './parser.js'

function makeParser(): {
  parser: TmuxControlParser
  written: string[]
  outputs: TmuxOutput[]
} {
  const written: string[] = []
  const outputs: TmuxOutput[] = []
  const parser = new TmuxControlParser({
    write: (line) => written.push(line),
    handlers: { onOutput: (output) => outputs.push(output) },
  })
  return { parser, written, outputs }
}

describe('tmux control parser: %output decoding', () => {
  it('unescapes octal control bytes and keeps spaces inside the payload', () => {
    const { parser, outputs } = makeParser()
    parser.feed(Buffer.from('%output %0 \\033[31mhi there\\015\\012\n'))
    expect(outputs).toHaveLength(1)
    expect(outputs[0]).toMatchObject({ paneId: '%0', extended: false })
    expect(outputs[0]?.data).toBe('\x1b[31mhi there\r\n')
  })

  it('keeps unknown escapes as a literal backslash', () => {
    expect(unescapeTmuxOutput(Buffer.from('\\x41')).toString('utf8')).toBe('\\x41')
    expect(unescapeTmuxOutput(Buffer.from('\\\\')).toString('utf8')).toBe('\\')
  })

  it('decodes UTF-8 split across two %output frames without U+FFFD', () => {
    const { parser, outputs } = makeParser()
    const bytes = Buffer.from('中')
    parser.feed(
      Buffer.concat([Buffer.from('%output %0 '), bytes.subarray(0, 2), Buffer.from('\n')]),
    )
    parser.feed(
      Buffer.concat([Buffer.from('%output %0 '), bytes.subarray(2), Buffer.from('\n')]),
    )
    const text = outputs.map((output) => output.data).join('')
    expect(text).toBe('中')
    expect(text).not.toContain('�')
  })

  it('handles chunks split inside the notification line', () => {
    const { parser, outputs } = makeParser()
    const wire = Buffer.from('%output %0 hello\n')
    for (const byte of wire) parser.feed(Buffer.from([byte]))
    expect(outputs.map((output) => output.data).join('')).toBe('hello')
  })

  it('normalizes %extended-output (pause-after mode)', () => {
    const { parser, outputs } = makeParser()
    parser.feed(Buffer.from('%extended-output %3 0 12 : \\033[32mok\\015\\012\n'))
    expect(outputs).toHaveLength(1)
    expect(outputs[0]).toMatchObject({ paneId: '%3', extended: true })
    expect(outputs[0]?.data).toBe('\x1b[32mok\r\n')
    expect(parser.counts.extendedOutput).toBe(1)
    expect(parser.counts.output).toBe(0)
  })
})

describe('tmux control parser: command blocks', () => {
  it('pairs terminators by cmdnum and keeps spoofed %end lines as data', async () => {
    const { parser, written } = makeParser()
    const pending = parser.sendCommand('capture-pane -p -t %0')
    expect(written).toEqual(['capture-pane -p -t %0'])

    parser.feed(
      Buffer.from(
        [
          '%begin 1720000000 7 0',
          '%end 1720000000 99 0', // spoof: same shape, different cmdnum
          'pane line',
          '%end 1720000000 7 0',
          '',
        ].join('\n'),
      ),
    )

    await expect(pending).resolves.toBe('%end 1720000000 99 0\npane line')
    expect(parser.spoofedTerminators).toBe(1)
  })

  it('rejects the command block on %error', async () => {
    const { parser } = makeParser()
    const pending = parser.sendCommand('bad-command')
    parser.feed(Buffer.from('%begin 1 3 0\nno such command\n%error 1 3 0\n'))
    await expect(pending).rejects.toThrow(/no such command/)
    expect(parser.counts.errors).toBe(1)
  })

  it('queues commands in order and resolves them in order', async () => {
    const { parser, written } = makeParser()
    const first = parser.sendCommand('one')
    const second = parser.sendCommand('two')
    expect(written).toEqual(['one', 'two'])
    parser.feed(Buffer.from('%begin 1 1 0\na\n%end 1 1 0\n'))
    parser.feed(Buffer.from('%begin 1 2 0\nb\n%end 1 2 0\n'))
    await expect(first).resolves.toBe('a')
    await expect(second).resolves.toBe('b')
  })

  it('exposes notifications (including %exit)', () => {
    const notifications: string[] = []
    const parser = new TmuxControlParser({
      write: () => {},
      handlers: { onNotification: (notification) => notifications.push(notification.type) },
    })
    parser.feed(Buffer.from('%session-changed $0 starhive-x\n%sessions-changed\n%exit\n'))
    expect(notifications).toEqual(['session-changed', 'sessions-changed', 'exit'])
  })
})

describe('tmux argument quoting', () => {
  it('escapes backslash, double quote and dollar for the tmux command layer', () => {
    expect(quoteTmuxArgument('a\\b"c$d')).toBe('"a\\\\b\\"c\\$d"')
  })

  it('does not turn a literal argument into a command', () => {
    // Even if the text looks like a command, it stays one quoted argument.
    expect(quoteTmuxArgument('; kill-server')).toBe('"; kill-server"')
  })
})

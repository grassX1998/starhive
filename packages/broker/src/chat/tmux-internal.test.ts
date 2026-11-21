import { tmpdir } from 'node:os'

import { afterEach, describe, expect, it } from 'vitest'

import { silentLogger } from '../log.js'
import { createTmuxManager } from '../tmux.js'
import { disposeTmuxServer, uniqueTmuxSocket } from '../test-helpers.js'

const sockets: string[] = []

afterEach(async () => {
  for (const socket of sockets.splice(0)) await disposeTmuxServer(socket)
})

describe('内部 agent-host 会话隔离', () => {
  it('createInternal 的 chat-* 会话不出现在 list，但仍可被 has/kill 管理', async () => {
    const socket = uniqueTmuxSocket('sh2chatint')
    sockets.push(socket)
    const manager = createTmuxManager({ socket, logger: silentLogger, createSettleMs: 150 })
    const name = 'chat-abcdef012345'
    await manager.createInternal({
      name,
      cwd: tmpdir(),
      command: [process.execPath, '-e', 'setInterval(() => {}, 1000)'],
    })

    expect(await manager.has(name)).toBe(true)
    expect(await manager.list()).toEqual([])

    await manager.kill(name)
    expect(await manager.has(name)).toBe(false)
  })
})

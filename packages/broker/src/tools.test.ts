import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { enrollDevice } from './enroll.js'
import { FakeGateway } from './fake-gateway.js'
import { createBroker, type Broker } from './index.js'
import { silentLogger } from './log.js'
import { disposeTmuxServer, uniqueTmuxSocket } from './test-helpers.js'
import { detectTools } from './tools.js'

const dirs: string[] = []
const gateways: FakeGateway[] = []
const roots: string[] = []
const sockets: string[] = []
const brokers: Broker[] = []

async function newDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

/** 受控环境：HOME 为空目录，登录 shell 不会找回用户级 ~/.local/bin。 */
async function fakeToolEnv(
  ...tools: Array<'codex' | 'claude' | 'opencode' | 'agy'>
): Promise<NodeJS.ProcessEnv> {
  const bin = await newDir('starhive-broker-tools-bin-')
  const home = await newDir('starhive-broker-tools-home-')
  for (const tool of tools) {
    await writeFile(join(bin, tool), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  }
  return {
    ...process.env,
    HOME: home,
    PATH: bin,
    SHELL: '/bin/bash',
  }
}

afterEach(async () => {
  for (const broker of brokers.splice(0)) await broker.stop().catch(() => undefined)
  for (const gateway of gateways.splice(0)) await gateway.stop().catch(() => undefined)
  for (const socket of sockets.splice(0)) await disposeTmuxServer(socket)
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

describe('detectTools', () => {
  it('用登录 shell 的 PATH 检测 codex/claude/opencode/agy', async () => {
    const env = await fakeToolEnv('codex', 'agy')
    expect(await detectTools({ env })).toEqual({
      codex: true,
      claude: false,
      opencode: false,
      agy: true,
    })
  })

  it('PATH 中没有工具时全部为 false，且不抛错', async () => {
    const home = await newDir('starhive-broker-tools-home-')
    const emptyPath = await newDir('starhive-broker-tools-empty-')
    const env = {
      ...process.env,
      HOME: home,
      PATH: emptyPath,
      SHELL: '/bin/bash',
    }
    expect(await detectTools({ env })).toEqual({
      codex: false,
      claude: false,
      opencode: false,
      agy: false,
    })
  })

  it('win32 平台不依赖 /bin/sh，按 PATH + PATHEXT 探测 .exe/.cmd 工具', async () => {
    const winBin = await newDir('starhive-broker-tools-win-')
    await writeFile(join(winBin, 'agy.exe'), 'MZ', 'utf8')
    await writeFile(join(winBin, 'codex.cmd'), '@echo off\r\n', 'utf8')
    const env: NodeJS.ProcessEnv = {
      Path: winBin,
      PATHEXT: '.EXE;.CMD',
    }
    expect(await detectTools({ env, platform: 'win32' })).toEqual({
      codex: true,
      claude: false,
      opencode: false,
      agy: true,
    })
  })
})

describe('hello.tools', () => {
  it('broker 启动时把工具可用性放进 hello（未协商 engines.v2 时剥离 agy）', async () => {
    const env = await fakeToolEnv('codex', 'agy')
    const gateway = new FakeGateway()
    gateways.push(gateway)
    const url = await gateway.start()
    const root = await newDir('starhive-broker-tools-root-')
    roots.push(root)
    const socket = uniqueTmuxSocket('sh2tools')
    sockets.push(socket)
    await enrollDevice({ gatewayUrl: url, token: gateway.token, root })

    const broker = createBroker({
      root,
      tmuxSocket: socket,
      toolsEnv: env,
      logger: silentLogger,
    })
    brokers.push(broker)
    await broker.start()

    const connection = await gateway.waitForConnection(0, 5_000)
    const hello = await connection.waitForHello(5_000)
    expect(hello.tools).toEqual({ codex: true, claude: false, opencode: false })
  })
})

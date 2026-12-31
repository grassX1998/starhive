import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { silentLogger } from './log.js'
import { collectBrokerHelloBody } from './rpc/helloAndHeartbeat.js'
import { createZeroHubTestNode, type ZeroHubTestNode } from './test/zeroHubTestHarness.js'
import { detectTools } from './tools.js'

const dirs: string[] = []
const nodes: ZeroHubTestNode[] = []

async function newDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

/** 受控环境：HOME 为空目录，登录 shell 不会找回用户级 ~/.local/bin。 */
async function fakeToolEnv(
  ...tools: Array<'codex' | 'agy'>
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
  for (const node of nodes.splice(0)) await node.dispose()
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

describe('detectTools', () => {
  it('用登录 shell 的 PATH 检测 codex/agy', async () => {
    const env = await fakeToolEnv('codex', 'agy')
    expect(await detectTools({ env })).toEqual({
      codex: true,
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
      agy: true,
    })
  })
})

describe('broker toolsEnv 与工具探测', () => {
  it('Zero-Hub broker 透传 toolsEnv 并在能力采集时上报工具可用性', async () => {
    const env = await fakeToolEnv('codex', 'agy')
    const node = await createZeroHubTestNode({
      prefix: 'starhive-broker-tools-',
      toolsEnv: env,
    })
    nodes.push(node)

    expect(node.runtime.deps.toolsEnv).toBe(env)
    const hello = await collectBrokerHelloBody({
      negotiated: node.client.negotiatedFeatures,
      version: '0.0.0-test',
      hostname: 'test-node',
      os: process.platform,
      arch: process.arch,
      home: node.home,
      toolsEnv: node.runtime.deps.toolsEnv,
      toolsTimeoutMs: 3_000,
      tailnetTimeoutMs: 1_000,
      tailnetDetector: async () => null,
      engines: null,
      pendingUpdateReceipt: null,
      logger: silentLogger,
    })
    expect(hello.tools).toEqual({ codex: true, agy: true })
  })
})

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { enrollDevice } from './enroll.js'
import { FakeGateway } from './fake-gateway.js'
import { createBroker, type Broker } from './index.js'
import { silentLogger } from './log.js'
import { BrokerTailnetPolicyService, type BrokerHeadscaleClient } from './tailnet/index.js'
import { detectTailnet } from './tailnet.js'
import { disposeTmuxServer, uniqueTmuxSocket } from './test-helpers.js'
import { WorkspaceRuntime } from './workspace/runtime.js'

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

afterEach(async () => {
  for (const broker of brokers.splice(0)) await broker.stop().catch(() => undefined)
  for (const gateway of gateways.splice(0)) await gateway.stop().catch(() => undefined)
  for (const socket of sockets.splice(0)) await disposeTmuxServer(socket)
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

async function tailscaleEnv(script: string): Promise<NodeJS.ProcessEnv> {
  const bin = await newDir('starhive-broker-tailnet-bin-')
  await writeFile(join(bin, 'tailscale'), `#!/bin/sh\n${script}\n`, { mode: 0o755 })
  return { ...process.env, PATH: bin }
}

describe('tailnet detection', () => {
  it('reads Self from tailscale status --json', async () => {
    const env = await tailscaleEnv(
      `printf '{"Self":{"HostName":"gpu-node","TailscaleIPs":["100.64.0.7","fd7a::7"]}}'`,
    )
    expect(await detectTailnet({ env })).toEqual({ ip: '100.64.0.7', name: 'gpu-node' })
  })

  it('falls back to DNSName and returns null when unavailable', async () => {
    const dotted = await tailscaleEnv(
      `printf '{"Self":{"DNSName":"gpu-node.tailnet.ts.net.","TailscaleIPs":["100.64.0.8"]}}'`,
    )
    expect(await detectTailnet({ env: dotted })).toEqual({
      ip: '100.64.0.8',
      name: 'gpu-node.tailnet.ts.net',
    })

    const failed = await tailscaleEnv('exit 1')
    expect(await detectTailnet({ env: failed })).toBeNull()

    const empty = await newDir('starhive-broker-tailnet-empty-')
    expect(await detectTailnet({ env: { ...process.env, PATH: empty } })).toBeNull()

    const malformed = await tailscaleEnv("printf 'not json'")
    expect(await detectTailnet({ env: malformed })).toBeNull()
  })

  it('falls back to an absolute tailscale path and then the darwin socket', async () => {
    const empty = await newDir('starhive-broker-tailnet-nopath-')
    const env = { ...process.env, PATH: empty }

    const absDir = await newDir('starhive-broker-tailnet-abs-')
    const absTailscale = join(absDir, 'tailscale')
    await writeFile(
      absTailscale,
      `#!/bin/sh\nprintf '{"Self":{"HostName":"abs-host","TailscaleIPs":["100.64.0.10"]}}'\n`,
      { mode: 0o755 },
    )
    expect(
      await detectTailnet({ env, fallbackPaths: [absTailscale] }),
    ).toEqual({ ip: '100.64.0.10', name: 'abs-host' })

    const socketDir = await newDir('starhive-broker-tailnet-socket-')
    const socketTailscale = join(socketDir, 'tailscale')
    await writeFile(
      socketTailscale,
      `#!/bin/sh
case "$*" in
  *--socket*) printf '{"Self":{"HostName":"socket-host","TailscaleIPs":["100.64.0.11"]}}' ;;
  *) exit 1 ;;
esac
`,
      { mode: 0o755 },
    )
    const socketEnv = { ...process.env, PATH: socketDir }
    // 默认调用失败后，才带 --socket 兜底。
    expect(
      await detectTailnet({
        env: socketEnv,
        fallbackSocketPath: '/var/run/tailscaled.socket',
      }),
    ).toEqual({ ip: '100.64.0.11', name: 'socket-host' })
  })

  it('falls back to %ProgramFiles%\\Tailscale\\tailscale.exe on win32 when PATH lacks tailscale', async () => {
    const empty = await newDir('starhive-broker-tailnet-win-nopath-')
    const programFiles = await newDir('starhive-broker-tailnet-win-pf-')
    const tsDir = join(programFiles, 'Tailscale')
    await mkdir(tsDir, { recursive: true })
    const fakeTs = join(tsDir, 'tailscale.exe')
    await writeFile(
      fakeTs,
      `#!/bin/sh\nprintf '{"Self":{"HostName":"win-node","TailscaleIPs":["100.64.0.42"]}}'\n`,
      { mode: 0o755 },
    )
    expect(
      await detectTailnet({
        platform: 'win32',
        env: { PATH: empty, ProgramFiles: programFiles },
      }),
    ).toEqual({ ip: '100.64.0.42', name: 'win-node' })
  })

  it('reports tailnet in hello', async () => {
    const gateway = new FakeGateway()
    gateways.push(gateway)
    const url = await gateway.start()
    const root = await newDir('starhive-broker-tailnet-root-')
    roots.push(root)
    const socket = uniqueTmuxSocket('sh2tailnet')
    sockets.push(socket)
    await enrollDevice({ gatewayUrl: url, token: gateway.token, root })

    const broker = createBroker({
      root,
      tmuxSocket: socket,
      tailnetDetector: async () => ({ ip: '100.64.0.9', name: 'device-nine' }),
      toolsDetector: async () => ({ codex: false, claude: false }),
      logger: silentLogger,
    })
    brokers.push(broker)
    await broker.start()

    const connection = await gateway.waitForConnection(0, 5_000)
    const hello = await connection.waitForHello(5_000)
    expect(hello.tailnet).toEqual({ ip: '100.64.0.9', name: 'device-nine' })
  })

  it('BrokerTailnetPolicyService serializes concurrent publish calls without duplicate revisions', async () => {
    const root = await newDir('starhive-policy-serial-')
    const { runtime } = WorkspaceRuntime.initRoot({
      root,
      label: 'root-node',
      webPassphrase: 'passphrase-strong-1234',
    })

    let storedPolicy = JSON.stringify({ groups: {}, acls: [] })
    const setPolicy = vi.fn(async (policy: string) => {
      await new Promise(r => setTimeout(r, 25))
      storedPolicy = policy
    })
    const fakeClient = {
      user: 'starhive',
      getPolicy: vi.fn(async () => ({ policy: storedPolicy, updatedAt: new Date().toISOString() })),
      checkPolicy: vi.fn(async () => ({ ok: true })),
      setPolicy,
      listNodes: vi.fn(async () => []),
      setNodeTags: vi.fn(async () => undefined),
      approveNodeRoutes: vi.fn(async () => undefined),
    } as unknown as BrokerHeadscaleClient

    const svc = new BrokerTailnetPolicyService({
      root,
      selfDeviceId: runtime.deviceId,
      hostname: 'root-node',
      client: fakeClient,
      listDevices: () => [],
      workspace: runtime,
      logger: silentLogger,
    })

    const initial = await svc.getState()
    const [r1, r2] = await Promise.all([
      svc.publish({ model: initial.model, message: 'first', forceOverrideDrift: true }, runtime.deviceId),
      svc.publish({ model: initial.model, message: 'second', forceOverrideDrift: true }, runtime.deviceId),
    ])

    expect([r1.revision, r2.revision]).toEqual([1, 2])
    expect(r2.state.history.map(r => r.revision)).toEqual([2, 1])
  })
})

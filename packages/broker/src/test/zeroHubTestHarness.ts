import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  decodeTerminalFrame, parseBrokerFrame,
  type BrokerEventFrame, type BrokerEvtOp, type BrokerFeature,
  type BrokerReqBody, type BrokerReqOp, type BrokerResBody,
} from '@starhive/protocol'

import { BrokerClient, type BrokerClientOptions } from '../client.js'
import { silentLogger } from '../log.js'
import type { DeviceRuntime, PeerSession } from '../mesh/peerSession.js'
import { toProtocolError } from '../rpc/router.js'
import { disposeTmuxServer, uniqueTmuxSocket, waitFor } from '../test-helpers.js'
import { WorkspaceRuntime } from '../workspace/runtime.js'

export interface ZeroHubPeerOptions {
  peerDeviceId?: string
  isLocal?: boolean
  negotiated?: readonly BrokerFeature[]
}

/** 内存直连 PeerSession 测试客户端：校验请求帧、直接派发 RPC 并记录事件与终端二进制流。 */
export class ZeroHubPeerClient {
  readonly session: PeerSession
  readonly events: BrokerEventFrame[] = []
  readonly terminalData = new Map<number, Buffer[]>()
  private nextRequestId = 0

  constructor(runtime: DeviceRuntime, options: ZeroHubPeerOptions = {}) {
    this.session = runtime.createSession({
      peerDeviceId: options.peerDeviceId ?? runtime.deps.deviceId,
      isLocal: options.isLocal ?? true,
      negotiated: options.negotiated ?? [],
      sink: {
        sendEvent: (op, body) => {
          this.events.push({ t: 'evt', op, body } as BrokerEventFrame)
          return true
        },
        sendBinary: frame => {
          const decoded = decodeTerminalFrame(frame)
          if (!decoded.ok) return
          const chunks = this.terminalData.get(decoded.channelId) ?? []
          chunks.push(Buffer.from(decoded.payload))
          this.terminalData.set(decoded.channelId, chunks)
        },
        bufferedAmount: () => 0,
      },
    })
  }

  async request<K extends BrokerReqOp>(op: K, body: BrokerReqBody<K>): Promise<BrokerResBody<K>> {
    const id = `zh${++this.nextRequestId}`
    const parsed = parseBrokerFrame(JSON.stringify({ t: 'req', id, op, body }))
    if (!parsed.ok) throw new Error(`${parsed.error.code}: ${parsed.error.message}`)
    if (parsed.frame.t !== 'req') throw new Error('BAD_REQUEST: expected request frame')
    try {
      return (await this.session.dispatch(parsed.frame)) as BrokerResBody<K>
    } catch (error) {
      const err = toProtocolError(error)
      throw new Error(`${err.code}: ${err.message}`)
    }
  }

  sendBinary(channel: number, payload: Uint8Array): void {
    this.session.writeTerminal(channel, payload)
  }

  terminalOutput(channel: number): string {
    return Buffer.concat(this.terminalData.get(channel) ?? []).toString('utf8')
  }

  waitForEvent(
    op: BrokerEvtOp,
    predicate: (frame: BrokerEventFrame) => boolean = () => true,
    timeoutMs = 5_000,
  ): Promise<BrokerEventFrame> {
    return waitFor(() => this.events.find(f => f.op === op && predicate(f)), timeoutMs, `broker event ${op}`)
  }

  waitForTerminalOutput(channel: number, predicate: (output: string) => boolean, timeoutMs = 5_000): Promise<string> {
    return waitFor(() => {
      const output = this.terminalOutput(channel)
      return predicate(output) ? output : undefined
    }, timeoutMs, `terminal output on channel ${channel}`)
  }

  async close(): Promise<void> {
    await this.session.close()
  }
}

export function createZeroHubPeerClient(runtime: DeviceRuntime, options?: ZeroHubPeerOptions): ZeroHubPeerClient {
  return new ZeroHubPeerClient(runtime, options)
}

export interface ZeroHubTestNodeOptions extends Omit<Partial<BrokerClientOptions>, 'credentials' | 'gatewayUrl'> {
  prefix?: string
  deviceId?: string
  label?: string
  negotiated?: readonly BrokerFeature[]
}

export interface ZeroHubTestNode {
  readonly root: string
  readonly home: string
  readonly tmuxSocket: string
  readonly workspace: WorkspaceRuntime
  readonly client: BrokerClient
  readonly runtime: DeviceRuntime
  readonly peer: ZeroHubPeerClient
  connect(options?: ZeroHubPeerOptions): ZeroHubPeerClient
  stop(): Promise<void>
  dispose(): Promise<void>
}

/** 启动纯 Zero-Hub 测试节点：临时 WorkspaceRuntime + DeviceRuntime + 内存直连 PeerSession。 */
export async function createZeroHubTestNode(options: ZeroHubTestNodeOptions = {}): Promise<ZeroHubTestNode> {
  const { prefix = 'starhive-zh-test-', deviceId, label, negotiated, ...brokerOpts } = options
  const ownRoot = brokerOpts.root === undefined
  const ownHome = brokerOpts.home === undefined
  const ownSocket = brokerOpts.tmuxSocket === undefined
  const root = brokerOpts.root ?? (await mkdtemp(join(tmpdir(), `${prefix}root-`)))
  const home = brokerOpts.home ?? (await mkdtemp(join(tmpdir(), `${prefix}home-`)))
  const tmuxSocket = brokerOpts.tmuxSocket ?? uniqueTmuxSocket('sh2zh')
  const logger = brokerOpts.logger ?? silentLogger

  const workspace =
    brokerOpts.mesh?.workspace ??
    (WorkspaceRuntime.exists(root)
      ? WorkspaceRuntime.load({ root, logger })!
      : WorkspaceRuntime.initRoot({
          root,
          label: label ?? 'test-node',
          webPassphrase: 'test-passphrase-zero-hub',
          ...(deviceId !== undefined ? { deviceId } : {}),
          logger,
        }).runtime)

  const client = new BrokerClient({
    ...brokerOpts,
    credentials: { deviceId: workspace.deviceId, deviceSecret: '', gatewayUrl: '' },
    gatewayUrl: '',
    root, home, tmuxSocket,
    version: brokerOpts.version ?? '0.0.0-test',
    logger,
    ...(brokerOpts.toolsDetector !== undefined || brokerOpts.toolsEnv !== undefined
      ? {}
      : { toolsDetector: async () => ({ codex: false, agy: false }) }),
    tailnetDetector: brokerOpts.tailnetDetector ?? (async () => null),
    mesh: {
      peerPort: 0, peerHosts: ['127.0.0.1'], webSupported: false, controlSocket: false,
      autoDetectTailnetProvider: false, releaseAutoCheck: false,
      ...brokerOpts.mesh, zeroHub: true, peerEnabled: true, workspace,
    },
  })
  client.start()
  await client.startPeerServer()
  await client.chatManager?.start()

  const connect = (peerOpts: ZeroHubPeerOptions = {}): ZeroHubPeerClient =>
    new ZeroHubPeerClient(client.deviceRuntime, {
      peerDeviceId: peerOpts.peerDeviceId ?? workspace.deviceId,
      isLocal: peerOpts.isLocal ?? true,
      negotiated: peerOpts.negotiated ?? negotiated ?? client.negotiatedFeatures,
    })

  return {
    root, home, tmuxSocket, workspace, client, runtime: client.deviceRuntime, peer: connect(), connect,
    stop: async () => { await client.stop() },
    dispose: async () => {
      await client.stop().catch(() => undefined)
      if (ownSocket) await disposeTmuxServer(tmuxSocket)
      if (ownRoot) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
      if (ownHome) await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    },
  }
}

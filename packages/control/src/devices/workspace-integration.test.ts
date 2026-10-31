/**
 * WP09b integration: real node `WorkspaceService` + real tmux socket, relayed
 * through the control HTTP surface (`DeviceApiService` → `DeviceRelayService`).
 *
 * The transport is an in-memory loopback that keeps the exact v2 envelopes:
 * `device.query` → `device.query.result` goes back through the volatile
 * handler, `agent.command` → `agent.result` through the durable consumer.
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  envelopeV2Schema,
  newMessageId,
  type AgentCommandPayload,
  type AgentResultPayload,
  type AgentSessionDto,
  type DeviceQueryPayload,
  type EnvelopeV2,
  type EnvelopeV2Type,
  type Principal,
} from '@starhive/contracts'
import {
  AgentdStore,
  WorkspaceService,
  findExecutableOnPath,
} from '@starhive/node/agentd'
import type { AdmissionProvider, AuthenticatedMessageContext, DeviceEvent } from '../transport/index.js'
import { LocalLoopbackSshBootstrap } from '../transport/index.js'
import { PolicyService } from '../core/policy/index.js'
import { useTempStores } from '../core/store/test-helpers.js'
import { AgentSessionDirectory, DeviceApiService, type AgentDefinitionDirectory } from './api.js'
import {
  DeviceService,
  type DeviceAdmissionSink,
  type DeviceLiveConnection,
  type DeviceTransport,
} from './service.js'
import type { DurableConsumer, DurableConsumerContext } from '../transport/drain.js'
import { DeviceRelayService, type DeviceRelayTransport } from '../transport/device-relay.js'

const { tempHome, openStore } = useTempStores()

const TMUX = findExecutableOnPath('tmux') ?? ''
const EPOCH = '00000000-0000-4000-8000-000000000101'
const WEB_USER: Principal = { kind: 'web_user', userId: 'web' }
const SOCKET = `starhive-m5-c-${process.pid}-${Date.now()}`

const homes: string[] = []
const stores: AgentdStore[] = []
const sockets: string[] = []

afterEach(() => {
  for (const socket of sockets.splice(0)) {
    try {
      execFileSync('tmux', ['-L', socket, 'kill-server'], { stdio: 'ignore' })
    } catch {
      // server already gone
    }
  }
  for (const store of stores.splice(0)) store.close()
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

class FakeTransport implements DeviceTransport {
  readonly connections = new Map<string, DeviceLiveConnection>()

  onDeviceSeen(_listener: (event: DeviceEvent) => void): () => void {
    return () => {}
  }

  getDevice(deviceId: string): DeviceLiveConnection | undefined {
    return this.connections.get(deviceId)
  }
}

class FakeAdmission implements DeviceAdmissionSink {
  provider: AdmissionProvider | undefined
  readonly phases = new Map<string, string>()

  setAdmissionProvider(provider: AdmissionProvider | undefined): void {
    this.provider = provider
  }
  notifyApproved(_deviceId: string): boolean {
    return true
  }
  notifyRevoked(_deviceId: string, _reasonCode?: string): boolean {
    return true
  }
  getConnectionPhase(deviceId: string): string {
    return this.phases.get(deviceId) ?? 'disconnected'
  }
}

/** In-memory v2 link: control relay ↔ real node workspace service. */
class LoopbackTransport implements DeviceRelayTransport {
  readonly ttyProtocol = 2 as const
  readonly sentVolatile: EnvelopeV2[] = []
  readonly sentDurable: EnvelopeV2[] = []
  readonly volatileHandlers = new Map<
    EnvelopeV2Type,
    (envelope: EnvelopeV2, context: AuthenticatedMessageContext) => void | Promise<void>
  >()
  readonly durableConsumers = new Map<EnvelopeV2Type, DurableConsumer>()
  phase = 'active'
  readonly processed: string[] = []

  constructor(readonly node: WorkspaceService) {}

  getDevice(): unknown {
    return this.phase === 'disconnected' ? undefined : { lastSeenAt: new Date().toISOString() }
  }

  getConnectionPhase(): string {
    return this.phase
  }

  getConnectionEpoch(): string {
    return EPOCH
  }

  getAdmissionRevision(): number {
    return 3
  }

  onVolatile(
    type: EnvelopeV2Type,
    handler: (envelope: EnvelopeV2, context: AuthenticatedMessageContext) => void | Promise<void>,
  ): () => void {
    this.volatileHandlers.set(type, handler)
    return () => this.volatileHandlers.delete(type)
  }

  #deviceId = ''

  #context(deviceId: string): AuthenticatedMessageContext {
    return {
      peerDeviceId: deviceId as AuthenticatedMessageContext['peerDeviceId'],
      enrollmentId: 'enr_workspace',
      approvalRevision: 3,
      connectionEpoch: EPOCH,
      channel: 'node',
      bootId: '00000000-0000-4000-8000-000000000102',
    }
  }

  sendVolatileToDevice(deviceId: string, envelope: EnvelopeV2): boolean {
    this.#deviceId = deviceId
    this.sentVolatile.push(envelope)
    if (envelope.type === 'device.query') {
      void this.node
        .handleQuery(envelope.payload as DeviceQueryPayload, { connectionEpoch: EPOCH })
        .then((result) => {
          const reply = envelopeV2Schema.parse({
            v: 2,
            type: 'device.query.result',
            messageId: newMessageId(),
            correlationId: envelope.messageId,
            sentAt: new Date().toISOString(),
            admissionRevision: 3,
            payload: result,
          })
          return this.volatileHandlers.get('device.query.result')?.(reply, this.#context(deviceId))
        })
    }
    return true
  }

  sendDurable(deviceId: string, envelope: EnvelopeV2): number {
    this.#deviceId = deviceId
    this.sentDurable.push(envelope)
    if (envelope.type === 'agent.command') {
      queueMicrotask(() => {
        void this.node
          .executeAgentCommand(envelope.payload as AgentCommandPayload)
          .then((result) => this.deliver(result))
      })
    }
    return this.sentDurable.length
  }

  registerDurableConsumer(type: EnvelopeV2Type, consumer: DurableConsumer): void {
    this.durableConsumers.set(type, consumer)
  }

  deliver(payload: AgentResultPayload): void {
    const consumer = this.durableConsumers.get('agent.result')
    if (consumer === undefined) return
    const envelope = envelopeV2Schema.parse({
      v: 2,
      type: 'agent.result',
      messageId: newMessageId(),
      correlationId: newMessageId(),
      sentAt: new Date().toISOString(),
      admissionRevision: 3,
      payload,
    })
    const context = {
      peer: this.#context(this.#deviceId),
      row: { messageId: envelope.messageId, type: 'agent.result', envelope },
      markProcessed: () => {
        this.processed.push(payload.operationId)
      },
      markRejected: () => {},
      scheduleRetry: () => {},
      markRecoveryRequired: () => {},
    } as unknown as DurableConsumerContext
    void consumer(context)
  }
}

async function waitFor<T>(
  fn: () => T | undefined,
  timeoutMs = 5_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = fn()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error('condition timed out')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

describe.skipIf(TMUX === '')('WP09b workspace/agent surface over a real node', () => {
  it('selects a workspace, lists fs/agents, creates, renames and terminates a managed session', async () => {
    const home = tempHome()
    homes.push(home)
    const project = join(home, 'project')
    const other = join(home, 'other')
    mkdirSync(project)
    mkdirSync(other)
    sockets.push(SOCKET)

    // One real tmux server on an isolated socket; one pane in the workspace.
    execFileSync('tmux', ['-L', SOCKET, '-f', '/dev/null', 'new-session', '-d', '-s', 'starhive-ext', '-c', project])
    execFileSync('tmux', ['-L', SOCKET, '-f', '/dev/null', 'new-session', '-d', '-s', 'starhive-elsewhere', '-c', other])

    const store = openStore({ home })
    const transport = new FakeTransport()
    const admission = new FakeAdmission()
    const policy = new PolicyService({ store })
    const devices = new DeviceService({
      store,
      transport,
      admission,
      sshTargets: [
        { ref: 'local', name: 'Local fixture', host: '127.0.0.1', user: 'me', port: 22 },
      ],
      sshBootstrap: new LocalLoopbackSshBootstrap({
        root: join(home, 'bootstrap'),
        connectionAppears: true,
      }),
      autoExecuteDeployments: false,
    })
    devices.start()

    const enrolled = devices.enroll({
      requestKey: 'wp09b-enroll',
      requestHash: 'a'.repeat(64),
      sshTargetRef: 'local',
      name: 'wp09b-node',
      toolchainManifestId: 'manifest-1',
    })
    await devices.deployments.execute(enrolled.operationId)
    transport.connections.set(enrolled.deviceId, { lastSeenAt: new Date().toISOString() })
    admission.phases.set(enrolled.deviceId, 'active')
    const pending = devices.getV2(enrolled.deviceId)
    devices.approve({
      requestKey: 'wp09b-approve',
      deviceId: enrolled.deviceId,
      expectedRevision: pending?.approval.revision ?? 1,
      expectedFingerprint: pending?.identity.spkiSha256 ?? '',
    })

    const agentdStore = new AgentdStore({ path: ':memory:' })
    stores.push(agentdStore)
    const node = new WorkspaceService({
      deviceId: enrolled.deviceId,
      homeDir: home,
      allowedRoots: [{ id: 'home', path: home }],
      tmuxSockets: [
        {
          socketId: 'managed',
          mode: 'managed',
          selector: { kind: 'name', value: SOCKET },
          binary: TMUX,
        },
      ],
      agentd: {
        socket: SOCKET,
        sessionPrefix: 'starhive-',
        bindingStore: agentdStore,
      } as unknown as ConstructorParameters<typeof WorkspaceService>[0]['agentd'],
      toolchain: {
        claude: '/bin/sh',
        codex: '/bin/sh',
        tmux: TMUX,
      },
    })

    const directory = new AgentSessionDirectory()
    const relay = new DeviceRelayService({
      transport: new LoopbackTransport(node),
      onAgentResult: (result) => {
        if (result.session !== undefined) directory.remember(result.session)
      },
    })
    relay.start()

    const api = new DeviceApiService({
      devices,
      policy,
      principal: WEB_USER,
      relay,
      agentSessions: directory,
      agents: {
        listDefinitions: () => [
          {
            id: 'agt_00000000000000000000000000000001',
            deviceId: enrolled.deviceId,
            name: 'claude tty',
            version: 'v1',
            runtime: 'tty',
            tools: [],
            peerPolicy: {
              task: { allow: [], deny: [] },
              peer: { allow: [], deny: [] },
              vault: { allow: [], deny: [] },
            },
            snapshot: 'c'.repeat(64),
          },
        ],
      } as unknown as AgentDefinitionDirectory,
    })

    const selected = await api.workspaceSelect({
      deviceId: enrolled.deviceId,
      path: project,
    })
    expect(selected.canonicalPath).toBe(project)
    expect(selected.workspace.fsIdentity.dev).toMatch(/^[0-9]+$/)
    expect(selected.pathChanged).toBe(false)

    const listing = await api.fsList({ deviceId: enrolled.deviceId, path: home })
    expect(listing.entries.map((entry) => entry.name)).toEqual(expect.arrayContaining(['project', 'other']))

    const firstList = await api.agentList({
      deviceId: enrolled.deviceId,
      workspaceId: selected.workspace.id,
    })
    expect(firstList.agents).toHaveLength(1)
    expect(firstList.agents[0]?.sessionPath).toBe(project)
    expect(firstList.agents[0]?.ownership).toBe('isolated')

    // Replacing the directory behind the recorded fsIdentity is PATH_CHANGED.
    renameSync(project, `${project}-old`)
    mkdirSync(project)
    await expect(
      api.agentList({ deviceId: enrolled.deviceId, workspaceId: selected.workspace.id }),
    ).rejects.toMatchObject({ code: 'PATH_CHANGED' })

    const reselected = await api.workspaceSelect({
      deviceId: enrolled.deviceId,
      path: project,
    })
    expect(reselected.pathChanged).toBe(true)

    const created = await api.agentCreate({
      requestKey: 'wp09b-create',
      deviceId: enrolled.deviceId,
      workspaceId: reselected.workspace.id,
      agentKind: 'claude',
    })
    expect(created.status).toBe('pending')
    const operation = await waitFor(() => {
      const current = api.agentGet({ operationId: created.operationId }) as
        | { status: string; session?: AgentSessionDto }
        | undefined
      return current !== undefined && current.status !== 'pending' ? current : undefined
    })
    expect(operation).toMatchObject({ status: 'succeeded' })
    const managed = operation.session as AgentSessionDto
    expect(managed.instanceId).toBe(created.instanceId)
    expect(managed.ownership).toBe('managed')

    const afterCreate = await api.agentList({
      deviceId: enrolled.deviceId,
      workspaceId: reselected.workspace.id,
    })
    const managedFromList = afterCreate.agents.find(
      (session) => session.instanceId === created.instanceId,
    )
    expect(managedFromList?.id).toBe(managed.id)

    // The discovery projection now resolves the id for a v2 tty attach.
    expect(directory.get(managed.id)?.streamId).toBe(managed.streamId)

    api.agentRename({
      requestKey: 'wp09b-rename',
      instanceId: created.instanceId,
      displayName: 'renamed-agent',
    })
    expect(directory.get(managed.id)?.displayName).toBe('renamed-agent')

    // A fresh control-side service (same store) keeps the alias overlay.
    const restarted = new DeviceApiService({
      devices,
      policy,
      principal: WEB_USER,
      relay,
      agents: {
        listDefinitions: () => [
          {
            id: 'agt_00000000000000000000000000000001',
            deviceId: enrolled.deviceId,
            name: 'claude tty',
            version: 'v1',
            runtime: 'tty',
            tools: [],
            peerPolicy: {
              task: { allow: [], deny: [] },
              peer: { allow: [], deny: [] },
              vault: { allow: [], deny: [] },
            },
            snapshot: 'c'.repeat(64),
          },
        ],
      } as unknown as AgentDefinitionDirectory,
    })
    const afterRestart = await restarted.agentList({
      deviceId: enrolled.deviceId,
      workspaceId: reselected.workspace.id,
    })
    expect(
      afterRestart.agents.find((session) => session.instanceId === created.instanceId)
        ?.displayName,
    ).toBe('renamed-agent')

    const terminated = api.agentTerminate({
      requestKey: 'wp09b-terminate',
      instanceId: created.instanceId,
      expectedGeneration: managed.generation,
      reason: 'wp09b test',
    })
    const termination = await waitFor(() => {
      const current = api.agentGet({ operationId: terminated.operationId }) as
        | { status: string }
        | undefined
      return current !== undefined && current.status !== 'pending' ? current : undefined
    })
    expect(termination).toMatchObject({ status: 'succeeded' })

    relay.stop()
    devices.stop()
  }, 30_000)
})

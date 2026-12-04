import { randomBytes } from 'node:crypto'

import {
  ENGINE_NAMES,
  MAX_AGENT_BLOB_CHUNK_BYTES,
  MAX_BASE64_CHUNK_CHARS,
  type AgentConfig,
  type AgentConfigFetchSkillBlobBody,
  type AgentConfigFetchSkillSourceBody,
  type AgentConfigFetchSkillSourceResponse,
  type AgentConfigSkillSourceSyncResponse,
  type BrokerFeature,
  type BrokerReqBody,
  type BrokerReqOp,
  type BrokerResBody,
  type SkillRepoSource,
} from '@starhive/protocol'

import { BrokerRequestError } from '../shared/errors.js'
import { sha256Hex } from '../shared/naming.js'
import type { EffectiveRole } from '../workspace/store.js'
import type { WorkspaceRuntime } from '../workspace/runtime.js'
import type { GitSkillRepoSyncOutput } from './skillRepoSync.js'

/** 跨节点拉取 Skill 仓库源所需的最小 Peer 传输能力抽象（便于单测注入与生产接 MtlsPeerPool）。 */
export interface SkillSourcePeerTransport {
  isOnline(deviceId: string): boolean
  hasFeature(deviceId: string, feature: BrokerFeature): boolean
  listOnlinePeerIds(): string[]
  getHostname?(deviceId: string): string | undefined
  request<T extends BrokerReqOp>(
    deviceId: string,
    op: T,
    body: BrokerReqBody<T>,
    timeoutMs?: number,
  ): Promise<BrokerResBody<T>>
}

const DEFAULT_FETCH_SESSION_TTL_MS = 5 * 60_000
const INLINE_BLOB_BASE64_BUDGET = 520 * 1024
const REMOTE_SYNC_TIMEOUT_MS = 120_000
const REMOTE_BLOB_TIMEOUT_MS = 60_000

interface FetchSession {
  blobs: Map<string, Buffer>
  expiresAt: number
}

/**
 * 定时同步去重：判断当前节点是否应触发某 Skill 仓库源的定时同步。
 *
 * - 若指定了 `syncDeviceId` 且目标为 `root`/`trusted`：仅该指定节点本人执行；
 * - 若未指定 `syncDeviceId`，或目标为 `untrusted`（由管理节点代理拉取）：
 *   在当前在线的 `root`/`trusted` 节点中按确定性规则选主（优先 `root`，其次 `deviceId` 字典序最小），
 *   仅唯一主节点触发，杜绝多节点重复轮询或外网节点误报覆盖内网状态。
 */
export function shouldRunScheduledSkillSync(input: {
  selfDeviceId: string
  getRoleOf: (deviceId: string) => EffectiveRole
  isRevoked: (deviceId: string) => boolean
  onlinePeerIds: readonly string[]
  syncDeviceId?: string
}): boolean {
  const selfRole = input.getRoleOf(input.selfDeviceId)
  if (selfRole !== 'root' && selfRole !== 'trusted') return false
  if (input.isRevoked(input.selfDeviceId)) return false

  if (input.syncDeviceId !== undefined) {
    if (input.isRevoked(input.syncDeviceId)) return false
    const targetRole = input.getRoleOf(input.syncDeviceId)
    if (targetRole === 'root' || targetRole === 'trusted') {
      return input.selfDeviceId === input.syncDeviceId
    }
    // 目标为 untrusted 节点：目标离线时不触发定时同步，严禁回退到本地拉取。
    if (input.syncDeviceId !== input.selfDeviceId && !input.onlinePeerIds.includes(input.syncDeviceId)) {
      return false
    }
  }

  const candidateSet = new Set<string>([input.selfDeviceId])
  for (const peerId of input.onlinePeerIds) {
    if (input.isRevoked(peerId)) continue
    const role = input.getRoleOf(peerId)
    if (role === 'root' || role === 'trusted') {
      candidateSet.add(peerId)
    }
  }
  const sorted = [...candidateSet].sort((a, b) => {
    const aRoot = input.getRoleOf(a) === 'root' ? 0 : 1
    const bRoot = input.getRoleOf(b) === 'root' ? 0 : 1
    if (aRoot !== bRoot) return aRoot - bRoot
    return a < b ? -1 : a > b ? 1 : 0
  })
  return sorted[0] === input.selfDeviceId
}

/** 供 untrusted（或任意）节点暂存两段式代理拉取的大体积 blobs，按块提供分片读取。 */
export class SkillFetchSessionStore {
  private readonly sessions = new Map<string, FetchSession>()
  private readonly ttlMs: number
  private readonly now: () => number

  constructor(options: { ttlMs?: number; now?: () => number } = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_FETCH_SESSION_TTL_MS
    this.now = options.now ?? (() => Date.now())
  }

  private prune(): void {
    const nowMs = this.now()
    for (const [id, session] of this.sessions) {
      if (session.expiresAt <= nowMs) this.sessions.delete(id)
    }
  }

  packResponse(output: GitSkillRepoSyncOutput): AgentConfigFetchSkillSourceResponse {
    this.prune()
    const inlineBlobs: Record<string, string> = {}
    const overflow = new Map<string, Buffer>()
    let usedChars = 0

    for (const [sha256, bytes] of output.blobs) {
      const b64 = bytes.toString('base64')
      if (
        b64.length <= MAX_BASE64_CHUNK_CHARS &&
        usedChars + b64.length <= INLINE_BLOB_BASE64_BUDGET
      ) {
        inlineBlobs[sha256] = b64
        usedChars += b64.length
      } else {
        overflow.set(sha256, bytes)
      }
    }

    let fetchId: string | undefined
    let missingBlobs: string[] | undefined
    if (overflow.size > 0) {
      fetchId = `skill-fetch-${randomBytes(12).toString('hex')}`
      missingBlobs = [...overflow.keys()]
      this.sessions.set(fetchId, {
        blobs: overflow,
        expiresAt: this.now() + this.ttlMs,
      })
    }

    return {
      commit: output.commit,
      skills: output.skills,
      ...(Object.keys(inlineBlobs).length > 0 ? { blobs: inlineBlobs } : {}),
      ...(fetchId !== undefined ? { fetchId, missingBlobs } : {}),
    }
  }

  readChunk(body: AgentConfigFetchSkillBlobBody): {
    data: string
    eof: boolean
    totalSize: number
  } {
    this.prune()
    const session = this.sessions.get(body.fetchId)
    if (session === undefined) {
      throw new BrokerRequestError('NOT_FOUND', 'skill fetch session not found or expired')
    }
    const content = session.blobs.get(body.sha256)
    if (content === undefined) {
      throw new BrokerRequestError('NOT_FOUND', `skill fetch blob not found: ${body.sha256}`)
    }
    const offset = Math.min(body.offset, content.byteLength)
    const end = Math.min(
      offset + Math.min(body.length, MAX_AGENT_BLOB_CHUNK_BYTES),
      content.byteLength,
    )
    return {
      data: content.subarray(offset, end).toString('base64'),
      eof: end >= content.byteLength,
      totalSize: content.byteLength,
    }
  }
}

export type RemoteSkillSyncOutcome =
  | { kind: 'delegated'; response: AgentConfigSkillSourceSyncResponse }
  | { kind: 'fetched'; fetched: GitSkillRepoSyncOutput }

function formatTargetLabel(
  targetDeviceId: string,
  workspace: WorkspaceRuntime,
  peerTransport: SkillSourcePeerTransport | null,
): string {
  const fromPeer = peerTransport?.getHostname?.(targetDeviceId)
  if (fromPeer !== undefined && fromPeer.trim().length > 0) return fromPeer
  const member = workspace.listMembers().find(m => m.deviceId === targetDeviceId)
  return member?.label ?? targetDeviceId
}

/**
 * 校验远端执行拉取节点状态并执行跨节点拉取：
 * - 目标已吊销/不在工作区 → CONFLICT（409）；
 * - 目标离线或无 Peer 连接 → BROKER_DISCONNECTED（409/503），严禁回退本地；
 * - 目标未支持 `agentConfig.v8` → UNSUPPORTED_BY_DEVICE（409），严禁回退本地；
 * - 目标为 `root`/`trusted` → 转发 `agentConfig.syncSkillSource`；
 * - 目标为 `untrusted` → 两段式只读代理 `agentConfig.fetchSkillSource` + 按需 `agentConfig.fetchSkillBlob`。
 */
export async function executeRemoteSkillSourceSync(input: {
  workspace: WorkspaceRuntime
  peerTransport: SkillSourcePeerTransport | null
  source: SkillRepoSource
  targetDeviceId: string
  token?: string
}): Promise<RemoteSkillSyncOutcome> {
  const { workspace, peerTransport, source, targetDeviceId, token } = input
  if (!workspace.isMember(targetDeviceId) || workspace.isRevoked(targetDeviceId)) {
    throw new BrokerRequestError(
      'CONFLICT',
      `指定的执行拉取节点（${targetDeviceId}）已从工作区移除或已吊销，请重新选择执行节点`,
    )
  }
  const label = formatTargetLabel(targetDeviceId, workspace, peerTransport)
  if (peerTransport === null || !peerTransport.isOnline(targetDeviceId)) {
    throw new BrokerRequestError(
      'BROKER_DISCONNECTED',
      `指定的执行拉取节点「${label}」当前离线，已取消同步（不会回退到其他节点拉取）`,
    )
  }
  if (!peerTransport.hasFeature(targetDeviceId, 'agentConfig.v8')) {
    throw new BrokerRequestError(
      'UNSUPPORTED_BY_DEVICE',
      `指定的执行拉取节点「${label}」尚未升级到支持 Skill 跨节点拉取（agentConfig.v8）的版本，请先升级该节点后再同步`,
    )
  }

  // 1. 目标为管理节点（root / trusted）：直接转发由目标节点本地拉取、写 BlobStore 并签发配置广播。
  if (workspace.isTrustedRole(targetDeviceId)) {
    const response = await peerTransport.request(
      targetDeviceId,
      'agentConfig.syncSkillSource',
      { sourceId: source.id },
      REMOTE_SYNC_TIMEOUT_MS,
    )
    return { kind: 'delegated', response }
  }

  // 2. 目标为普通工作节点（untrusted）：两段式只读拉取代理（token 仅内存传输，绝不落盘）。
  const fetchBody: AgentConfigFetchSkillSourceBody = {
    sourceId: source.id,
    url: source.url,
    ...(source.ref !== undefined ? { ref: source.ref } : {}),
    ...(source.subdir !== undefined ? { subdir: source.subdir } : {}),
    ...(source.auth?.type !== undefined ? { authType: source.auth.type } : {}),
    ...(token !== undefined ? { token } : {}),
  }
  const res = await peerTransport.request(
    targetDeviceId,
    'agentConfig.fetchSkillSource',
    fetchBody,
    REMOTE_SYNC_TIMEOUT_MS,
  )

  const blobs = new Map<string, Buffer>()
  for (const [sha256, b64] of Object.entries(res.blobs ?? {})) {
    const buf = Buffer.from(b64, 'base64')
    if (sha256Hex(buf) !== sha256) {
      throw new BrokerRequestError(
        'INTERNAL',
        `远端节点「${label}」返回的附件校验和不一致：${sha256}`,
      )
    }
    blobs.set(sha256, buf)
  }

  if (res.missingBlobs !== undefined && res.missingBlobs.length > 0) {
    if (res.fetchId === undefined) {
      throw new BrokerRequestError('INTERNAL', '远端节点缺少 fetchId，无法拉取分块附件')
    }
    for (const sha256 of res.missingBlobs) {
      if (blobs.has(sha256)) continue
      const chunks: Buffer[] = []
      let offset = 0
      for (;;) {
        const chunk = await peerTransport.request(
          targetDeviceId,
          'agentConfig.fetchSkillBlob',
          {
            fetchId: res.fetchId,
            sha256,
            offset,
            length: MAX_AGENT_BLOB_CHUNK_BYTES,
          },
          REMOTE_BLOB_TIMEOUT_MS,
        )
        const piece = Buffer.from(chunk.data, 'base64')
        chunks.push(piece)
        offset += piece.byteLength
        if (chunk.eof || piece.byteLength === 0) break
      }
      const full = Buffer.concat(chunks)
      if (sha256Hex(full) !== sha256) {
        throw new BrokerRequestError(
          'INTERNAL',
          `远端节点「${label}」返回的分块附件校验和不一致：${sha256}`,
        )
      }
      blobs.set(sha256, full)
    }
  }

  return {
    kind: 'fetched',
    fetched: {
      commit: res.commit,
      skills: res.skills,
      blobs,
    },
  }
}

/** 收集 AgentConfig 中所有内容寻址 blob sha256（大正文、Skill 附件、设备覆写等）。 */
export function collectConfigBlobSha256s(config: AgentConfig): string[] {
  const hashes = new Set<string>()
  const visitText = (text: unknown): void => {
    if (
      text !== null &&
      typeof text === 'object' &&
      'blob' in text &&
      typeof (text as { blob?: unknown }).blob === 'string'
    ) {
      hashes.add((text as { blob: string }).blob)
    }
  }
  visitText(config.instructions.text)
  for (const engine of ENGINE_NAMES) {
    visitText(config.instructions.byEngine?.[engine]?.append)
  }
  for (const skill of config.skills) {
    visitText(skill.body)
    for (const file of skill.files) hashes.add(file.sha256)
  }
  for (const agent of config.agents) visitText(agent.prompt)
  visitText(config.opencode?.omoSlim?.orchestratorAppend)
  for (const deviceMap of Object.values(config.deviceOverrides)) {
    for (const override of Object.values(deviceMap)) {
      if (override.fields === undefined) continue
      visitText(override.fields.text)
      visitText(override.fields.body)
      visitText(override.fields.prompt)
      if (Array.isArray(override.fields.files)) {
        for (const file of override.fields.files) {
          if (
            file !== null &&
            typeof file === 'object' &&
            'sha256' in file &&
            typeof (file as { sha256?: unknown }).sha256 === 'string'
          ) {
            hashes.add((file as { sha256: string }).sha256)
          }
        }
      }
    }
  }
  return [...hashes]
}

/** 构造仅用于只读拉取的最小临时 SkillRepoSource。 */
export function buildReadOnlyFetchSource(body: AgentConfigFetchSkillSourceBody): SkillRepoSource {
  return {
    id: body.sourceId,
    name: body.sourceId,
    url: body.url,
    ...(body.ref !== undefined ? { ref: body.ref } : {}),
    ...(body.subdir !== undefined ? { subdir: body.subdir } : {}),
    ...(body.authType === 'ssh'
      ? { auth: { type: 'ssh' as const } }
      : body.authType === 'token'
        ? { auth: { type: 'token' as const, secret: { secretId: 'ephemeral' } } }
        : {}),
    defaultEngines: {
      claude: { enabled: true },
      codex: { enabled: true },
      opencode: { enabled: true },
    },
  }
}

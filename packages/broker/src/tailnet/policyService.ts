import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  analyzeTailnetPolicyDrift,
  buildNodeViews,
  compileTailnetPolicy,
  createEmptyTailnetPolicyModel,
  detectRelayConverged,
  normalizePolicyJson,
  simulateTailnetConnectivity,
  summarizePolicyChanges,
  SYSTEM_BASELINE_RULES,
  TAG_RELAY,
  tailnetPolicyModelSchema,
  type DeviceSummary,
  type HeadscaleNodeLike,
  type TailnetControlMode,
  type TailnetIssueClientPreAuthKeyRequest,
  type TailnetIssueClientPreAuthKeyResponse,
  type TailnetNodeView,
  type TailnetPolicyCheckGate,
  type TailnetPolicyModel,
  type TailnetPolicyPublishRequest,
  type TailnetPolicyPublishResponse,
  type TailnetPolicyRevisionSummary,
  type TailnetPolicyRollbackRequest,
  type TailnetPolicySimulateRequest,
  type TailnetPolicySimulateResponse,
  type TailnetPolicyStateResponse,
  type TailnetPolicyValidateResponse,
} from '@starhive/protocol'

import { silentLogger, type Logger } from '../log.js'
import { atomicWriteJsonSync } from '../shared/atomicFs.js'
import { BrokerRequestError } from '../shared/errors.js'
import type { WorkspaceRuntime } from '../workspace/runtime.js'
import { issueClientTailnetPreAuthKey } from './clientPreAuth.js'
import { BrokerHeadscaleClient, BrokerHeadscaleError, type TailnetControlMetadata } from './headscaleClient.js'

export const WORKSPACE_TAILNET_POLICY_KEY = 'tailnet.policy'
const MAX_HISTORY_REVISIONS = 50

interface StoredRevisionEntry {
  revision: number
  model: TailnetPolicyModel
  compiledPolicy: string
  compiledSha256: string
  message: string
  changes: string[]
  createdAt: string
  publishedBy?: string
}

interface StoredPolicyHistoryFile {
  version: 1
  revisions: StoredRevisionEntry[]
}

export interface WorkspaceTailnetPolicyRecord {
  model: TailnetPolicyModel
  revision: number
  updatedAt: string
  message: string
  compiledSha256?: string
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function formatPolicyForDiff(raw: string): string {
  try {
    return `${JSON.stringify(JSON.parse(raw), null, 2)}\n`
  } catch {
    return raw
  }
}

export interface BrokerTailnetPolicyServiceOptions {
  root: string
  home?: string
  controlMetadata?: TailnetControlMetadata
  selfDeviceId: string
  hostname: string
  client: BrokerHeadscaleClient
  listDevices: () => DeviceSummary[]
  workspace?: WorkspaceRuntime | null
  logger?: Logger
  now?: () => Date
}

/**
 * Broker 侧 `tailnet-admin` 能力实现（去 Hub 化组网策略执行器）：
 * - 任意具备本机/远端 Headscale 访问能力的普通 Broker 均可挂载；
 * - 强制执行 Workspace 双级信任权限：只有 `root` / `trusted` 管理角色节点可发布或回滚策略，
 *   普通工作节点（`untrusted`）仅允许只读查询、校验与连通性仿真；
 * - 复用 `@starhive/protocol` 统一编译器与四道安全门禁，发布后同步回写 Workspace NS2 供全网对等节点共享。
 */
export class BrokerTailnetPolicyService {
  private readonly root: string
  private readonly home?: string
  private readonly explicitControlMetadata?: TailnetControlMetadata
  private readonly historyPath: string
  private readonly selfDeviceId: string
  private readonly hostname: string
  private readonly client: BrokerHeadscaleClient
  private readonly listDevices: () => DeviceSummary[]
  private readonly workspace: WorkspaceRuntime | null
  private readonly logger: Logger
  private readonly now: () => Date
  private history: StoredRevisionEntry[]
  private mutationChain: Promise<void> = Promise.resolve()

  constructor(options: BrokerTailnetPolicyServiceOptions) {
    this.root = options.root
    this.home = options.home
    this.explicitControlMetadata = options.controlMetadata
    this.historyPath = join(options.root, 'state', 'tailnet-policy-history.json')
    this.selfDeviceId = options.selfDeviceId
    this.hostname = options.hostname
    this.client = options.client
    this.listDevices = options.listDevices
    this.workspace = options.workspace ?? null
    this.logger = options.logger ?? silentLogger
    this.now = options.now ?? (() => new Date())
    this.history = this.loadHistory()
  }

  private loadHistory(): StoredRevisionEntry[] {
    if (!existsSync(this.historyPath)) return []
    try {
      const parsed = JSON.parse(readFileSync(this.historyPath, 'utf8')) as Partial<StoredPolicyHistoryFile>
      if (!Array.isArray(parsed.revisions)) return []
      return parsed.revisions.filter(
        (r): r is StoredRevisionEntry =>
          typeof r?.revision === 'number' && tailnetPolicyModelSchema.safeParse(r.model).success,
      )
    } catch {
      return []
    }
  }

  private saveHistory(): void {
    const trimmed = this.history.slice(-MAX_HISTORY_REVISIONS)
    this.history = trimmed
    atomicWriteJsonSync(this.historyPath, { version: 1, revisions: trimmed } satisfies StoredPolicyHistoryFile)
  }

  /** 强制校验管理角色权限（仅 Root / Trusted 节点允许写操作）。 */
  private assertCanMutate(callerDeviceId: string): void {
    if (this.workspace === null) return
    if (!this.workspace.isTrustedRole(callerDeviceId)) {
      throw new BrokerRequestError(
        'UNAUTHORIZED',
        `设备 ${callerDeviceId} 非管理角色（仅 Root / Trusted 节点有权限修改域内网络策略）`,
      )
    }
  }

  private getStoredModelAndMeta(): {
    model: TailnetPolicyModel
    revision: number
    updatedAt?: string
    compiledSha256?: string
  } {
    const latestLocal = this.history[this.history.length - 1]
    const fromWorkspace = this.workspace?.getConfig<WorkspaceTailnetPolicyRecord>(WORKSPACE_TAILNET_POLICY_KEY)
    if (
      fromWorkspace !== undefined &&
      tailnetPolicyModelSchema.safeParse(fromWorkspace.model).success &&
      (latestLocal === undefined || fromWorkspace.revision > latestLocal.revision)
    ) {
      return {
        model: tailnetPolicyModelSchema.parse(fromWorkspace.model),
        revision: fromWorkspace.revision,
        updatedAt: fromWorkspace.updatedAt,
        ...(fromWorkspace.compiledSha256 !== undefined ? { compiledSha256: fromWorkspace.compiledSha256 } : {}),
      }
    }
    if (latestLocal === undefined) {
      return { model: createEmptyTailnetPolicyModel(), revision: 0 }
    }
    return {
      model: latestLocal.model,
      revision: latestLocal.revision,
      updatedAt: latestLocal.createdAt,
      compiledSha256: latestLocal.compiledSha256,
    }
  }

  private listHistorySummary(): TailnetPolicyRevisionSummary[] {
    return [...this.history].reverse().map(row => ({
      revision: row.revision,
      message: row.message,
      changes: row.changes,
      compiledSha256: row.compiledSha256,
      createdAt: row.createdAt,
    }))
  }

  private hydrateModelWithLiveNodes(
    baseModel: TailnetPolicyModel,
    nodes: readonly TailnetNodeView[],
  ): TailnetPolicyModel {
    const customTagSet = new Set(baseModel.customTags.map(t => t.name))
    const customTags = [...baseModel.customTags]
    const nodePolicies = { ...baseModel.nodePolicies }

    for (const node of nodes) {
      for (const tag of node.customTags) {
        if (!customTagSet.has(tag)) {
          customTagSet.add(tag)
          customTags.push({ name: tag, label: tag.replace(/^tag:/, '') })
        }
      }
      if (nodePolicies[node.nodeId] === undefined) {
        const routes: Record<string, { approved: boolean; allowedSources: string[] }> = {}
        for (const r of node.availableRoutes) {
          routes[r.cidr] = { approved: r.approved, allowedSources: [] }
        }
        nodePolicies[node.nodeId] = {
          customTags: [...node.customTags],
          exposures: [],
          routes,
          exitNodeApproved: node.exitNodeApproved,
          exitNodeSources: [],
        }
      }
    }
    return { ...baseModel, customTags, nodePolicies }
  }

  async getState(): Promise<TailnetPolicyStateResponse> {
    const stored = this.getStoredModelAndMeta()
    const history = this.listHistorySummary()

    let hsNodes: HeadscaleNodeLike[] = []
    let livePolicyRaw: string | undefined
    let controlMode: TailnetControlMode = 'database'
    let controlModeReason: string | undefined

    try {
      const [fetchedNodes, policySnap] = await Promise.all([
        this.client.listNodes(),
        this.client.getPolicy(),
      ])
      hsNodes = fetchedNodes
      livePolicyRaw = policySnap.policy
      if (policySnap.empty === true) {
        controlMode = 'database'
      } else if (policySnap.updatedAt === null) {
        controlMode = 'file'
        controlModeReason =
          '当前组网后端（Headscale）为 policy.mode: file（只读模式），请在运行组网协调服务的节点执行 `node scripts/install-net.mjs policy migrate-db` 迁移至 database 模式后即可在线发布。'
      } else {
        controlMode = 'database'
      }
    } catch (error) {
      controlMode = 'unavailable'
      controlModeReason = `连接 Headscale 管理 API 失败：${error instanceof Error ? error.message : String(error)}`
    }

    const nodes = buildNodeViews(hsNodes, this.listDevices())
    const hydratedModel =
      stored.revision === 0 ? this.hydrateModelWithLiveNodes(stored.model, nodes) : stored.model
    const compiled = compileTailnetPolicy({
      model: hydratedModel,
      nodes,
      user: this.client.user,
    })

    const liveNorm = livePolicyRaw !== undefined ? normalizePolicyJson(livePolicyRaw) : ''
    const livePolicySha256 = liveNorm !== '' ? sha256Hex(liveNorm) : undefined
    const drift = analyzeTailnetPolicyDrift({
      controlMode,
      revision: stored.revision,
      ...(livePolicyRaw !== undefined ? { livePolicyRaw } : {}),
      ...(livePolicySha256 !== undefined ? { livePolicySha256 } : {}),
      ...(stored.compiledSha256 !== undefined ? { storedCompiledSha256: stored.compiledSha256 } : {}),
      compiledPolicy: compiled.serialized,
    })

    const relayConverged =
      livePolicyRaw !== undefined && livePolicyRaw.trim() !== ''
        ? detectRelayConverged(livePolicyRaw)
        : true

    return {
      enabled: true,
      controlMode,
      ...(controlModeReason !== undefined ? { controlModeReason } : {}),
      providerNodeId: this.selfDeviceId,
      providerHostname: this.hostname,
      providerKind: 'headscale',
      relayConverged,
      driftDetected: drift.driftDetected,
      driftKind: drift.driftKind,
      ...(drift.unmanagedAcls.length > 0 ? { unmanagedAcls: drift.unmanagedAcls } : {}),
      ...(drift.summary !== undefined ? { driftSummary: drift.summary } : {}),
      ...(livePolicySha256 !== undefined ? { livePolicySha256 } : {}),
      ...(livePolicyRaw !== undefined ? { livePolicyRaw } : {}),
      revision: stored.revision,
      ...(stored.updatedAt !== undefined ? { updatedAt: stored.updatedAt } : {}),
      model: hydratedModel,
      compiledPolicy: compiled.serialized,
      nodes,
      baselineRules: [...SYSTEM_BASELINE_RULES],
      history,
    }
  }

  async validate(model: TailnetPolicyModel): Promise<TailnetPolicyValidateResponse> {
    const state = await this.getState()
    const compiled = compileTailnetPolicy({
      model,
      nodes: state.nodes,
      user: this.client.user,
    })
    const errors = [...compiled.errors]
    const warnings = [...compiled.warnings]
    const changes = summarizePolicyChanges(state.model, model, state.nodes)

    const gates: TailnetPolicyCheckGate[] = [
      {
        id: 'baseline-invariants',
        title: '系统保护基线与危险路由校验',
        ok: errors.length === 0,
        detail:
          errors.length === 0
            ? 'Mesh 8445 对等通道、管理员防自锁基线完整受保护，无危险冲突网段。'
            : errors.join('；'),
      },
      {
        id: 'relay-convergence',
        title: '中继最小权限校验',
        ok: detectRelayConverged(compiled.serialized),
        detail: detectRelayConverged(compiled.serialized)
          ? `${TAG_RELAY} 仅保留 DERP 所需最小可见性，未开放多余横向端口。`
          : `检测到 ${TAG_RELAY} 存在宽泛全端口放行规则。`,
      },
    ]

    if (state.controlMode !== 'unavailable') {
      try {
        const hsCheck = await this.client.checkPolicy(compiled.serialized)
        if (!hsCheck.ok) {
          errors.push(`Headscale 策略校验未通过：${hsCheck.message}`)
          gates.push({
            id: 'headscale-check',
            title: 'Headscale 运行时仿真校验',
            ok: false,
            detail: hsCheck.message,
          })
        } else {
          const testCount = compiled.policy.tests?.length ?? 0
          gates.push({
            id: 'headscale-check',
            title: 'Headscale 运行时仿真校验',
            ok: true,
            detail:
              testCount > 0
                ? `POST /api/v1/policy/check 通过（含 ${testCount} 组自动防自锁 tests 断言）。`
                : 'POST /api/v1/policy/check 语法与引用校验通过。',
          })
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        errors.push(`无法调用 Headscale policy/check：${msg}`)
        gates.push({
          id: 'headscale-check',
          title: 'Headscale 运行时仿真校验',
          ok: false,
          detail: msg,
        })
      }
    } else {
      warnings.push('组网后端当前不可达，已仅执行本地静态基线校验。')
      gates.push({
        id: 'headscale-check',
        title: 'Headscale 运行时仿真校验',
        ok: false,
        detail: '组网后端不可达，无法执行线上校验。',
      })
    }

    const previousCompiledPolicy =
      state.driftDetected && state.livePolicyRaw !== undefined && state.livePolicyRaw.trim() !== ''
        ? formatPolicyForDiff(state.livePolicyRaw)
        : state.compiledPolicy

    return {
      valid: errors.length === 0 && gates.every(g => g.ok),
      errors,
      warnings,
      gates,
      changes,
      compiledPolicy: compiled.serialized,
      previousCompiledPolicy,
    }
  }

  private enqueueMutation<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.mutationChain.then(fn, fn)
    this.mutationChain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  publish(
    req: TailnetPolicyPublishRequest,
    callerDeviceId: string,
  ): Promise<TailnetPolicyPublishResponse> {
    return this.enqueueMutation(() => this.publishUnlocked(req, callerDeviceId))
  }

  private async publishUnlocked(
    req: TailnetPolicyPublishRequest,
    callerDeviceId: string,
  ): Promise<TailnetPolicyPublishResponse> {
    this.assertCanMutate(callerDeviceId)

    const state = await this.getState()
    if (state.controlMode === 'file') {
      throw new BrokerRequestError(
        'CONFLICT',
        '当前组网后端（Headscale）为只读 file 模式，请先迁移至 database 模式',
      )
    }
    if (state.controlMode === 'unavailable') {
      throw new BrokerRequestError(
        'SERVICE_UNAVAILABLE',
        state.controlModeReason ?? 'Headscale 组网后端当前不可达',
      )
    }
    if (req.expectedRevision !== undefined && req.expectedRevision !== state.revision) {
      throw new BrokerRequestError(
        'CONFLICT',
        `策略版本已更新（当前 v${state.revision}，提交基线 v${req.expectedRevision}），请刷新后重试`,
      )
    }
    if (
      req.expectedLivePolicySha256 !== undefined &&
      req.expectedLivePolicySha256 !== state.livePolicySha256
    ) {
      throw new BrokerRequestError(
        'CONFLICT',
        'Headscale 现网策略指纹已发生变化（expectedLivePolicySha256 不匹配），请刷新审阅后再发布',
      )
    }
    if (state.driftDetected && req.forceOverrideDrift !== true) {
      if (state.revision === 0 && state.driftKind === 'unmanaged_live_policy') {
        const candidateCompiled = compileTailnetPolicy({
          model: req.model,
          nodes: state.nodes,
          user: this.client.user,
        })
        const postDrift = analyzeTailnetPolicyDrift({
          controlMode: state.controlMode,
          revision: 0,
          ...(state.livePolicyRaw !== undefined ? { livePolicyRaw: state.livePolicyRaw } : {}),
          compiledPolicy: candidateCompiled.serialized,
        })
        if (postDrift.driftDetected) {
          const detail = postDrift.summary ?? '本次发布将覆盖或清空 Headscale 现网未纳管规则'
          throw new BrokerRequestError(
            'CONFLICT',
            `${detail}；请先将现网规则完整纳入模型，或确认删除后显式传 forceOverrideDrift: true`,
          )
        }
      } else {
        throw new BrokerRequestError(
          'CONFLICT',
          state.driftSummary ??
            '检测到 Headscale 实际策略与上次发布版本存在外部漂移，请确认后再选择覆盖发布',
        )
      }
    }

    const validation = await this.validate(req.model)
    if (!validation.valid) {
      throw new BrokerRequestError('BAD_REQUEST', validation.errors.join('；') || '策略校验未通过')
    }

    try {
      await this.client.setPolicy(validation.compiledPolicy)
    } catch (error) {
      if (
        error instanceof BrokerHeadscaleError &&
        error.detail !== undefined &&
        /modes other than 'database'/i.test(error.detail)
      ) {
        throw new BrokerRequestError('CONFLICT', 'Headscale 当前未启用 policy.mode: database，无法写入策略')
      }
      throw new BrokerRequestError(
        'SERVICE_UNAVAILABLE',
        `写入 Headscale 策略失败：${error instanceof Error ? error.message : String(error)}`,
      )
    }

    const warnings = [...validation.warnings]
    for (const node of state.nodes) {
      const cfg = req.model.nodePolicies[node.nodeId]
      if (cfg === undefined) continue

      const desiredTags = [...new Set([...node.sysTags, ...cfg.customTags])]
      const currentTags = [...new Set([...node.sysTags, ...node.customTags])]
      if (
        desiredTags.length > 0 &&
        JSON.stringify([...desiredTags].sort()) !== JSON.stringify([...currentTags].sort())
      ) {
        try {
          await this.client.setNodeTags(node.nodeId, desiredTags)
        } catch (error) {
          const msg = `更新节点 ${node.hostname} 标签失败：${error instanceof Error ? error.message : String(error)}`
          this.logger.warn(msg)
          warnings.push(msg)
        }
      }

      const desiredRoutes: string[] = []
      for (const route of node.availableRoutes) {
        const routeCfg = cfg.routes[route.cidr]
        if (routeCfg?.approved === true && !route.danger) desiredRoutes.push(route.cidr)
      }
      if (node.exitNodeAdvertised && cfg.exitNodeApproved) {
        desiredRoutes.push('0.0.0.0/0', '::/0')
      }
      const currentRoutes: string[] = [
        ...node.availableRoutes.filter(r => r.approved).map(r => r.cidr),
        ...(node.exitNodeApproved ? ['0.0.0.0/0', '::/0'] : []),
      ]
      if (JSON.stringify([...desiredRoutes].sort()) !== JSON.stringify([...currentRoutes].sort())) {
        try {
          await this.client.approveNodeRoutes(node.nodeId, desiredRoutes)
        } catch (error) {
          const msg = `更新节点 ${node.hostname} 审批路由失败：${error instanceof Error ? error.message : String(error)}`
          this.logger.warn(msg)
          warnings.push(msg)
        }
      }
    }

    const createdAt = this.now().toISOString()
    const nextRevision = state.revision + 1
    const compiledSha256 = sha256Hex(normalizePolicyJson(validation.compiledPolicy))
    const message =
      req.message ??
      (validation.changes[0] !== undefined
        ? validation.changes[0].replace(/^[+~-]\s*/, '')
        : '发布域内网络策略')

    this.history.push({
      revision: nextRevision,
      model: structuredClone(req.model),
      compiledPolicy: validation.compiledPolicy,
      compiledSha256,
      message,
      changes: validation.changes,
      createdAt,
      publishedBy: callerDeviceId,
    })
    this.saveHistory()

    // 若本机同时具备 Trusted 管理角色，直接同步写入 Workspace NS2 供全网对等节点收敛。
    if (this.workspace !== null && this.workspace.isTrusted) {
      try {
        await this.workspace.putConfig(WORKSPACE_TAILNET_POLICY_KEY, {
          model: req.model,
          revision: nextRevision,
          updatedAt: createdAt,
          message,
          compiledSha256,
        } satisfies WorkspaceTailnetPolicyRecord)
      } catch (error) {
        this.logger.warn(`failed to sync tailnet.policy to workspace NS2: ${String(error)}`)
      }
    }

    this.logger.info(
      `tailnet policy published via broker tailnet-admin: v${nextRevision} by ${callerDeviceId} (${validation.changes.length} changes)`,
    )
    const nextState = await this.getState()
    return {
      revision: nextRevision,
      updatedAt: createdAt,
      changes: validation.changes,
      warnings,
      state: nextState,
    }
  }

  rollback(
    req: TailnetPolicyRollbackRequest,
    callerDeviceId: string,
  ): Promise<TailnetPolicyPublishResponse> {
    return this.enqueueMutation(async () => {
      this.assertCanMutate(callerDeviceId)
      const target = this.history.find(entry => entry.revision === req.targetRevision)
      if (target === undefined) {
        throw new BrokerRequestError('NOT_FOUND', `未找到历史策略版本 v${req.targetRevision}`)
      }
      return this.publishUnlocked(
        {
          model: target.model,
          message: req.message ?? `回滚至历史版本 v${req.targetRevision}`,
          forceOverrideDrift: true,
        },
        callerDeviceId,
      )
    })
  }

  async simulate(req: TailnetPolicySimulateRequest): Promise<TailnetPolicySimulateResponse> {
    const state = await this.getState()
    return simulateTailnetConnectivity({
      model: req.model ?? state.model,
      nodes: state.nodes,
      srcNodeId: req.srcNodeId,
      dstNodeId: req.dstNodeId,
      port: req.port,
      proto: req.proto,
    })
  }

  /** 签发绑定 `tag:starhive-client` 的一次性 preAuthKey 与控制面元数据（仅限已入域活跃节点）。 */
  issueClientPreAuthKey(
    req: TailnetIssueClientPreAuthKeyRequest,
    callerDeviceId: string,
  ): Promise<TailnetIssueClientPreAuthKeyResponse> {
    return issueClientTailnetPreAuthKey({
      client: this.client, root: this.root, workspace: this.workspace, callerDeviceId, now: this.now, logger: this.logger,
      ...(this.home !== undefined ? { home: this.home } : {}),
      ...(this.explicitControlMetadata !== undefined ? { explicitControlMetadata: this.explicitControlMetadata } : {}),
      ...(req.ttlMs !== undefined ? { ttlMs: req.ttlMs } : {}),
    })
  }
}

import {
  createEmptyTailnetPolicyModel,
  tailnetPolicyModelSchema,
  type TailnetControlMode,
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

import type { BrokerHub } from './brokerHub.js'
import type { TailnetConfig } from './config.js'
import { HeadscaleClient, HeadscaleError, type HeadscaleNode } from './headscale.js'
import type { Store } from './store.js'
import {
  buildNodeViews,
  checkRouteDanger,
  compileTailnetPolicy,
  detectRelayConverged,
  normalizePolicyJson,
  sha256Hex,
  simulateTailnetConnectivity,
  summarizePolicyChanges,
  SYSTEM_BASELINE_RULES,
  TAG_RELAY,
  type CompiledHeadscalePolicy,
} from './tailnetPolicyCompiler.js'
import { nowIso, type Clock, type Logger } from './types.js'

export {
  buildNodeViews,
  checkRouteDanger,
  compileTailnetPolicy,
  detectRelayConverged,
  normalizePolicyJson,
  sha256Hex,
  simulateTailnetConnectivity,
  summarizePolicyChanges,
  SYSTEM_BASELINE_RULES,
  type CompiledHeadscalePolicy,
}

export class TailnetPolicyError extends Error {
  readonly status: number
  readonly code: 'BAD_REQUEST' | 'CONFLICT' | 'NOT_FOUND' | 'UNAVAILABLE'

  constructor(
    status: number,
    code: 'BAD_REQUEST' | 'CONFLICT' | 'NOT_FOUND' | 'UNAVAILABLE',
    message: string,
  ) {
    super(message)
    this.name = 'TailnetPolicyError'
    this.status = status
    this.code = code
  }
}

export interface TailnetPolicyServiceOptions {
  store: Store
  brokerHub: BrokerHub
  getTailnetConfig: () => TailnetConfig | undefined
  getHeadscaleClient: () => HeadscaleClient | undefined
  clock: Clock
  logger: Logger
}

export class TailnetPolicyService {
  private readonly store: Store
  private readonly brokerHub: BrokerHub
  private readonly getTailnetConfig: () => TailnetConfig | undefined
  private readonly getHeadscaleClient: () => HeadscaleClient | undefined
  private readonly clock: Clock
  private readonly logger: Logger

  constructor(options: TailnetPolicyServiceOptions) {
    this.store = options.store
    this.brokerHub = options.brokerHub
    this.getTailnetConfig = options.getTailnetConfig
    this.getHeadscaleClient = options.getHeadscaleClient
    this.clock = options.clock
    this.logger = options.logger
  }

  private getStoredModelAndMeta(): {
    model: TailnetPolicyModel
    revision: number
    updatedAt?: string
    compiledSha256?: string
  } {
    const latest = this.store.getLatestTailnetPolicyRevision()
    if (latest === undefined) {
      return { model: createEmptyTailnetPolicyModel(), revision: 0 }
    }
    const parsed = tailnetPolicyModelSchema.safeParse(JSON.parse(latest.modelJson) as unknown)
    return {
      model: parsed.success ? parsed.data : createEmptyTailnetPolicyModel(),
      revision: latest.revision,
      updatedAt: latest.createdAt,
      compiledSha256: latest.compiledSha256,
    }
  }

  private listHistory(): TailnetPolicyRevisionSummary[] {
    return this.store.listTailnetPolicyRevisions(50).map(row => {
      let changes: string[] = []
      try {
        const parsed = JSON.parse(row.changesJson) as unknown
        if (Array.isArray(parsed)) {
          changes = parsed.filter((item): item is string => typeof item === 'string')
        }
      } catch {
        changes = []
      }
      return {
        revision: row.revision,
        message: row.message,
        changes,
        compiledSha256: row.compiledSha256,
        createdAt: row.createdAt,
      }
    })
  }

  private buildDeviceToNodeMap(): Map<string, string> {
    const map = new Map<string, string>()
    const devices = this.brokerHub.listSummaries()
    for (const device of devices) {
      const token = this.store.findJoinTokenByDevice(device.deviceId)
      if (token === undefined) continue
      const issuance = this.store.getNetIssuanceByJoinTokenHash(token.hash)
      if (issuance?.nodeId !== undefined && issuance.nodeId !== null) {
        map.set(device.deviceId, issuance.nodeId)
      }
    }
    return map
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
    const config = this.getTailnetConfig()
    const client = this.getHeadscaleClient()
    const stored = this.getStoredModelAndMeta()
    const history = this.listHistory()

    if (config === undefined || client === undefined) {
      const compiled = compileTailnetPolicy({ model: stored.model, nodes: [], user: 'starhive' })
      return {
        enabled: false,
        controlMode: 'unavailable',
        controlModeReason: 'Hub 尚未配置 Tailnet 控制面（state/config.json 缺少 tailnet 段）',
        relayConverged: false,
        driftDetected: false,
        revision: stored.revision,
        ...(stored.updatedAt !== undefined ? { updatedAt: stored.updatedAt } : {}),
        model: stored.model,
        compiledPolicy: compiled.serialized,
        nodes: [],
        baselineRules: [...SYSTEM_BASELINE_RULES],
        history,
      }
    }

    let hsNodes: HeadscaleNode[] = []
    let livePolicyRaw: string | undefined
    let controlMode: TailnetControlMode = 'database'
    let controlModeReason: string | undefined

    try {
      const [fetchedNodes, policySnap] = await Promise.all([
        client.listNodes(),
        client.getPolicy(),
      ])
      hsNodes = fetchedNodes
      livePolicyRaw = policySnap.policy
      if (policySnap.empty === true) {
        controlMode = 'database'
      } else if (policySnap.updatedAt === null) {
        controlMode = 'file'
        controlModeReason =
          '当前 Headscale 为 policy.mode: file（只读模式），请在宿主机运行 `node scripts/install-net.mjs policy migrate-db` 迁移至 database 模式后即可在线发布。'
      } else {
        controlMode = 'database'
      }
    } catch (error) {
      controlMode = 'unavailable'
      controlModeReason = `连接 Headscale 管理 API 失败：${error instanceof Error ? error.message : String(error)}`
    }

    const nodes = buildNodeViews(hsNodes, this.brokerHub.listSummaries(), this.buildDeviceToNodeMap())
    const hydratedModel =
      stored.revision === 0 ? this.hydrateModelWithLiveNodes(stored.model, nodes) : stored.model
    const compiled = compileTailnetPolicy({ model: hydratedModel, nodes, user: config.user })

    const liveNorm = livePolicyRaw !== undefined ? normalizePolicyJson(livePolicyRaw) : ''
    const livePolicySha256 = liveNorm !== '' ? sha256Hex(liveNorm) : undefined
    const driftDetected =
      controlMode === 'database' &&
      stored.revision > 0 &&
      livePolicySha256 !== undefined &&
      stored.compiledSha256 !== undefined &&
      livePolicySha256 !== stored.compiledSha256

    const relayConverged =
      livePolicyRaw !== undefined && livePolicyRaw.trim() !== ''
        ? detectRelayConverged(livePolicyRaw)
        : true

    return {
      enabled: true,
      controlMode,
      ...(controlModeReason !== undefined ? { controlModeReason } : {}),
      relayConverged,
      driftDetected,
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
    const config = this.getTailnetConfig()
    const client = this.getHeadscaleClient()

    const compiled = compileTailnetPolicy({
      model,
      nodes: state.nodes,
      user: config?.user ?? 'starhive',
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
            ? 'Hub 8443、Mesh 8445、管理员防自锁通道完整受保护，无危险冲突网段。'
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

    if (client !== undefined && state.controlMode !== 'unavailable') {
      try {
        const hsCheck = await client.checkPolicy(compiled.serialized)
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
      warnings.push('Headscale 控制面当前不可达，已仅执行本地静态基线校验。')
      gates.push({
        id: 'headscale-check',
        title: 'Headscale 运行时仿真校验',
        ok: false,
        detail: '控制面不可达，无法执行线上校验。',
      })
    }

    return {
      valid: errors.length === 0 && gates.every(g => g.ok),
      errors,
      warnings,
      gates,
      changes,
      compiledPolicy: compiled.serialized,
      previousCompiledPolicy: state.compiledPolicy,
    }
  }

  async publish(req: TailnetPolicyPublishRequest): Promise<TailnetPolicyPublishResponse> {
    const state = await this.getState()
    const client = this.getHeadscaleClient()
    if (!state.enabled || client === undefined) {
      throw new TailnetPolicyError(503, 'UNAVAILABLE', 'Tailnet 控制面未启用或不可用')
    }
    if (state.controlMode === 'file') {
      throw new TailnetPolicyError(
        409,
        'CONFLICT',
        '当前 Headscale 为只读 file 模式，请先运行 `node scripts/install-net.mjs policy migrate-db` 迁移至 database 模式',
      )
    }
    if (state.controlMode === 'unavailable') {
      throw new TailnetPolicyError(
        503,
        'UNAVAILABLE',
        state.controlModeReason ?? 'Headscale 控制面当前不可达',
      )
    }
    if (req.expectedRevision !== undefined && req.expectedRevision !== state.revision) {
      throw new TailnetPolicyError(
        409,
        'CONFLICT',
        `策略版本已更新（当前 v${state.revision}，提交基线 v${req.expectedRevision}），请刷新后重试`,
      )
    }
    if (state.driftDetected && req.forceOverrideDrift !== true) {
      throw new TailnetPolicyError(
        409,
        'CONFLICT',
        '检测到 Headscale 实际策略与 Starhive 上次发布版本存在外部漂移，请确认后再选择覆盖发布',
      )
    }

    const validation = await this.validate(req.model)
    if (!validation.valid) {
      throw new TailnetPolicyError(
        400,
        'BAD_REQUEST',
        validation.errors.join('；') || '策略校验未通过',
      )
    }

    try {
      await client.setPolicy(validation.compiledPolicy)
    } catch (error) {
      if (
        error instanceof HeadscaleError &&
        error.detail !== undefined &&
        /modes other than 'database'/i.test(error.detail)
      ) {
        throw new TailnetPolicyError(
          409,
          'CONFLICT',
          'Headscale 当前未启用 policy.mode: database，无法写入策略',
        )
      }
      throw new TailnetPolicyError(
        503,
        'UNAVAILABLE',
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
          await client.setNodeTags(node.nodeId, desiredTags)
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
          await client.approveNodeRoutes(node.nodeId, desiredRoutes)
        } catch (error) {
          const msg = `更新节点 ${node.hostname} 审批路由失败：${error instanceof Error ? error.message : String(error)}`
          this.logger.warn(msg)
          warnings.push(msg)
        }
      }
    }

    const now = nowIso(this.clock)
    const compiledSha256 = sha256Hex(normalizePolicyJson(validation.compiledPolicy))
    const message =
      req.message ??
      (validation.changes[0] !== undefined
        ? validation.changes[0].replace(/^[+~-]\s*/, '')
        : '发布域内网络策略')

    const inserted = this.store.insertTailnetPolicyRevision({
      modelJson: JSON.stringify(req.model),
      compiledJson: validation.compiledPolicy,
      compiledSha256,
      message,
      changesJson: JSON.stringify(validation.changes),
      createdAt: now,
    })

    this.logger.info(
      `tailnet policy published: v${inserted.revision} (${validation.changes.length} changes)`,
    )
    const nextState = await this.getState()
    return {
      revision: inserted.revision,
      updatedAt: inserted.createdAt,
      changes: validation.changes,
      warnings,
      state: nextState,
    }
  }

  async rollback(req: TailnetPolicyRollbackRequest): Promise<TailnetPolicyPublishResponse> {
    const target = this.store.getTailnetPolicyRevision(req.targetRevision)
    if (target === undefined) {
      throw new TailnetPolicyError(404, 'NOT_FOUND', `未找到历史策略版本 v${req.targetRevision}`)
    }
    const parsed = tailnetPolicyModelSchema.safeParse(JSON.parse(target.modelJson) as unknown)
    if (!parsed.success) {
      throw new TailnetPolicyError(400, 'BAD_REQUEST', `历史版本 v${req.targetRevision} 数据损坏`)
    }
    return this.publish({
      model: parsed.data,
      message: req.message ?? `回滚至历史版本 v${req.targetRevision}`,
      forceOverrideDrift: true,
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
}

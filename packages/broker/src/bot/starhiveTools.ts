import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  DEFAULT_FLOW_ATTENTION_GATE,
  discoverNodeProjectsRequestSchema,
  incubateScenarioBotsRequestSchema,
  onboardRemoteNodeRequestSchema,
  projectDisplayName,
  sshTargetInputSchema,
  type BotDefinition,
  type DiscoverNodeProjectsRequest,
  type DiscoverNodeProjectsResult,
  type DiscoveredNodeProject,
  type IncubateScenarioBotsRequest,
  type IncubateScenarioBotsResult,
  type OnboardRemoteNodeRequest,
  type OnboardRemoteNodeResult,
  type RemoteNodeProbeResult,
  type ScenarioFlow,
  type SshTargetInput,
} from '@starhive/protocol'

import type { ScenarioFlowStore } from '../flow/store.js'
import { BrokerRequestError } from '../shared/errors.js'
import { exportMemberBundleFromRuntime } from '../workspace/memberBundle.js'
import type { WorkspaceRuntime } from '../workspace/runtime.js'
import type { WorkspaceBotRegistryService } from './registry.js'
import {
  EphemeralSshCredentialStore,
  execSshWithAskpass,
  type EphemeralSshCredential,
  type SshExecResult,
} from './sshAskpass.js'

export type SshRunnerFn = (options: {
  target: SshTargetInput
  remoteCommand: string
  stdinData?: string
  credential?: EphemeralSshCredential
  timeoutMs?: number
}) => Promise<SshExecResult>

export interface StarhiveOnboardingServiceDeps {
  brokerRoot: string
  workspace: WorkspaceRuntime
  registry: WorkspaceBotRegistryService
  flowStore: ScenarioFlowStore
  credentialStore?: EphemeralSshCredentialStore
  sshRunner?: SshRunnerFn
  listOnlineDeviceProjects?: (deviceId: string) => Promise<Array<{ path: string; name?: string }>>
}

const READONLY_PROBE_SCRIPT = [
  'echo "HOSTNAME=$(hostname 2>/dev/null || echo unknown)"',
  'echo "OS=$(uname -s 2>/dev/null || echo unknown)"',
  'echo "ARCH=$(uname -m 2>/dev/null || echo unknown)"',
  'command -v tailscale >/dev/null 2>&1 && echo "TAILSCALE=1" || echo "TAILSCALE=0"',
  'tailscale ip -4 2>/dev/null | head -n 1 | awk \'{print "TSIP="$1}\'',
  'df -BG / 2>/dev/null | tail -n 1 | awk \'{gsub(/G/,"",$4); print "DISK_FREE_GB="$4}\'',
  'command -v docker >/dev/null 2>&1 && echo "DOCKER=1" || echo "DOCKER=0"',
  'command -v systemctl >/dev/null 2>&1 && echo "SYSTEMD=1" || echo "SYSTEMD=0"',
  'for d in "$HOME" /srv /opt; do [ -d "$d" ] && find "$d" -maxdepth 2 \\( -name ".git" -o -name "docker-compose.yml" -o -name "compose.yml" \\) 2>/dev/null | head -n 20; done | sed \'s|^|DIR=|\'',
].join('; ')

function sanitizeDeviceIdCandidate(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return cleaned.length > 0 ? cleaned.slice(0, 64) : `node-${randomBytes(3).toString('hex')}`
}

function scrubAndUnlink(filePath: string): void {
  if (!existsSync(filePath)) return
  try {
    writeFileSync(filePath, Buffer.alloc(128, 0), { mode: 0o600 })
  } catch {
    // ignore overwrite error
  }
  try {
    unlinkSync(filePath)
  } catch {
    // ignore unlink error
  }
}

/**
 * 创世 `Starhive Bot` 专属 Vibe Onboarding 工具服务：
 * - `probeRemoteNode`：只读 SSH 探测 OS/架构/Tailscale/磁盘/常见项目目录；
 * - `onboardRemoteNode`：Root 自动签发一次性 `0600` Member Bundle → SSH 部署 + `apply-bundle` → 立即销毁本地与远端临时包及内存态 SSH 凭据；
 * - `discoverNodeProjects`：盘点目标节点 Git / Docker Compose / Systemd 项目并生成 Scenario Bot 孵化建议；
 * - `incubateScenarioBots`：一键批量创建 Scenario Bot 与初始 ScenarioFlow。
 */
export class StarhiveOnboardingService {
  readonly credentialStore: EphemeralSshCredentialStore
  private readonly sshRunner: SshRunnerFn

  constructor(private readonly deps: StarhiveOnboardingServiceDeps) {
    this.credentialStore = deps.credentialStore ?? new EphemeralSshCredentialStore()
    this.sshRunner = deps.sshRunner ?? execSshWithAskpass
  }

  private assertActiveMember(action: string): void {
    if (!this.deps.workspace.canWrite) {
      throw new BrokerRequestError(
        'UNAUTHORIZED',
        `仅活跃入域成员节点可执行「${action}」`,
      )
    }
  }

  private resolveCredential(target: SshTargetInput): EphemeralSshCredential | undefined {
    if (target.credentialTicketId === undefined) return undefined
    const cred = this.credentialStore.get(target.credentialTicketId)
    if (cred === undefined) {
      throw new BrokerRequestError(
        'BAD_REQUEST',
        '临时 SSH 凭据票据已过期或不存在，请重新在凭据卡中输入',
      )
    }
    return cred
  }

  async probeRemoteNode(rawTarget: SshTargetInput): Promise<RemoteNodeProbeResult> {
    this.assertActiveMember('SSH 只读探测远端节点')
    const target = sshTargetInputSchema.parse(rawTarget)
    const cred = this.resolveCredential(target)

    const res = await this.sshRunner({
      target,
      remoteCommand: READONLY_PROBE_SCRIPT,
      ...(cred !== undefined ? { credential: cred } : {}),
      timeoutMs: 20_000,
    })

    if (res.exitCode !== 0) {
      return {
        host: target.host,
        port: target.port,
        username: target.username,
        reachable: false,
        ...(res.authFailed ? { needsCredential: true } : {}),
        discoveredDirs: [],
        error: res.stderr.trim().slice(0, 500) || `SSH exited with code ${res.exitCode}`,
      }
    }

    let hostname: string | undefined
    let os: string | undefined
    let arch: string | undefined
    let hasTailscale = false
    let tailscaleIp: string | undefined
    let diskFreeGb: number | undefined
    let dockerDetected = false
    let systemdDetected = false
    const dirs = new Set<string>()

    for (const rawLine of res.stdout.split('\n')) {
      const line = rawLine.trim()
      if (line.startsWith('HOSTNAME=')) hostname = line.slice('HOSTNAME='.length).trim()
      else if (line.startsWith('OS=')) os = line.slice('OS='.length).trim().toLowerCase()
      else if (line.startsWith('ARCH=')) arch = line.slice('ARCH='.length).trim()
      else if (line === 'TAILSCALE=1') hasTailscale = true
      else if (line.startsWith('TSIP=')) {
        const ip = line.slice('TSIP='.length).trim()
        if (ip.length > 0) tailscaleIp = ip
      } else if (line.startsWith('DISK_FREE_GB=')) {
        const n = Number(line.slice('DISK_FREE_GB='.length).trim())
        if (Number.isFinite(n) && n >= 0) diskFreeGb = n
      } else if (line === 'DOCKER=1') dockerDetected = true
      else if (line === 'SYSTEMD=1') systemdDetected = true
      else if (line.startsWith('DIR=')) {
        const found = line.slice('DIR='.length).trim()
        const parent = found.replace(/\/(\.git|docker-compose\.yml|compose\.yml)$/, '')
        if (parent.length > 0) dirs.add(parent)
      }
    }

    return {
      host: target.host,
      port: target.port,
      username: target.username,
      reachable: true,
      ...(hostname !== undefined ? { hostname } : {}),
      ...(os !== undefined ? { os } : {}),
      ...(arch !== undefined ? { arch } : {}),
      hasTailscale,
      ...(tailscaleIp !== undefined ? { tailscaleIp } : {}),
      ...(diskFreeGb !== undefined ? { diskFreeGb } : {}),
      dockerDetected,
      systemdDetected,
      discoveredDirs: [...dirs].slice(0, 32),
      suggestedDeviceId: sanitizeDeviceIdCandidate(hostname ?? target.host),
    }
  }

  async onboardRemoteNode(rawReq: OnboardRemoteNodeRequest): Promise<OnboardRemoteNodeResult> {
    if (this.deps.workspace.role !== 'root') {
      throw new BrokerRequestError(
        'UNAUTHORIZED',
        '仅 Root 节点可签发 Member Bundle 并纳管新设备',
      )
    }
    const req = onboardRemoteNodeRequestSchema.parse(rawReq)
    const cred = this.resolveCredential(req.target)
    const localBundlePath = join(
      tmpdir(),
      `starhive-member-${req.deviceId}-${randomBytes(6).toString('hex')}.json`,
    )

    let approvedDeviceId: string | null = null
    const rollbackApprovedMember = async (reason: string): Promise<string | undefined> => {
      if (approvedDeviceId === null) return undefined
      const deviceIdToRevoke = approvedDeviceId
      approvedDeviceId = null
      try {
        await this.deps.workspace.revokeDevice(deviceIdToRevoke, reason)
        return undefined
      } catch (err) {
        return err instanceof Error ? err.message : String(err)
      }
    }

    try {
      const exported = await exportMemberBundleFromRuntime(this.deps.workspace, {
        brokerRoot: this.deps.brokerRoot,
        deviceId: req.deviceId,
        label: req.label,
        role: req.role,
        outPath: localBundlePath,
        ...(req.dryRun === true ? { dryRun: true } : {}),
      })

      if (req.dryRun === true) {
        return {
          ok: true,
          deviceId: exported.deviceId,
          label: req.label,
          role: exported.role,
          workspaceId: exported.workspaceId,
          bundleCleaned: true,
          serviceStarted: false,
          summary: `已完成预演签发 Member Bundle（${exported.deviceId}，角色：${exported.role}），并已立即销毁本地临时包。`,
        }
      }
      approvedDeviceId = exported.deviceId

      const bundleJson = readFileSync(localBundlePath, 'utf8')
      const remoteBundlePath = `/tmp/starhive-bundle-${randomBytes(8).toString('hex')}.json`
      // 远端始终 umask 077 写入，并在 apply-bundle 后通过 trap 无条件清理临时 bundle
      const applyCmd = [
        `umask 077`,
        `trap 'rm -f ${remoteBundlePath}' EXIT`,
        `cat > ${remoteBundlePath}`,
        `if command -v starhive-broker >/dev/null 2>&1; then`,
        `  starhive-broker workspace apply-bundle --bundle ${remoteBundlePath} --enable-web`,
        `else`,
        `  echo "STARHIVE_BROKER_MISSING" >&2; exit 127`,
        `fi`,
      ].join('\n')

      const res = await this.sshRunner({
        target: req.target,
        remoteCommand: applyCmd,
        stdinData: bundleJson,
        ...(cred !== undefined ? { credential: cred } : {}),
        timeoutMs: 90_000,
      })

      if (res.exitCode !== 0) {
        const rollbackErr = await rollbackApprovedMember(`onboarding_failed:exit_${res.exitCode}`)
        const baseError = res.stderr.trim().slice(0, 500) || `SSH exited with code ${res.exitCode}`
        return {
          ok: false,
          deviceId: exported.deviceId,
          label: req.label,
          role: exported.role,
          workspaceId: exported.workspaceId,
          bundleCleaned: true,
          serviceStarted: false,
          ...(res.authFailed ? { needsCredential: true } : {}),
          summary:
            rollbackErr === undefined
              ? `远端部署失败（exit=${res.exitCode}），已自动吊销临时成员资格`
              : `远端部署失败（exit=${res.exitCode}），自动回滚成员资格失败：${rollbackErr}`,
          error:
            rollbackErr === undefined
              ? baseError
              : `${baseError} (rollback failed: ${rollbackErr})`,
        }
      }

      return {
        ok: true,
        deviceId: exported.deviceId,
        label: req.label,
        role: exported.role,
        workspaceId: exported.workspaceId,
        bundleCleaned: true,
        serviceStarted: true,
        summary: `节点「${req.label}」(${exported.deviceId}) 已完成 Member Bundle 入域并清理临时凭据，角色：${exported.role}。`,
      }
    } catch (err) {
      await rollbackApprovedMember('onboarding_exception')
      throw err
    } finally {
      scrubAndUnlink(localBundlePath)
      if (req.target.credentialTicketId !== undefined) {
        this.credentialStore.revoke(req.target.credentialTicketId)
      }
    }
  }

  async discoverNodeProjects(
    rawReq: DiscoverNodeProjectsRequest,
  ): Promise<DiscoverNodeProjectsResult> {
    this.assertActiveMember('盘点节点项目与服务')
    const req = discoverNodeProjectsRequestSchema.parse(rawReq)
    const projects: DiscoveredNodeProject[] = []

    if (this.deps.listOnlineDeviceProjects !== undefined) {
      const online = await this.deps.listOnlineDeviceProjects(req.deviceId).catch(() => [])
      for (const item of online) {
        projects.push({
          path: item.path,
          name: item.name ?? projectDisplayName(item.path),
          kind: 'git',
        })
      }
    }

    if (projects.length === 0 && req.sshTarget !== undefined) {
      const probe = await this.probeRemoteNode(req.sshTarget)
      for (const dir of probe.discoveredDirs) {
        projects.push({
          path: dir,
          name: projectDisplayName(dir),
          kind: probe.dockerDetected && /docker|compose|srv/i.test(dir) ? 'docker_compose' : 'git',
        })
      }
    }

    const recommendedBots: DiscoverNodeProjectsResult['recommendedBots'] = []
    if (projects.length > 0) {
      const member = this.deps.workspace.getActiveMemberInfo(req.deviceId)
      const label = member?.label ?? req.deviceId
      const hasOps = projects.some(p => p.kind === 'docker_compose' || /proxy|caddy|nginx|sing-box|nas|infra/i.test(p.name))
      recommendedBots.push({
        bot: {
          kind: 'scenario',
          name: hasOps ? `${label} 运维管家` : `${label} 研发助手`,
          avatar: hasOps ? '🧭' : '🚀',
          description: `就近宿主于 ${label}，统一管理该节点发现的 ${projects.length} 个项目与日常巡检`,
          personaPrompt: `你是「${label}」场景控制面代理，优先关注服务健康、代码变更与最小打扰原则。`,
          hostDeviceId: req.deviceId,
        },
        initialFlows: [
          {
            name: `${label} 每日健康巡检`,
            description: '每日凌晨检查磁盘与服务状态，正常静默、异常再提醒',
            enabled: true,
            sourceTrust: 'trusted',
            trigger: { kind: 'schedule', expr: '0 3 * * *' },
            steps: [
              {
                id: 'check-1',
                kind: 'remote_check',
                target: { deviceId: req.deviceId },
                command: 'df -h /',
              },
              {
                id: 'synth-1',
                kind: 'bot_synthesize',
                promptTemplate: '汇总磁盘检查结果：{{prev.check-1.summary}}，仅异常时通知。',
                outputSchema: 'report',
              },
            ],
            attentionGate: { ...DEFAULT_FLOW_ATTENTION_GATE },
            createdBy: 'bot_conversation',
          },
        ],
        rationale: `在 ${label} 上发现了 ${projects.length} 个项目，推荐就近宿主以实现零网络跳数编排。`,
      })
    }

    return {
      deviceId: req.deviceId,
      projects,
      recommendedBots,
    }
  }

  async incubateScenarioBots(
    rawReq: IncubateScenarioBotsRequest,
  ): Promise<IncubateScenarioBotsResult> {
    this.assertActiveMember('一键孵化 Scenario Bot')
    const req = incubateScenarioBotsRequestSchema.parse(rawReq)
    const createdBots: BotDefinition[] = []
    const createdFlows: ScenarioFlow[] = []

    for (const item of req.items) {
      const bot = await this.deps.registry.upsertBot(item.bot)
      createdBots.push(bot)
      for (const flowInput of item.initialFlows ?? []) {
        const flow = await this.deps.flowStore.upsertFlow(bot.id, flowInput)
        createdFlows.push(flow)
      }
    }

    return { createdBots, createdFlows }
  }
}

import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import type { TailnetConfig, TailnetEntry } from './config.js'
import { HeadscaleClient, type HeadscaleNode } from './headscale.js'
import {
  buildJoinScript,
  collectDarwinPackages,
  encodeAccessCode,
  writeJoinScript,
  type TailnetMode,
} from './join-script.js'
import type { Store } from './store.js'
import { nowIso, type Clock, type Logger } from './types.js'

/** join.sh 使用的 bootstrap 目录（相对 hub root）。 */
export function netBootstrapDir(root: string): string {
  return join(root, 'state', 'net', 'bootstrap')
}

function shq(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function sha256FileHex(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

export interface NetServiceOptions {
  root: string
  config: TailnetConfig
  store: Store
  logger: Logger
  clock: Clock
  headscale?: HeadscaleClient
  /** 绑定 node id 的轮询间隔，默认 2s。 */
  bindIntervalMs?: number
  /** 绑定轮询上限，默认 5 分钟。 */
  bindTimeoutMs?: number
  /** 过期 key 清理周期，默认 60s。 */
  expirySweepMs?: number
  /** 默认 1h。 */
  netOnlyTtlMs?: number
}

export interface IssuedAccess {
  accessCode: string
  netCommand: string
  keyId: string
  expiresAt: string
}

/**
 * tailnet 接入编排：headscale key 签发、绑定 node id、撤销与 join.sh。
 * 所有 headscale 调用失败都在调用方决定是否影响主流程；后台清理只记日志。
 */
export class NetService {
  private readonly root: string
  private readonly config: TailnetConfig
  private readonly store: Store
  private readonly logger: Logger
  private readonly clock: Clock
  private readonly headscale: HeadscaleClient
  private readonly bootstrapDir: string
  private readonly bindIntervalMs: number
  private readonly bindTimeoutMs: number
  private readonly netOnlyTtlMs: number
  private readonly bindTimers = new Set<NodeJS.Timeout>()
  private readonly bindStarted = new Set<string>()
  private readonly expiredKeys = new Set<string>()
  private expiryTimer: NodeJS.Timeout | undefined
  private joinScriptReady = false
  private closed = false

  constructor(options: NetServiceOptions) {
    this.root = resolve(options.root)
    this.config = options.config
    this.store = options.store
    this.logger = options.logger
    this.clock = options.clock
    this.bootstrapDir = netBootstrapDir(this.root)
    this.bindIntervalMs = options.bindIntervalMs ?? 2_000
    this.bindTimeoutMs = options.bindTimeoutMs ?? 5 * 60 * 1000
    this.netOnlyTtlMs = options.netOnlyTtlMs ?? 60 * 60 * 1000
    this.headscale =
      options.headscale ??
      new HeadscaleClient({
        apiUrl: this.config.apiUrl,
        apiKeyFile: resolve(this.root, this.config.apiKeyFile),
        user: this.config.user,
        logger: options.logger,
      })

    this.prepareJoinScript()

    const sweepInterval = options.expirySweepMs ?? 60_000
    if (sweepInterval > 0) {
      this.expiryTimer = setInterval(() => {
        void this.expireStaleKeys().catch(error => {
          this.logger.warn(`tailnet key expiry sweep failed: ${errorMessage(error)}`)
        })
      }, Math.max(100, sweepInterval))
      this.expiryTimer.unref()
    }
  }

  get enabled(): boolean {
    return this.joinScriptReady
  }

  getHeadscaleClient(): HeadscaleClient {
    return this.headscale
  }

  getTailnetConfig(): TailnetConfig {
    return this.config
  }

  private entry(name: string | undefined): TailnetEntry {
    if (name !== undefined) {
      const found = this.config.entries.find(candidate => candidate.name === name)
      if (found === undefined) throw new Error(`unknown tailnet entry: ${name}`)
      return found
    }
    const first = this.config.entries[0]
    if (first === undefined) throw new Error('tailnet has no entries')
    return first
  }

  private controlPort(): string {
    const url = new URL(this.config.controlUrl)
    return url.port === '' ? '443' : url.port
  }

  /** 让设备拉取 join.sh 的一行命令（入口可切换）。整体包在子 shell 里：粘进交互终端时 exit 不会关掉用户的 shell。 */
  buildNetCommand(entryName?: string): string {
    const entry = this.entry(entryName)
    const relative = this.config.controlUrl.slice(new URL(this.config.controlUrl).origin.length)
    const bootstrapPath = `${relative}/bootstrap/join.sh`.replace(/\/+/g, '/')
    return [
      '(d=$(mktemp -d)',
      `&& curl -fsSk --noproxy '*' --pinnedpubkey ${shq(this.config.bootstrapPin)}`,
      `-o "$d/join.sh" --resolve ${this.config.controlHost}:${this.controlPort()}:${entry.publicIp}`,
      `${shq(`${new URL(this.config.controlUrl).origin}${bootstrapPath}`)}`,
      '&& sh "$d/join.sh"; rc=$?; rm -rf "$d"; exit $rc)',
    ].join(' ')
  }

  private prepareJoinScript(): void {
    try {
      const caPath = join(this.root, 'state', 'tls', 'ca.crt')
      const caPem = readFileSync(caPath, 'utf8')
      const packagePath = join(this.bootstrapDir, this.config.tailscalePackage)
      const tailscaleSha256 = sha256FileHex(packagePath)
      const content = buildJoinScript({
        controlUrl: this.config.controlUrl,
        controlHost: this.config.controlHost,
        bootstrapPin: this.config.bootstrapPin,
        tailscaleUrl: `${this.config.controlUrl}/bootstrap/${encodeURIComponent(this.config.tailscalePackage)}`,
        tailscaleSha256,
        darwinPackages: collectDarwinPackages(this.bootstrapDir, this.config.controlUrl),
        caPem,
        hubTailnetUrl: this.config.hubTailnetUrl,
        hubPin: this.config.hubPin,
      })
      writeJoinScript(this.bootstrapDir, content)
      this.joinScriptReady = true
    } catch (error) {
      this.joinScriptReady = false
      this.logger.warn(`tailnet join.sh is not ready: ${errorMessage(error)}`)
    }
  }

  private access(
    mode: TailnetMode,
    key: { id: string; key: string },
    expiry: string,
    joinToken: string,
    entryName: string | undefined,
  ): IssuedAccess {
    if (!this.joinScriptReady) throw new Error('tailnet bootstrap is not ready')
    const entry = this.entry(entryName)
    return {
      accessCode: encodeAccessCode({
        authKey: key.key,
        joinToken,
        mode,
        controlIp: entry.publicIp,
      }),
      netCommand: this.buildNetCommand(entry.name),
      keyId: key.id,
      expiresAt: expiry,
    }
  }

  /** 普通接入：签 device 标签 key，并把 join token 绑定到 pre-auth key。 */
  async issueForJoinToken(input: {
    joinToken: string
    joinTokenHash: string
    expiresAt: string
    entry?: string
  }): Promise<IssuedAccess> {
    if (!this.joinScriptReady) throw new Error('tailnet bootstrap is not ready')
    const preAuthKey = await this.headscale.createPreAuthKey({
      expiration: input.expiresAt,
      aclTags: [this.config.deviceTag],
    })
    this.store.createNetIssuance({
      id: randomUUID(),
      keyId: preAuthKey.id,
      joinTokenHash: input.joinTokenHash,
      tag: this.config.deviceTag,
      createdAt: nowIso(this.clock),
    })
    return this.access('full', preAuthKey, input.expiresAt, input.joinToken, input.entry)
  }

  /** 只入网：签 admin 标签 key，不签 starhive join token。 */
  async issueNetOnly(entry?: string): Promise<IssuedAccess> {
    if (!this.joinScriptReady) throw new Error('tailnet bootstrap is not ready')
    const expiresAt = new Date(this.clock() + this.netOnlyTtlMs).toISOString()
    const preAuthKey = await this.headscale.createPreAuthKey({
      expiration: expiresAt,
      aclTags: [this.config.adminTag],
    })
    this.store.createNetIssuance({
      id: randomUUID(),
      keyId: preAuthKey.id,
      joinTokenHash: null,
      tag: this.config.adminTag,
      createdAt: nowIso(this.clock),
    })
    return this.access('net', preAuthKey, expiresAt, '', entry)
  }

  /** enroll 成功后后台按 pre-auth key id 绑定 headscale node id。 */
  onEnrolled(joinTokenHash: string): void {
    const issuance = this.store.getNetIssuanceByJoinTokenHash(joinTokenHash)
    if (issuance === undefined || issuance.nodeId !== null) return
    if (this.bindStarted.has(issuance.id)) return
    this.bindStarted.add(issuance.id)
    const deadline = this.clock() + this.bindTimeoutMs
    const attempt = (): void => {
      if (this.closed) return
      let bound = false
      void this.findNode(issuance.keyId)
        .then(node => {
          if (node !== undefined) {
            this.store.setNetIssuanceNodeId(issuance.id, node.id)
            this.logger.info(`tailnet node bound: ${node.name || node.id} (key ${issuance.keyId})`)
            bound = true
          }
        })
        .catch(error => {
          this.logger.warn(`tailnet node binding failed: ${errorMessage(error)}`)
        })
        .finally(() => {
          if (this.closed) return
          // 绑定成功即停止轮询（此前 .then 里的 return 拦不住 .finally 续排，会每 2 秒重复绑定）。
          if (bound || this.clock() >= deadline) {
            this.bindStarted.delete(issuance.id)
            return
          }
          const timer = setTimeout(attempt, Math.max(10, this.bindIntervalMs))
          timer.unref()
          this.bindTimers.add(timer)
        })
    }
    attempt()
  }

  private async findNode(keyId: string): Promise<HeadscaleNode | undefined> {
    return this.headscale.findNodeByPreAuthKey({ id: keyId })
  }

  /** join token 过期且未使用时，显式 expire 对应 pre-auth key（幂等，去重）。 */
  async expireStaleKeys(now = nowIso(this.clock)): Promise<void> {
    for (const issuance of this.store.listNetIssuances()) {
      if (issuance.joinTokenHash === null || this.expiredKeys.has(issuance.id)) continue
      const token = this.store.getJoinToken(issuance.joinTokenHash)
      if (token === undefined || token.usedAt !== null || token.expiresAt > now) continue
      try {
        await this.headscale.expirePreAuthKey(issuance.keyId)
        this.expiredKeys.add(issuance.id)
        this.logger.info(`tailnet pre-auth key expired: ${issuance.keyId}`)
      } catch (error) {
        this.logger.warn(`tailnet pre-auth key expire failed: ${errorMessage(error)}`)
      }
    }
  }

  /** 移除设备时按 headscale node id 删除节点；失败只记日志。 */
  async removeDeviceNode(deviceId: string): Promise<void> {
    const token = this.store.findJoinTokenByDevice(deviceId)
    if (token === undefined) return
    const issuance = this.store.getNetIssuanceByJoinTokenHash(token.hash)
    if (issuance === undefined) return
    try {
      const nodeId =
        issuance.nodeId ?? (await this.findNode(issuance.keyId))?.id
      if (nodeId === undefined) {
        this.logger.warn(`tailnet node for device ${deviceId} was not found; nothing to delete`)
        return
      }
      await this.headscale.deleteNode(nodeId)
      this.logger.info(`tailnet node deleted: ${nodeId} (device ${deviceId})`)
    } catch (error) {
      this.logger.warn(`tailnet node delete failed for device ${deviceId}: ${errorMessage(error)}`)
    }
  }

  close(): void {
    this.closed = true
    if (this.expiryTimer !== undefined) clearInterval(this.expiryTimer)
    this.expiryTimer = undefined
    for (const timer of this.bindTimers) clearTimeout(timer)
    this.bindTimers.clear()
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

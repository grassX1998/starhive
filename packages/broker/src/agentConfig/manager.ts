import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join, resolve as resolvePath } from 'node:path'

import {
  ENGINE_NAMES, MAX_AGENT_BLOB_CHUNK_BYTES, buildImportScanResponse, collectSecretRefs,
  effectiveAgentConfigSchema, getAgentPlugin, resolveAgyMcpServers, systemSkillsFingerprintData,
  type AgentConfigAppliedBody, type AgentConfigApplyBody, type AgentConfigModelTestResponse,
  type AgentConfigScanBlobGetBody, type ChatEngine, type EffectiveAgentConfig, type EngineName,
  type ErrorCode, type HostAgentModelOption, type HostAgentModelSelection, type ImportScan,
  type McpServer, type ModelProtocol,
} from '@starhive/protocol'

import { getBrokerAgentPlugin } from '../agentPlugins/index.js'
import { mergeBuiltinMcpServers, resolveProviderBaseUrl } from '../agentPlugins/shared/helpers.js'
import type { AgentRuntimeProvider, EngineRuntime, EngineRuntimePin, EngineRuntimeUnavailable } from '../chat/contracts.js'
import type { EngineManager } from '../engines/installer.js'
import type { SystemEngineProbe } from '../engines/system.js'
import { silentLogger, type Logger } from '../log.js'
import { replaceDirectorySafely } from '../shared/atomicFs.js'
import { overlayLiveProviderProxy } from '../shared/providerProxy.js'
import {
  resolveAgyAccountIsolation,
  resolveCodexAccountIsolation,
  resolveScheduledTuiAccountEnv,
  type BorrowedAccountResolver,
  type SubscriptionAccountSelector,
} from './accountIsolation.js'
import { BlobError, collectBlobRefs, fetchBlobs, sha256Hex, type BlobChunk, type BlobGetter } from './blobs.js'
import { listHostLlmModels, resolveDreamLlmRoute, resolveHostLlmRoute, type ResolvedHostLlmRoute } from './hostLlmRoute.js'
import { describeError, redact, runModelConnectivityTest, sanitizeMessage } from './modelTest.js'
import { AGENT_CONFIG_RENDER_SCHEMA_VERSION, buildAcpMcpServers, buildEngineEnv, renderEngine, renderSystemInstructions, renderTaskScopedSkillBriefs, resolveEngineProvider, writeRenderedFiles } from './render.js'
import { scanLocalConfigs } from './scan.js'

/**
 * Agent 配置应用与运行时解析（Phase C W2）。
 *
 * - `agentConfig.apply`：按 blob 引用拉齐正文/附件 → 渲染四引擎原生隔离目录 →
 *   原子切换 `current` 指针；失败保留旧配置。
 * - secrets 只在内存持有，不落盘、不写日志、不进渲染文件（文件里只有变量名）。
 * - `resolve(engine)` 给 host 提供 binPath / 隔离配置目录 / 运行环境；缺引擎、缺配置、
 *   缺模型密钥分别返回对应的 unavailable。
 * - `agentConfig.scan` 只读扫描；大正文与附件经 scan blob 分块供对端拉取。
 */

export class AgentConfigError extends Error {
  readonly code: ErrorCode

  constructor(code: ErrorCode, message: string) {
    super(message)
    this.name = 'AgentConfigError'
    this.code = code
  }
}

export interface AgentConfigManagerOptions {
  root: string
  home?: string
  /** 引擎安装状态（同一安装器实例）。 */
  engines: Pick<EngineManager, 'statusOf' | 'installed'> & Partial<Pick<EngineManager, 'retain'>>
  /** 对端或本地 blob store 的 `agentConfig.blobGet` 实现（由上层注入）。 */
  requestBlob: BlobGetter
  /** 系统引擎探测：路径/版本与代理变量（A1/A2）；缺省时系统引擎一律 not-installed。 */
  system?: Pick<SystemEngineProbe, 'probe' | 'proxyEnv'> & Partial<Pick<SystemEngineProbe, 'current'>>
  /** 返回仍被未关闭对话引用的 configRev 集合；GC 不会删除这些 rev（跨 broker 重启生效）。 */
  pinnedRevs?: () => Promise<Iterable<number>> | Iterable<number>
  onApplied?: () => void
  logger?: Logger
  /** 扫描结果与 scan blob 的有效期，默认 10 分钟。 */
  scanTtlMs?: number
  now?: () => number
  /** 测试注入：模型连通测试的 fetch。 */
  modelTestFetch?: typeof fetch
  modelTestTimeoutMs?: number
  /** 跨机借用订阅账号解析器（未本机托管时向 Host 借用短期租约）。 */
  resolveBorrowedAccount?: BorrowedAccountResolver
  /** 多账号池调度选择器（接入 AccountScheduler 3 条选号铁律与粘性）。 */
  selectSubscriptionAccount?: SubscriptionAccountSelector
}

export interface AgentConfigManager extends AgentRuntimeProvider {
  apply(body: AgentConfigApplyBody): Promise<AgentConfigAppliedBody>
  scan(): Promise<ImportScan>
  scanBlobGet(body: AgentConfigScanBlobGetBody): Promise<BlobChunk>
  modelTest(providerId?: string, protocol?: ModelProtocol, probeToolContract?: boolean): Promise<AgentConfigModelTestResponse>
  currentRev(): number | null
  currentConfig(): EffectiveAgentConfig | null
  configDirFor(rev: number, engine: EngineName): string
  retainRev(rev: number): void
  releaseRev(rev: number): void
  waitForIdle(): Promise<void>
  listHostLlmModels(): HostAgentModelOption[]
  resolveHostLlmRoute(selection?: HostAgentModelSelection): { ok: true; route: ResolvedHostLlmRoute } | { ok: false; reason: string }
  resolveDreamLlmRoute?(selection?: HostAgentModelSelection): { ok: true; route: ResolvedHostLlmRoute } | { ok: false; reason: string }
  /** 返回当前生效配置下指定引擎的运行时环境变量（供 tmux TUI 会话内存注入，不落盘）。 */
  resolveTuiEnv(engine: ChatEngine): Promise<Record<string, string>>
}

interface ScanSession {
  blobs: Map<string, Buffer>
  expiresAt: number
}

const POINTER_FILE = 'current'
const META_FILE = 'meta.json'
const FINGERPRINT_FILE = '.fingerprint'
/** 系统引擎 agy 的全局指令正文（rev 目录根，非渲染目录；A5）。 */
const SYSTEM_INSTRUCTIONS_FILE = 'agy-instructions.md'
const REV_PATTERN = /^\d+$/
const DEFAULT_SCAN_TTL_MS = 10 * 60 * 1000
const DEFAULT_MODEL_TEST_TIMEOUT_MS = 10_000

export function createAgentConfigManager(options: AgentConfigManagerOptions): AgentConfigManager {
  const logger = options.logger ?? silentLogger
  const root = resolvePath(options.root)
  const stateDir = join(root, 'state', 'agent-config')
  const pointerPath = join(stateDir, POINTER_FILE)
  const home = options.home
  const now = options.now ?? (() => Date.now())
  const scanTtlMs = options.scanTtlMs ?? DEFAULT_SCAN_TTL_MS
  const modelTestTimeoutMs = options.modelTestTimeoutMs ?? DEFAULT_MODEL_TEST_TIMEOUT_MS

  let currentRev: number | null = null
  let currentConfig: EffectiveAgentConfig | null = null
  let currentFingerprint: string | null = null
  let secrets = new Map<string, string>()
  let secretsSynced = false
  let loaded = false
  let applyQueue: Promise<void> = Promise.resolve()

  const retained = new Map<number, number>()
  /** 对话解析过的绑定 rev：broker 存活期间各保留一次，GC 不删除（A5/V6）。 */
  const pinnedInProcess = new Set<number>()
  const scans = new Map<string, ScanSession>()

  const revDir = (rev: number): string => join(stateDir, String(rev))
  const engineDir = (rev: number, engine: EngineName): string => join(revDir(rev), engine)

  function parseDiskEffectiveConfig(raw: unknown, rev: number): EffectiveAgentConfig | null {
    const parsed = effectiveAgentConfigSchema.safeParse(raw)
    if (parsed.success) return parsed.data
    const summary = parsed.error.issues.slice(0, 3).map(i => `${i.path.join('.') || '<root>'}: ${i.message}`).join('; ')
    logger.warn(`ignoring invalid cached agent config rev ${rev}: ${summary}`)
    return null
  }

  async function load(): Promise<void> {
    if (loaded) return
    loaded = true
    try {
      const pointer = (await readFile(pointerPath, 'utf8')).trim()
      if (!REV_PATTERN.test(pointer)) return
      const rev = Number.parseInt(pointer, 10)
      if (!Number.isSafeInteger(rev) || rev < 0) return
      const meta = JSON.parse(await readFile(join(revDir(rev), META_FILE), 'utf8')) as { config?: unknown } | null
      const config = parseDiskEffectiveConfig(meta?.config, rev)
      if (config === null) return
      currentRev = rev
      currentConfig = config
      currentFingerprint = await readFingerprint(rev)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        logger.warn(`cannot load agent config state: ${describeError(error)}`)
      }
    }
  }

  async function readFingerprint(rev: number): Promise<string | null> {
    try {
      return (await readFile(join(revDir(rev), FINGERPRINT_FILE), 'utf8')).trim()
    } catch {
      return null
    }
  }

  function fingerprintOf(config: EffectiveAgentConfig): string {
    return sha256Hex(
      Buffer.from(
        JSON.stringify({
          renderSchemaVersion: AGENT_CONFIG_RENDER_SCHEMA_VERSION,
          config,
          systemSkills: systemSkillsFingerprintData(),
        }),
        'utf8',
      ),
    )
  }

  const secretValue = (secretId: string): string | undefined => secrets.get(secretId)

  async function publishPointer(rev: number): Promise<void> {
    await mkdir(stateDir, { recursive: true, mode: 0o700 })
    const tmp = join(stateDir, `${POINTER_FILE}.tmp-${randomBytes(6).toString('hex')}`)
    await writeFile(tmp, `${rev}\n`, { mode: 0o600 })
    await rename(tmp, pointerPath)
  }

  async function gcRevs(): Promise<void> {
    let entries
    try {
      entries = await readdir(stateDir, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    const pinned = new Set<number>()
    if (options.pinnedRevs !== undefined) {
      try {
        for (const rev of await options.pinnedRevs()) {
          if (Number.isSafeInteger(rev) && rev > 0) pinned.add(rev)
        }
      } catch (error) {
        logger.warn(`agent config gc skipped: cannot read pinned revs: ${describeError(error)}`)
        return
      }
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (!REV_PATTERN.test(entry.name)) {
        if (entry.name.includes('.tmp-') || entry.name.includes('.bak-')) {
          await rm(join(stateDir, entry.name), { recursive: true, force: true })
        }
        continue
      }
      const rev = Number.parseInt(entry.name, 10)
      if (rev === currentRev || (retained.get(rev) ?? 0) > 0 || pinned.has(rev)) continue
      await rm(join(stateDir, entry.name), { recursive: true, force: true })
    }
  }

  function createBuiltinTaskMcp(): McpServer[] {
    return [{
      id: 'builtin-starhive-tasks',
      name: 'starhive-tasks',
      transport: { type: 'stdio', command: process.execPath, args: [join(root, 'current', 'main.mjs'), 'task-mcp'] },
      engines: { agy: { enabled: true }, codex: { enabled: true }, dsh: { enabled: true } },
    }]
  }

  async function doApply(body: AgentConfigApplyBody): Promise<AgentConfigAppliedBody> {
    await load()
    const config = body.config
    const rev = config.rev
    const allowed = new Set(collectSecretRefs(config))
    const incoming = new Map(Object.entries(body.secrets))
    const suffix = `${process.pid}-${randomBytes(6).toString('hex')}`
    const tmpDir = join(stateDir, `${rev}.tmp-${suffix}`)
    const finalDir = revDir(rev)

    try {
      for (const secretId of incoming.keys()) {
        if (!allowed.has(secretId)) {
          throw new AgentConfigError(
            'BAD_REQUEST',
            `secret ${secretId} is not referenced by the effective config`,
          )
        }
      }

      const fingerprint = fingerprintOf(config)
      if (currentRev === rev && currentConfig !== null && currentFingerprint === fingerprint) {
        secrets = incoming
        secretsSynced = true
        currentConfig = config
        options.onApplied?.()
        return { deliveryId: body.deliveryId, rev, ok: true }
      }

      const blobs = await fetchBlobs(collectBlobRefs(config), options.requestBlob)
      await mkdir(tmpDir, { recursive: true, mode: 0o700 })
      const builtinTaskMcp = createBuiltinTaskMcp()
      for (const engine of ENGINE_NAMES) {
        const result = renderEngine({ config, blobs, secrets: secretValue, configDir: engineDir(rev, engine), builtinMcpServers: builtinTaskMcp }, engine)
        const targetDir = join(tmpDir, engine)
        await writeRenderedFiles(targetDir, result)
        const resolved = resolveEngineProvider(config, engine)
        await getBrokerAgentPlugin(engine).syncSubscriptionSymlinks?.(resolved.mode, targetDir, home)
      }
      const systemInstructions = renderSystemInstructions(config, blobs, engineDir(rev, 'agy'))
      if (systemInstructions.length > 0) {
        await writeFile(join(tmpDir, SYSTEM_INSTRUCTIONS_FILE), systemInstructions, { mode: 0o600 })
      }
      await writeFile(join(tmpDir, META_FILE), `${JSON.stringify({ config }, null, 2)}\n`, {
        mode: 0o600,
      })
      await writeFile(join(tmpDir, FINGERPRINT_FILE), `${fingerprint}\n`, { mode: 0o600 })

      if (finalDir === tmpDir) throw new AgentConfigError('INTERNAL', 'invalid rev directory')
      const backupDir = join(stateDir, `${rev}.bak-${suffix}`)
      await replaceDirectorySafely(tmpDir, finalDir, backupDir, () => publishPointer(rev))
      currentRev = rev
      currentConfig = config
      currentFingerprint = fingerprint
      secrets = incoming
      secretsSynced = true
      await gcRevs().catch(error => { logger.warn(`agent config gc failed: ${describeError(error)}`) })
      options.onApplied?.()
      return { deliveryId: body.deliveryId, rev, ok: true }
    } catch (error) {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined)
      const message = sanitizeMessage(describeError(error))
      const redacted = redact(message, [...incoming.values(), ...secrets.values()])
      const kind = error instanceof BlobError ? 'network' : 'internal'
      logger.warn(`agent config apply ${body.deliveryId} failed: ${redacted}`)
      return { deliveryId: body.deliveryId, rev, ok: false, error: { kind, message: redacted } }
    }
  }

  function apply(body: AgentConfigApplyBody): Promise<AgentConfigAppliedBody> {
    const next = applyQueue.then(
      () => doApply(body),
      () => doApply(body),
    )
    applyQueue = next.then(
      () => undefined,
      () => undefined,
    )
    return next.catch(error => {
      const message = sanitizeMessage(describeError(error))
      return {
        deliveryId: body.deliveryId,
        rev: body.config.rev,
        ok: false as const,
        error: { kind: 'internal' as const, message },
      }
    })
  }

  async function readRevConfig(rev: number): Promise<EffectiveAgentConfig | null> {
    try {
      const meta = JSON.parse(await readFile(join(revDir(rev), META_FILE), 'utf8')) as { config?: unknown } | null
      return parseDiskEffectiveConfig(meta?.config, rev)
    } catch {
      return null
    }
  }

  async function readSystemInstructions(rev: number, config: EffectiveAgentConfig): Promise<string> {
    try {
      return await readFile(join(revDir(rev), SYSTEM_INSTRUCTIONS_FILE), 'utf8')
    } catch {
      try {
        return renderSystemInstructions(config, new Map(), engineDir(rev, 'agy'))
      } catch {
        return ''
      }
    }
  }

  /** 解析引擎已安装二进制；未就绪时统一返回 unavailable 原因。 */
  function resolveInstalledEngine(
    engine: EngineName,
  ): { version: string; binPath: string } | { unavailable: EngineRuntimeUnavailable } {
    const label = getAgentPlugin(engine).label
    const status = options.engines.statusOf(engine)
    const installed = options.engines.installed(engine)
    if (installed !== null) return installed
    if (status.status === 'installing') {
      return {
        unavailable: {
          reason: 'installing',
          message: `${label} 正在安装${status.progress !== undefined ? `（${Math.round(status.progress * 100)}%）` : ''}`,
        },
      }
    }
    return {
      unavailable: {
        reason: status.status === 'failed' ? 'install-failed' : 'not-installed',
        message: status.error ?? `${label} 未安装：请在 Agent 配置中一键安装或开启自动下发`,
      },
    }
  }

  /** 绑定解析到的 rev 与引擎版本，防止运行中对话被 GC 清理。 */
  function pinRevAndEngine(rev: number, engine: EngineName, version: string): void {
    if (rev > 0 && !pinnedInProcess.has(rev)) {
      pinnedInProcess.add(rev)
      retainRev(rev)
    }
    options.engines.retain?.(engine, version)
  }

  /** 解析对话绑定的配置 rev（支持回落至当前配置或空配置）。 */
  async function resolvePinnedConfig(
    engine: EngineName,
    pin: EngineRuntimePin | undefined,
    requireEngineDir: boolean,
  ): Promise<{ rev: number | null; config: EffectiveAgentConfig | null }> {
    const pinned = pin?.configRev
    if (pinned !== undefined && pinned > 0 && pinned !== currentRev) {
      const pinnedConfig = await readRevConfig(pinned)
      const hasEngineConfig = pinnedConfig?.engines?.[engine] !== undefined
      const dirOk =
        !requireEngineDir ||
        (hasEngineConfig &&
          (await stat(engineDir(pinned, engine)).then(stats => stats.isDirectory(), () => false)))
      if (pinnedConfig !== null && hasEngineConfig && dirOk) {
        return { rev: pinned, config: pinnedConfig }
      }
      const reason = pinnedConfig !== null && !hasEngineConfig ? `missing engines.${engine}` : 'missing'
      if (currentRev !== null && currentConfig !== null) {
        logger.warn(`pinned agent config rev ${pinned} ${reason} for ${engine}; falling back to current rev ${currentRev}`)
        return { rev: currentRev, config: currentConfig }
      }
      if (!requireEngineDir) {
        logger.warn(`pinned agent config rev ${pinned} ${reason} for ${engine}; falling back to empty config`)
      }
      return { rev: null, config: null }
    }
    return { rev: currentRev, config: currentConfig }
  }

  async function resolveAgyRuntime(
    installed: { version: string; binPath: string },
    pin?: EngineRuntimePin,
  ): Promise<EngineRuntime | { unavailable: EngineRuntimeUnavailable }> {
    const engine = 'agy' as const
    const label = getAgentPlugin(engine).label
    const resolved = await resolvePinnedConfig(engine, pin, false)
    const rev = resolved.rev ?? 0
    const config = resolved.config
    const engineConfig = config?.engines?.agy
    if (engineConfig?.enabled === false) {
      return { unavailable: { reason: 'no-config', message: `${label} 已被 Agent 配置停用` } }
    }
    const accountIso = await resolveAgyAccountIsolation({
      root, home, config, ...(pin !== undefined ? { pin } : {}),
      ...(options.resolveBorrowedAccount !== undefined ? { resolveBorrowedAccount: options.resolveBorrowedAccount } : {}),
      ...(options.selectSubscriptionAccount !== undefined ? { selectAccount: options.selectSubscriptionAccount } : {}),
    })
    if (!accountIso.ok) return { unavailable: accountIso.unavailable }
    pinRevAndEngine(rev, engine, installed.version)
    const proxy = options.system !== undefined ? await options.system.proxyEnv() : {}
    const extraPathDirs = options.system?.current?.(engine).extraPathDirs
    const env = config === null ? {} : buildEngineEnv(config, engine, secretValue).env
    const mcpServers = config === null ? [] : buildAcpMcpServers(resolveAgyMcpServers(config), secretValue)
    const instructions = config === null ? '' : await readSystemInstructions(rev, config)
    const candidateConfigDir = rev > 0 ? engineDir(rev, engine) : ''
    const hasConfigDir =
      candidateConfigDir.length > 0 && (await stat(candidateConfigDir).then(s => s.isDirectory(), () => false))
    return {
      engine,
      version: installed.version,
      binPath: installed.binPath,
      configDir: hasConfigDir ? candidateConfigDir : '',
      configRev: rev,
      env: { ...proxy, ...env },
      ...(extraPathDirs !== undefined && extraPathDirs.length > 0 ? { extraPathDirs } : {}),
      authMode: 'subscription',
      mcpServers,
      ...(engineConfig?.defaultModel !== undefined ? { model: engineConfig.defaultModel } : {}),
      ...(instructions.length > 0 ? { instructions } : {}),
      ...(config !== null ? { taskDeliveryBrief: renderTaskScopedSkillBriefs(engine) } : {}),
      ...accountIso.value,
    }
  }

  async function resolveRuntime(
    engine: ChatEngine,
    pin?: EngineRuntimePin,
  ): Promise<EngineRuntime | { unavailable: EngineRuntimeUnavailable }> {
    await load()
    let installed = resolveInstalledEngine(engine)
    if ('unavailable' in installed && installed.unavailable.reason === 'not-installed' && options.system !== undefined) {
      await options.system.probe(engine).catch(() => undefined)
      installed = resolveInstalledEngine(engine)
    }
    if ('unavailable' in installed) return installed
    if (engine === 'agy') return resolveAgyRuntime(installed, pin)

    const label = getAgentPlugin(engine).label
    const { rev: resolvedRev, config } = await resolvePinnedConfig(engine, pin, true)
    const engineConfig = config?.engines?.[engine]
    if (resolvedRev === null || config === null || engineConfig === undefined) {
      return { unavailable: { reason: 'no-config', message: '尚未下发 Agent 配置' } }
    }
    if (engineConfig.enabled === false) {
      return { unavailable: { reason: 'no-config', message: `${label} 已被 Agent 配置停用` } }
    }
    const resolvedProvider = resolveEngineProvider(config, engine)
    if (resolvedProvider.mode === 'provider') {
      if (resolvedProvider.provider === undefined) {
        return { unavailable: { reason: 'no-config', message: '未配置模型服务' } }
      }
      if (secrets.get(resolvedProvider.provider.keySecret.secretId) === undefined) {
        return { unavailable: { reason: 'missing-secret', message: '缺少模型服务密钥' } }
      }
    }
    pinRevAndEngine(resolvedRev, engine, installed.version)
    const targetDir = engineDir(resolvedRev, engine)
    const plugin = getBrokerAgentPlugin(engine)
    const codexAccountIso =
      engine === 'codex' && resolvedProvider.mode === 'subscription'
        ? await resolveCodexAccountIsolation({
            root, home, config, revDir: revDir(resolvedRev), baseConfigDir: targetDir, ...(pin !== undefined ? { pin } : {}),
            ...(options.resolveBorrowedAccount !== undefined ? { resolveBorrowedAccount: options.resolveBorrowedAccount } : {}),
            ...(options.selectSubscriptionAccount !== undefined ? { selectAccount: options.selectSubscriptionAccount } : {}),
          })
        : { ok: true as const, value: {} }
    if (!codexAccountIso.ok) return { unavailable: codexAccountIso.unavailable }
    if (codexAccountIso.value.codexHomeDir === undefined) {
      await plugin.syncSubscriptionSymlinks?.(resolvedProvider.mode, targetDir, home)
    }
    const base = buildEngineEnv(config, engine, secretValue)
    const models =
      resolvedProvider.mode === 'provider'
        ? resolvedProvider.provider?.models
        : undefined
    const extraRuntime = plugin.resolveExtraRuntime?.({ root, config, resolvedProvider }) ?? {}
    const mergedPathDirs = [...(extraRuntime.extraPathDirs ?? []), ...(options.system?.current?.(engine).extraPathDirs ?? [])]
    const shellProxy = options.system !== undefined ? await options.system.proxyEnv() : undefined
    const provider = resolvedProvider.mode === 'provider' ? resolvedProvider.provider : undefined
    const liveProxy = provider !== undefined ? overlayLiveProviderProxy(provider, currentConfig) : undefined
    const mcpServers =
      plugin.descriptor.capabilities.mcp.delivery === 'acp-runtime'
        ? buildAcpMcpServers(
            mergeBuiltinMcpServers(
              config.mcp.filter(server => server.engines[engine]?.enabled === true),
              createBuiltinTaskMcp(),
            ),
            secretValue,
          )
        : undefined
    return {
      engine,
      version: installed.version,
      binPath: installed.binPath,
      configDir: targetDir,
      configRev: resolvedRev,
      env: base.env,
      authMode: resolvedProvider.mode,
      ...(mcpServers !== undefined ? { mcpServers } : {}),
      ...(resolvedProvider.mode === 'provider' && resolvedProvider.providerId !== undefined ? { providerId: resolvedProvider.providerId } : {}),
      ...(provider !== undefined ? { providerBaseUrl: resolveProviderBaseUrl(provider, engine) } : {}),
      ...(liveProxy?.proxyMode !== undefined ? { providerProxyMode: liveProxy.proxyMode } : {}),
      ...(liveProxy?.proxyUrl !== undefined ? { providerProxyUrl: liveProxy.proxyUrl } : {}),
      ...(shellProxy !== undefined && Object.keys(shellProxy).length > 0 ? { fallbackProxyEnv: shellProxy } : {}),
      ...extraRuntime,
      ...(mergedPathDirs.length > 0 ? { extraPathDirs: mergedPathDirs } : {}),
      ...(base.model !== undefined ? { model: base.model } : {}),
      ...(models !== undefined ? { models } : {}),
      ...codexAccountIso.value,
      taskDeliveryBrief: renderTaskScopedSkillBriefs(engine),
    }
  }

  async function scan(): Promise<ImportScan> {
    if (home === undefined) throw new AgentConfigError('INTERNAL', 'agent config scan requires a home directory')
    const scanId = `scan-${randomBytes(12).toString('hex')}`
    const { scan: rawScan, blobs } = await scanLocalConfigs({ home })
    const result = buildImportScanResponse({
      id: 0,
      scan: { ...rawScan, scanId },
      blobify: text => {
        const data = Buffer.from(text, 'utf8')
        const sha256 = sha256Hex(data)
        blobs.set(sha256, data)
        return { blob: sha256, size: data.byteLength }
      },
    })
    if (!result.ok) throw new AgentConfigError(result.error.code, result.error.message)
    const nowMs = now()
    for (const [id, session] of scans) {
      if (session.expiresAt <= nowMs) scans.delete(id)
    }
    scans.set(scanId, { blobs, expiresAt: nowMs + scanTtlMs })
    return result.frame.body
  }

  async function scanBlobGet(body: AgentConfigScanBlobGetBody): Promise<BlobChunk> {
    const session = scans.get(body.scanId)
    if (session === undefined || session.expiresAt <= now()) {
      throw new AgentConfigError('NOT_FOUND', 'scan session not found or expired')
    }
    const content = session.blobs.get(body.sha256)
    if (content === undefined) {
      throw new AgentConfigError('NOT_FOUND', `scan blob not found: ${body.sha256}`)
    }
    const offset = Math.min(body.offset, content.byteLength)
    const end = Math.min(offset + Math.min(body.length, MAX_AGENT_BLOB_CHUNK_BYTES), content.byteLength)
    return {
      data: content.subarray(offset, end).toString('base64'),
      eof: end >= content.byteLength,
      totalSize: content.byteLength,
    }
  }

  async function modelTest(providerId?: string, protocol?: ModelProtocol, probeToolContract?: boolean): Promise<AgentConfigModelTestResponse> {
    await load()
    const shellProxy = options.system !== undefined ? await options.system.proxyEnv() : {}
    return runModelConnectivityTest({
      config: currentConfig,
      secrets,
      env: { ...shellProxy, ...process.env },
      ...(providerId !== undefined ? { providerId } : {}),
      ...(protocol !== undefined ? { protocol } : {}),
      ...(probeToolContract !== undefined ? { probeToolContract } : {}),
      now,
      timeoutMs: modelTestTimeoutMs,
      ...(options.modelTestFetch !== undefined ? { fetchImpl: options.modelTestFetch } : {}),
    })
  }

  function retainRev(rev: number): void { retained.set(rev, (retained.get(rev) ?? 0) + 1) }

  function releaseRev(rev: number): void {
    const count = retained.get(rev) ?? 0
    if (count <= 1) retained.delete(rev)
    else retained.set(rev, count - 1)
  }

  async function waitForIdle(): Promise<void> { await applyQueue }

  async function resolveTuiEnv(engine: ChatEngine): Promise<Record<string, string>> {
    await load()
    if (currentConfig === null) return {}
    const baseEnv = buildEngineEnv(currentConfig, engine, secretValue).env
    const codexSub = engine === 'codex' && resolveEngineProvider(currentConfig, 'codex').mode === 'subscription'
    const accEnv = await resolveScheduledTuiAccountEnv({
      engine, root, home, config: currentConfig,
      revDir: currentRev !== null && currentRev > 0 ? revDir(currentRev) : null,
      baseConfigDir: currentRev !== null && currentRev > 0 ? engineDir(currentRev, 'codex') : null,
      codexSubscriptionMode: codexSub,
      ...(options.resolveBorrowedAccount !== undefined ? { resolveBorrowedAccount: options.resolveBorrowedAccount } : {}),
      ...(options.selectSubscriptionAccount !== undefined ? { selectAccount: options.selectSubscriptionAccount } : {}),
    })
    return { ...baseEnv, ...accEnv }
  }

  return {
    apply, resolve: resolveRuntime, resolveTuiEnv, isPendingInitialSync: () => !secretsSynced,
    scan, scanBlobGet, modelTest, currentRev: () => currentRev, currentConfig: () => currentConfig,
    configDirFor: engineDir, retainRev, releaseRev, waitForIdle,
    listHostLlmModels: () => listHostLlmModels(currentConfig, secrets),
    resolveHostLlmRoute: selection => resolveHostLlmRoute(currentConfig, secrets, selection),
    resolveDreamLlmRoute: selection => resolveDreamLlmRoute(currentConfig, secrets, selection),
  }
}

export function sha256Of(text: string): string { return createHash('sha256').update(text, 'utf8').digest('hex') }

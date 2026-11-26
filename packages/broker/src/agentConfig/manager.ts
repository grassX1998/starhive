import { createHash, randomBytes } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, readlink, rename, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { dirname, join, resolve as resolvePath } from 'node:path'

import {
  MANAGED_ENGINES,
  MAX_AGENT_BLOB_CHUNK_BYTES,
  SYSTEM_SKILLS,
  buildImportScanResponse,
  collectSecretRefs,
  effectiveEngineAuthOf,
  effectiveProvidersOf,
  isSystemEngine,
  isSystemEngineEnabled,
  resolveAgyMcpServers,
  type AgentConfigAppliedBody,
  type AgentConfigApplyBody,
  type AgentConfigModelTestResponse,
  type AgentConfigScanBlobGetBody,
  type ChatEngine,
  type EffectiveAgentConfig,
  type ErrorCode,
  type ImportScan,
  type ManagedEngine,
  type SystemEngine,
} from '@starhive/protocol'

import type {
  AgentRuntimeProvider,
  EngineRuntime,
  EngineRuntimePin,
  EngineRuntimeUnavailable,
} from '../chat/contracts.js'
import type { EngineManager } from '../engines/installer.js'
import type { SystemEngineProbe } from '../engines/system.js'
import { silentLogger, type Logger } from '../log.js'
import { BlobError, collectBlobRefs, fetchBlobs, sha256Hex, type BlobChunk, type BlobGetter } from './blobs.js'
import {
  buildAcpMcpServers,
  buildEngineEnv,
  renderEngine,
  renderSystemInstructions,
  resolveEngineProvider,
  type RenderedEngine,
} from './render.js'
import { scanLocalConfigs } from './scan.js'

/**
 * Agent 配置应用与运行时解析（Phase C W2）。
 *
 * - `agentConfig.apply`：按 blob 引用拉齐正文/附件 → 渲染三引擎原生隔离目录 →
 *   原子切换 `current` 指针；失败保留旧配置。
 * - secrets 只在内存持有，不落盘、不写日志、不进渲染文件（文件里只有变量名）。
 * - `resolve(engine)` 给 host 提供 binPath / 隔离配置目录 / 运行环境；缺引擎、缺配置、
 *   缺模型密钥分别返回对应的 unavailable。
 * - `agentConfig.scan` 只读扫描；大正文与附件经 scan blob 分块供 gateway 拉取。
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
  engines: Pick<EngineManager, 'statusOf' | 'installed'>
  /** broker → gateway 的 `agentConfig.blobGet` 实现（由 client 注入）。 */
  requestBlob: BlobGetter
  /** 系统引擎（agy）探测：路径/版本与代理变量（A1/A2）；缺省时系统引擎一律 not-installed。 */
  system?: Pick<SystemEngineProbe, 'probe' | 'proxyEnv'>
  /** 返回仍被未关闭对话引用的 configRev 集合；GC 不会删除这些 rev（跨 broker 重启生效）。 */
  pinnedRevs?: () => Promise<Iterable<number>> | Iterable<number>
  logger?: Logger
  /** 扫描结果与 scan blob 的有效期，默认 10 分钟。 */
  scanTtlMs?: number
  now?: () => number
  /** 测试注入：模型连通测试的 fetch。 */
  modelTestFetch?: typeof fetch
  modelTestTimeoutMs?: number
}

export interface AgentConfigManager extends AgentRuntimeProvider {
  apply(body: AgentConfigApplyBody): Promise<AgentConfigAppliedBody>
  scan(): Promise<ImportScan>
  scanBlobGet(body: AgentConfigScanBlobGetBody): Promise<BlobChunk>
  modelTest(providerId?: string): Promise<AgentConfigModelTestResponse>
  currentRev(): number | null
  currentConfig(): EffectiveAgentConfig | null
  /** 当前 rev 下某引擎的隔离配置目录（尚未下发配置时按 rev 构造）。 */
  configDirFor(rev: number, engine: ManagedEngine): string
  /** 运行中对话引用某配置 rev；GC 不会删除被引用的 rev。 */
  retainRev(rev: number): void
  releaseRev(rev: number): void
  /** 测试等待在途 apply。 */
  waitForIdle(): Promise<void>
}

interface ScanSession {
  blobs: Map<string, Buffer>
  expiresAt: number
}

const POINTER_FILE = 'current'
const META_FILE = 'meta.json'

/** 引擎展示名（不可用原因文案）。 */
const ENGINE_LABEL: Record<ChatEngine, string> = {
  claude: 'Claude',
  codex: 'Codex',
  opencode: 'OpenCode',
  agy: 'Antigravity',
}
const FINGERPRINT_FILE = '.fingerprint'
/** 系统引擎 agy 的全局指令正文（rev 目录根，非渲染目录；A5）。 */
const SYSTEM_INSTRUCTIONS_FILE = 'agy-instructions.md'
const REV_PATTERN = /^\d+$/
const DEFAULT_SCAN_TTL_MS = 10 * 60 * 1000
const DEFAULT_MODEL_TEST_TIMEOUT_MS = 10_000
const ERROR_MAX_CHARS = 4000

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function sanitizeMessage(message: string): string {
  const collapsed = message.replace(/[\r\n]+/g, ' ').trim()
  return collapsed.length > ERROR_MAX_CHARS ? `${collapsed.slice(0, ERROR_MAX_CHARS - 1)}…` : collapsed
}

/** 把内存里的密钥值从错误文本中彻底抹掉（防万一）。 */
function redact(message: string, secrets: Iterable<string>): string {
  let result = message
  for (const secret of secrets) {
    if (secret.length === 0) continue
    result = result.split(secret).join('[redacted]')
  }
  return result
}

function safeSegmentPath(root: string, relative: string): string {
  if (relative === '' || relative.startsWith('/') || relative.includes('\\') || relative.includes('\0')) {
    throw new AgentConfigError('INTERNAL', `unsafe rendered path: ${relative}`)
  }
  const segments = relative.split('/')
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new AgentConfigError('INTERNAL', `unsafe rendered path: ${relative}`)
    }
  }
  const target = resolvePath(root, ...segments)
  if (!target.startsWith(`${resolvePath(root)}/`)) {
    throw new AgentConfigError('INTERNAL', `rendered path escapes config dir: ${relative}`)
  }
  return target
}

async function writeRenderedFiles(root: string, rendered: RenderedEngine): Promise<void> {
  for (const file of rendered.files) {
    const target = safeSegmentPath(root, file.path)
    await mkdir(dirname(target), { recursive: true, mode: 0o755 })
    await writeFile(target, file.data, { mode: file.executable ? 0o755 : 0o644 })
  }
}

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

  function revDir(rev: number): string {
    return join(stateDir, String(rev))
  }

  function engineDir(rev: number, engine: ManagedEngine): string {
    return join(revDir(rev), engine)
  }

  async function load(): Promise<void> {
    if (loaded) return
    loaded = true
    try {
      const pointer = (await readFile(pointerPath, 'utf8')).trim()
      if (!REV_PATTERN.test(pointer)) return
      const rev = Number.parseInt(pointer, 10)
      if (!Number.isSafeInteger(rev) || rev < 0) return
      const meta = JSON.parse(await readFile(join(revDir(rev), META_FILE), 'utf8')) as {
        config?: EffectiveAgentConfig
      }
      currentRev = rev
      currentConfig = meta.config ?? null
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
    return sha256Hex(Buffer.from(JSON.stringify({ config, systemSkills: SYSTEM_SKILLS }), 'utf8'))
  }

  function secretValue(secretId: string): string | undefined {
    return secrets.get(secretId)
  }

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
        if (entry.name.includes('.tmp-')) {
          await rm(join(stateDir, entry.name), { recursive: true, force: true })
        }
        continue
      }
      const rev = Number.parseInt(entry.name, 10)
      if (rev === currentRev || (retained.get(rev) ?? 0) > 0 || pinned.has(rev)) continue
      await rm(join(stateDir, entry.name), { recursive: true, force: true })
    }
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
        // 只轮换密钥：渲染内容不变，直接换内存密钥。
        secrets = incoming
        secretsSynced = true
        currentConfig = config
        return { deliveryId: body.deliveryId, rev, ok: true }
      }

      const blobs = await fetchBlobs(collectBlobRefs(config), options.requestBlob)
      await mkdir(tmpDir, { recursive: true, mode: 0o700 })
      // 系统内置跨项目 Subtask 控制面 MCP（凭证仅在运行期经环境变量注入，不写盘）。
      const builtinTaskMcp = [
        {
          id: 'builtin-starhive-tasks',
          name: 'starhive-tasks',
          transport: {
            type: 'stdio' as const,
            command: process.execPath,
            args: [join(root, 'current', 'main.mjs'), 'task-mcp'],
          },
          engines: {
            claude: { enabled: true },
            codex: { enabled: true },
            opencode: { enabled: true },
          },
        },
      ]
      // 只为托管引擎渲染隔离目录；系统引擎 agy 无渲染目录（A5）。
      for (const engine of MANAGED_ENGINES) {
        const result = renderEngine(
          {
            config,
            blobs,
            secrets: secretValue,
            configDir: engineDir(rev, engine),
            builtinMcpServers: builtinTaskMcp,
          },
          engine,
        )
        const targetDir = join(tmpDir, engine)
        await writeRenderedFiles(targetDir, result)
        const resolved = resolveEngineProvider(config, engine)
        await syncSubscriptionSymlinks(engine, resolved.mode, targetDir, home)
      }
      const systemInstructions = renderSystemInstructions(config, blobs)
      if (systemInstructions.length > 0) {
        await writeFile(join(tmpDir, SYSTEM_INSTRUCTIONS_FILE), systemInstructions, { mode: 0o600 })
      }
      await writeFile(join(tmpDir, META_FILE), `${JSON.stringify({ config }, null, 2)}\n`, {
        mode: 0o600,
      })
      await writeFile(join(tmpDir, FINGERPRINT_FILE), `${fingerprint}\n`, { mode: 0o600 })

      if (finalDir === tmpDir) throw new AgentConfigError('INTERNAL', 'invalid rev directory')
      await rm(finalDir, { recursive: true, force: true })
      await rename(tmpDir, finalDir)

      await publishPointer(rev)
      currentRev = rev
      currentConfig = config
      currentFingerprint = fingerprint
      secrets = incoming
      secretsSynced = true
      await gcRevs().catch(error => {
        logger.warn(`agent config gc failed: ${describeError(error)}`)
      })
      return { deliveryId: body.deliveryId, rev, ok: true }
    } catch (error) {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined)
      const message = sanitizeMessage(describeError(error))
      const redacted = redact(message, [...incoming.values(), ...secrets.values()])
      const kind = error instanceof BlobError ? 'network' : 'internal'
      logger.warn(`agent config apply ${body.deliveryId} failed: ${redacted}`)
      return {
        deliveryId: body.deliveryId,
        rev,
        ok: false,
        error: { kind, message: redacted },
      }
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

  /** 读取已保留 rev 的有效配置（绑定旧 rev 的对话用；不存在返回 null）。 */
  async function readRevConfig(rev: number): Promise<EffectiveAgentConfig | null> {
    try {
      const meta = JSON.parse(await readFile(join(revDir(rev), META_FILE), 'utf8')) as {
        config?: EffectiveAgentConfig
      }
      return meta.config ?? null
    } catch {
      return null
    }
  }

  /** 全局指令正文；旧 rev 未写入文件时只能取内联正文（blob 正文已不可得）。 */
  async function readSystemInstructions(rev: number, config: EffectiveAgentConfig): Promise<string> {
    try {
      return await readFile(join(revDir(rev), SYSTEM_INSTRUCTIONS_FILE), 'utf8')
    } catch {
      try {
        return renderSystemInstructions(config, new Map())
      } catch {
        return ''
      }
    }
  }

  /**
   * 系统引擎运行时（A5）：系统探测（非 ready → not-installed）→ 配置可选（无配置 configRev=0，
   * MCP 与指令为空）→ `systemEngines.agy.enabled`（false → no-config「已被 Agent 配置停用」）
   * → 不检查模型服务与密钥。MCP 与指令优先取对话绑定的 rev（`pin.configRev`）；若旧 rev 目录已丢失，
   * 告警并平滑回落到当前配置（无当前配置则回落为空配置），避免旧会话无法恢复。
   */
  async function resolveSystemRuntime(
    engine: SystemEngine,
    pin?: EngineRuntimePin,
  ): Promise<EngineRuntime | { unavailable: EngineRuntimeUnavailable }> {
    const label = ENGINE_LABEL[engine]
    const system = options.system
    if (system === undefined) {
      return { unavailable: { reason: 'not-installed', message: `${label} 未安装` } }
    }
    const probe = await system.probe(engine)
    if (probe.status.status !== 'ready' || probe.binPath === undefined) {
      return {
        unavailable: {
          reason: 'not-installed',
          message: probe.status.error ?? `${label} 未安装：在设备上安装 agy 并登录`,
        },
      }
    }

    let rev = 0
    let config: EffectiveAgentConfig | null = null
    const pinned = pin?.configRev
    if (pinned !== undefined && pinned > 0 && pinned !== currentRev) {
      config = await readRevConfig(pinned)
      if (config !== null) {
        rev = pinned
      } else if (currentRev !== null && currentConfig !== null) {
        logger.warn(
          `pinned agent config rev ${pinned} missing for ${engine}; falling back to current rev ${currentRev}`,
        )
        rev = currentRev
        config = currentConfig
      } else {
        logger.warn(
          `pinned agent config rev ${pinned} missing for ${engine}; falling back to empty config`,
        )
      }
    } else if (currentRev !== null && currentConfig !== null) {
      rev = currentRev
      config = currentConfig
    }
    if (config !== null && !isSystemEngineEnabled(config, engine)) {
      return { unavailable: { reason: 'no-config', message: `${label} 已被 Agent 配置停用` } }
    }

    // 本次解析的 rev 会被对话绑定（bindRuntimeMeta），之后的解析都钉在它上面：保留其目录。
    if (rev > 0 && !pinnedInProcess.has(rev)) {
      pinnedInProcess.add(rev)
      retainRev(rev)
    }
    const proxy = await system.proxyEnv()
    const env = config === null ? {} : buildEngineEnv(config, engine, secretValue).env
    const mcpServers = config === null ? [] : buildAcpMcpServers(resolveAgyMcpServers(config), secretValue)
    const instructions = config === null ? '' : await readSystemInstructions(rev, config)
    return {
      engine,
      version: probe.status.activeVersion ?? 'unknown',
      binPath: probe.binPath,
      configDir: '',
      configRev: rev,
      env: { ...proxy, ...env },
      authMode: 'subscription',
      mcpServers,
      ...(instructions.length > 0 ? { instructions } : {}),
    }
  }

  async function resolveRuntime(
    engine: ChatEngine,
    pin?: EngineRuntimePin,
  ): Promise<EngineRuntime | { unavailable: EngineRuntimeUnavailable }> {
    await load()
    if (isSystemEngine(engine)) return resolveSystemRuntime(engine, pin)
    const status = options.engines.statusOf(engine)
    const label = ENGINE_LABEL[engine]
    if (status.status === 'missing') {
      return { unavailable: { reason: 'not-installed', message: `${label} 未安装` } }
    }
    if (status.status === 'installing') {
      return {
        unavailable: {
          reason: 'installing',
          message: `${label} 正在安装${status.progress !== undefined ? `（${Math.round(status.progress * 100)}%）` : ''}`,
        },
      }
    }
    const installed = options.engines.installed(engine)
    if (installed === null) {
      return {
        unavailable: {
          reason: status.status === 'failed' ? 'install-failed' : 'not-installed',
          message: status.error ?? `${label} 不可用`,
        },
      }
    }
    let resolvedRev: number | null = currentRev
    let config: EffectiveAgentConfig | null = currentConfig
    const pinned = pin?.configRev
    if (pinned !== undefined && pinned > 0 && pinned !== currentRev) {
      const pinnedConfig = await readRevConfig(pinned)
      const pinnedDirExists =
        pinnedConfig !== null &&
        (await stat(engineDir(pinned, engine)).then(
          stats => stats.isDirectory(),
          () => false,
        ))
      if (pinnedConfig !== null && pinnedDirExists) {
        resolvedRev = pinned
        config = pinnedConfig
      } else if (currentRev !== null && currentConfig !== null) {
        logger.warn(
          `pinned agent config rev ${pinned} missing for ${engine}; falling back to current rev ${currentRev}`,
        )
      }
    }
    if (resolvedRev === null || config === null) {
      return { unavailable: { reason: 'no-config', message: '尚未下发 Agent 配置' } }
    }
    if (!config.engines[engine].enabled) {
      return { unavailable: { reason: 'no-config', message: `${label} 已被 Agent 配置停用` } }
    }
    const resolvedProvider = resolveEngineProvider(config, engine)
    if (resolvedProvider.mode === 'provider') {
      if (resolvedProvider.provider === undefined) {
        return { unavailable: { reason: 'no-config', message: '未配置模型服务' } }
      }
      const key = secrets.get(resolvedProvider.provider.keySecret.secretId)
      if (key === undefined) {
        return { unavailable: { reason: 'missing-secret', message: '缺少模型服务密钥' } }
      }
    }
    if (resolvedRev > 0 && !pinnedInProcess.has(resolvedRev)) {
      pinnedInProcess.add(resolvedRev)
      retainRev(resolvedRev)
    }
    const targetDir = engineDir(resolvedRev, engine)
    await syncSubscriptionSymlinks(engine, resolvedProvider.mode, targetDir, home)
    const base = buildEngineEnv(config, engine, secretValue)
    const models =
      resolvedProvider.mode === 'provider'
        ? (resolvedProvider.provider?.models?.[engine] ?? config.model?.models?.[engine])
        : undefined
    const omoSlimEnabled = engine === 'opencode' && config.opencode?.omoSlim?.enabled === true
    const hasPlugins =
      engine === 'opencode' &&
      Boolean(omoSlimEnabled || config.opencode?.dcp?.enabled)
    return {
      engine,
      version: installed.version,
      binPath: installed.binPath,
      configDir: targetDir,
      configRev: resolvedRev,
      env: base.env,
      authMode: resolvedProvider.mode,
      ...(resolvedProvider.mode === 'provider' && resolvedProvider.providerId !== undefined
        ? { providerId: resolvedProvider.providerId }
        : {}),
      ...(engine === 'opencode'
        ? {
            sharedCacheDir: join(root, 'state', 'opencode-cache'),
            ...(resolvedProvider.mode === 'provider' && resolvedProvider.provider?.baseUrl !== undefined
              ? { providerBaseUrl: resolvedProvider.provider.baseUrl }
              : {}),
            ...(hasPlugins ? { hasPlugins: true } : {}),
            ...(omoSlimEnabled ? { omoSlimEnabled: true } : {}),
          }
        : {}),
      ...(base.model !== undefined ? { model: base.model } : {}),
      ...(models !== undefined ? { models } : {}),
    }
  }

  async function ensureHostSymlink(hostFile: string, linkPath: string): Promise<void> {
    const isFile = await stat(hostFile).then(
      stats => stats.isFile(),
      () => false,
    )
    if (!isFile) return
    try {
      const existing = await lstat(linkPath)
      if (existing.isSymbolicLink()) {
        const currentTarget = await readlink(linkPath)
        if (currentTarget === hostFile) return
        await unlink(linkPath)
      } else {
        return
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    await mkdir(dirname(linkPath), { recursive: true, mode: 0o700 })
    await symlink(hostFile, linkPath)
  }

  async function removeSymlinkIfPresent(linkPath: string): Promise<void> {
    try {
      const existing = await lstat(linkPath)
      if (existing.isSymbolicLink()) await unlink(linkPath)
    } catch {
      // ignore missing path
    }
  }

  async function syncSubscriptionSymlinks(
    engine: ManagedEngine,
    mode: 'provider' | 'subscription',
    targetDir: string,
    userHome: string | undefined,
  ): Promise<void> {
    if (engine === 'claude') {
      const credsLink = join(targetDir, '.credentials.json')
      const stateLink = join(targetDir, '.claude.json')
      if (mode === 'subscription' && userHome !== undefined) {
        await ensureHostSymlink(join(userHome, '.claude', '.credentials.json'), credsLink)
        await ensureHostSymlink(join(userHome, '.claude.json'), stateLink)
      } else {
        await removeSymlinkIfPresent(credsLink)
        await removeSymlinkIfPresent(stateLink)
      }
      return
    }
    if (engine === 'codex') {
      const authLink = join(targetDir, 'auth.json')
      if (mode === 'subscription' && userHome !== undefined) {
        await ensureHostSymlink(join(userHome, '.codex', 'auth.json'), authLink)
      } else {
        await removeSymlinkIfPresent(authLink)
      }
    }
  }

  async function scan(): Promise<ImportScan> {
    if (home === undefined) {
      throw new AgentConfigError('INTERNAL', 'agent config scan requires a home directory')
    }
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
    if (!result.ok) {
      throw new AgentConfigError(result.error.code, result.error.message)
    }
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

  async function modelTest(providerId?: string): Promise<AgentConfigModelTestResponse> {
    await load()
    const config = currentConfig
    if (config === null) {
      return { ok: false, kind: 'internal', message: '未配置模型服务' }
    }
    const resolveInput = {
      model: config.model ?? {
        name: '未配置',
        baseUrl: 'https://unused.invalid',
        keySecret: { secretId: 'unused' },
        defaultModels: {},
      },
      ...(config.providers !== undefined ? { providers: config.providers } : {}),
      ...(config.engineAuth !== undefined ? { engineAuth: config.engineAuth } : {}),
    }
    const providers = effectiveProvidersOf(resolveInput)
    const targetProvider =
      providerId !== undefined
        ? providers.find(item => item.id === providerId)
        : providers[0]
    if (targetProvider === undefined) {
      return {
        ok: false,
        kind: 'internal',
        message: providerId !== undefined ? `Provider ${providerId} 未配置` : '未配置模型服务',
      }
    }
    const key = secrets.get(targetProvider.keySecret.secretId)
    if (key === undefined) {
      return { ok: false, kind: 'auth', message: '缺少模型服务密钥' }
    }
    const authMap = effectiveEngineAuthOf(resolveInput)
    const authDefault = MANAGED_ENGINES.map(engine => authMap[engine]).find(
      item =>
        item.mode === 'provider' &&
        item.providerId === targetProvider.id &&
        item.defaultModel !== undefined,
    )?.defaultModel
    const catalogDefault =
      targetProvider.models?.claude?.[0]?.id ??
      targetProvider.models?.codex?.[0]?.id ??
      targetProvider.models?.opencode?.[0]?.id
    const model =
      authDefault ??
      catalogDefault ??
      config.model?.defaultModels.claude ??
      config.model?.defaultModels.codex ??
      config.model?.defaultModels.opencode
    if (model === undefined) {
      return { ok: false, kind: 'internal', message: '未配置默认模型' }
    }
    const url = `${targetProvider.baseUrl.replace(/\/+$/, '')}/v1/messages`
    const body = JSON.stringify({
      model,
      max_tokens: 1,
      messages: [{ role: 'user', content: 'ping' }],
    })
    const headers = {
      'content-type': 'application/json',
      'x-api-key': key,
      'anthropic-version': '2023-06-01',
    }
    const started = now()
    try {
      const response =
        options.modelTestFetch !== undefined
          ? await postWithFetch(options.modelTestFetch, url, headers, body, modelTestTimeoutMs)
          : await postJson(url, headers, body, modelTestTimeoutMs)
      const latencyMs = Math.max(0, now() - started)
      if (response.status >= 200 && response.status < 300) {
        return { ok: true, latencyMs }
      }
      const kind = response.status === 401 || response.status === 403 ? 'auth' : 'engine'
      return {
        ok: false,
        kind,
        message: redact(sanitizeMessage(`HTTP ${response.status}: ${response.body.slice(0, 400)}`), [key]),
        latencyMs,
      }
    } catch (error) {
      const latencyMs = Math.max(0, now() - started)
      return {
        ok: false,
        kind: 'network',
        message: redact(sanitizeMessage(describeError(error)), [key]),
        latencyMs,
      }
    }
  }

  function retainRev(rev: number): void {
    retained.set(rev, (retained.get(rev) ?? 0) + 1)
  }

  function releaseRev(rev: number): void {
    const count = retained.get(rev) ?? 0
    if (count <= 1) retained.delete(rev)
    else retained.set(rev, count - 1)
  }

  async function waitForIdle(): Promise<void> {
    await applyQueue
  }

  return {
    apply,
    resolve: resolveRuntime,
    isPendingInitialSync: () => !secretsSynced,
    scan,
    scanBlobGet,
    modelTest,
    currentRev: () => currentRev,
    currentConfig: () => currentConfig,
    configDirFor: engineDir,
    retainRev,
    releaseRev,
    waitForIdle,
  }
}

async function postWithFetch(
  fetchImpl: typeof fetch,
  url: string,
  headers: Record<string, string>,
  body: string,
  timeoutMs: number,
): Promise<{ status: number; body: string }> {
  const response = await fetchImpl(url, {
    method: 'POST',
    headers,
    body,
    signal: AbortSignal.timeout(timeoutMs),
  })
  return { status: response.status, body: await response.text() }
}

/** 直连（不经代理）的 JSON POST；模型连通测试用。 */
function postJson(
  url: string,
  headers: Record<string, string>,
  body: string,
  timeoutMs: number,
): Promise<{ status: number; body: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      rejectPromise(new Error(`invalid model service URL: ${url}`))
      return
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      rejectPromise(new Error(`unsupported model service protocol: ${parsed.protocol}`))
      return
    }
    const requestFn = parsed.protocol === 'https:' ? httpsRequest : httpRequest
    let settled = false
    const fail = (error: Error): void => {
      if (settled) return
      settled = true
      rejectPromise(error)
    }
    const request = requestFn(
      parsed,
      {
        method: 'POST',
        headers: { ...headers, 'content-length': Buffer.byteLength(body) },
      },
      response => {
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer) => chunks.push(chunk))
        response.on('end', () => {
          if (settled) return
          settled = true
          resolvePromise({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        })
        response.on('error', error => fail(error))
      },
    )
    request.on('error', error => fail(error))
    if (timeoutMs > 0) {
      request.setTimeout(timeoutMs, () => {
        request.destroy(new Error(`model test timed out after ${timeoutMs}ms`))
      })
    }
    request.end(body)
  })
}

/** 供测试：计算明文 sha256（扫描 blob 断言用）。 */
export function sha256Of(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

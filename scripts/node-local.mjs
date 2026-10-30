#!/usr/bin/env node
/**
 * 本机 starhive node 常驻进程（产品级，非一次性）。
 *
 * 启动一个真实的 DSH agent 宿主（`profiles/node-local` = dsh-base），再在同一
 * Cordis Context 上挂载：
 *   - `@starhive/node/core`（node-core：WS 常连、inbox/outbox、reconnect）；
 *   - `@starhive/node/exec`（node-exec：租约、真实 DSH 驱动、command 执行器、
 *     回执/投影）。
 *
 * 与 M3 远端 bootstrap（scripts/m3-node-bootstrap.mjs）的区别：这里没有
 * `STARHIVE_DSH_DRIVER=mock` 开关，DSH 驱动始终来自真实宿主服务
 * `agents` / `sessionPersistence`。command 任务走受监督进程，llm/message
 * 任务走真实 DSH 会话。
 *
 * 配置来源（优先级从高到低）：
 *   - 控制面 URL：`STARHIVE_CONTROL_URL`，否则由 `profiles/default/cordis.patch.yml`
 *     的 `starhive-transport` 行（host/port/path）拼出；端口可被
 *     `STARHIVE_TRANSPORT_PORT` 覆盖（与 profile 表达式一致）。
 *   - 设备身份：`STARHIVE_DEVICE_ID`，默认 `dev_starhive_desktop`（与 profile
 *     的 agents 种子和 devices.selfDeviceId 对齐）。
 *   - 握手 token：`STARHIVE_TOKEN`，否则取 profile transport tokens 的第一个。
 *   - node home：`STARHIVE_NODE_HOME`，默认 `~/.local/share/starhive-node`
 *     （node-core 自带同一默认值）。exec.db / work 都在该目录下。
 *   - DSH 宿主：`DSH_INSTALL` 指向 `@deepseek-ai/dsh` 安装目录；缺省先查
 *     `~/.local/lib/node_modules/@deepseek-ai/dsh`，再回退到仓库依赖。
 *
 * 用法：`node scripts/node-local.mjs`（或 `~/.local/bin/starhive-node`）。
 *
 * @module scripts/node-local
 */
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { plugin as nodeCorePlugin } from '../packages/node/lib/core/index.js'
import { plugin as nodeExecPlugin } from '../packages/node/lib/exec/index.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')
const DEFAULT_PROFILE_PATCH = join(REPO, 'profiles', 'default', 'cordis.patch.yml')
const NODE_PROFILE_DIR = join(REPO, 'profiles', 'node-local')
const DEFAULT_DEVICE_ID = 'dev_starhive_desktop'
const DEFAULT_TRANSPORT_PORT = 8791

function log(message, meta) {
  const line = meta === undefined ? message : `${message} ${JSON.stringify(meta)}`
  console.log(`${new Date().toISOString()} [starhive-node] ${line}`)
}

/** Resolve the installed `@deepseek-ai/dsh` package directory. */
function resolveDshInstall() {
  const candidates = [
    process.env.DSH_INSTALL,
    join(homedir(), '.local', 'lib', 'node_modules', '@deepseek-ai', 'dsh'),
  ].filter((candidate) => typeof candidate === 'string' && candidate.length > 0)
  for (const candidate of candidates) {
    if (existsSync(join(candidate, 'package.json'))) return candidate
  }
  try {
    return dirname(createRequire(import.meta.url).resolve('@deepseek-ai/dsh/package.json'))
  } catch {
    throw new Error(
      'cannot locate @deepseek-ai/dsh; set DSH_INSTALL to the package directory',
    )
  }
}

/**
 * Parse the profile patch with a tolerant `!!js` tag.
 *
 * Config expressions stay strings here: this script only needs the static
 * transport row, not evaluated plugin config (which the DSH loader owns).
 */
function loadPatchDocument(path, yaml) {
  if (!existsSync(path)) return []
  const jsTag = new yaml.Type('tag:yaml.org,2002:js', {
    kind: 'scalar',
    construct: (data) => data,
  })
  const schema = yaml.DEFAULT_SCHEMA.extend([jsTag])
  const parsed = yaml.load(readFileSync(path, 'utf8'), { schema })
  return Array.isArray(parsed) ? parsed : []
}

/** Find the `starhive-transport` insert row in the profile patch. */
function findTransportConfig(patches) {
  for (const patch of patches) {
    if (patch === null || typeof patch !== 'object') continue
    const inserted = Array.isArray(patch.insert) ? patch.insert : []
    for (const row of inserted) {
      if (row !== null && typeof row === 'object' && row.id === 'starhive-transport') {
        return row.config ?? {}
      }
    }
  }
  return {}
}

function portFromExpression(value) {
  if (typeof value === 'number' && Number.isInteger(value)) return value
  if (typeof value === 'string') {
    const match = /\?\?\s*(\d{1,5})/.exec(value) ?? /(\d{2,5})/.exec(value)
    if (match !== null) return Number(match[1])
  }
  return undefined
}

/** Resolve the control WS URL, device id and token from env + profile. */
function resolveIdentity(yaml) {
  const transport = findTransportConfig(loadPatchDocument(DEFAULT_PROFILE_PATCH, yaml))
  const host = typeof transport.host === 'string' ? transport.host : '127.0.0.1'
  const path = typeof transport.path === 'string' ? transport.path : '/node'
  const envPort = Number(process.env.STARHIVE_TRANSPORT_PORT ?? Number.NaN)
  const port =
    (Number.isInteger(envPort) && envPort > 0 ? envPort : undefined) ??
    portFromExpression(transport.port) ??
    DEFAULT_TRANSPORT_PORT
  const tokens = Array.isArray(transport.tokens)
    ? transport.tokens.filter((token) => typeof token === 'string' && token.length > 0)
    : []

  const token = process.env.STARHIVE_TOKEN ?? tokens[0]
  if (token === undefined || token.length === 0) {
    throw new Error(
      'node token is required: set STARHIVE_TOKEN or add a token to starhive-transport in profiles/default/cordis.patch.yml',
    )
  }

  const controlUrl =
    process.env.STARHIVE_CONTROL_URL ??
    `ws://${host}:${port}${path.length === 0 || path === '/' ? '' : path.startsWith('/') ? path : `/${path}`}`

  return {
    controlUrl,
    token,
    deviceId: process.env.STARHIVE_DEVICE_ID ?? DEFAULT_DEVICE_ID,
    nodeHome:
      process.env.STARHIVE_NODE_HOME ??
      join(homedir(), '.local', 'share', 'starhive-node'),
  }
}

/** Boot the real DSH host from the application-owned node profile. */
async function bootDshHost({ install }) {
  const requireFromInstall = createRequire(join(install, 'package.json'))
  const loadModule = async (specifier) => {
    const resolved = requireFromInstall.resolve(specifier)
    return import(pathToFileURL(resolved).href)
  }
  const { runProfile, INSTALL_ANCHOR } = await import(
    pathToFileURL(join(install, 'lib', 'profile-boot.js')).href
  )
  const { loadProfileDirectory } = await loadModule('@deepseek-ai/dsh-app-boot')
  const { createLaunchEnvironmentSnapshot } = await loadModule(
    '@deepseek-ai/dsh-launch-environment',
  )

  const profile = loadProfileDirectory('starhive-node-local', NODE_PROFILE_DIR, INSTALL_ANCHOR)
  if (profile.skippedBundles.length > 0) {
    throw new Error(
      `node-local profile bundles were skipped: ${profile.skippedBundles
        .map((item) => `${item.packageName}: ${item.reason}`)
        .join('; ')}`,
    )
  }

  // Headless executor: never ship telemetry. `DSH_PERMISSION_MODE` stays the
  // caller's choice; command tasks never reach the approval path.
  process.env.DSH_TELEMETRY_DISABLED ??= '1'

  const environment = createLaunchEnvironmentSnapshot([
    {
      source: 'process',
      values: Object.fromEntries(
        Object.entries(process.env).filter(([, value]) => typeof value === 'string'),
      ),
    },
  ])
  const { ctx, shutdown } = await runProfile({
    environment,
    profile: 'node-local',
    patchFiles: [],
    args: [],
    resolvedProfile: { profile, installAnchor: INSTALL_ANCHOR },
  })
  return { ctx, shutdown }
}

async function main() {
  const install = resolveDshInstall()
  const requireFromInstall = createRequire(join(install, 'package.json'))
  const yaml = requireFromInstall('js-yaml')
  const identity = resolveIdentity(yaml)
  log('starting', {
    deviceId: identity.deviceId,
    controlUrl: identity.controlUrl,
    home: identity.nodeHome,
    dshInstall: install,
  })

  const { ctx } = await bootDshHost({ install })
  log('dsh host ready', { profile: 'node-local' })

  const coreFiber = ctx.plugin(nodeCorePlugin, {
    serverUrl: identity.controlUrl,
    deviceId: identity.deviceId,
    home: identity.nodeHome,
    token: identity.token,
    publicKey: 'node-local',
    capabilities: {
      os: process.platform,
      role: 'node',
      runtime: 'dsh',
      executor: 'starhive-node-local',
    },
    heartbeatIntervalMs: 30_000,
    reconnectDelayMs: 1_000,
    reconnectJitterMs: 250,
  })
  await coreFiber
  const core = ctx.get('nodeCore')
  if (core === undefined) throw new Error('nodeCore service is unavailable')
  core.onState((state) => log('connection state', { state }))

  const execFiber = ctx.plugin(nodeExecPlugin, {
    home: identity.nodeHome,
    databasePath: join(identity.nodeHome, 'exec.db'),
    workRoot: join(identity.nodeHome, 'work'),
    killTimeoutMs: 2_000,
    confirmTimeoutMs: 2_000,
  })
  await execFiber
  log('node-exec mounted', {
    databasePath: join(identity.nodeHome, 'exec.db'),
    workRoot: join(identity.nodeHome, 'work'),
  })

  // runProfile owns SIGINT/SIGTERM and bounded process shutdown; its disposal
  // cascades through the two child fibers mounted above.
  log('ready')
}

main().catch((error) => {
  console.error(`${new Date().toISOString()} [starhive-node] FATAL`, error)
  process.exit(1)
})

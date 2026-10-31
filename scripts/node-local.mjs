#!/usr/bin/env node
/**
 * 本机 starhive node 常驻进程（开发/运维 CLI，产品级装配）。
 *
 * 启动一个真实的 DSH agent 宿主（`profiles/node-local` = dsh-base），再在同一
 * Cordis Context 上使用 **secure mTLS 装配**：
 *   - `NodeSecureClient`（TLS1.3 mTLS + admission，证明/身份来自 bootstrap 安装的
 *     `config.json` 与 `pki/current`）；v1 token/明文链路已退役；
 *   - `NodeExecService` + `attachSecureExec`（租约、真实 DSH 驱动、command 执行器、
 *     durable 回执/投影）。
 *
 * 与 M3 旧远端 bootstrap 的区别：这里没有 mock 开关，DSH 驱动始终来自真实宿主服务。
 * 设备必须先经 gateway join ticket → claim → 人工 approve 完成入域；本 CLI 只消费
 * 已安装身份，不自行创建凭据，也不读取用户 SSH config。
 *
 * 配置来源：
 *   - node home：`STARHIVE_NODE_HOME`，默认 `~/.local/share/starhive-node`；
 *   - 设备身份：`$STARHIVE_NODE_HOME/config.json`（bootstrap install 写入，0600），
 *     可用 `STARHIVE_DEVICE_CONFIG` 指向其他文件；
 *   - release digest：`STARHIVE_RELEASE_DIGEST`，否则读 `supervisor/launch-state` 第 2 行；
 *   - DSH 宿主：`DSH_INSTALL`，缺省查 `~/.local/lib/node_modules/@deepseek-ai/dsh`。
 *
 * 用法：`node scripts/node-local.mjs`（或 `~/.local/bin/starhive-node`）。
 *
 * @module scripts/node-local
 */
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir, hostname } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { attachSecureExec, createDshDriver, NodeExecService } from '../packages/node/lib/exec/index.js'
import { createSecureClient, waitForActive } from './lib/secure.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')
const NODE_PROFILE_DIR = join(REPO, 'profiles', 'node-local')
const ZERO_DIGEST = '0'.repeat(64)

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

function nodeHome() {
  return (
    process.env.STARHIVE_NODE_HOME ?? join(homedir(), '.local', 'share', 'starhive-node')
  )
}

/** Read the bootstrap-installed broker config; fail closed when absent. */
function loadBrokerConfig() {
  const home = nodeHome()
  const configPath = process.env.STARHIVE_DEVICE_CONFIG ?? join(home, 'config.json')
  if (!existsSync(configPath)) {
    throw new Error(
      `device config not found: ${configPath}. Install via a gateway join ticket first ` +
        '(bootstrap writes config.json + pki/current); set STARHIVE_DEVICE_CONFIG to override.',
    )
  }
  const config = JSON.parse(readFileSync(configPath, 'utf8'))
  for (const field of ['deviceId', 'enrollmentId', 'mtlsUrl', 'bootstrapServerSpkiSha256', 'pki']) {
    if (config?.[field] === undefined) throw new Error(`device config is missing ${field}`)
  }
  const pkiRoot = join(home, config.pki.current ?? 'pki/current')
  return {
    home,
    config,
    identity: {
      deviceId: config.deviceId,
      enrollmentId: config.enrollmentId,
      serverUrl: config.mtlsUrl,
      caPath: join(pkiRoot, 'ca.crt'),
      certPath: join(pkiRoot, 'device.crt'),
      keyPath: join(pkiRoot, 'device.key'),
      controlSpkiSha256: config.bootstrapServerSpkiSha256,
      nodeHome: join(home, 'secure'),
    },
  }
}

/** Release digest declared by the supervisor launch-state (or the env). */
function resolveReleaseDigest(home) {
  if (typeof process.env.STARHIVE_RELEASE_DIGEST === 'string') {
    return process.env.STARHIVE_RELEASE_DIGEST
  }
  try {
    const lines = readFileSync(join(home, 'supervisor', 'launch-state'), 'utf8').split('\n')
    const candidate = lines[1]?.trim() ?? ''
    return /^[0-9a-f]{64}$/.test(candidate) ? candidate : ZERO_DIGEST
  } catch {
    return ZERO_DIGEST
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
  const { home, identity, config } = loadBrokerConfig()
  const releaseDigest = resolveReleaseDigest(home)
  log('starting', {
    deviceId: identity.deviceId,
    controlUrl: identity.serverUrl,
    home,
    dshInstall: install,
  })

  const { ctx } = await bootDshHost({ install })
  log('dsh host ready', { profile: 'node-local' })

  const client = createSecureClient(identity, {
    releaseDigest,
    hostname: hostname(),
    capabilities: {
      os: process.platform,
      role: 'node',
      runtime: 'dsh',
      executor: 'starhive-node-local',
    },
  })
  client.start()
  await waitForActive(client, 30_000, 'secure client active')

  const driver = createDshDriver(ctx)
  const exec = new NodeExecService({
    core: { config: { deviceId: identity.deviceId, databasePath: ':memory:' }, send: () => undefined },
    driver,
    home,
    databasePath: join(home, 'exec.db'),
    workRoot: join(home, 'work'),
    killTimeoutMs: 2_000,
    confirmTimeoutMs: 2_000,
  })
  attachSecureExec(client, exec)
  exec.start()
  log('node-exec mounted (secure)', {
    databasePath: join(home, 'exec.db'),
    workRoot: join(home, 'work'),
    releaseDigest: releaseDigest === ZERO_DIGEST ? 'unreported' : releaseDigest,
    identityGeneration: config.identityGeneration,
  })

  const shutdown = async () => {
    try {
      await exec.close()
    } catch {
      /* best effort */
    }
    client.stop()
    process.exit(0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)

  // runProfile owns SIGINT/SIGTERM and bounded process shutdown; its disposal
  // cascades through the child fibers mounted above.
  log('ready')
}

main().catch((error) => {
  console.error(`${new Date().toISOString()} [starhive-node] FATAL`, error)
  process.exit(1)
})

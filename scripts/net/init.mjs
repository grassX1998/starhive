import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { HeadscaleClient } from './headscale-client.mjs'
import { collectDarwinPackages, writeJoinScript } from './join-script.mjs'
import {
  DEFAULT_CONTROL_PORT,
  DEFAULT_HUB_TUNNEL_PORT,
  DEFAULT_REGION_ID,
  DEFAULT_TAILSCALE_PACKAGE,
  DNS_NAME_PATTERN,
  HEADSCALE_SHA256,
  HEADSCALE_VERSION,
  PIN_PATTERN,
  PORT_PROBE_BASE,
  TAGS,
  TAILSCALE_SHA256,
  TAILSCALE_VERSION,
} from './constants.mjs'
import {
  assertHttpsOrigin,
  assertTailnetConfig,
  mergeDerpRegions,
  mergeHubConfig,
  parseDerpConfig,
  renderAcl,
  renderDerpConfig,
  renderHeadscaleConfig,
  renderJoinScript,
  sha256File,
  spkiPin,
  unitHeadscale,
  unitNetFront,
  unitNetTunnelTemplate,
  validateAcl,
} from './templates.mjs'
import { findFreePort, hubPaths, isIpv4, netPaths, systemdUserDir } from './args.mjs'
import {
  atomicWrite,
  curlHealth,
  downloadVerifiedFile,
  log,
  rerenderJoinScript,
  run,
  runQuiet,
  verifyTailscalePackage,
  waitFor,
  writeUnit,
} from './exec.mjs'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

function resolveBrokerMain(options) {
  const installed = hubPaths(options.hubRoot).gatewayMain
  if (existsSync(installed)) return installed
  const repoBuilt = join(repoRoot, 'packages', 'broker', 'dist', 'main.mjs')
  if (existsSync(repoBuilt)) return repoBuilt
  return installed
}

function issueControlCert(options, paths) {
  const brokerMain = resolveBrokerMain(options)
  if (options.dryRun) {
    log(
      `[dry-run] node ${brokerMain} tls issue --out ${paths.frontDir} --name control --san ${options.controlHost} --ca-dir ${options.caDir}`,
    )
    return
  }
  if (!existsSync(brokerMain)) {
    throw new Error(
      `broker entry not found: ${brokerMain}（请先安装/部署 Zero-Hub broker，或指定 --broker-root）`,
    )
  }
  run(process.execPath, [
    brokerMain,
    'tls',
    'issue',
    '--out',
    paths.frontDir,
    '--name',
    'control',
    '--san',
    options.controlHost,
    '--ca-dir',
    options.caDir,
  ])
}

function installHeadscaleBinary(options, paths) {
  if (options.headscaleBin !== undefined) {
    const target = join(options.netRoot, 'headscale')
    if (!options.dryRun) {
      atomicWrite(target, readFileSync(options.headscaleBin), 0o755)
    }
    log(
      options.dryRun
        ? `[dry-run] install headscale ${HEADSCALE_VERSION} from ${options.headscaleBin} -> ${target}`
        : `headscale installed: ${target}`,
    )
    return target
  }
  const target = join(options.netRoot, 'headscale')
  const url = `https://github.com/juanfont/headscale/releases/download/v${HEADSCALE_VERSION}/headscale_${HEADSCALE_VERSION}_linux_amd64`
  if (options.dryRun) {
    log(`[dry-run] download headscale ${HEADSCALE_VERSION} (sha256:${HEADSCALE_SHA256.slice(0, 12)}...) -> ${target}`)
    return target
  }
  downloadVerifiedFile(url, HEADSCALE_SHA256, {
    label: `headscale ${HEADSCALE_VERSION}`,
    destPath: target,
    mode: 0o755,
  })
  log(`headscale installed: ${target}`)
  return target
}

function ensureTailscalePackage(options, hub) {
  const source = options.tailscaleTgz
  const target = join(hub.bootstrapDir, DEFAULT_TAILSCALE_PACKAGE)
  if (source === undefined) {
    const url = `https://pkgs.tailscale.com/stable/tailscale_${TAILSCALE_VERSION}_amd64.tgz`
    if (options.dryRun) {
      log(`[dry-run] download tailscale ${TAILSCALE_VERSION} (sha256:${TAILSCALE_SHA256.slice(0, 12)}...) -> ${target}`)
      return target
    }
    mkdirSync(hub.bootstrapDir, { recursive: true, mode: 0o700 })
    // 先下载到临时文件并校验固定 SHA-256，校验通过后再原子写入目标文件。
    downloadVerifiedFile(url, TAILSCALE_SHA256, {
      label: `tailscale ${TAILSCALE_VERSION}`,
      destPath: target,
      mode: 0o644,
    })
  } else if (!options.dryRun) {
    mkdirSync(hub.bootstrapDir, { recursive: true, mode: 0o700 })
    copyFileSync(source, target)
  }
  if (!options.dryRun) verifyTailscalePackage(target)
  log(`tailscale package: ${target}`)
  return target
}

/** join.sh 用 `tar -xzf ... tailscale tailscaled`，包里必须是顶层同名文件。 */

function headscaleCommand(options) {
  return options.headscaleBin ?? join(options.netRoot, 'headscale')
}

export function headscaleCli(options, paths, args) {
  const bin = headscaleCommand(options)
  const full = ['--config', paths.config, ...args]
  log(`run: ${bin} ${full.join(' ')}`)
  try {
    return execFileSync(bin, full, { stdio: ['ignore', 'pipe', 'pipe'] }).toString('utf8')
  } catch (error) {
    const stderr = error instanceof Error ? error.stderr?.toString().trim() : undefined
    throw new Error(`headscale ${args.join(' ')} failed${stderr ? `: ${stderr}` : ''}`)
  }
}

export function ensureHeadscaleUser(options, paths) {
  let users
  try {
    users = JSON.parse(headscaleCli(options, paths, ['users', 'list', '--output', 'json']))
  } catch {
    users = undefined
  }
  if (Array.isArray(users) && users.some(user => user.name === options.user)) {
    log(`headscale user exists: ${options.user}`)
    return
  }
  log(`creating headscale user: ${options.user}`)
  try {
    headscaleCli(options, paths, ['users', 'create', options.user])
  } catch (error) {
    if (!String(error?.message ?? error).includes('already exists')) throw error
    log(`headscale user already exists: ${options.user}`)
  }
}

function parseApiKeyOutput(output) {
  const text = String(output).trim()
  try {
    const parsed = JSON.parse(text)
    for (const field of ['key', 'apiKey', 'api_key', 'prefix']) {
      if (typeof parsed?.[field] === 'string' && parsed[field].trim() !== '') return parsed[field].trim()
    }
  } catch {
    // 不是 JSON：按行取最后一个非空行
  }
  const line = text.split('\n').map(entry => entry.trim()).filter(entry => entry !== '').at(-1)
  if (line !== undefined && !line.includes(' ') && !line.includes(':')) return line
  throw new Error('headscale apikeys create returned no usable key')
}

function ensureApiKey(options, hub, paths) {
  if (existsSync(hub.apiKeyFile) && !options.rotateApiKey) {
    log(`headscale API key kept: ${hub.apiKeyFile}`)
    return
  }
  if (options.dryRun) {
    log(`[dry-run] issue headscale API key -> ${hub.apiKeyFile} (0600, 内容不打印)`)
    return
  }
  const key = parseApiKeyOutput(headscaleCli(options, paths, ['apikeys', 'create', '--expiration', '8760h']))
  atomicWrite(hub.apiKeyFile, `${key}\n`, 0o600)
  log(`headscale API key written: ${hub.apiKeyFile}`)
}

function resolveHubPin(options, hub, paths) {
  if (options.hubPin !== undefined) {
    if (!PIN_PATTERN.test(options.hubPin)) throw new Error('--hub-pin must look like sha256//<base64>')
    return options.hubPin
  }
  if (options.dryRun) {
    log('[dry-run] hub pin <- broker TLS cert (<broker-root>/state/tls/device.crt) or control cert')
    return 'sha256//DRYRUNPIN='
  }
  for (const candidate of [hub.deviceCert, hub.serverCert, paths?.frontCert]) {
    if (candidate !== undefined && existsSync(candidate)) {
      return spkiPin(readFileSync(candidate, 'utf8'))
    }
  }
  throw new Error(
    `node TLS certificate not found（checked ${hub.deviceCert}, ${hub.serverCert}）；请先初始化 Zero-Hub broker 或显式传入 --hub-pin`,
  )
}

function resolveCaCertPath(options, hub) {
  const issuedCa = join(options.caDir, 'ca.crt')
  if (existsSync(hub.caCert)) return hub.caCert
  if (existsSync(issuedCa)) return issuedCa
  throw new Error(`CA certificate not found: ${hub.caCert} / ${issuedCa}`)
}

function detectHubTailnetUrl() {
  const output = runQuiet('tailscale', ['status', '--json'])
  if (output === undefined) return undefined
  try {
    const parsed = JSON.parse(output.toString('utf8'))
    const ips = Array.isArray(parsed.Self?.TailscaleIPs) ? parsed.Self.TailscaleIPs : []
    const ipv4 = ips.find(ip => typeof ip === 'string' && isIpv4(ip))
    return ipv4 === undefined ? undefined : `https://${ipv4}:8443`
  } catch {
    return undefined
  }
}

function resolveHubTailnetUrl(options) {
  if (options.hubTailnetUrl !== undefined) return assertHttpsOrigin(options.hubTailnetUrl, '--hub-tailnet-url')
  if (options.dryRun) {
    log('[dry-run] hub tailnet url <- 本机 tailscale status')
    return 'https://100.64.0.1:8443'
  }
  const detected = detectHubTailnetUrl()
  if (detected !== undefined) return detected
  throw new Error(
    '无法确定 hub 的 tailnet 地址：请在本机入网后重跑，或显式传 --hub-tailnet-url https://<hub-tailnet-ip>:8443',
  )
}

export async function runInit(options) {
  const paths = netPaths(options.netRoot)
  const hub = hubPaths(options.hubRoot)
  const systemdDir = systemdUserDir()
  const controlUrl = assertHttpsOrigin(
    options.controlUrl ?? `https://${options.controlHost}:${DEFAULT_CONTROL_PORT}`,
    '--control-url',
  )
  if (!DNS_NAME_PATTERN.test(options.controlHost)) throw new Error(`invalid --control-host: ${options.controlHost}`)
  if (!isIpv4(options.initialRelayIp)) throw new Error(`invalid --initial-relay-ip: ${options.initialRelayIp}`)

  // Step 1：空闲回环端口
  const used = new Set()
  const httpPort = options.httpPort ?? (await findFreePort(undefined, used))
  used.add(httpPort)
  const grpcPort = options.grpcPort ?? (await findFreePort(undefined, used))
  used.add(grpcPort)
  const metricsPort = options.metricsPort ?? (await findFreePort(undefined, used))
  log(`Step 1: headscale ports http=${httpPort} grpc=${grpcPort} metrics=${metricsPort}`)

  // Step 2：control 证书 + 初始 derp.yaml
  log(`Step 2: issue control certificate for ${options.controlHost}`)
  if (!options.dryRun) mkdirSync(paths.root, { recursive: true, mode: 0o700 })
  issueControlCert(options, paths)
  const initialRegion = {
    regionId: DEFAULT_REGION_ID,
    name: options.initialRelayName,
    ip: options.initialRelayIp,
    derpPort: options.initialRelayDerpPort,
    stunPort: options.initialRelayStunPort,
  }
  const derpContent = existsSync(paths.derp)
    ? mergeDerpRegions(parseDerpConfig(readFileSync(paths.derp, 'utf8')), initialRegion)
    : renderDerpConfig([initialRegion])
  if (options.dryRun) log(`[dry-run] derp.yaml:\n${derpContent}`)
  else atomicWrite(paths.derp, derpContent, 0o600)

  // Step 3：headscale config.yaml + 二进制 + unit
  // headscale v0.29 启动时会读取 policy.path；首次启动前 user 尚未创建，先落一个最小空 ACL 占位。
  log('Step 3: headscale config/unit')
  if (!options.dryRun && !existsSync(paths.acl)) {
    atomicWrite(paths.acl, `${JSON.stringify({ acls: [] }, null, 2)}\n`, 0o600)
  }
  const configContent = renderHeadscaleConfig({
    controlUrl,
    httpPort,
    grpcPort,
    metricsPort,
    noiseKey: paths.noiseKey,
    dbPath: paths.db,
    derpPath: paths.derp,
    aclPath: paths.acl,
    socketPath: paths.socket,
  })
  if (options.dryRun) log(`[dry-run] config.yaml:\n${configContent}`)
  else atomicWrite(paths.config, configContent, 0o600)
  const headscaleBin = installHeadscaleBinary(options, paths)
  writeUnit(
    systemdDir,
    'starhive-headscale.service',
    unitHeadscale({ binPath: headscaleBin, configPath: paths.config }),
    options.dryRun,
  )
  if (!options.dryRun && !options.noSystemd) {
    run('systemctl', ['--user', 'daemon-reload'])
    run('systemctl', ['--user', 'enable', 'starhive-headscale.service'])
    run('systemctl', ['--user', 'restart', 'starhive-headscale.service'])
    await waitFor(() => curlHealth(`http://127.0.0.1:${httpPort}/health`), {
      label: 'headscale /health',
    })
    log('Step 3: headscale is healthy')
  }

  // Step 4：user + API key
  log('Step 4: headscale user and API key')
  if (options.dryRun) {
    log(`[dry-run] headscale users create ${options.user}（已存在则跳过）`)
    ensureApiKey(options, hub, paths)
  } else {
    ensureHeadscaleUser(options, paths)
    ensureApiKey(options, hub, paths)
  }

  // Step 5：ACL（user 创建完成后写入完整策略并重载 headscale）
  log('Step 5: ACL')
  const aclContent = renderAcl({ user: options.user })
  validateAcl(aclContent)
  if (options.dryRun) log(`[dry-run] acl.json:\n${aclContent}`)
  else {
    atomicWrite(paths.acl, aclContent, 0o600)
    if (!options.noSystemd) {
      run('systemctl', ['--user', 'restart', 'starhive-headscale.service'])
      await waitFor(() => curlHealth(`http://127.0.0.1:${httpPort}/health`), {
      label: 'headscale /health',
    })
    }
  }

  // Step 6：bootstrap
  log('Step 6: bootstrap (tailscale package, CA, join.sh)')
  const tailscalePackage = ensureTailscalePackage(options, hub)
  const bootstrapCa = join(hub.bootstrapDir, 'ca.crt')
  let caCertPath = hub.caCert
  if (!options.dryRun) {
    caCertPath = resolveCaCertPath(options, hub)
    mkdirSync(hub.bootstrapDir, { recursive: true, mode: 0o700 })
    copyFileSync(caCertPath, bootstrapCa)
  }
  const frontPin = options.dryRun
    ? 'sha256//DRYRUNFRONTPIN='
    : spkiPin(readFileSync(paths.frontCert, 'utf8'))
  const hubPin = resolveHubPin(options, hub, paths)
  const hubTailnetUrl = resolveHubTailnetUrl(options)
  const tailscaleSha256 = options.dryRun ? '0'.repeat(64) : sha256File(tailscalePackage)
  const joinScript = renderJoinScript({
    controlUrl,
    controlHost: options.controlHost,
    bootstrapPin: frontPin,
    tailscaleUrl: `${controlUrl}/bootstrap/${DEFAULT_TAILSCALE_PACKAGE}`,
    tailscaleSha256,
    darwinPackages: options.dryRun ? [] : collectDarwinPackages(hub.bootstrapDir, controlUrl),
    caPem: options.dryRun
      ? '-----BEGIN CERTIFICATE-----\nDRY RUN\n-----END CERTIFICATE-----'
      : readFileSync(caCertPath, 'utf8'),
    ...(options.dryRun ? { allowDryRunCa: true } : {}),
    hubTailnetUrl,
    hubPin,
  })
  if (options.dryRun) log(`[dry-run] join.sh (${joinScript.length} bytes) -> ${hub.bootstrapDir}/join.sh`)
  else writeJoinScript(hub.bootstrapDir, joinScript)

  // Step 7：net-front
  log('Step 7: net-front unit')
  const frontListen = options.frontListen
  const frontPort = Number(frontListen.slice(frontListen.lastIndexOf(':') + 1))
  if (!Number.isInteger(frontPort)) throw new Error(`invalid --front-listen: ${frontListen}`)
  const nodePath = existsSync(hub.nodeBin) ? hub.nodeBin : process.execPath
  writeUnit(
    systemdDir,
    'starhive-net-front.service',
    unitNetFront({
      nodePath,
      gatewayMain: hub.gatewayMain,
      listen: frontListen,
      certPath: paths.frontCert,
      keyPath: paths.frontKey,
      upstreamPort: httpPort,
      bootstrapDir: hub.bootstrapDir,
    }),
    options.dryRun,
  )
  if (!options.dryRun && !options.noSystemd) {
    run('systemctl', ['--user', 'daemon-reload'])
    run('systemctl', ['--user', 'enable', '--now', 'starhive-net-front.service'])
    await waitFor(
      () =>
        curlHealth(`https://${options.controlHost}:${frontPort}/health`, [
          '--resolve',
          `${options.controlHost}:${frontPort}:127.0.0.1`,
        ]),
      { label: 'net-front /health' },
    )
    log('Step 7: net-front is healthy')
  }

  // Step 8：hub state/config.json
  log('Step 8: merge hub state/config.json tailnet')
  const tailnet = {
    controlUrl,
    apiUrl: `http://127.0.0.1:${httpPort}`,
    apiKeyFile: 'state/headscale-api-key',
    user: options.user,
    bootstrapPin: frontPin,
    controlHost: options.controlHost,
    entries: [{ name: options.initialRelayName, publicIp: options.initialRelayIp }],
    hubTailnetUrl,
    hubPin,
    tailscalePackage: DEFAULT_TAILSCALE_PACKAGE,
    deviceTag: TAGS.device,
    adminTag: TAGS.admin,
  }
  assertTailnetConfig(tailnet)
  let existing = {}
  if (existsSync(hub.config)) {
    try {
      existing = JSON.parse(readFileSync(hub.config, 'utf8'))
    } catch {
      throw new Error(`existing config is not valid JSON: ${hub.config}`)
    }
  }
  const merged = mergeHubConfig(existing, tailnet)
  const serialized = `${JSON.stringify(merged, null, 2)}\n`
  if (options.dryRun) log(`[dry-run] hub state/config.json:\n${serialized}`)
  else atomicWrite(hub.config, serialized, 0o600)

  log(`init done${options.dryRun ? ' (dry-run)' : ''}`)
  log(`  控制面：${controlUrl}（入口由 relay add 建立反向隧道后可达）`)
  log(`  API：http://127.0.0.1:${httpPort}`)
  log(`  front 证书：${paths.frontCert}`)
  log(`  bootstrap：${hub.bootstrapDir}`)
  return 0
}

/* ------------------------------------------------------------------ */
/* relay add                                                            */
/* ------------------------------------------------------------------ */


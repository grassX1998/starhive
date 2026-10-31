#!/usr/bin/env node
/**
 * Operator/deployment CLI for the gateway domain (gateway-plan §4, WP11).
 *
 * It calls the same `GatewayService` the web API uses — there is no parallel
 * deployment implementation. The default profile wires the domain; this CLI
 * uses the repository in `STARHIVE_HOME` and therefore requires an initialized
 * control instance (owned by the control PKI/bootstrap path).
 *
 * Usage:
 *   node scripts/gateway-deploy.mjs status   --gateway gw_local [--home <target-home>]
 *   node scripts/gateway-deploy.mjs deploy   --gateway gw_local --release <dir> [options]
 *   node scripts/gateway-deploy.mjs upgrade  --gateway gw_local --release <dir> [options]
 *   node scripts/gateway-deploy.mjs rollback --gateway gw_local [options]
 *   node scripts/gateway-deploy.mjs config   --gateway gw_local --listeners <json> [options]
 *
 * Common options:
 *   --store-home <dir>        STARHIVE_HOME (default env / ~/.local/share/starhive)
 *   --home <dir>              target HOME for local-managed (default env HOME)
 *   --mode local-managed|ssh-managed|attached (default local-managed)
 *   --route <routeId>         default route_main
 *   --bind <ip>               default 10.156.217.13 (§4)
 *   --bootstrap-port <n>      8843
 *   --mtls-port <n>           8844
 *   --control-bootstrap-port  8792
 *   --control-mtls-port       8791
 *   --release <dir>           repeatable packed gateway release directory
 *   --known-hosts <file>      gateway-only known_hosts (default <store>/gateways/known_hosts)
 *   --identity-file <path>    SSH identity path (never key contents)
 *   --host <host> --ssh-user <user> --ssh-port <n>   ssh-managed target
 *   --host-key-fingerprint SHA256:...                pin
 *   --service-manager auto|systemd|nohup
 *   --request-key <key>       explicit idempotency key (default timestamp-based)
 */
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')

function arg(name, fallback) {
  const at = process.argv.indexOf(name)
  return at === -1 ? fallback : process.argv[at + 1]
}

function args(name) {
  const values = []
  for (let index = 0; index < process.argv.length; index += 1) {
    if (process.argv[index] === name) {
      const value = process.argv[index + 1]
      if (value !== undefined) values.push(value)
      index += 1
    }
  }
  return values
}

function numberArg(name, fallback) {
  const raw = arg(name)
  if (raw === undefined) return fallback
  const value = Number(raw)
  if (!Number.isInteger(value)) {
    console.error(`invalid ${name}: ${raw}`)
    process.exit(2)
  }
  return value
}

const command = process.argv[2]
if (!['deploy', 'upgrade', 'rollback', 'status', 'config'].includes(command)) {
  console.error('usage: gateway-deploy.mjs deploy|upgrade|rollback|status|config --gateway <gw_id> ...')
  process.exit(2)
}
const gatewayId = arg('--gateway')
if (gatewayId === undefined) {
  console.error('--gateway <gw_id> is required')
  process.exit(2)
}
const storeHome = resolve(
  arg('--store-home', process.env.STARHIVE_HOME ?? join(homedir(), '.local', 'share', 'starhive')),
)
const targetHome = resolve(arg('--home', process.env.HOME ?? ''))
const releases = args('--release').map((entry) => resolve(entry))
const mode = arg('--mode', 'local-managed')
const routeId = arg('--route', 'route_main')
const bindHost = arg('--bind', '10.156.217.13')
const bootstrapPort = numberArg('--bootstrap-port', 8843)
const mtlsPort = numberArg('--mtls-port', 8844)
const controlBootstrapPort = numberArg('--control-bootstrap-port', 8792)
const controlMtlsPort = numberArg('--control-mtls-port', 8791)
const knownHostsPath = resolve(
  arg('--known-hosts', join(storeHome, 'gateways', 'known_hosts')),
)
const requestKey = arg(
  '--request-key',
  `cli-${command}-${gatewayId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
)

const controlLib = join(REPO, 'packages', 'control', 'lib')
const storeModule = await import(pathToFileURL(join(controlLib, 'core', 'store', 'index.js')).href)
const gatewaysModule = await import(pathToFileURL(join(controlLib, 'gateways', 'index.js')).href)

const store = new storeModule.StoreService({ home: storeHome })
try {
  // Repository registration is shared with the bootstrap/transport path.
  const gatewaysRepo = gatewaysModule.openGatewaysRepository(store)
  const instance = gatewaysRepo.get('get_control_instance')
  if (instance === undefined) {
    console.error(
      `control instance identity is not initialized in ${storeHome}; start control once (bootstrap/PKI) before deploying a gateway`,
    )
    process.exit(1)
  }
  const config = gatewaysModule.resolveGatewaysConfig(
    {
      enabled: true,
      defaultDeploymentMode: mode,
      gatewayHome: targetHome,
      releaseDirectories: releases,
      bindHost,
      bootstrapPort,
      mtlsPort,
      controlBootstrapPort,
      controlMtlsPort,
      routeId,
      knownHostsPath,
      ...(arg('--identity-file') === undefined ? {} : { identityFile: arg('--identity-file') }),
      ...(arg('--service-manager') === undefined
        ? {}
        : { serviceManager: arg('--service-manager') }),
    },
    { storeHome, envHome: targetHome },
  )
  const service = new gatewaysModule.GatewayService({
    store,
    repo: gatewaysRepo,
    config,
    principal: { kind: 'web_user', userId: 'cli' },
  })

  let output
  if (command === 'status') {
    output = await service.status({ gatewayId })
  } else if (command === 'deploy') {
    const existing = gatewaysRepo.get('get_gateway', gatewayId)
    if (existing === undefined) {
      service.create({
        requestKey: `cli-create-${gatewayId}`,
        gatewayId,
        deploymentMode: mode,
        routeId,
        ...(mode === 'ssh-managed'
          ? {
              host: arg('--host'),
              sshUser: arg('--ssh-user'),
              sshPort: numberArg('--ssh-port', 22),
              ...(arg('--host-key-fingerprint') === undefined
                ? {}
                : { hostKeyFingerprint: arg('--host-key-fingerprint') }),
              ...(arg('--identity-file') === undefined
                ? {}
                : { identityFile: arg('--identity-file') }),
            }
          : {}),
      })
    }
    output = await service.deploy({
      requestKey,
      gatewayId,
      ...(arg('--digest') === undefined ? {} : { releaseDigest: arg('--digest') }),
    })
  } else if (command === 'upgrade') {
    output = await service.upgrade({
      requestKey,
      gatewayId,
      ...(arg('--digest') === undefined ? {} : { releaseDigest: arg('--digest') }),
    })
  } else if (command === 'rollback') {
    output = await service.rollback({
      requestKey,
      gatewayId,
      ...(arg('--digest') === undefined ? {} : { releaseDigest: arg('--digest') }),
    })
  } else {
    const listenersRaw = arg('--listeners')
    output = await service.setConfig({
      requestKey,
      gatewayId,
      ...(listenersRaw === undefined ? {} : { listeners: JSON.parse(listenersRaw) }),
    })
  }
  console.log(JSON.stringify(output, null, 2))
} catch (error) {
  console.error(`gateway ${command} failed: ${error instanceof Error ? error.message : String(error)}`)
  if (typeof error === 'object' && error !== null && 'code' in error) {
    console.error(`code: ${String(error.code)}`)
  }
  process.exit(1)
} finally {
  store.close()
}

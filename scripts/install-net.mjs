#!/usr/bin/env node
/**
 * tailnet 组网安装（architecture.md §8 / Phase A1）。
 *
 *   node scripts/install-net.mjs init [options]
 *   node scripts/install-net.mjs relay add <alias> [options]
 *   node scripts/install-net.mjs macos [--net-root <dir>] [--hub-root <dir>] [--dry-run]
 */
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  expandHome,
  findFreePort,
  hubPaths,
  isIpv4,
  netPaths,
  parseInitArgs,
  parseMacosArgs,
  parsePolicyMigrateArgs,
  parseRelayArgs,
  probePort,
  systemdEscapeInstance,
  systemdUserDir,
  USAGE,
} from './net/args.mjs'
import { packPayload, verifyTailscalePackage } from './net/exec.mjs'
import { runInit } from './net/init.mjs'
import { runMacos } from './net/macos.mjs'
import { runPolicyMigrateDb } from './net/policy.mjs'
import { runRelayAdd } from './net/relay.mjs'

export {
  DEFAULT_CA_DIR,
  DEFAULT_CONTROL_HOST,
  DEFAULT_CONTROL_PORT,
  DEFAULT_DERP_PORT,
  DEFAULT_FRONT_LISTEN,
  DEFAULT_HUB_ROOT,
  DEFAULT_HUB_TUNNEL_PORT,
  DEFAULT_NET_ROOT,
  DEFAULT_REGION_ID,
  DEFAULT_STUN_PORT,
  DEFAULT_TAILNET_USER,
  DEFAULT_TAILSCALE_PACKAGE,
  DEFAULT_TUNNEL_KEY,
  DEFAULT_TUNNEL_USER,
  DERPER_VERSION,
  GO_SHA256,
  GO_VERSION,
  HEADSCALE_VERSION,
  TAGS,
  TAILSCALE_VERSION,
} from './net/constants.mjs'
export {
  assertHttpsOrigin,
  assertTailnetConfig,
  convergeRelayAcl,
  mergeDerpRegions,
  mergeHubConfig,
  normalizeRegion,
  parseDerpConfig,
  renderAcl,
  renderDerpConfig,
  renderHeadscaleConfig,
  renderJoinScript,
  renderSshdDropin,
  renderTunnelEnv,
  sha256File,
  spkiPin,
  switchHeadscaleConfigPolicyMode,
  unitDerper,
  unitHeadscale,
  unitNetFront,
  unitNetTunnelTemplate,
  upsertTailnetEntry,
  validateAcl,
  validateTailnetConfig,
} from './net/templates.mjs'
export {
  expandHome,
  findFreePort,
  hubPaths,
  isIpv4,
  netPaths,
  parseInitArgs,
  parseMacosArgs,
  parsePolicyMigrateArgs,
  parseRelayArgs,
  probePort,
  systemdEscapeInstance,
  systemdUserDir,
  packPayload,
  verifyTailscalePackage,
  runInit,
  runMacos,
  runPolicyMigrateDb,
  runRelayAdd,
}

export async function main(argv = process.argv.slice(2)) {
  const [command, ...rest] = argv
  if (command === undefined || command === '--help' || command === '-h') {
    process.stdout.write(USAGE)
    return 0
  }
  try {
    if (command === 'init') {
      const options = parseInitArgs(rest)
      if (options === undefined) {
        process.stdout.write(USAGE)
        return 0
      }
      return await runInit(options)
    }
    if (command === 'relay') {
      const [action, ...relayArgs] = rest
      if (action !== 'add') {
        process.stderr.write('usage: node scripts/install-net.mjs relay add <alias> [options]\n')
        return 2
      }
      const options = parseRelayArgs(relayArgs)
      if (options === undefined) {
        process.stdout.write(USAGE)
        return 0
      }
      return await runRelayAdd(options)
    }
    if (command === 'policy') {
      const [action, ...policyArgs] = rest
      if (action !== 'migrate-db') {
        process.stderr.write('usage: node scripts/install-net.mjs policy migrate-db [options]\n')
        return 2
      }
      const options = parsePolicyMigrateArgs(policyArgs)
      if (options === undefined) {
        process.stdout.write(USAGE)
        return 0
      }
      return await runPolicyMigrateDb(options)
    }
    if (command === 'macos') {
      const options = parseMacosArgs(rest)
      if (options === undefined) {
        process.stdout.write(USAGE)
        return 0
      }
      return await runMacos(options)
    }
    process.stderr.write(`unknown command: ${command}\n`)
    return 2
  } catch (error) {
    process.stderr.write(`[install-net] ${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main()
}


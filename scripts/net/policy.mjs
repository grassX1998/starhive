import { copyFileSync, existsSync, readFileSync } from 'node:fs'

import { HeadscaleClient } from './headscale-client.mjs'
import { DEFAULT_TAILNET_USER } from './constants.mjs'
import { hubPaths, netPaths } from './args.mjs'
import { atomicWrite, curlHealth, log, run, waitFor } from './exec.mjs'
import {
  convergeRelayAcl,
  renderAcl,
  switchHeadscaleConfigPolicyMode,
  validateAcl,
} from './templates.mjs'

function detectHttpPort(configText) {
  const match = /listen_addr:\s*127\.0\.0\.1:(\d+)/.exec(configText)
  return match === null ? undefined : Number(match[1])
}

/**
 * 将现有 Headscale 从 `policy.mode: file` 幂等迁移至 `policy.mode: database`：
 * 1. 备份当前 acl.json；
 * 2. 校验并自动收敛旧 `tag:starhive-relay -> *:*` 为 `proto: icmp`；
 * 3. 原地切换 config.yaml 为 `policy.mode: database`；
 * 4. 重启 starhive-headscale.service 并等待健康；
 * 5. 通过 Headscale REST API（checkPolicy + setPolicy）导入策略至数据库。
 */
export async function runPolicyMigrateDb(options) {
  const paths = netPaths(options.netRoot)
  const hub = hubPaths(options.hubRoot)

  if (!existsSync(paths.config)) {
    throw new Error(`headscale config not found: ${paths.config}（请先运行 install-net.mjs init）`)
  }
  const currentConfig = readFileSync(paths.config, 'utf8')
  const alreadyDb = /^\s+mode:\s*database\s*$/m.test(currentConfig)

  let sourceAclText
  if (existsSync(paths.acl)) {
    sourceAclText = readFileSync(paths.acl, 'utf8')
  } else {
    sourceAclText = renderAcl({ user: options.user ?? DEFAULT_TAILNET_USER })
  }

  let policyText = sourceAclText
  if (options.keepLegacyRelay === true) {
    validateAcl(policyText)
  } else {
    const converged = convergeRelayAcl(policyText)
    policyText = converged.text
    if (converged.changed) {
      log('Step 1: converged tag:starhive-relay ACL rule to proto=icmp (minimal visibility)')
    }
  }

  const nextConfig = switchHeadscaleConfigPolicyMode(currentConfig, 'database')
  const httpPort = detectHttpPort(nextConfig)

  if (options.dryRun) {
    log(`[dry-run] current policy mode: ${alreadyDb ? 'database' : 'file'}`)
    if (!alreadyDb && existsSync(paths.acl)) {
      log(`[dry-run] backup ${paths.acl} -> ${paths.acl}.bak-<timestamp>`)
    }
    log(`[dry-run] switch ${paths.config} to policy.mode: database`)
    if (!options.noSystemd) {
      log('[dry-run] systemctl --user restart starhive-headscale.service')
    }
    log(`[dry-run] import policy into headscale database via PUT /api/v1/policy (${policyText.length} bytes)`)
    return 0
  }

  if (!alreadyDb) {
    if (existsSync(paths.acl)) {
      const backupPath = `${paths.acl}.bak-${Date.now()}`
      copyFileSync(paths.acl, backupPath)
      log(`Step 2: backed up original ACL to ${backupPath}`)
    }
    atomicWrite(paths.config, nextConfig, 0o600)
    log(`Step 3: updated ${paths.config} -> policy.mode: database`)

    if (!options.noSystemd) {
      run('systemctl', ['--user', 'restart', 'starhive-headscale.service'])
      if (httpPort !== undefined) {
        await waitFor(() => curlHealth(`http://127.0.0.1:${httpPort}/health`), {
          label: 'headscale /health',
        })
      }
      log('Step 4: headscale restarted in database mode')
    }
  } else {
    log('Step 2-4: headscale config.yaml is already in policy.mode: database')
  }

  if (options.noSystemd) {
    log('skipping online Headscale API import because --no-systemd is set')
    return 0
  }

  const apiUrl =
    httpPort !== undefined
      ? `http://127.0.0.1:${httpPort}`
      : (() => {
          const hubCfg = JSON.parse(readFileSync(hub.config, 'utf8'))
          return hubCfg?.tailnet?.apiUrl
        })()
  if (typeof apiUrl !== 'string' || apiUrl === '') {
    throw new Error('unable to resolve headscale apiUrl from config.yaml or hub config.json')
  }

  const client = new HeadscaleClient({
    apiUrl,
    apiKeyFile: hub.apiKeyFile,
    user: options.user ?? DEFAULT_TAILNET_USER,
  })
  const existing = await client.getPolicy()
  if (alreadyDb && existing.empty !== true && existing.policy.trim() !== '' && options.forceImport !== true) {
    log('Step 5: headscale database already contains an active policy (use --force-import to overwrite)')
    return 0
  }

  const check = await client.checkPolicy(policyText)
  if (!check.ok) {
    throw new Error(`headscale policy check failed before import: ${check.message}`)
  }
  await client.setPolicy(policyText)
  log('Step 5: policy imported into headscale database and activated')
  return 0
}

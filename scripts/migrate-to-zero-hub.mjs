#!/usr/bin/env node
/**
 * Starhive Zero-Hub Phase 3 生产迁移、平滑切换与 Hub 退役工具。
 *
 * 子命令（均支持 --dry-run，幂等、绝不触碰 starhive-tmux.service、绝不回显明文密钥）：
 *   1. migrate        将旧 Hub（~/.local/share/starhive-hub）状态无损迁入本机 Root Broker Workspace，
 *                     并为集群其他已有节点生成 0600 成员迁移包（不停止现有服务，先双模验证）。
 *   2. apply-bundle   在远端或本机目标节点导入成员迁移包（跨平台通用）。
 *   3. switch-broker  备份旧 unit 与凭据，给 starhive-broker.service 注入 --zero-hub 并仅重启 broker。
 *   4. retire-hub     严格前置门禁检查通过后，停用并归档 starhive-hub.service（不动 headscale/net-front/tmux）。
 *   5. rollback-hub   应急一键回滚：恢复旧 starhive-broker.service 与凭据，重新启用 starhive-hub.service。
 */
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { expandHome } from './lib/git-version.mjs'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const BROKER_LIB_ENTRY = join(repoRoot, 'packages', 'broker', 'lib', 'index.js')

const DEFAULT_HUB_ROOT = join(homedir(), '.local', 'share', 'starhive-hub')
const DEFAULT_BROKER_ROOT = join(homedir(), '.local', 'share', 'starhive-broker2')
const DEFAULT_NET_DIR = join(homedir(), '.local', 'share', 'starhive-net')
const DEFAULT_SYSTEMD_USER_DIR = join(homedir(), '.config', 'systemd', 'user')

const USAGE = `Usage: node scripts/migrate-to-zero-hub.mjs <command> [options]

Commands:
  migrate          从旧 Hub 状态初始化 Root Zero-Hub Workspace 并导出其他节点迁移包
    --hub-root <dir>      旧 Hub 根目录（默认 ~/.local/share/starhive-hub）
    --broker-root <dir>   本机 Broker 根目录（默认 ~/.local/share/starhive-broker2）
    --net-dir <dir>       Headscale 目录（默认 ~/.local/share/starhive-net）
    --root-device <id>    指定 Root 节点 deviceId（默认自动匹配本机）
    --root-label <name>   Root 节点显示名
    --trusted <id1,id2>   额外授予 Trusted 管理角色的 deviceId（逗号分隔）
    --passphrase <pwd>    覆盖 Web 登录口令（默认沿用旧 Hub admin-token / verifier）
    --bundles-dir <dir>   其他节点成员迁移包输出目录
    --force               允许覆盖已存在的 Workspace
    --dry-run             仅打印迁移预检报告，不写入任何文件

  apply-bundle     在目标节点导入成员迁移包
    --bundle <file>       成员迁移包路径（必填）
    --broker-root <dir>   目标 Broker 根目录（默认 ~/.local/share/starhive-broker2）
    --enable-web          同步开启本机本地 Web
    --web-bind <mode>     loopback | tailnet（默认 tailnet）
    --web-port <port>     本地 Web 端口（默认 8443）
    --force               允许覆盖已存在的 Workspace
    --dry-run             预演导入

  switch-broker    将本机 starhive-broker.service 平滑切换为 --zero-hub（不动 tmux 会话）
    --broker-root <dir>   Broker 根目录（默认 ~/.local/share/starhive-broker2）
    --systemd-dir <dir>   用户级 systemd 目录（默认 ~/.config/systemd/user）
    --enable-web          同步配置并开启本地 Web
    --web-bind <mode>     loopback | tailnet（默认 tailnet）
    --web-port <port>     本地 Web 端口（默认 8443）
    --no-systemd          只修改配置与 unit 文件，不调用 systemctl
    --dry-run             仅打印修改后的 unit 与步骤，不写入

  retire-hub       执行健康门禁后停用并归档 starhive-hub.service（保留 headscale/net-front/tmux）
    --hub-root <dir>      旧 Hub 根目录（默认 ~/.local/share/starhive-hub）
    --broker-root <dir>   Broker 根目录（默认 ~/.local/share/starhive-broker2）
    --net-dir <dir>       Headscale 目录（默认 ~/.local/share/starhive-net）
    --systemd-dir <dir>   用户级 systemd 目录（默认 ~/.config/systemd/user）
    --no-systemd          跳过 systemctl 命令（测试/手动控制）
    --dry-run             仅执行前置门禁检查并打印退役步骤

  rollback-hub     应急回滚至旧 Hub 模式（恢复 starhive-broker.service 并重新拉起 starhive-hub.service）
    --broker-root <dir>   Broker 根目录（默认 ~/.local/share/starhive-broker2）
    --systemd-dir <dir>   用户级 systemd 目录（默认 ~/.config/systemd/user）
    --no-systemd          只恢复 unit 与凭据，不调用 systemctl
    --dry-run             仅打印回滚计划
`

function log(message) {
  process.stdout.write(`[migrate-zero-hub] ${message}\n`)
}

/** 解析命令行参数（导出供单元测试）。 */
export function parseArgs(argv) {
  const positionals = []
  const values = new Map()
  const flags = new Set()
  const flagNames = new Set(['dry-run', 'force', 'enable-web', 'no-systemd', 'help', 'h'])

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') return { command: 'help', values, flags }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=')
      const key = eq >= 0 ? arg.slice(2, eq) : arg.slice(2)
      if (flagNames.has(key)) {
        flags.add(key)
        continue
      }
      const val = eq >= 0 ? arg.slice(eq + 1) : argv[++i]
      if (val === undefined || val === '') throw new Error(`missing value for --${key}`)
      values.set(key, val)
      continue
    }
    positionals.push(arg)
  }

  return {
    command: positionals[0] ?? 'help',
    values,
    flags,
  }
}

/** 幂等地为 starhive-broker.service 的 ExecStart 追加 --zero-hub 标志（导出供单元测试）。 */
export function patchBrokerServiceForZeroHub(unitText) {
  const lines = unitText.split('\n')
  let patched = false
  const nextLines = lines.map(line => {
    if (!line.trimStart().startsWith('ExecStart=')) return line
    patched = true
    if (/(?:^|\s)--zero-hub(?:\s|$)/.test(line)) return line
    return `${line.trimEnd()} --zero-hub`
  })
  if (!patched) {
    throw new Error('starhive-broker.service does not contain an ExecStart= line')
  }
  return nextLines.join('\n')
}

/** 校验退役旧 Hub 前的全部安全门禁（导出供单元测试）。 */
export function checkHubRetirePreconditions(input) {
  const errors = []
  const workspaceSnapshot = join(input.brokerRoot, 'state', 'workspace', 'snapshot.json')
  if (!existsSync(workspaceSnapshot)) {
    errors.push(`未找到本机 Zero-Hub Workspace 快照：${workspaceSnapshot}`)
  }

  const brokerUnitPath = join(input.systemdDir, 'starhive-broker.service')
  if (existsSync(brokerUnitPath)) {
    const unitText = readFileSync(brokerUnitPath, 'utf8')
    if (!/(?:^|\s)--zero-hub(?:\s|$)/m.test(unitText)) {
      errors.push('starhive-broker.service 尚未切换为 --zero-hub 启动参数，请先运行 switch-broker')
    }
  } else if (input.requireSystemdUnit !== false) {
    errors.push(`未找到用户级 unit：${brokerUnitPath}`)
  }

  if (input.brokerActive === false) {
    errors.push('starhive-broker.service 当前未处于 active 运行状态')
  }

  const hsConfig = join(input.netDir, 'config.yaml')
  if (existsSync(hsConfig)) {
    const detachedKey = join(input.netDir, 'headscale-api-key')
    const providerPath = join(input.brokerRoot, 'state', 'tailnet-provider.json')
    if (!existsSync(detachedKey)) {
      errors.push(
        `本机运行了 Headscale，但尚未将 headscale-api-key 独立迁出至 ${detachedKey}，请先执行 migrate`,
      )
    }
    if (existsSync(providerPath)) {
      try {
        const provider = JSON.parse(readFileSync(providerPath, 'utf8'))
        if (
          typeof provider?.apiKeyFile === 'string' &&
          provider.apiKeyFile.startsWith(resolve(input.hubRoot))
        ) {
          errors.push(`tailnet-provider.json 仍指向旧 Hub 目录内的密钥：${provider.apiKeyFile}`)
        }
      } catch {
        errors.push(`tailnet-provider.json 格式损坏：${providerPath}`)
      }
    }
  }

  return { ok: errors.length === 0, errors }
}

function defaultExecSystemctl(args) {
  return execFileSync('systemctl', ['--user', ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

function isUnitActive(execSystemctl, unit) {
  try {
    return execSystemctl(['is-active', unit]) === 'active'
  } catch {
    return false
  }
}

async function loadBrokerMigrationModule() {
  if (!existsSync(BROKER_LIB_ENTRY)) {
    throw new Error(
      `built broker bundle not found at ${BROKER_LIB_ENTRY}; run \`pnpm build\` first`,
    )
  }
  return import(pathToFileURL(BROKER_LIB_ENTRY).href)
}

function backupDirOf(brokerRoot) {
  return join(brokerRoot, 'state', 'legacy-hub-backup')
}

function writeNodeWebConfig(brokerRoot, bind, port) {
  const filePath = join(brokerRoot, 'state', 'node-config.json')
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
  writeFileSync(
    filePath,
    `${JSON.stringify({ version: 1, web: { enabled: true, bind, port } }, null, 2)}\n`,
    { mode: 0o600 },
  )
  chmodSync(filePath, 0o600)
}

/** 主入口（支持外部测试注入 execSystemctl）。 */
export async function runMigrateToZeroHub(argv, deps = {}) {
  const { command, values, flags } = parseArgs(argv)
  if (command === 'help') {
    process.stdout.write(USAGE)
    return 0
  }

  const dryRun = flags.has('dry-run')
  const noSystemd = flags.has('no-systemd')
  const execSystemctl = deps.execSystemctl ?? defaultExecSystemctl

  const hubRoot = resolve(expandHome(values.get('hub-root') ?? DEFAULT_HUB_ROOT))
  const brokerRoot = resolve(expandHome(values.get('broker-root') ?? DEFAULT_BROKER_ROOT))
  const netDir = resolve(expandHome(values.get('net-dir') ?? DEFAULT_NET_DIR))
  const systemdDir = resolve(expandHome(values.get('systemd-dir') ?? DEFAULT_SYSTEMD_USER_DIR))

  if (command === 'migrate') {
    const brokerMod = await loadBrokerMigrationModule()
    const trustedRaw = values.get('trusted')
    const trustedDeviceIds =
      trustedRaw !== undefined
        ? trustedRaw
            .split(',')
            .map(s => s.trim())
            .filter(Boolean)
        : []
    const summary = await brokerMod.migrateHubToZeroHub({
      hubRoot,
      brokerRoot,
      netDir,
      ...(values.has('root-device') ? { rootDeviceId: values.get('root-device') } : {}),
      ...(values.has('root-label') ? { rootLabel: values.get('root-label') } : {}),
      ...(trustedDeviceIds.length > 0 ? { trustedDeviceIds } : {}),
      ...(values.has('passphrase') ? { passphrase: values.get('passphrase') } : {}),
      ...(values.has('bundles-dir')
        ? { bundlesDir: resolve(expandHome(values.get('bundles-dir'))) }
        : {}),
      force: flags.has('force'),
      dryRun,
    })
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
    if (!dryRun) {
      log(
        `Root Workspace 初始化完成（${summary.workspaceId}）。请离线妥善备份恢复短语文件：${summary.recoveryPhraseFile}`,
      )
      log(
        '下一步：将各成员迁移包安全拷贝到其他节点执行 apply-bundle，然后对各节点运行 switch-broker，最后在旧 Hub 机运行 retire-hub。',
      )
    }
    return 0
  }

  if (command === 'apply-bundle') {
    const bundlePath = values.get('bundle')
    if (!bundlePath) throw new Error('apply-bundle requires --bundle <file>')
    const brokerMod = await loadBrokerMigrationModule()
    const webBind = values.get('web-bind') ?? 'tailnet'
    const webPort = Number.parseInt(values.get('web-port') ?? '8443', 10)
    const res = await brokerMod.applyMemberBundle({
      brokerRoot,
      bundlePath: resolve(expandHome(bundlePath)),
      force: flags.has('force'),
      enableWeb: flags.has('enable-web'),
      webBind,
      webPort,
      dryRun,
    })
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`)
    return 0
  }

  if (command === 'switch-broker') {
    const snapshotPath = join(brokerRoot, 'state', 'workspace', 'snapshot.json')
    if (!existsSync(snapshotPath)) {
      throw new Error(`Zero-Hub Workspace 尚未就绪（缺少 ${snapshotPath}），请先执行 migrate 或 apply-bundle`)
    }
    const unitPath = join(systemdDir, 'starhive-broker.service')
    if (!existsSync(unitPath)) {
      throw new Error(`未找到用户级 unit：${unitPath}`)
    }
    const originalUnit = readFileSync(unitPath, 'utf8')
    const patchedUnit = patchBrokerServiceForZeroHub(originalUnit)
    const backupDir = backupDirOf(brokerRoot)
    const enableWeb = flags.has('enable-web')
    const webBind = values.get('web-bind') ?? 'tailnet'
    const webPort = Number.parseInt(values.get('web-port') ?? '8443', 10)

    if (dryRun) {
      log(`[dry-run] 将备份原 unit 至 ${join(backupDir, 'starhive-broker.service.bak')}`)
      log(`[dry-run] 更新后的 starhive-broker.service：\n${patchedUnit}`)
      if (enableWeb) log(`[dry-run] 将启用本地 Web（bind=${webBind}, port=${webPort}）`)
      if (!noSystemd) log('[dry-run] 将执行 systemctl --user daemon-reload && restart starhive-broker.service（不动 tmux）')
      return 0
    }

    mkdirSync(backupDir, { recursive: true, mode: 0o700 })
    const unitBackup = join(backupDir, 'starhive-broker.service.bak')
    if (!existsSync(unitBackup)) {
      writeFileSync(unitBackup, originalUnit, { mode: 0o600 })
    }
    const credsPath = join(brokerRoot, 'state', 'credentials.json')
    const credsBackup = join(backupDir, 'credentials.json.bak')
    if (existsSync(credsPath) && !existsSync(credsBackup)) {
      copyFileSync(credsPath, credsBackup)
      chmodSync(credsBackup, 0o600)
    }

    writeFileSync(unitPath, patchedUnit, { mode: 0o644 })
    if (enableWeb) {
      writeNodeWebConfig(brokerRoot, webBind, webPort)
    }
    if (!noSystemd) {
      execSystemctl(['daemon-reload'])
      execSystemctl(['restart', 'starhive-broker.service'])
    }
    log('starhive-broker.service 已切换为 Zero-Hub 模式（tmux 会话未受影响）。')
    return 0
  }

  if (command === 'retire-hub') {
    const brokerActive = noSystemd ? true : isUnitActive(execSystemctl, 'starhive-broker.service')
    const check = checkHubRetirePreconditions({
      hubRoot,
      brokerRoot,
      netDir,
      systemdDir,
      brokerActive,
      requireSystemdUnit: !noSystemd,
    })
    if (!check.ok) {
      throw new Error(`退役前门禁未通过：\n- ${check.errors.join('\n- ')}`)
    }

    const receiptPath = join(backupDirOf(brokerRoot), 'hub-retired.json')
    if (dryRun) {
      log('[dry-run] 前置门禁全部通过！')
      log('[dry-run] 将停止并禁用 starhive-hub.service（保留 starhive-headscale / starhive-net-front / starhive-net-tunnel@* / starhive-tmux）')
      log(`[dry-run] 将写入退役记录：${receiptPath}（保留 ${hubRoot}/state 供随时回滚）`)
      return 0
    }

    if (!noSystemd) {
      execSystemctl(['disable', '--now', 'starhive-hub.service'])
    }
    mkdirSync(dirname(receiptPath), { recursive: true, mode: 0o700 })
    writeFileSync(
      receiptPath,
      `${JSON.stringify(
        {
          retiredAt: new Date().toISOString(),
          hubRoot,
          brokerRoot,
          netDir,
          note: 'starhive-hub.service stopped & disabled; state directory preserved for rollback',
        },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    )
    log('starhive-hub.service 已停用并归档（Headscale / net-front / tmux 均未受影响）。')
    return 0
  }

  if (command === 'rollback-hub') {
    const backupDir = backupDirOf(brokerRoot)
    const unitBackup = join(backupDir, 'starhive-broker.service.bak')
    const unitPath = join(systemdDir, 'starhive-broker.service')
    const credsBackup = join(backupDir, 'credentials.json.bak')
    const credsPath = join(brokerRoot, 'state', 'credentials.json')

    if (!existsSync(unitBackup)) {
      throw new Error(`未找到备份的旧 broker unit：${unitBackup}`)
    }
    if (dryRun) {
      log(`[dry-run] 将从 ${unitBackup} 恢复 ${unitPath}`)
      if (existsSync(credsBackup)) log(`[dry-run] 将从 ${credsBackup} 恢复 ${credsPath}`)
      if (!noSystemd) {
        log('[dry-run] 将重新启用 starhive-hub.service 并重启 starhive-broker.service（不动 tmux）')
      }
      return 0
    }

    copyFileSync(unitBackup, unitPath)
    if (existsSync(credsBackup)) {
      copyFileSync(credsBackup, credsPath)
      chmodSync(credsPath, 0o600)
    }
    if (!noSystemd) {
      execSystemctl(['daemon-reload'])
      execSystemctl(['enable', '--now', 'starhive-hub.service'])
      execSystemctl(['restart', 'starhive-broker.service'])
    }
    log('已回滚至旧 Hub 模式（starhive-hub.service 与原 starhive-broker.service 已恢复）。')
    return 0
  }

  throw new Error(`unknown command: ${command}`)
}

const isEntry =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isEntry) {
  runMigrateToZeroHub(process.argv.slice(2)).then(
    code => {
      process.exitCode = code
    },
    error => {
      process.stderr.write(`[migrate-zero-hub] ERROR: ${error instanceof Error ? error.message : String(error)}\n`)
      process.exitCode = 1
    },
  )
}

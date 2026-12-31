import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, chownSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, resolve } from 'node:path'

import type { SudoPolicy, SudoRemoteProfile } from '@starhive/protocol'

import {
  loadSudoPolicy,
  loadSudoPolicyFromFile,
  saveSudoPolicy,
  saveSudoPolicyToFile,
  sudoPolicyFilePath,
} from './policyAndAudit.js'
import {
  brokerMacosAuthTokenPath,
  brokerSystemdAuthDropInPath,
  collectSystemdUnitInaccessiblePaths,
  collectSystemdUnitReadOnlyPaths,
  DEFAULT_BROKER_LAUNCHD_PLIST_PATH,
  DEFAULT_SUDOD_AUDIT_DIR,
  DEFAULT_SUDOD_AUDIT_PATH,
  DEFAULT_SUDOD_AUTH_TOKEN_PATH,
  DEFAULT_SUDOD_CONFIG_DIR,
  DEFAULT_SUDOD_LAUNCHD_PLIST_PATH,
  DEFAULT_SUDOD_POLICY_PATH,
  DEFAULT_SUDOD_SYSTEMD_UNIT_PATH,
  inspectSudodSystemdUnitNeedsRefresh,
} from './protectedPaths.js'
import { validateRemoteAllowedServiceName } from './remoteRules.js'
import { resolveSudodSocketPath, SUDOD_AUTH_TOKEN_ENV, SUDOD_AUTH_TOKEN_FILE_ENV } from './sudodClient.js'

export { inspectSudodSystemdUnitNeedsRefresh }

export interface RenderSudodTemplateOptions {
  nodePath: string
  entryPath: string
  socketPath: string
  allowedUid: number
  allowedGid: number
  policyPath?: string
  auditPath?: string
  authTokenPath?: string
  brokerRoot?: string
  brokerHome?: string
  inaccessiblePaths?: readonly string[]
}

/** 渲染 Linux 系统级 systemd unit（`/etc/systemd/system/starhive-sudod.service`）。 */
export function renderSudodSystemdUnit(opts: RenderSudodTemplateOptions): string {
  const policyPath = opts.policyPath ?? DEFAULT_SUDOD_POLICY_PATH
  const auditPath = opts.auditPath ?? DEFAULT_SUDOD_AUDIT_PATH
  const authTokenPath = opts.authTokenPath ?? DEFAULT_SUDOD_AUTH_TOKEN_PATH
  const args = [
    opts.nodePath,
    opts.entryPath,
    'sudod',
    '--socket',
    opts.socketPath,
    '--uid',
    String(opts.allowedUid),
    '--gid',
    String(opts.allowedGid),
    '--policy',
    policyPath,
    '--audit',
    auditPath,
    '--auth-token-file',
    authTokenPath,
  ]
  if (opts.brokerRoot?.trim()) args.push('--broker-root', resolve(opts.brokerRoot))
  if (opts.brokerHome?.trim()) args.push('--broker-home', resolve(opts.brokerHome))
  const inaccessible = collectSystemdUnitInaccessiblePaths(opts)
  const readOnly = collectSystemdUnitReadOnlyPaths({ policyPath, authTokenPath })

  return [
    '[Unit]',
    'Description=Starhive Privileged Sudo Helper Daemon (starhive-sudod)',
    'After=network.target',
    '',
    '[Service]',
    'Type=simple',
    `ExecStart=${args.join(' ')}`,
    'Restart=always',
    'RestartSec=2',
    'RuntimeDirectory=starhive-sudod',
    'RuntimeDirectoryMode=0700',
    'UMask=0077',
    ...(readOnly.length > 0 ? [`ReadOnlyPaths=${readOnly.map(p => `-${p}`).join(' ')}`] : []),
    ...(inaccessible.length > 0
      ? [`InaccessiblePaths=${inaccessible.map(p => `-${p}`).join(' ')}`]
      : []),
    '',
    '[Install]',
    'WantedBy=multi-user.target',
    '',
  ].join('\n')
}

/** 渲染 macOS 系统级 LaunchDaemon plist（`/Library/LaunchDaemons/com.starhive.sudod.plist`）。 */
export function renderSudodLaunchdPlist(opts: RenderSudodTemplateOptions): string {
  const policyPath = opts.policyPath ?? DEFAULT_SUDOD_POLICY_PATH
  const auditPath = opts.auditPath ?? DEFAULT_SUDOD_AUDIT_PATH
  const authTokenPath = opts.authTokenPath ?? DEFAULT_SUDOD_AUTH_TOKEN_PATH
  const progArgs = [
    opts.nodePath,
    opts.entryPath,
    'sudod',
    '--socket',
    opts.socketPath,
    '--uid',
    String(opts.allowedUid),
    '--gid',
    String(opts.allowedGid),
    '--policy',
    policyPath,
    '--audit',
    auditPath,
    '--auth-token-file',
    authTokenPath,
    ...(opts.brokerRoot?.trim() ? ['--broker-root', resolve(opts.brokerRoot)] : []),
    ...(opts.brokerHome?.trim() ? ['--broker-home', resolve(opts.brokerHome)] : []),
  ]
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key><string>com.starhive.sudod</string>',
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...progArgs.map(a => `    <string>${a}</string>`),
    '  </array>',
    '  <key>RunAtLoad</key><true/>',
    '  <key>KeepAlive</key><true/>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n')
}

export interface SudoSetupOptions {
  root: string
  entryPath: string
  nodePath?: string
  backend?: 'auto' | 'sudod' | 'sudoers'
  /** 是否显式启用远程 sudo.exec（默认 false，严格 Default Deny）。 */
  allowRemote?: boolean
  /** 显式仅本机别名（与 `allowRemote: false` 等价；不可与 `allowRemote: true` 同传）。 */
  localOnly?: boolean
  /** 启用远程 sudo.exec 时必须指定的结构化白名单预设档位。 */
  remoteProfile?: SudoRemoteProfile
  /** 配合 `remoteProfile: 'service-ops'` 使用的允许远程启停服务列表。 */
  remoteAllowedServices?: string[]
  socketPath?: string
  dryRun?: boolean
  targetUser?: string
}

export interface SudoSetupResult {
  backend: 'sudod' | 'sudoers'
  dryRun: boolean
  allowRemote: boolean
  remoteProfile: SudoRemoteProfile
  actions: string[]
  policyPath: string
}

function resolveTargetUserIds(targetUser?: string): {
  user: string
  uid: number
  gid: number
  home: string
} {
  const user =
    targetUser?.trim() ||
    process.env['SUDO_USER']?.trim() ||
    process.env['USER']?.trim() ||
    'root'
  const uidRes = spawnSync('id', ['-u', user], { encoding: 'utf8' })
  const gidRes = spawnSync('id', ['-g', user], { encoding: 'utf8' })
  const uid = Number.parseInt(uidRes.stdout.trim(), 10)
  const gid = Number.parseInt(gidRes.stdout.trim(), 10)
  if (!Number.isFinite(uid) || !Number.isFinite(gid)) {
    throw new Error(`无法解析目标用户 "${user}" 的 UID/GID`)
  }
  let home = homedir()
  const getent = spawnSync('getent', ['passwd', user], { encoding: 'utf8' })
  if (getent.status === 0) {
    const fields = getent.stdout.trim().split(':')
    if (fields[5] && fields[5].trim().length > 0) home = fields[5].trim()
  }
  return { user, uid, gid, home }
}

function ensureRootOnlyDir(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 })
  try {
    chmodSync(dirPath, 0o700)
    chownSync(dirPath, 0, 0)
  } catch {
    // ignore if non-root in tests
  }
}

function resolveRemoteSetupConfig(
  opts: SudoSetupOptions,
  backend: 'sudod' | 'sudoers',
): { allowRemote: boolean; remoteProfile: SudoRemoteProfile; remoteAllowedServices?: string[] } {
  if (opts.localOnly === true && opts.allowRemote === true) {
    throw new Error('参数冲突：--local-only 与 --allow-remote 不能同时指定')
  }
  const allowRemote = opts.localOnly === true ? false : opts.allowRemote === true
  if (!allowRemote) {
    if (opts.remoteProfile !== undefined && opts.remoteProfile !== 'none') {
      throw new Error('指定 --remote-profile 时必须同时传入 --allow-remote')
    }
    return { allowRemote: false, remoteProfile: 'none' }
  }
  if (backend === 'sudoers') {
    throw new Error(
      '安全护栏拒绝：sudoers（sudo -n）回退后端缺乏 root-only 策略与挂载隔离，禁止开启远程 sudo.exec；如需远程提权请改用 --backend sudod',
    )
  }
  const profile = opts.remoteProfile
  if (profile === undefined || profile === 'none') {
    throw new Error(
      '开启 --allow-remote 必须同时指定 --remote-profile <readonly-diag|service-ops|custom>',
    )
  }
  if (profile === 'service-ops') {
    const rawServices = (opts.remoteAllowedServices ?? []).map(s => s.trim()).filter(Boolean)
    if (rawServices.length === 0) {
      throw new Error(
        '--remote-profile service-ops 必须至少指定一个 --remote-service <unit>（硬禁止 starhive-sudod）',
      )
    }
    const validatedServices: string[] = []
    for (const svc of rawServices) {
      const check = validateRemoteAllowedServiceName(svc)
      if (!check.ok) throw new Error(check.error)
      if (!validatedServices.includes(svc)) validatedServices.push(svc)
    }
    return { allowRemote: true, remoteProfile: profile, remoteAllowedServices: validatedServices }
  }
  return { allowRemote: true, remoteProfile: profile }
}

/**
 * 一次性管理员初始化（需在目标节点通过 `sudo` 运行）：
 * - 默认 `allowRemote: false`（严格 Default Deny），仅开启本机受控免密 sudo；
 * - 如需远程调用，须使用 `sudod` 后端并显式指定 `--allow-remote --remote-profile <readonly-diag|service-ops|custom>`；
 * - `sudod` 模式将策略、认证密钥与审计目录置于仅 `root:root` 可写的系统目录（`/etc/starhive-sudod/` 与 `/var/log/starhive-sudod/`）。
 */
export function runSudoSetup(opts: SudoSetupOptions): SudoSetupResult {
  if (process.platform === 'win32') {
    throw new Error('Windows 平台暂不支持 POSIX sudo setup')
  }
  const dryRun = opts.dryRun === true
  if (!dryRun && typeof process.getuid === 'function' && process.getuid() !== 0) {
    throw new Error('sudo setup 必须以 root 权限运行，请使用 sudo 执行该命令')
  }

  const backend: 'sudod' | 'sudoers' = opts.backend === 'sudoers' ? 'sudoers' : 'sudod'
  const remoteCfg = resolveRemoteSetupConfig(opts, backend)
  const { user, uid, gid, home: brokerHome } = resolveTargetUserIds(opts.targetUser)
  const nodePath = opts.nodePath ?? process.execPath
  const socketPath = resolveSudodSocketPath(opts.socketPath)
  const actions: string[] = []

  if (backend === 'sudod') {
    const policyPath = DEFAULT_SUDOD_POLICY_PATH
    const auditPath = DEFAULT_SUDOD_AUDIT_PATH
    const authTokenPath = DEFAULT_SUDOD_AUTH_TOKEN_PATH
    actions.push(`ensure ${DEFAULT_SUDOD_CONFIG_DIR} (0700 root:root) and ${DEFAULT_SUDOD_AUDIT_DIR} (0700 root:root)`)
    actions.push(`ensure ${authTokenPath} (0600 root:root)`)
    actions.push(
      `update ${policyPath} (enabled=true, allowRemote=${remoteCfg.allowRemote}, remoteProfile=${remoteCfg.remoteProfile}${
        remoteCfg.remoteAllowedServices !== undefined
          ? `, remoteAllowedServices=[${remoteCfg.remoteAllowedServices.join(',')}]`
          : ''
      })`,
    )
    if (remoteCfg.remoteProfile === 'custom') {
      actions.push(`note: remoteProfile=custom requires explicit remoteRules in ${policyPath} (fail-closed until configured)`)
    }

    let authToken = ''
    if (!dryRun) {
      ensureRootOnlyDir(DEFAULT_SUDOD_CONFIG_DIR)
      ensureRootOnlyDir(DEFAULT_SUDOD_AUDIT_DIR)
      if (existsSync(authTokenPath)) {
        authToken = readFileSync(authTokenPath, 'utf8').trim()
      }
      if (authToken.length === 0) {
        authToken = randomBytes(32).toString('hex')
        writeFileSync(authTokenPath, `${authToken}\n`, { mode: 0o600 })
      }
      try {
        chmodSync(authTokenPath, 0o600)
        chownSync(authTokenPath, 0, 0)
      } catch {
        // ignore
      }
      const current = loadSudoPolicyFromFile(policyPath)
      const nextPolicy: SudoPolicy = {
        ...current,
        enabled: true,
        allowRemote: remoteCfg.allowRemote,
        remoteProfile: remoteCfg.remoteProfile,
        ...(remoteCfg.remoteAllowedServices !== undefined
          ? { remoteAllowedServices: remoteCfg.remoteAllowedServices }
          : {}),
      }
      saveSudoPolicyToFile(policyPath, nextPolicy, 0o600)
      try {
        chownSync(policyPath, 0, 0)
      } catch {
        // ignore
      }
    }

    if (process.platform === 'linux') {
      const unitPath = DEFAULT_SUDOD_SYSTEMD_UNIT_PATH
      const content = renderSudodSystemdUnit({
        nodePath,
        entryPath: opts.entryPath,
        socketPath,
        allowedUid: uid,
        allowedGid: gid,
        policyPath,
        auditPath,
        authTokenPath,
        brokerRoot: opts.root,
        brokerHome,
      })
      const dropInPath = brokerSystemdAuthDropInPath(brokerHome)
      actions.push(`write ${unitPath} (with ReadOnlyPaths + hardened InaccessiblePaths)`)
      actions.push(`write ${dropInPath} (0600, injects ${SUDOD_AUTH_TOKEN_ENV} for broker main process)`)
      actions.push('systemctl daemon-reload && systemctl enable --now starhive-sudod.service')
      if (!dryRun) {
        writeFileSync(unitPath, content, { mode: 0o644 })
        mkdirSync(dirname(dropInPath), { recursive: true, mode: 0o700 })
        writeFileSync(
          dropInPath,
          `[Service]\nEnvironment="${SUDOD_AUTH_TOKEN_ENV}=${authToken}"\n`,
          { mode: 0o600 },
        )
        try {
          chmodSync(dropInPath, 0o600)
          chownSync(dropInPath, uid, gid)
          chownSync(dirname(dropInPath), uid, gid)
        } catch {
          // ignore
        }
        const reload = spawnSync('systemctl', ['daemon-reload'], { encoding: 'utf8' })
        if (reload.status !== 0) {
          throw new Error(`systemctl daemon-reload 失败: ${reload.stderr.trim()}`)
        }
        const enable = spawnSync('systemctl', ['enable', '--now', 'starhive-sudod.service'], {
          encoding: 'utf8',
        })
        if (enable.status !== 0) {
          throw new Error(`启用 starhive-sudod.service 失败: ${enable.stderr.trim()}`)
        }
      }
    } else if (process.platform === 'darwin') {
      const plistPath = DEFAULT_SUDOD_LAUNCHD_PLIST_PATH
      const brokerTokenPath = brokerMacosAuthTokenPath(brokerHome)
      const content = renderSudodLaunchdPlist({
        nodePath,
        entryPath: opts.entryPath,
        socketPath,
        allowedUid: uid,
        allowedGid: gid,
        policyPath,
        auditPath,
        authTokenPath,
        brokerRoot: opts.root,
        brokerHome,
      })
      actions.push(`write ${plistPath}`)
      actions.push(`write ${brokerTokenPath} (0600 ${user}, configure ${SUDOD_AUTH_TOKEN_FILE_ENV}=${brokerTokenPath} in ${DEFAULT_BROKER_LAUNCHD_PLIST_PATH})`)
      actions.push(`launchctl bootout system ${plistPath} ; launchctl bootstrap system ${plistPath}`)
      if (!dryRun) {
        writeFileSync(plistPath, content, { mode: 0o644 })
        mkdirSync(dirname(brokerTokenPath), { recursive: true, mode: 0o700 })
        writeFileSync(brokerTokenPath, `${authToken}\n`, { mode: 0o600 })
        try {
          chmodSync(brokerTokenPath, 0o600)
          chownSync(brokerTokenPath, uid, gid)
          chownSync(dirname(brokerTokenPath), uid, gid)
        } catch {
          // ignore
        }
        spawnSync('launchctl', ['bootout', 'system', plistPath], { encoding: 'utf8' })
        const boot = spawnSync('launchctl', ['bootstrap', 'system', plistPath], { encoding: 'utf8' })
        if (boot.status !== 0) {
          throw new Error(`launchctl bootstrap 失败: ${boot.stderr.trim()}`)
        }
      }
    } else {
      throw new Error(`当前平台 ${process.platform} 暂不支持自动安装 sudod 系统服务`)
    }

    return {
      backend,
      dryRun,
      allowRemote: remoteCfg.allowRemote,
      remoteProfile: remoteCfg.remoteProfile,
      actions,
      policyPath,
    }
  }

  const safeUser = user.replace(/[^a-zA-Z0-9_.-]/g, '_')
  const sudoersPath = `/etc/sudoers.d/starhive-${safeUser}`
  const line = `${user} ALL=(root) NOPASSWD: ALL\n`
  actions.push(`write ${sudoersPath} (0440) && visudo -cf ${sudoersPath}`)
  if (!dryRun) {
    writeFileSync(sudoersPath, line, { mode: 0o440 })
    chmodSync(sudoersPath, 0o440)
    const check = spawnSync('visudo', ['-cf', sudoersPath], { encoding: 'utf8' })
    if (check.status !== 0) {
      try {
        unlinkSync(sudoersPath)
      } catch {
        // ignore
      }
      throw new Error(`visudo 校验失败，已回滚: ${check.stderr.trim()}`)
    }
  }

  const policyPath = sudoPolicyFilePath(opts.root)
  actions.push(`update ${policyPath} (enabled=true, allowRemote=false, remoteProfile=none, local-only sudoers backend)`)
  if (!dryRun) {
    const current = loadSudoPolicy(opts.root)
    saveSudoPolicy(opts.root, {
      ...current,
      enabled: true,
      allowRemote: false,
      remoteProfile: 'none',
    })
    try {
      chownSync(policyPath, uid, gid)
    } catch {
      // ignore if chown unsupported
    }
  }

  return {
    backend,
    dryRun,
    allowRemote: false,
    remoteProfile: 'none',
    actions,
    policyPath,
  }
}

/** 卸载本机 `starhive-sudod` 系统服务并将本地策略置为 `enabled: false`。 */
export function runSudoUninstall(opts: {
  root: string
  dryRun?: boolean
  targetUser?: string
}): { dryRun: boolean; actions: string[] } {
  const dryRun = opts.dryRun === true
  if (!dryRun && typeof process.getuid === 'function' && process.getuid() !== 0) {
    throw new Error('sudo uninstall 必须以 root 权限运行，请使用 sudo 执行该命令')
  }
  const actions: string[] = []
  const { uid, gid, home: brokerHome } = resolveTargetUserIds(opts.targetUser)
  if (process.platform === 'linux') {
    const unitPath = DEFAULT_SUDOD_SYSTEMD_UNIT_PATH
    const dropInPath = brokerSystemdAuthDropInPath(brokerHome)
    actions.push('systemctl disable --now starhive-sudod.service')
    actions.push(`rm -f ${unitPath} ${dropInPath}`)
    if (!dryRun) {
      spawnSync('systemctl', ['disable', '--now', 'starhive-sudod.service'], { encoding: 'utf8' })
      if (existsSync(unitPath)) unlinkSync(unitPath)
      if (existsSync(dropInPath)) unlinkSync(dropInPath)
      spawnSync('systemctl', ['daemon-reload'], { encoding: 'utf8' })
    }
  } else if (process.platform === 'darwin') {
    const plistPath = DEFAULT_SUDOD_LAUNCHD_PLIST_PATH
    const brokerTokenPath = brokerMacosAuthTokenPath(brokerHome)
    actions.push(`launchctl bootout system ${plistPath}`)
    actions.push(`rm -f ${plistPath} ${brokerTokenPath}`)
    if (!dryRun) {
      spawnSync('launchctl', ['bootout', 'system', plistPath], { encoding: 'utf8' })
      if (existsSync(plistPath)) unlinkSync(plistPath)
      if (existsSync(brokerTokenPath)) unlinkSync(brokerTokenPath)
    }
  }

  actions.push(`update ${DEFAULT_SUDOD_POLICY_PATH} (enabled=false)`)
  if (!dryRun && existsSync(DEFAULT_SUDOD_POLICY_PATH)) {
    const current = loadSudoPolicyFromFile(DEFAULT_SUDOD_POLICY_PATH)
    saveSudoPolicyToFile(DEFAULT_SUDOD_POLICY_PATH, { ...current, enabled: false }, 0o600)
    try {
      chownSync(DEFAULT_SUDOD_POLICY_PATH, 0, 0)
    } catch {
      // ignore
    }
  }

  const policyPath = sudoPolicyFilePath(opts.root)
  actions.push(`update ${policyPath} (enabled=false)`)
  if (!dryRun && existsSync(policyPath)) {
    const current = loadSudoPolicy(opts.root)
    saveSudoPolicy(opts.root, { ...current, enabled: false })
    try {
      chownSync(policyPath, uid, gid)
    } catch {
      // ignore
    }
  }
  return { dryRun, actions }
}

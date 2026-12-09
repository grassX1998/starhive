import { spawnSync } from 'node:child_process'
import { chmodSync, chownSync, existsSync, unlinkSync, writeFileSync } from 'node:fs'

import { loadSudoPolicy, saveSudoPolicy, sudoPolicyFilePath } from './policyAndAudit.js'
import { resolveSudodSocketPath } from './sudod.js'

/** 渲染 Linux 系统级 systemd unit（`/etc/systemd/system/starhive-sudod.service`）。 */
export function renderSudodSystemdUnit(opts: {
  nodePath: string
  entryPath: string
  socketPath: string
  allowedUid: number
  allowedGid: number
}): string {
  return [
    '[Unit]',
    'Description=Starhive Privileged Sudo Helper Daemon (starhive-sudod)',
    'After=network.target',
    '',
    '[Service]',
    'Type=simple',
    `ExecStart=${opts.nodePath} ${opts.entryPath} sudod --socket ${opts.socketPath} --uid ${opts.allowedUid} --gid ${opts.allowedGid}`,
    'Restart=always',
    'RestartSec=2',
    'RuntimeDirectory=starhive-sudod',
    'RuntimeDirectoryMode=0755',
    'UMask=0077',
    '',
    '[Install]',
    'WantedBy=multi-user.target',
    '',
  ].join('\n')
}

/** 渲染 macOS 系统级 LaunchDaemon plist（`/Library/LaunchDaemons/com.starhive.sudod.plist`）。 */
export function renderSudodLaunchdPlist(opts: {
  nodePath: string
  entryPath: string
  socketPath: string
  allowedUid: number
  allowedGid: number
}): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key><string>com.starhive.sudod</string>',
    '  <key>ProgramArguments</key>',
    '  <array>',
    `    <string>${opts.nodePath}</string>`,
    `    <string>${opts.entryPath}</string>`,
    '    <string>sudod</string>',
    '    <string>--socket</string>',
    `    <string>${opts.socketPath}</string>`,
    '    <string>--uid</string>',
    `    <string>${opts.allowedUid}</string>`,
    '    <string>--gid</string>',
    `    <string>${opts.allowedGid}</string>`,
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
  localOnly?: boolean
  socketPath?: string
  dryRun?: boolean
  targetUser?: string
}

export interface SudoSetupResult {
  backend: 'sudod' | 'sudoers'
  dryRun: boolean
  actions: string[]
  policyPath: string
}

function resolveTargetUserIds(targetUser?: string): { user: string; uid: number; gid: number } {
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
  return { user, uid, gid }
}

/**
 * 一次性管理员初始化（需在目标节点通过 `sudo` 运行）：
 * - 安装 `starhive-sudod` 系统服务（或 `--backend sudoers` 写 `/etc/sudoers.d/starhive-<user>`）；
 * - 写入 `<root>/state/sudo-policy.json` 开启 `enabled: true`。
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
  const { user, uid, gid } = resolveTargetUserIds(opts.targetUser)
  const nodePath = opts.nodePath ?? process.execPath
  const socketPath = resolveSudodSocketPath(opts.socketPath)
  const actions: string[] = []

  if (backend === 'sudod') {
    if (process.platform === 'linux') {
      const unitPath = '/etc/systemd/system/starhive-sudod.service'
      const content = renderSudodSystemdUnit({
        nodePath,
        entryPath: opts.entryPath,
        socketPath,
        allowedUid: uid,
        allowedGid: gid,
      })
      actions.push(`write ${unitPath}`)
      actions.push('systemctl daemon-reload && systemctl enable --now starhive-sudod.service')
      if (!dryRun) {
        writeFileSync(unitPath, content, { mode: 0o644 })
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
      const plistPath = '/Library/LaunchDaemons/com.starhive.sudod.plist'
      const content = renderSudodLaunchdPlist({
        nodePath,
        entryPath: opts.entryPath,
        socketPath,
        allowedUid: uid,
        allowedGid: gid,
      })
      actions.push(`write ${plistPath}`)
      actions.push(`launchctl bootout system ${plistPath} ; launchctl bootstrap system ${plistPath}`)
      if (!dryRun) {
        writeFileSync(plistPath, content, { mode: 0o644 })
        spawnSync('launchctl', ['bootout', 'system', plistPath], { encoding: 'utf8' })
        const boot = spawnSync('launchctl', ['bootstrap', 'system', plistPath], { encoding: 'utf8' })
        if (boot.status !== 0) {
          throw new Error(`launchctl bootstrap 失败: ${boot.stderr.trim()}`)
        }
      }
    } else {
      throw new Error(`当前平台 ${process.platform} 暂不支持自动安装 sudod 系统服务`)
    }
  } else {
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
  }

  const policyPath = sudoPolicyFilePath(opts.root)
  actions.push(`update ${policyPath} (enabled=true, allowRemote=${opts.localOnly !== true})`)
  if (!dryRun) {
    const current = loadSudoPolicy(opts.root)
    saveSudoPolicy(opts.root, {
      ...current,
      enabled: true,
      allowRemote: opts.localOnly !== true,
    })
    try {
      chownSync(policyPath, uid, gid)
    } catch {
      // ignore if chown unsupported
    }
  }

  return { backend, dryRun, actions, policyPath }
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
  if (process.platform === 'linux') {
    const unitPath = '/etc/systemd/system/starhive-sudod.service'
    actions.push('systemctl disable --now starhive-sudod.service')
    actions.push(`rm -f ${unitPath}`)
    if (!dryRun) {
      spawnSync('systemctl', ['disable', '--now', 'starhive-sudod.service'], { encoding: 'utf8' })
      if (existsSync(unitPath)) unlinkSync(unitPath)
      spawnSync('systemctl', ['daemon-reload'], { encoding: 'utf8' })
    }
  } else if (process.platform === 'darwin') {
    const plistPath = '/Library/LaunchDaemons/com.starhive.sudod.plist'
    actions.push(`launchctl bootout system ${plistPath}`)
    actions.push(`rm -f ${plistPath}`)
    if (!dryRun) {
      spawnSync('launchctl', ['bootout', 'system', plistPath], { encoding: 'utf8' })
      if (existsSync(plistPath)) unlinkSync(plistPath)
    }
  }

  const policyPath = sudoPolicyFilePath(opts.root)
  actions.push(`update ${policyPath} (enabled=false)`)
  if (!dryRun && existsSync(policyPath)) {
    const current = loadSudoPolicy(opts.root)
    saveSudoPolicy(opts.root, { ...current, enabled: false })
    try {
      const { uid, gid } = resolveTargetUserIds(opts.targetUser)
      chownSync(policyPath, uid, gid)
    } catch {
      // ignore
    }
  }
  return { dryRun, actions }
}

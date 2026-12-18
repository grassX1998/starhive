import { homedir } from 'node:os'
import { join } from 'node:path'

import type { Logger } from '../log.js'

export function resolveDefaultRoot(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  if (platform === 'win32') {
    const localAppData = env['LOCALAPPDATA']?.trim()
    const base = localAppData && localAppData.length > 0 ? localAppData : join(home, 'AppData', 'Local')
    return join(base, 'starhive-broker2')
  }
  return join(home, '.local/share/starhive-broker2')
}

export const DEFAULT_ROOT = resolveDefaultRoot()

export interface CliCommand {
  name:
    | 'enroll'
    | 'run'
    | 'trust'
    | 'set-gateway'
    | 'agent-host'
    | 'pty-host'
    | 'task-mcp'
    | 'web'
    | 'workspace'
    | 'help'
  root: string
  gatewayUrl?: string
  token?: string
  /** agent-host 子命令的对话 id。 */
  chatId?: string
  /** web 子命令动作：enable | disable | status | open。 */
  webAction?: 'enable' | 'disable' | 'status' | 'open'
  webBind?: 'loopback' | 'tailnet'
  webPort?: number
  peerPort?: number
  webDir?: string
  /** Zero-Hub 模式标志（run --zero-hub）。 */
  zeroHub?: boolean
  /** workspace 子命令动作：init | status | invite | members | revoke | apply-bundle | export-member。 */
  workspaceAction?:
    | 'init'
    | 'status'
    | 'invite'
    | 'members'
    | 'revoke'
    | 'apply-bundle'
    | 'export-member'
  workspaceLabel?: string
  workspacePassphrase?: string
  workspaceTargetDeviceId?: string
  workspaceBundleFile?: string
  workspaceRole?: 'member' | 'trusted' | 'untrusted'
  workspaceForce?: boolean
  workspaceEnableWeb?: boolean
  /** 从 stdin 读取 join token（优先于 --token，避免出现在进程参数里）。 */
  tokenStdin?: boolean
  /** 钉扎 gateway CA 的 PEM 文件路径。 */
  caFile?: string
  tmuxSocket?: string
  /** 托管模式：tmux 命令加 -N，server 由 systemd 管理。 */
  tmuxManaged?: boolean
  /** 受信发布者公钥 PEM 文件（enroll --trust / trust add <file>）。 */
  trustKeyFile?: string
  /** drain 阶段等待进行中 exec 的上限。 */
  drainTimeoutMs?: number
}

/** main() 的 I/O 注入点；默认使用进程 stdio。 */
export interface CliIo {
  stdin?: NodeJS.ReadableStream
  stdout?: { write(chunk: string): unknown }
  logger?: Logger
}

const VALUE_OPTIONS = new Set([
  'gateway',
  'token',
  'root',
  'tmux-socket',
  'trust',
  'drain-ms',
  'ca',
  'bind',
  'port',
  'peer-port',
  'web-dir',
  'label',
  'passphrase',
  'out',
  'role',
])
const FLAG_OPTIONS = new Set(['token-stdin', 'tmux-managed', 'zero-hub', 'force', 'enable-web'])

function parsePositiveInt(name: string, raw: string): number {
  if (!/^\d+$/.test(raw)) throw new Error(`${name} must be a positive integer`)
  const value = Number.parseInt(raw, 10)
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} is out of range`)
  }
  return value
}

function rootFromEnv(): string {
  const envRoot = process.env.STARHIVE_ROOT
  return envRoot !== undefined && envRoot.length > 0 ? envRoot : DEFAULT_ROOT
}

/**
 * 极简参数解析：`enroll|run|trust add [--key value|--key=value]`。
 * 未知命令/选项直接抛错，由 main 打 usage。
 */
export function parseCliArgs(argv: string[]): CliCommand {
  const positionals: string[] = []
  const values = new Map<string, string>()
  const flags = new Set<string>()

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === undefined) continue
    if (arg === '--help' || arg === '-h') {
      return { name: 'help', root: rootFromEnv() }
    }
    if (arg.startsWith('--')) {
      const separator = arg.indexOf('=')
      const key = separator >= 0 ? arg.slice(2, separator) : arg.slice(2)
      if (FLAG_OPTIONS.has(key)) {
        if (separator >= 0) throw new Error(`--${key} does not take a value`)
        flags.add(key)
        continue
      }
      if (!VALUE_OPTIONS.has(key)) throw new Error(`unknown option --${key}`)
      let value: string | undefined
      if (separator >= 0) {
        value = arg.slice(separator + 1)
      } else {
        value = argv[index + 1]
        if (value === undefined || value.startsWith('--')) {
          throw new Error(`missing value for --${key}`)
        }
        index += 1
      }
      if (value.length === 0) throw new Error(`empty value for --${key}`)
      values.set(key, value)
      continue
    }
    positionals.push(arg)
  }

  const name = positionals[0] ?? 'help'
  if (
    name !== 'enroll' &&
    name !== 'run' &&
    name !== 'trust' &&
    name !== 'set-gateway' &&
    name !== 'agent-host' &&
    name !== 'pty-host' &&
    name !== 'task-mcp' &&
    name !== 'web' &&
    name !== 'workspace' &&
    name !== 'help'
  ) {
    throw new Error(`unknown command: ${name}`)
  }

  let trustKeyFile: string | undefined = values.get('trust')
  let gatewayUrl: string | undefined = values.get('gateway')
  let chatId: string | undefined
  let webAction: 'enable' | 'disable' | 'status' | 'open' | undefined
  let workspaceAction:
    | 'init'
    | 'status'
    | 'invite'
    | 'members'
    | 'revoke'
    | 'apply-bundle'
    | 'export-member'
    | undefined
  let workspaceTargetDeviceId: string | undefined
  let workspaceBundleFile: string | undefined
  let workspaceRole: 'member' | 'trusted' | 'untrusted' | undefined

  if (name === 'trust') {
    if (positionals[1] !== 'add') throw new Error('usage: trust add <pubkey.pem> [--root <dir>]')
    trustKeyFile = positionals[2]
    if (trustKeyFile === undefined || trustKeyFile.length === 0) {
      throw new Error('trust add requires a public key PEM file')
    }
    if (positionals.length > 3) throw new Error(`unexpected argument: ${positionals[3] ?? ''}`)
  } else if (name === 'set-gateway') {
    gatewayUrl = positionals[1] ?? gatewayUrl
    if (gatewayUrl === undefined || gatewayUrl.length === 0) {
      throw new Error('usage: set-gateway <url> [--root <dir>]')
    }
    if (positionals.length > 2) throw new Error(`unexpected argument: ${positionals[2] ?? ''}`)
  } else if (name === 'agent-host') {
    chatId = positionals[1]
    if (chatId === undefined || chatId.length === 0) {
      throw new Error('usage: agent-host <chatId> --root <dir>')
    }
    if (positionals.length > 2) throw new Error(`unexpected argument: ${positionals[2] ?? ''}`)
  } else if (name === 'web') {
    const action = positionals[1]
    if (action !== 'enable' && action !== 'disable' && action !== 'status' && action !== 'open') {
      throw new Error(
        'usage: web enable|disable|status|open [--bind loopback|tailnet] [--port <port>] [--root <dir>]',
      )
    }
    webAction = action
    if (positionals.length > 2) throw new Error(`unexpected argument: ${positionals[2] ?? ''}`)
  } else if (name === 'workspace') {
    const action = positionals[1]
    if (
      action !== 'init' &&
      action !== 'status' &&
      action !== 'invite' &&
      action !== 'members' &&
      action !== 'revoke' &&
      action !== 'apply-bundle' &&
      action !== 'export-member'
    ) {
      throw new Error(
        'usage: workspace init|status|invite|members|revoke|apply-bundle|export-member [...] [--root <dir>]',
      )
    }
    workspaceAction = action
    if (action === 'revoke') {
      workspaceTargetDeviceId = positionals[2]
      if (workspaceTargetDeviceId === undefined || workspaceTargetDeviceId.length === 0) {
        throw new Error('usage: workspace revoke <deviceId> [--root <dir>]')
      }
      if (positionals.length > 3) throw new Error(`unexpected argument: ${positionals[3] ?? ''}`)
    } else if (action === 'apply-bundle') {
      workspaceBundleFile = positionals[2]
      if (workspaceBundleFile === undefined || workspaceBundleFile.length === 0) {
        throw new Error(
          'usage: workspace apply-bundle <bundle.json> [--root <dir>] [--force] [--enable-web]',
        )
      }
      if (positionals.length > 3) throw new Error(`unexpected argument: ${positionals[3] ?? ''}`)
    } else if (action === 'export-member') {
      workspaceTargetDeviceId = positionals[2]
      workspaceBundleFile = values.get('out')
      if (
        workspaceTargetDeviceId === undefined ||
        workspaceTargetDeviceId.length === 0 ||
        workspaceBundleFile === undefined
      ) {
        throw new Error(
          'usage: workspace export-member <deviceId> --out <bundle.json> [--role trusted|untrusted] [--label <name>] [--force] [--root <dir>]',
        )
      }
      const roleRaw = values.get('role')
      if (roleRaw !== undefined && roleRaw !== 'member' && roleRaw !== 'trusted' && roleRaw !== 'untrusted') {
        throw new Error('--role must be member (legacy trusted/untrusted also accepted)')
      }
      workspaceRole = 'member'
      if (positionals.length > 3) throw new Error(`unexpected argument: ${positionals[3] ?? ''}`)
    } else if (positionals.length > 2) {
      throw new Error(`unexpected argument: ${positionals[2] ?? ''}`)
    }
  } else if (positionals.length > 1) {
    throw new Error(`unexpected argument: ${positionals[1] ?? ''}`)
  }

  const drainRaw = values.get('drain-ms')
  const drainTimeoutMs =
    drainRaw !== undefined ? parsePositiveInt('--drain-ms', drainRaw) : undefined
  const webBindRaw = values.get('bind')
  if (webBindRaw !== undefined && webBindRaw !== 'loopback' && webBindRaw !== 'tailnet') {
    throw new Error('--bind must be loopback or tailnet')
  }
  const webPortRaw = values.get('port')
  const webPort = webPortRaw !== undefined ? parsePositiveInt('--port', webPortRaw) : undefined
  const peerPortRaw = values.get('peer-port')
  const peerPort =
    peerPortRaw !== undefined ? parsePositiveInt('--peer-port', peerPortRaw) : undefined

  return {
    name,
    root: values.get('root') ?? rootFromEnv(),
    ...(chatId !== undefined ? { chatId } : {}),
    ...(webAction !== undefined ? { webAction } : {}),
    ...(webBindRaw !== undefined ? { webBind: webBindRaw } : {}),
    ...(webPort !== undefined ? { webPort } : {}),
    ...(peerPort !== undefined ? { peerPort } : {}),
    ...(values.get('web-dir') !== undefined ? { webDir: values.get('web-dir') } : {}),
    ...(flags.has('zero-hub') ? { zeroHub: true } : {}),
    ...(workspaceAction !== undefined ? { workspaceAction } : {}),
    ...(values.get('label') !== undefined ? { workspaceLabel: values.get('label') } : {}),
    ...(values.get('passphrase') !== undefined
      ? { workspacePassphrase: values.get('passphrase') }
      : {}),
    ...(workspaceTargetDeviceId !== undefined ? { workspaceTargetDeviceId } : {}),
    ...(workspaceBundleFile !== undefined ? { workspaceBundleFile } : {}),
    ...(workspaceRole !== undefined ? { workspaceRole } : {}),
    ...(flags.has('force') ? { workspaceForce: true } : {}),
    ...(flags.has('enable-web') ? { workspaceEnableWeb: true } : {}),
    ...(gatewayUrl !== undefined ? { gatewayUrl } : {}),
    ...(values.get('token') !== undefined ? { token: values.get('token') } : {}),
    ...(flags.has('token-stdin') ? { tokenStdin: true } : {}),
    ...(values.get('ca') !== undefined ? { caFile: values.get('ca') } : {}),
    ...(values.get('tmux-socket') !== undefined
      ? { tmuxSocket: values.get('tmux-socket') }
      : {}),
    ...(flags.has('tmux-managed') ? { tmuxManaged: true } : {}),
    ...(trustKeyFile !== undefined ? { trustKeyFile } : {}),
    ...(drainTimeoutMs !== undefined ? { drainTimeoutMs } : {}),
  }
}

export function printUsage(): void {
  process.stdout.write(
    [
      'usage:',
      '  starhive-broker enroll --gateway <url> (--token-stdin | --token <join-token>) [--ca <ca.pem>] [--root <dir>] [--trust <pubkey.pem>]',
      '  starhive-broker run [--root <dir>] [--tmux-socket <name>] [--tmux-managed] [--drain-ms <ms>] [--peer-port <port>] [--web-dir <dir>]',
      '  starhive-broker web enable|disable|status|open [--bind loopback|tailnet] [--port <port>] [--root <dir>]',
      '  starhive-broker sudo status|nodes|exec|audit|setup|uninstall [options]',
      '  starhive-broker sudod [--socket <path>] [--uid <n>] [--gid <n>]',
      '  starhive-broker trust add <pubkey.pem> [--root <dir>]',
      '  starhive-broker set-gateway <url> [--root <dir>]',
      '  starhive-broker agent-host <chatId> --root <dir>   (由 broker 内部拉起)',
      '  starhive-broker pty-host [--root <dir>]            (Windows ConPTY 独立保活宿主)',
      '',
      'notes:',
      '  https gateway requires --ca; http gateway is for local development only',
      '  --token-stdin reads the join token from stdin and never puts it in argv',
      '  --tmux-managed never starts a tmux server (systemd owns it) and probes with backoff',
      '',
      'environment:',
      '  STARHIVE_ROOT          root 目录（run 时由 launcher 注入）',
      '  STARHIVE_LAUNCH_GEN    launcher 启动代际（用于 ready 通知）',
      '',
      `default root: ${DEFAULT_ROOT}`,
      '',
    ].join('\n'),
  )
}

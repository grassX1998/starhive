import { realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir, hostname as osHostname } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { notifyReady } from '@starhive/launcher/txn'

import { startAgentHost } from './chat/agent-host.js'
import { runTaskMcpServer } from './chat/taskMcpServer.js'
import { enrollDevice, updateGatewayUrl } from './enroll.js'
import { createBroker } from './index.js'
import { createConsoleLogger, type Logger } from './log.js'
import { sendControlCommand } from './mesh/controlSocket.js'
import { addTrustKeyFile } from './trust.js'
import { loadPendingUpdateReceipt, markUpdateReceiptReported } from './update-receipt.js'
import { applyMemberBundle, exportMemberBundleFromRoot } from './workspace/migration.js'
import { WorkspaceRuntime } from './workspace/runtime.js'

export const DEFAULT_ROOT = join(homedir(), '.local/share/starhive-broker2')

export interface CliCommand {
  name:
    | 'enroll'
    | 'run'
    | 'trust'
    | 'set-gateway'
    | 'agent-host'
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
  workspaceRole?: 'trusted' | 'untrusted'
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
  let workspaceRole: 'trusted' | 'untrusted' | undefined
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
      throw new Error('usage: web enable|disable|status|open [--bind loopback|tailnet] [--port <port>] [--root <dir>]')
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
        throw new Error('usage: workspace apply-bundle <bundle.json> [--root <dir>] [--force] [--enable-web]')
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
          'usage: workspace export-member <deviceId> --out <bundle.json> [--role trusted|untrusted] [--label <name>] [--root <dir>]',
        )
      }
      const roleRaw = values.get('role')
      if (roleRaw !== undefined && roleRaw !== 'trusted' && roleRaw !== 'untrusted') {
        throw new Error('--role must be trusted or untrusted')
      }
      workspaceRole = roleRaw ?? 'untrusted'
      if (positionals.length > 3) throw new Error(`unexpected argument: ${positionals[3] ?? ''}`)
    } else if (positionals.length > 2) {
      throw new Error(`unexpected argument: ${positionals[2] ?? ''}`)
    }
  } else if (positionals.length > 1) {
    throw new Error(`unexpected argument: ${positionals[1] ?? ''}`)
  }

  const drainRaw = values.get('drain-ms')
  const drainTimeoutMs = drainRaw !== undefined ? parsePositiveInt('--drain-ms', drainRaw) : undefined
  const webBindRaw = values.get('bind')
  if (webBindRaw !== undefined && webBindRaw !== 'loopback' && webBindRaw !== 'tailnet') {
    throw new Error('--bind must be loopback or tailnet')
  }
  const webPortRaw = values.get('port')
  const webPort = webPortRaw !== undefined ? parsePositiveInt('--port', webPortRaw) : undefined
  const peerPortRaw = values.get('peer-port')
  const peerPort = peerPortRaw !== undefined ? parsePositiveInt('--peer-port', peerPortRaw) : undefined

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
    ...(values.get('passphrase') !== undefined ? { workspacePassphrase: values.get('passphrase') } : {}),
    ...(workspaceTargetDeviceId !== undefined ? { workspaceTargetDeviceId } : {}),
    ...(workspaceBundleFile !== undefined ? { workspaceBundleFile } : {}),
    ...(workspaceRole !== undefined ? { workspaceRole } : {}),
    ...(flags.has('force') ? { workspaceForce: true } : {}),
    ...(flags.has('enable-web') ? { workspaceEnableWeb: true } : {}),
    ...(gatewayUrl !== undefined ? { gatewayUrl } : {}),
    ...(values.get('token') !== undefined ? { token: values.get('token') } : {}),
    ...(flags.has('token-stdin') ? { tokenStdin: true } : {}),
    ...(values.get('ca') !== undefined ? { caFile: values.get('ca') } : {}),
    ...(values.get('tmux-socket') !== undefined ? { tmuxSocket: values.get('tmux-socket') } : {}),
    ...(flags.has('tmux-managed') ? { tmuxManaged: true } : {}),
    ...(trustKeyFile !== undefined ? { trustKeyFile } : {}),
    ...(drainTimeoutMs !== undefined ? { drainTimeoutMs } : {}),
  }
}

function rootFromEnv(): string {
  const envRoot = process.env.STARHIVE_ROOT
  return envRoot !== undefined && envRoot.length > 0 ? envRoot : DEFAULT_ROOT
}

function printUsage(): void {
  process.stdout.write(
    [
      'usage:',
      '  starhive-broker enroll --gateway <url> (--token-stdin | --token <join-token>) [--ca <ca.pem>] [--root <dir>] [--trust <pubkey.pem>]',
      '  starhive-broker run [--root <dir>] [--tmux-socket <name>] [--tmux-managed] [--drain-ms <ms>] [--peer-port <port>] [--web-dir <dir>]',
      '  starhive-broker web enable|disable|status|open [--bind loopback|tailnet] [--port <port>] [--root <dir>]',
      '  starhive-broker trust add <pubkey.pem> [--root <dir>]',
      '  starhive-broker set-gateway <url> [--root <dir>]',
      '  starhive-broker agent-host <chatId> --root <dir>   (由 broker 内部拉起)',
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

const MAX_TOKEN_STDIN_BYTES = 1024 * 1024

async function readTokenFromStdin(stream: NodeJS.ReadableStream): Promise<string> {
  let text = ''
  for await (const chunk of stream as AsyncIterable<string | Buffer>) {
    text += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    if (text.length > MAX_TOKEN_STDIN_BYTES) {
      throw new Error('stdin token is too large')
    }
  }
  return text.trim()
}

/** CLI 入口；返回进程退出码。run 模式启动后由信号处理退出。 */
export async function main(argv: string[], io: CliIo = {}): Promise<number> {
  const stdout = io.stdout ?? process.stdout
  const logger = io.logger ?? createConsoleLogger()

  let command: CliCommand
  try {
    command = parseCliArgs(argv)
  } catch (error) {
    logger.error((error as Error).message)
    printUsage()
    return 2
  }

  if (command.name === 'help') {
    printUsage()
    return 0
  }

  if (command.name === 'task-mcp') {
    return runTaskMcpServer(process.env, {
      ...(io.stdin !== undefined ? { stdin: io.stdin } : {}),
      ...(io.stdout !== undefined ? { stdout: io.stdout } : {}),
    })
  }

  if (command.name === 'agent-host') {
    if (command.chatId === undefined) {
      logger.error('agent-host requires a chat id')
      printUsage()
      return 2
    }
    // agent-host 由 broker 在 tmux 内拉起；运行时（含密钥）只经私有 socket 下发，
    // 这里绝不读取凭据、也不访问 gateway。
    const host = startAgentHost({ chatId: command.chatId, root: command.root, logger })
    const onSignal = (): void => {
      host.hardStop()
    }
    process.once('SIGTERM', onSignal)
    process.once('SIGINT', onSignal)
    process.once('SIGHUP', onSignal)
    void host.done
      .catch(error => {
        logger.error(`agent-host exited: ${(error as Error).message}`)
        process.exitCode = 1
      })
      .finally(() => {
        process.off('SIGTERM', onSignal)
        process.off('SIGINT', onSignal)
        process.off('SIGHUP', onSignal)
      })
    return 0
  }

  if (command.name === 'trust') {
    if (command.trustKeyFile === undefined) {
      logger.error('trust add requires a public key PEM file')
      printUsage()
      return 2
    }
    try {
      const result = await addTrustKeyFile(command.root, command.trustKeyFile)
      stdout.write(`${result.added ? 'trusted' : 'already trusted'} ${result.fingerprint}\n`)
      return 0
    } catch (error) {
      logger.error(`trust add failed: ${(error as Error).message}`)
      return 1
    }
  }

  if (command.name === 'web') {
    const action = command.webAction ?? 'status'
    try {
      const controlAction =
        action === 'enable'
          ? 'web.enable'
          : action === 'disable'
            ? 'web.disable'
            : action === 'open'
              ? 'web.open'
              : 'web.status'
      const params: Record<string, unknown> = {}
      if (command.webBind !== undefined) params.bind = command.webBind
      if (command.webPort !== undefined) params.port = command.webPort
      const res = await sendControlCommand(command.root, controlAction, params)
      stdout.write(`${JSON.stringify(res, null, 2)}\n`)
      return 0
    } catch (error) {
      logger.error(`web ${action} failed: ${(error as Error).message}`)
      return 1
    }
  }

  if (command.name === 'workspace') {
    const action = command.workspaceAction ?? 'status'
    try {
      if (action === 'init') {
        if (WorkspaceRuntime.exists(command.root)) {
          throw new Error(`workspace already initialized at ${command.root}`)
        }
        const passphrase = command.workspacePassphrase ?? ''
        if (passphrase.length < 8) {
          throw new Error('workspace init requires --passphrase (at least 8 characters)')
        }
        const { runtime, recoveryPhrase } = WorkspaceRuntime.initRoot({
          root: command.root,
          label: command.workspaceLabel ?? osHostname(),
          webPassphrase: passphrase,
          logger,
        })
        runtime.ensureTlsMaterial()
        stdout.write(
          `${JSON.stringify(
            {
              ...runtime.status(),
              recoveryPhrase,
            },
            null,
            2,
          )}\n`,
        )
        return 0
      }
      if (action === 'status') {
        try {
          const res = await sendControlCommand(command.root, 'workspace.status')
          stdout.write(`${JSON.stringify(res, null, 2)}\n`)
          return 0
        } catch {
          const ws = WorkspaceRuntime.load({ root: command.root, logger })
          if (ws === null) throw new Error('workspace is not initialized on this node')
          stdout.write(`${JSON.stringify(ws.status(), null, 2)}\n`)
          return 0
        }
      }
      if (action === 'members') {
        try {
          const res = await sendControlCommand(command.root, 'workspace.members')
          stdout.write(`${JSON.stringify(res, null, 2)}\n`)
          return 0
        } catch {
          const ws = WorkspaceRuntime.load({ root: command.root, logger })
          if (ws === null) throw new Error('workspace is not initialized on this node')
          stdout.write(`${JSON.stringify({ members: ws.listMembers() }, null, 2)}\n`)
          return 0
        }
      }
      if (action === 'invite') {
        const res = await sendControlCommand(command.root, 'workspace.invite')
        stdout.write(`${JSON.stringify(res, null, 2)}\n`)
        return 0
      }
      if (action === 'revoke') {
        const target = command.workspaceTargetDeviceId ?? ''
        const res = await sendControlCommand(command.root, 'workspace.revoke', { deviceId: target })
        stdout.write(`${JSON.stringify(res, null, 2)}\n`)
        return 0
      }
      if (action === 'apply-bundle') {
        const res = await applyMemberBundle({
          brokerRoot: command.root,
          bundlePath: command.workspaceBundleFile ?? '',
          ...(command.workspaceForce === true ? { force: true } : {}),
          ...(command.workspaceEnableWeb === true ? { enableWeb: true } : {}),
          ...(command.webBind !== undefined ? { webBind: command.webBind } : {}),
          ...(command.webPort !== undefined ? { webPort: command.webPort } : {}),
        })
        stdout.write(`${JSON.stringify(res, null, 2)}\n`)
        return 0
      }
      if (action === 'export-member') {
        const target = command.workspaceTargetDeviceId ?? ''
        const res = await exportMemberBundleFromRoot({
          brokerRoot: command.root,
          deviceId: target,
          label: command.workspaceLabel ?? target,
          role: command.workspaceRole ?? 'untrusted',
          outPath: command.workspaceBundleFile ?? '',
        })
        stdout.write(`${JSON.stringify(res, null, 2)}\n`)
        return 0
      }
    } catch (error) {
      logger.error(`workspace ${action} failed: ${(error as Error).message}`)
      return 1
    }
  }

  if (command.name === 'set-gateway') {
    if (command.gatewayUrl === undefined) {
      logger.error('set-gateway requires a URL')
      printUsage()
      return 2
    }
    try {
      const credentials = await updateGatewayUrl(command.root, command.gatewayUrl)
      stdout.write(`gateway updated: ${credentials.gatewayUrl}\n`)
      return 0
    } catch (error) {
      logger.error(`set-gateway failed: ${(error as Error).message}`)
      return 1
    }
  }

  if (command.name === 'enroll') {
    if (command.gatewayUrl === undefined) {
      logger.error('enroll requires --gateway')
      printUsage()
      return 2
    }

    let token: string
    try {
      if (command.tokenStdin === true) {
        token = await readTokenFromStdin(io.stdin ?? process.stdin)
      } else {
        token = command.token ?? ''
      }
    } catch (error) {
      logger.error(`failed to read token from stdin: ${(error as Error).message}`)
      return 2
    }
    if (token.length === 0) {
      logger.error('enroll requires --token-stdin or --token')
      printUsage()
      return 2
    }

    let ca: string | undefined
    try {
      const protocol = new URL(command.gatewayUrl).protocol
      if (command.caFile !== undefined) {
        ca = await readFile(command.caFile, 'utf8')
      } else if (protocol === 'https:') {
        logger.error('enroll with an https gateway requires --ca <ca.pem>')
        return 2
      }
    } catch (error) {
      logger.error(`invalid gateway URL or CA file: ${(error as Error).message}`)
      return 2
    }

    try {
      const credentials = await enrollDevice({
        gatewayUrl: command.gatewayUrl,
        token,
        root: command.root,
        ...(ca !== undefined ? { ca } : {}),
      })
      if (command.trustKeyFile !== undefined) {
        const trust = await addTrustKeyFile(command.root, command.trustKeyFile)
        logger.info(`trusted release key ${trust.fingerprint}`)
      }
      // 不回显 deviceSecret，也不回显 token。
      stdout.write(`enrolled ${credentials.deviceId}\n`)
      return 0
    } catch (error) {
      logger.error(`enroll failed: ${(error as Error).message}`)
      return 1
    }
  }

  let readySent = false
  const pendingUpdateReceipt = loadPendingUpdateReceipt(command.root)
  const broker = createBroker({
    root: command.root,
    ...(command.tmuxSocket !== undefined ? { tmuxSocket: command.tmuxSocket } : {}),
    ...(command.tmuxManaged !== undefined ? { tmuxManaged: command.tmuxManaged } : {}),
    ...(command.caFile !== undefined ? { caPath: command.caFile } : {}),
    ...(command.drainTimeoutMs !== undefined
      ? { updaterTimeouts: { drainMs: command.drainTimeoutMs } }
      : {}),
    ...(pendingUpdateReceipt !== null ? { pendingUpdateReceipt } : {}),
    mesh: {
      peerEnabled: true,
      webSupported: true,
      controlSocket: true,
      autoDetectTailnetProvider: true,
      ...(command.zeroHub === true ? { zeroHub: true } : {}),
      ...(command.peerPort !== undefined ? { peerPort: command.peerPort } : {}),
      ...(command.webDir !== undefined ? { webDir: command.webDir } : {}),
    },
    onUpdateReceiptReported: txnId => markUpdateReceiptReported(command.root, txnId),
    logger: io.logger ?? createConsoleLogger(),
    onReady: () => {
      // launcher 只等一次 ready；重连后的接受不再重复通知。
      if (readySent) return
      readySent = true
      const gen = Number(process.env.STARHIVE_LAUNCH_GEN)
      if (!Number.isInteger(gen) || gen < 0) {
        logger.info('broker ready (no launcher generation; skipping notifyReady)')
        return
      }
      if (!notifyReady(gen)) {
        logger.info('broker ready (no launcher IPC; skipping notifyReady)')
        return
      }
      logger.info(`broker ready (notified launcher gen ${gen})`)
    },
    onHandshakeRejected: error => {
      // 不发 ready：让 launcher 的待确认期超时后回滚到旧版本。
      // 进程保持长退避重试（client 的 handshakeFatalBackoffMs），不主动退出。
      logger.error(
        `hello rejected (${error.code}); not reporting ready, launcher will roll back on confirm timeout`,
      )
    },
  })

  try {
    await broker.start()
  } catch (error) {
    logger.error(`failed to start broker: ${(error as Error).message}`)
    return 1
  }

  let shuttingDown = false
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return
    shuttingDown = true
    logger.info(`received ${signal}, shutting down`)
    try {
      await broker.stop()
    } catch (error) {
      logger.warn(`shutdown error: ${(error as Error).message}`)
    }
    process.exit(0)
  }
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
  process.on('SIGINT', () => void shutdown('SIGINT'))

  return 0
}

function isMainModule(): boolean {
  const entry = process.argv[1]
  if (entry === undefined) return false
  try {
    // launcher 通过 <root>/current/main.mjs（符号链接路径）启动；两侧都取 realpath。
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(entry)
  } catch {
    return false
  }
}

if (isMainModule()) {
  void main(process.argv.slice(2)).then(
    code => {
      process.exitCode = code
    },
    error => {
      console.error(error)
      process.exitCode = 1
    },
  )
}

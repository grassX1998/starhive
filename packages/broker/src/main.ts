import { realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { hostname as osHostname } from 'node:os'
import { fileURLToPath } from 'node:url'

import { notifyReady } from '@starhive/launcher/txn'

import { startAgentHost } from './chat/agent-host.js'
import { runTaskMcpServer } from './chat/taskMcpServer.js'
import {
  DEFAULT_ROOT,
  parseCliArgs,
  printUsage,
  type CliCommand,
  type CliIo,
} from './cli/args.js'
import { enrollDevice, updateGatewayUrl } from './enroll.js'
import { createBroker } from './index.js'
import { createConsoleLogger } from './log.js'
import { sendControlCommand } from './mesh/controlSocket.js'
import { runNetFrontCommand } from './tailnet/netFrontCli.js'
import { addTrustKeyFile } from './trust.js'
import { loadPendingUpdateReceipt, markUpdateReceiptReported } from './update-receipt.js'
import { applyMemberBundle, exportMemberBundleFromRoot } from './workspace/memberBundle.js'
import { WorkspaceRuntime } from './workspace/runtime.js'
import { resolvePtyHostEndpoint, WindowsPtyHostServer } from './win/ptyHost.js'

export { DEFAULT_ROOT, parseCliArgs, type CliCommand, type CliIo }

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
  if (argv[0] === 'net-front') {
    return runNetFrontCommand(argv)
  }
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

  if (command.name === 'pty-host') {
    const pty = await import('node-pty')
    const endpoint = resolvePtyHostEndpoint(command.root)
    const server = new WindowsPtyHostServer({
      endpoint,
      spawnPty: input =>
        pty.spawn(input.file, [...input.args], {
          name: 'xterm-256color',
          cols: input.cols,
          rows: input.rows,
          cwd: input.cwd,
          env: input.env,
        }),
    })
    await server.listen()
    logger.info(`starhive-pty-host listening on ${endpoint}`)
    await new Promise<void>(resolveStop => {
      const stop = (): void => {
        void server.close(false).finally(() => resolveStop())
      }
      process.once('SIGTERM', stop)
      process.once('SIGINT', stop)
    })
    return 0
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
          `${JSON.stringify({ ...runtime.status(), recoveryPhrase }, null, 2)}\n`,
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
      token =
        command.tokenStdin === true
          ? await readTokenFromStdin(io.stdin ?? process.stdin)
          : (command.token ?? '')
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

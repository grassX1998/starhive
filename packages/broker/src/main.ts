import { createPrivateKey, generateKeyPairSync, randomBytes, sign as cryptoSign, X509Certificate, type KeyObject } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { isIP } from 'node:net'
import { hostname as osHostname } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { notifyReady } from '@starhive/launcher/txn'

import { startAgentHost } from './chat/agent-host.js'
import { runTaskMcpServer } from './chat/taskMcpServer.js'
import {
  DEFAULT_ROOT, parseCliArgs, printUsage, type CliCommand, type CliIo,
} from './cli/args.js'
import { enrollDevice, updateGatewayUrl } from './enroll.js'
import { createBroker } from './index.js'
import { createConsoleLogger, installStdioErrorGuards, type Logger } from './log.js'
import { sendControlCommand } from './mesh/controlSocket.js'
import { atomicWriteFileSync } from './shared/atomicFs.js'
import { repairStarhiveSystemdUserUnits } from './shared/systemdUserUnitFix.js'
import { runSudoCommand, runSudodCommand } from './cli/sudoCli.js'
import { runNetFrontCommand } from './tailnet/netFrontCli.js'
import { addTrustKeyFile } from './trust.js'
import { loadPendingUpdateReceipt, markUpdateReceiptReported } from './update-receipt.js'
import { applyMemberBundle, exportMemberBundleFromRoot } from './workspace/memberBundle.js'
import { WorkspaceRuntime } from './workspace/runtime.js'
import { WindowsConPtySessionManager } from './win/conptySessionManager.js'
import { resolvePtyHostEndpoint, WindowsPtyHostServer } from './win/ptyHost.js'
import { createWindowsPtyHostRecoveryController, ensureWindowsPtyHostOnStartup } from './win/ptyHostRecovery.js'

export { DEFAULT_ROOT, parseCliArgs, type CliCommand, type CliIo }

const MAX_TOKEN_STDIN_BYTES = 1024 * 1024

function derLen(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len])
  const bytes: number[] = []
  for (let n = len; n > 0; n >>= 8) bytes.unshift(n & 0xff)
  return Buffer.from([0x80 | bytes.length, ...bytes])
}
const derTag = (tag: number, content: Buffer): Buffer =>
  Buffer.concat([Buffer.from([tag]), derLen(content.byteLength), content])
const derSeq = (items: readonly Buffer[]): Buffer => derTag(0x30, Buffer.concat(items))
const derSet = (items: readonly Buffer[]): Buffer => derTag(0x31, Buffer.concat(items))
const derBitString = (bytes: Buffer, unusedBits = 0): Buffer =>
  derTag(0x03, Buffer.concat([Buffer.from([unusedBits]), bytes]))
const derInt = (value: Buffer | number): Buffer => {
  if (typeof value === 'number') {
    const bytes: number[] = []
    let n = value
    do {
      bytes.unshift(n & 0xff)
      n >>= 8
    } while (n > 0)
    if ((bytes[0]! & 0x80) !== 0) bytes.unshift(0x00)
    return derTag(0x02, Buffer.from(bytes))
  }
  const buf = (value[0]! & 0x80) !== 0 ? Buffer.concat([Buffer.from([0x00]), value]) : value
  return derTag(0x02, buf)
}
function derOid(parts: readonly number[]): Buffer {
  const out: number[] = [parts[0]! * 40 + parts[1]!]
  for (let i = 2; i < parts.length; i += 1) {
    let n = parts[i]!
    const enc: number[] = [n & 0x7f]
    for (n >>>= 7; n > 0; n >>>= 7) enc.unshift((n & 0x7f) | 0x80)
    out.push(...enc)
  }
  return derTag(0x06, Buffer.from(out))
}
function derTime(date: Date): Buffer {
  const p = (n: number, w = 2): string => String(n).padStart(w, '0')
  const y = date.getUTCFullYear()
  const rest = `${p(date.getUTCMonth() + 1)}${p(date.getUTCDate())}${p(date.getUTCHours())}${p(date.getUTCMinutes())}${p(date.getUTCSeconds())}Z`
  return y >= 1950 && y <= 2049
    ? derTag(0x17, Buffer.from(`${p(y % 100)}${rest}`, 'ascii'))
    : derTag(0x18, Buffer.from(`${p(y, 4)}${rest}`, 'ascii'))
}
function derExt(oid: readonly number[], critical: boolean, val: Buffer): Buffer {
  return derSeq(
    critical
      ? [derOid(oid), derTag(0x01, Buffer.from([0xff])), derTag(0x04, val)]
      : [derOid(oid), derTag(0x04, val)],
  )
}
function readTlv(buf: Buffer, offset: number): { end: number; contentStart: number; tag: number } {
  const tag = buf[offset]!
  const lenByte = buf[offset + 1]!
  let len = lenByte
  let contentStart = offset + 2
  if ((lenByte & 0x80) !== 0) {
    const count = lenByte & 0x7f
    len = 0
    for (let i = 0; i < count; i += 1) len = (len << 8) | buf[offset + 2 + i]!
    contentStart = offset + 2 + count
  }
  return { tag, contentStart, end: contentStart + len }
}
function extractSubjectDer(certDer: Buffer): Buffer {
  const outer = readTlv(certDer, 0)
  const tbs = readTlv(certDer, outer.contentStart)
  let pos = tbs.contentStart
  if (certDer[pos] === 0xa0) pos = readTlv(certDer, pos).end
  for (let i = 0; i < 4; i += 1) pos = readTlv(certDer, pos).end
  const subj = readTlv(certDer, pos)
  return certDer.subarray(pos, subj.end)
}
function parseIpBytes(ip: string): Buffer | undefined {
  const kind = isIP(ip)
  if (kind === 4) return Buffer.from(ip.split('.').map(Number))
  if (kind === 6) {
    const [lRaw, rRaw] = ip.split('::')
    const l = lRaw ? lRaw.split(':').filter(Boolean) : []
    const r = rRaw ? rRaw.split(':').filter(Boolean) : []
    const missing = 8 - (l.length + r.length)
    if (missing < 0) return undefined
    const out = Buffer.alloc(16)
    const groups = [...l, ...Array<string>(missing).fill('0'), ...r]
    for (let i = 0; i < 8; i += 1) out.writeUInt16BE(Number.parseInt(groups[i]!, 16), i * 2)
    return out
  }
  return undefined
}
function signCertPem(input: {
  subjectCn: string
  issuerDer?: Buffer
  subjectSpkiDer: Buffer
  signerKey: KeyObject
  validDays: number
  extensions: readonly Buffer[]
}): string {
  const keyType = input.signerKey.asymmetricKeyType
  const algId =
    keyType === 'ed25519'
      ? derSeq([derOid([1, 3, 101, 112])])
      : keyType === 'ec'
        ? derSeq([derOid([1, 2, 840, 10045, 4, 3, 2])])
        : derSeq([derOid([1, 2, 840, 113549, 1, 1, 11]), derTag(0x05, Buffer.alloc(0))])
  const serial = randomBytes(16)
  serial[0] = (serial[0]! & 0x7f) | 0x01
  const subjectDer = derSeq([derSet([derSeq([derOid([2, 5, 4, 3]), derTag(0x0c, Buffer.from(input.subjectCn, 'utf8'))])])])
  const now = new Date(Date.now() - 60_000)
  const until = new Date(Date.now() + input.validDays * 86_400_000)
  const tbs = derSeq([
    derTag(0xa0, derInt(2)),
    derInt(serial),
    algId,
    input.issuerDer ?? subjectDer,
    derSeq([derTime(now), derTime(until)]),
    subjectDer,
    input.subjectSpkiDer,
    derTag(0xa3, derSeq(input.extensions)),
  ])
  const sig = cryptoSign(keyType === 'ed25519' ? null : 'sha256', tbs, input.signerKey)
  const b64 = derSeq([tbs, algId, derBitString(sig, 0)]).toString('base64')
  return `-----BEGIN CERTIFICATE-----\n${(b64.match(/.{1,64}/g) ?? [b64]).join('\n')}\n-----END CERTIFICATE-----\n`
}

export function runTlsIssueCommand(
  argv: string[],
  logger: Logger,
  stdout: { write(chunk: string): unknown },
): number {
  if (argv[1] !== 'issue') {
    logger.error('usage: tls issue --out <dir> --name <name> --san <host-or-ip> [--ca-dir <dir>]')
    return 2
  }
  let outDir = ''
  let name = ''
  let caDir = ''
  const sans: string[] = []
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i]!
    const eq = arg.indexOf('=')
    const key = eq === -1 ? arg : arg.slice(0, eq)
    const val = eq === -1 ? argv[++i] : arg.slice(eq + 1)
    if (val === undefined) {
      logger.error(`missing value for ${key}`)
      return 2
    }
    if (key === '--out') outDir = resolve(val)
    else if (key === '--name') name = val.trim()
    else if (key === '--ca-dir') caDir = resolve(val)
    else if (key === '--san') {
      for (const s of val.split(',').map(v => v.trim()).filter(Boolean)) sans.push(s)
    } else {
      logger.error(`unknown tls issue option: ${key}`)
      return 2
    }
  }
  if (!outDir || !name || sans.length === 0) {
    logger.error('tls issue requires --out <dir>, --name <name>, and at least one --san <host|ip>')
    return 2
  }
  const effectiveCaDir = caDir || join(outDir, 'ca')
  const caCertPath = join(effectiveCaDir, 'ca.crt')
  const caKeyPath = join(effectiveCaDir, 'ca.key')
  let caKey: KeyObject
  let caCertDer: Buffer
  if (existsSync(caCertPath) && existsSync(caKeyPath)) {
    caKey = createPrivateKey(readFileSync(caKeyPath, 'utf8'))
    caCertDer = Buffer.from(new X509Certificate(readFileSync(caCertPath, 'utf8')).raw)
  } else {
    mkdirSync(effectiveCaDir, { recursive: true, mode: 0o700 })
    const caPair = generateKeyPairSync('ed25519')
    caKey = caPair.privateKey
    const caPem = signCertPem({
      subjectCn: 'starhive-local-ca',
      subjectSpkiDer: caPair.publicKey.export({ type: 'spki', format: 'der' }),
      signerKey: caKey,
      validDays: 3650,
      extensions: [
        derExt([2, 5, 29, 19], true, derSeq([derTag(0x01, Buffer.from([0xff]))])),
        derExt([2, 5, 29, 15], true, derBitString(Buffer.from([0x06]), 1)),
      ],
    })
    atomicWriteFileSync(caKeyPath, caKey.export({ type: 'pkcs8', format: 'pem' }).toString(), 0o600)
    atomicWriteFileSync(caCertPath, caPem, 0o644)
    caCertDer = Buffer.from(new X509Certificate(caPem).raw)
  }
  const leafPair = generateKeyPairSync('ed25519')
  const sanItems = sans.map(entry => {
    const ipBuf = parseIpBytes(entry)
    return ipBuf !== undefined ? derTag(0x87, ipBuf) : derTag(0x82, Buffer.from(entry, 'ascii'))
  })
  const leafPem = signCertPem({
    subjectCn: sans[0]!,
    issuerDer: extractSubjectDer(caCertDer),
    subjectSpkiDer: leafPair.publicKey.export({ type: 'spki', format: 'der' }),
    signerKey: caKey,
    validDays: 825,
    extensions: [
      derExt([2, 5, 29, 19], true, derSeq([])),
      derExt([2, 5, 29, 15], true, derBitString(Buffer.from([0x80]), 7)),
      derExt([2, 5, 29, 37], false, derSeq([derOid([1, 3, 6, 1, 5, 5, 7, 3, 1])])),
      derExt([2, 5, 29, 17], false, derSeq(sanItems)),
    ],
  })
  mkdirSync(outDir, { recursive: true, mode: 0o700 })
  const outCert = join(outDir, `${name}.crt`)
  const outKey = join(outDir, `${name}.key`)
  atomicWriteFileSync(outKey, leafPair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), 0o600)
  atomicWriteFileSync(outCert, leafPem, 0o644)
  stdout.write(`${JSON.stringify({ cert: outCert, key: outKey, caCert: caCertPath })}\n`)
  return 0
}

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
  if (argv[0] === 'net-front') return runNetFrontCommand(argv)
  const stdout = io.stdout ?? process.stdout
  const logger = io.logger ?? createConsoleLogger()
  if (argv[0] === 'tls') return runTlsIssueCommand(argv, logger, stdout)
  if (argv[0] === 'sudod') return runSudodCommand(argv, logger)
  if (argv[0] === 'sudo') return runSudoCommand(argv, logger, stdout)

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
      root: command.root,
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
    logger.info(`starhive-pty-host listening on ${server.address}`)
    await new Promise<void>(resolveStop => {
      const stop = (): void => {
        void server.close(true).finally(() => resolveStop())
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
    // agent-host 由 broker 在 tmux 内拉起；运行时（含密钥）只经私有 socket 下发，绝不读凭据或访问 gateway。
    const host = startAgentHost({ chatId: command.chatId, root: command.root, logger })
    let shutdownPromise: Promise<void> | null = null
    const onSignal = (): void => {
      if (shutdownPromise !== null) return
      const keepAlive = setInterval(() => {}, 1_000)
      const hardTimer = setTimeout(() => { clearInterval(keepAlive); process.exit(0) }, 4_000)
      shutdownPromise = host.shutdown(3_500).finally(() => {
        clearTimeout(hardTimer); clearInterval(keepAlive)
      })
    }
    process.once('SIGTERM', onSignal); process.once('SIGINT', onSignal); process.once('SIGHUP', onSignal)
    let exitCode = 0
    try { await host.done } catch (error) {
      logger.error(`agent-host exited: ${(error as Error).message}`)
      exitCode = 1
    } finally {
      process.off('SIGTERM', onSignal); process.off('SIGINT', onSignal); process.off('SIGHUP', onSignal)
    }
    if (shutdownPromise !== null) await shutdownPromise
    return exitCode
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
        const rawOutPath = command.workspaceBundleFile ?? ''
        const opts = {
          deviceId: target, label: command.workspaceLabel ?? target, role: command.workspaceRole ?? 'member',
          outPath: rawOutPath !== '' ? resolve(rawOutPath) : '',
          ...(command.workspaceForce === true ? { force: true } : {}),
        } as const
        let res: unknown
        try {
          res = await sendControlCommand(command.root, 'workspace.exportMember', opts)
        } catch (err) {
          if (!/ENOENT|ECONNREFUSED|not found|connect/i.test((err as Error).message)) throw err
          res = await exportMemberBundleFromRoot({ brokerRoot: command.root, ...opts })
        }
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
  let ptyHostRecovery: ReturnType<typeof createWindowsPtyHostRecoveryController> | undefined
  if (process.platform === 'linux' && command.tmuxManaged === true) repairStarhiveSystemdUserUnits({ logger })
  else if (process.platform === 'win32') {
    ptyHostRecovery = createWindowsPtyHostRecoveryController({ root: command.root, logger })
    const probeMgr = new WindowsConPtySessionManager({ root: command.root, logger })
    void ensureWindowsPtyHostOnStartup({ root: command.root, logger, recovery: ptyHostRecovery, checkPtyHostReady: () => probeMgr.hasServer() })
  }
  const pendingUpdateReceipt = loadPendingUpdateReceipt(command.root)
  const broker = createBroker({
    root: command.root,
    ...(command.tmuxSocket !== undefined ? { tmuxSocket: command.tmuxSocket } : {}),
    ...(command.tmuxManaged !== undefined ? { tmuxManaged: command.tmuxManaged } : {}),
    ...(ptyHostRecovery !== undefined ? { ptyHostRecovery } : {}),
    ...(command.caFile !== undefined ? { caPath: command.caFile } : {}),
    ...(command.drainTimeoutMs !== undefined ? { updaterTimeouts: { drainMs: command.drainTimeoutMs } } : {}),
    ...(pendingUpdateReceipt !== null ? { pendingUpdateReceipt } : {}),
    mesh: {
      peerEnabled: true, webSupported: true, controlSocket: true, autoDetectTailnetProvider: true, releaseAutoCheck: true,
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
    const hardTimer = setTimeout(() => {
      logger.warn(`graceful shutdown on ${signal} timed out after 12000ms; forcing exit 1`)
      process.exit(1)
    }, 12_000)
    hardTimer.unref?.()
    try { await broker.stop() }
    catch (error) { logger.warn(`shutdown error: ${(error as Error).message}`) }
    finally { clearTimeout(hardTimer) }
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
  installStdioErrorGuards()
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

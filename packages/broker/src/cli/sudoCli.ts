import { join, resolve } from 'node:path'

import type { SudoRemoteProfile } from '@starhive/protocol'

import type { Logger } from '../log.js'
import { sendControlCommand } from '../mesh/controlSocket.js'
import {
  resolveSudodSocketPath,
  runSudoSetup,
  runSudoUninstall,
  startSudodServer,
  SudoService,
} from '../sudo/index.js'
import { DEFAULT_ROOT } from './args.js'

function resolveCliRoot(rootArg?: string): string {
  return resolve(rootArg ?? process.env['STARHIVE_ROOT'] ?? DEFAULT_ROOT)
}

/** 运行 `starhive-broker sudod [--socket <path>] [--uid <n>] [--gid <n>] [--policy <path>] [--audit <path>] [--auth-token-file <path>] [--broker-root <dir>] [--broker-home <dir>]`。 */
export async function runSudodCommand(
  argv: string[],
  logger: Logger,
): Promise<number> {
  let socketPath: string | undefined
  let allowedUid: number | undefined
  let allowedGid: number | undefined
  let policyPath: string | undefined
  let auditPath: string | undefined
  let authTokenPath: string | undefined
  let brokerRoot: string | undefined
  let brokerHome: string | undefined

  for (let i = 1; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--socket' && argv[i + 1] !== undefined) {
      socketPath = argv[++i]
    } else if (a === '--uid' && argv[i + 1] !== undefined) {
      allowedUid = Number.parseInt(argv[++i]!, 10)
    } else if (a === '--gid' && argv[i + 1] !== undefined) {
      allowedGid = Number.parseInt(argv[++i]!, 10)
    } else if (a === '--policy' && argv[i + 1] !== undefined) {
      policyPath = argv[++i]
    } else if (a === '--audit' && argv[i + 1] !== undefined) {
      auditPath = argv[++i]
    } else if (a === '--auth-token-file' && argv[i + 1] !== undefined) {
      authTokenPath = argv[++i]
    } else if (a === '--broker-root' && argv[i + 1] !== undefined) {
      brokerRoot = argv[++i]
    } else if (a === '--broker-home' && argv[i + 1] !== undefined) {
      brokerHome = argv[++i]
    } else {
      logger.error(`sudod: 未知参数 ${a ?? ''}`)
      return 2
    }
  }

  const handle = await startSudodServer({
    socketPath: resolveSudodSocketPath(socketPath),
    ...(allowedUid !== undefined && Number.isFinite(allowedUid) ? { allowedUid } : {}),
    ...(allowedGid !== undefined && Number.isFinite(allowedGid) ? { allowedGid } : {}),
    ...(policyPath !== undefined ? { policyPath } : {}),
    ...(auditPath !== undefined ? { auditPath } : {}),
    ...(authTokenPath !== undefined ? { authTokenPath } : {}),
    ...(brokerRoot !== undefined ? { brokerRoot } : {}),
    ...(brokerHome !== undefined ? { brokerHome } : {}),
    logger,
  })
  logger.info(`starhive-sudod listening on ${handle.socketPath}`)

  return await new Promise<number>(resolveExit => {
    let closing = false
    const shutdown = (): void => {
      if (closing) return
      closing = true
      void handle.close().finally(() => resolveExit(0))
    }
    process.once('SIGINT', shutdown)
    process.once('SIGTERM', shutdown)
  })
}

/** 运行 `starhive-broker sudo {status|nodes|exec|audit|setup|uninstall}`。 */
export async function runSudoCommand(
  argv: string[],
  logger: Logger,
  stdout: { write(chunk: string): unknown },
): Promise<number> {
  const sub = argv[1]
  if (sub === undefined || sub === '-h' || sub === '--help' || sub === 'help') {
    stdout.write(
      [
        'usage:',
        '  starhive-broker sudo status [--node <id|host>] [--root <dir>]',
        '  starhive-broker sudo nodes [--root <dir>]',
        '  starhive-broker sudo exec [--node <id|host>] [--cwd <dir>] [--timeout <sec>] [--reason <text>] [--json] [--root <dir>] -- <cmd> [args...]',
        '  starhive-broker sudo exec [--node <id|host>] --shell "<script>" [--cwd <dir>] [--timeout <sec>] [--reason <text>] [--json] [--root <dir>]',
        '  starhive-broker sudo audit [--node <id|host>] [--limit <n>] [--root <dir>]',
        '  sudo starhive-broker sudo setup [--allow-remote --remote-profile readonly-diag|service-ops|custom [--remote-service <unit>...]] [--local-only] [--backend auto|sudod|sudoers] [--socket <path>] [--user <user>] [--dry-run] [--root <dir>]',
        '  sudo starhive-broker sudo uninstall [--user <user>] [--dry-run] [--root <dir>]',
        '',
      ].join('\n'),
    )
    return 0
  }

  let rootArg: string | undefined
  let targetNode: string | undefined
  let cwd: string | undefined
  let timeoutSec: number | undefined
  let reason: string | undefined
  let shell: string | undefined
  let limit: number | undefined
  let asJson = false
  let allowRemote = false
  let localOnly = false
  let remoteProfile: SudoRemoteProfile | undefined
  const remoteAllowedServices: string[] = []
  let dryRun = false
  let backend: 'auto' | 'sudod' | 'sudoers' = 'auto'
  let socketPath: string | undefined
  let targetUser: string | undefined
  let execArgv: string[] | undefined

  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--') {
      execArgv = argv.slice(i + 1)
      break
    }
    if (a === '--root' && argv[i + 1] !== undefined) rootArg = argv[++i]
    else if (a === '--node' && argv[i + 1] !== undefined) targetNode = argv[++i]
    else if (a === '--cwd' && argv[i + 1] !== undefined) cwd = argv[++i]
    else if (a === '--timeout' && argv[i + 1] !== undefined) timeoutSec = Number(argv[++i])
    else if (a === '--reason' && argv[i + 1] !== undefined) reason = argv[++i]
    else if (a === '--shell' && argv[i + 1] !== undefined) shell = argv[++i]
    else if (a === '--limit' && argv[i + 1] !== undefined) limit = Number(argv[++i])
    else if (a === '--json') asJson = true
    else if (a === '--allow-remote') allowRemote = true
    else if (a === '--local-only') localOnly = true
    else if (a === '--remote-profile' && argv[i + 1] !== undefined) {
      const val = argv[++i]
      if (val === 'none' || val === 'readonly-diag' || val === 'service-ops' || val === 'custom') {
        remoteProfile = val
      } else {
        logger.error(`sudo setup: 无效的 --remote-profile 值 "${val ?? ''}"`)
        return 2
      }
    } else if (a === '--remote-service' && argv[i + 1] !== undefined) {
      const raw = argv[++i] ?? ''
      for (const item of raw.split(',').map(s => s.trim()).filter(Boolean)) {
        remoteAllowedServices.push(item)
      }
    } else if (a === '--dry-run') dryRun = true
    else if (a === '--socket' && argv[i + 1] !== undefined) socketPath = argv[++i]
    else if (a === '--user' && argv[i + 1] !== undefined) targetUser = argv[++i]
    else if (a === '--backend' && argv[i + 1] !== undefined) {
      const val = argv[++i]
      if (val === 'auto' || val === 'sudod' || val === 'sudoers') backend = val
      else {
        logger.error(`sudo setup: 无效的 --backend 值 "${val ?? ''}"`)
        return 2
      }
    } else if (sub === 'exec' && a !== undefined && !a.startsWith('-')) {
      execArgv = argv.slice(i)
      break
    } else {
      logger.error(`sudo ${sub}: 未知参数 ${a ?? ''}`)
      return 2
    }
  }

  const root = resolveCliRoot(rootArg)

  try {
    if (sub === 'setup') {
      const entryPath = process.argv[1] ?? join(root, 'current', 'main.mjs')
      const res = runSudoSetup({
        root,
        entryPath,
        backend,
        allowRemote,
        localOnly,
        ...(remoteProfile !== undefined ? { remoteProfile } : {}),
        ...(remoteAllowedServices.length > 0 ? { remoteAllowedServices } : {}),
        dryRun,
        ...(socketPath !== undefined ? { socketPath } : {}),
        ...(targetUser !== undefined ? { targetUser } : {}),
      })
      stdout.write(`${JSON.stringify(res, null, 2)}\n`)
      return 0
    }
    if (sub === 'uninstall') {
      const res = runSudoUninstall({
        root,
        dryRun,
        ...(targetUser !== undefined ? { targetUser } : {}),
      })
      stdout.write(`${JSON.stringify(res, null, 2)}\n`)
      return 0
    }

    if (sub === 'status') {
      if (targetNode === undefined) {
        try {
          const live = await sendControlCommand(root, 'sudo.status', {}, 15_000)
          stdout.write(`${JSON.stringify(live, null, 2)}\n`)
          return 0
        } catch {
          const svc = new SudoService({ root, logger })
          const local = await svc.getStatus()
          stdout.write(`${JSON.stringify(local, null, 2)}\n`)
          return 0
        }
      }
      const res = await sendControlCommand(root, 'sudo.status', { targetNode }, 20_000)
      stdout.write(`${JSON.stringify(res, null, 2)}\n`)
      return 0
    }

    if (sub === 'nodes') {
      const res = await sendControlCommand(root, 'sudo.nodes', {}, 10_000)
      stdout.write(`${JSON.stringify(res, null, 2)}\n`)
      return 0
    }

    if (sub === 'audit') {
      if (targetNode === undefined) {
        try {
          const live = await sendControlCommand(
            root,
            'sudo.audit',
            { ...(limit !== undefined ? { limit } : {}) },
            15_000,
          )
          stdout.write(`${JSON.stringify(live, null, 2)}\n`)
          return 0
        } catch {
          const svc = new SudoService({ root, logger })
          stdout.write(`${JSON.stringify(await svc.listAudit(limit), null, 2)}\n`)
          return 0
        }
      }
      const res = await sendControlCommand(
        root,
        'sudo.audit',
        { targetNode, ...(limit !== undefined ? { limit } : {}) },
        20_000,
      )
      stdout.write(`${JSON.stringify(res, null, 2)}\n`)
      return 0
    }

    if (sub === 'exec') {
      const request: Record<string, unknown> = {}
      if (execArgv !== undefined && execArgv.length > 0) request['argv'] = execArgv
      if (shell !== undefined) request['shell'] = shell
      if (cwd !== undefined) request['cwd'] = cwd
      if (timeoutSec !== undefined && Number.isFinite(timeoutSec) && timeoutSec > 0) {
        request['timeoutMs'] = Math.round(timeoutSec * 1000)
      }
      if (reason !== undefined) request['reason'] = reason
      const rpcTimeout = ((request['timeoutMs'] as number | undefined) ?? 60_000) + 20_000
      const res = (await sendControlCommand(
        root,
        'sudo.exec',
        { ...(targetNode !== undefined ? { targetNode } : {}), request },
        rpcTimeout,
      )) as { exitCode: number | null; stdout: string; stderr: string }
      if (asJson) {
        stdout.write(`${JSON.stringify(res, null, 2)}\n`)
      } else {
        if (res.stdout) stdout.write(res.stdout)
        if (res.stderr) process.stderr.write(res.stderr)
      }
      return typeof res.exitCode === 'number' ? res.exitCode : 1
    }

    logger.error(`sudo: 未知子命令 "${sub}"`)
    return 2
  } catch (error) {
    logger.error((error as Error).message)
    return 1
  }
}

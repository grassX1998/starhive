/**
 * Bootstrap client CLI (runs on the artifact's portable Node).
 *
 * Argument handling is strict and value-free: the ticket is read from argv by
 * user ruling, but it is never echoed, logged, put in the environment or
 * written to disk. `--asset-root` is supplied by install.sh.
 *
 * @module @starhive/node/bootstrap/cli
 */
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runBootstrap } from './client.js'
import { BootstrapClientError, bootstrapErrorCode } from './errors.js'
import {
  clearTombstone,
  inspectRecovery,
  resumeUninstall,
} from './recovery.js'
import { createFileLogger, resolveDataDir, type BootstrapLogger } from './state.js'

interface CliOptions {
  readonly descriptorBase64?: string
  readonly ticket?: string
  readonly assetRoot?: string
  readonly dataDir?: string
  readonly migrateInstall: boolean
  readonly repair: boolean
  readonly start: boolean
  /** Local recovery whitelist; mutually exclusive with a fresh install. */
  readonly listRecovery: boolean
  readonly resumeUninstall: boolean
  readonly clearTombstone: boolean
  readonly operationId?: string
  readonly stateRoot?: string
}

export function parseArgs(argv: readonly string[]): CliOptions {
  let descriptorBase64: string | undefined
  let ticket: string | undefined
  let assetRoot: string | undefined
  let dataDir: string | undefined
  let migrateInstall = false
  let repair = false
  let start = true
  let listRecovery = false
  let resumeUninstall = false
  let clearTombstone = false
  let operationId: string | undefined
  let stateRoot: string | undefined

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const value = (): string => {
      const next = argv[index + 1]
      if (next === undefined) throw new BootstrapClientError('INTERNAL', `missing value for ${arg}`)
      index += 1
      return next
    }
    switch (arg) {
      case '--descriptor-base64':
        descriptorBase64 = value()
        break
      case '--ticket':
        ticket = value()
        break
      case '--asset-root':
        assetRoot = value()
        break
      case '--data-dir':
        dataDir = value()
        break
      case '--migrate-install':
        migrateInstall = true
        break
      case '--repair':
        repair = true
        break
      case '--no-start':
        start = false
        break
      case '--recovery':
        listRecovery = true
        break
      case '--resume-uninstall':
        resumeUninstall = true
        break
      case '--clear-tombstone':
        clearTombstone = true
        break
      case '--operation-id':
        operationId = value()
        break
      case '--state-root':
        stateRoot = value()
        break
      case '--help':
      case '-h':
        throw new BootstrapClientError(
          'INTERNAL',
          'usage: bootstrap --descriptor-base64 <base64> --ticket <token> [--asset-root <dir>] [--no-start] [--migrate-install] [--repair] | --recovery | --resume-uninstall [--operation-id <id>] | --clear-tombstone --operation-id <id>',
        )
      default:
        throw new BootstrapClientError('INTERNAL', `unknown argument: ${arg}`)
    }
  }
  const recoveryMode = listRecovery || resumeUninstall || clearTombstone
  if (descriptorBase64 === undefined && !recoveryMode) {
    throw new BootstrapClientError('INTERNAL', 'missing --descriptor-base64')
  }
  if (clearTombstone && operationId === undefined) {
    throw new BootstrapClientError('INTERNAL', '--clear-tombstone requires --operation-id')
  }
  return {
    ...(descriptorBase64 === undefined ? {} : { descriptorBase64 }),
    ...(ticket === undefined ? {} : { ticket }),
    ...(assetRoot === undefined ? {} : { assetRoot }),
    ...(dataDir === undefined ? {} : { dataDir }),
    migrateInstall,
    repair,
    start,
    listRecovery,
    resumeUninstall,
    clearTombstone,
    ...(operationId === undefined ? {} : { operationId }),
    ...(stateRoot === undefined ? {} : { stateRoot }),
  }
}

function defaultAssetRoot(): string | undefined {
  // Built layout: <artifact>/bootstrap/bootstrap.mjs.
  const here = dirname(fileURLToPath(import.meta.url))
  const candidate = resolve(here, '..')
  return existsSync(join(candidate, 'assets', 'boot.sh')) ? candidate : undefined
}

function loggerFor(dataDir: string): BootstrapLogger {
  return createFileLogger(join(dataDir, 'logs', 'bootstrap.log'))
}

/** Stable `code: message` on stderr; never prints argv values. */
export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(
      'usage: bootstrap --descriptor-base64 <base64> --ticket <token> [--asset-root <dir>] [--no-start] [--migrate-install] [--repair] | --recovery | --resume-uninstall [--operation-id <id>] | --clear-tombstone --operation-id <id>\n',
    )
    return 0
  }
  let dataDir: string | undefined
  try {
    const options = parseArgs(argv)
    dataDir = resolveDataDir(options.dataDir)
    if (options.listRecovery) {
      const inspection = inspectRecovery({
        dataDir,
        ...(options.stateRoot === undefined ? {} : { stateRoot: options.stateRoot }),
      })
      process.stdout.write(`${JSON.stringify(inspection, null, 2)}\n`)
      return 0
    }
    if (options.resumeUninstall) {
      const result = await resumeUninstall({
        dataDir,
        ...(options.stateRoot === undefined ? {} : { stateRoot: options.stateRoot }),
        ...(options.operationId === undefined ? {} : { operationId: options.operationId }),
        logger: loggerFor(dataDir),
      })
      process.stdout.write(`resume-uninstall: ${result.ok ? 'completed' : 'needs-attention'}\n`)
      return result.ok ? 0 : 1
    }
    if (options.clearTombstone) {
      clearTombstone({
        ...(options.stateRoot === undefined ? {} : { stateRoot: options.stateRoot }),
        operationId: options.operationId!,
      })
      process.stdout.write('tombstone cleared; business is not restored\n')
      return 0
    }
    const assetRoot = options.assetRoot ?? defaultAssetRoot()
    await runBootstrap({
      descriptorBase64: options.descriptorBase64!,
      ...(options.ticket === undefined ? {} : { ticket: options.ticket }),
      ...(options.dataDir === undefined ? {} : { dataDir: options.dataDir }),
      ...(assetRoot === undefined ? {} : { assetRoot }),
      migrateInstall: options.migrateInstall,
      repair: options.repair,
      start: options.start,
      logger: loggerFor(dataDir),
    })
    return 0
  } catch (error) {
    const code = bootstrapErrorCode(error)
    const message = error instanceof Error ? error.message : 'bootstrap failed'
    process.stderr.write(`starhive-bootstrap: ${code}: ${message}\n`)
    // Only append to an existing install log: never create the slot early.
    if (dataDir !== undefined && existsSync(join(dataDir, 'install-owner'))) {
      try {
        loggerFor(dataDir).error('bootstrap failed', { code })
      } catch {
        // Logging must never mask the original failure.
      }
    }
    return 1
  }
}

if (process.argv[1] !== undefined && process.argv[1] === fileURLToPath(import.meta.url)) {
  void main().then((code) => {
    process.exitCode = code
  })
}

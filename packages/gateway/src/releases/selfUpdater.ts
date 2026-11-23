import { spawn } from 'node:child_process'
import { copyFileSync, existsSync, readdirSync, rmSync, statSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import {
  getCurrentRef,
  prepareSwitch,
  readLastResult,
  releasePath,
  releasesDir,
  stateDir,
  switchCurrent,
  writeTxn,
  type UpdateTxn,
} from '@starhive/launcher/txn'
import type { UpdateRecord, UpdateStatus } from '@starhive/protocol'
import { extractTarGzStrict } from '@starhive/release'

import type { Store } from '../store.js'
import { nowIso, type Clock, type Logger } from '../types.js'
import { ReleasesError, assertSafeVersion, type StoredArtifact } from './paths.js'

export interface GatewaySelfUpdaterTimeouts {
  selfCheckTimeoutMs: number
  gatewayConfirmPollMs: number
  gatewayConfirmTimeoutMs: number
  snapshotKeep: number
}

export interface GatewaySelfUpdaterDeps {
  root: string
  store: Store
  clock: Clock
  logger: Logger
  timeouts: GatewaySelfUpdaterTimeouts
  emit: (updateId: string) => UpdateRecord
  failUpdate: (updateId: string, status: UpdateStatus, detail: string) => void
}

/**
 * Gateway 自升级状态机：解压/校验/DB 快照/`--selfcheck`/切链/`exit(75)` 与启动后事务对账。
 */
export class GatewaySelfUpdater {
  private maintenance = false
  private closing = false
  private ready = false
  private pendingTxnUpdateId: string | undefined
  private confirmPollTimer: NodeJS.Timeout | undefined
  private confirmDeadline = 0

  constructor(private readonly deps: GatewaySelfUpdaterDeps) {}

  isMaintenance(): boolean {
    return this.maintenance
  }

  /** 读上一次自升级事务结果，回填 updates 行（新版本启动时调用）。 */
  reconcileStartup(): void {
    let txn: UpdateTxn | null
    try {
      txn = readLastResult(this.deps.root)
    } catch (error) {
      this.deps.logger.warn(`cannot read update transaction: ${String(error)}`)
      return
    }
    this.reconcileTxn(txn, 'startup')
  }

  /** 监听完成且 ready 已上报后调用；launcher 会在 ready 后写 committed。 */
  markReady(): void {
    this.ready = true
    if (this.pendingTxnUpdateId !== undefined) this.scheduleConfirmPoll()
  }

  close(): void {
    this.closing = true
    if (this.confirmPollTimer !== undefined) clearTimeout(this.confirmPollTimer)
    this.confirmPollTimer = undefined
  }

  startUpgrade(updateId: string, artifact: StoredArtifact): void {
    void this.runGatewayUpgrade(updateId, artifact).catch(error => {
      this.deps.logger.error(`gateway update ${updateId} failed: ${String(error)}`)
      this.deps.failUpdate(updateId, 'failed', error instanceof Error ? error.message : String(error))
      this.maintenance = false
    })
  }

  private async runGatewayUpgrade(updateId: string, artifact: StoredArtifact): Promise<void> {
    const root = this.deps.root
    const version = artifact.version
    assertSafeVersion(version)
    const toRef = `releases/${version}`
    const targetDir = releasePath(root, toRef)
    const fromRef = getCurrentRef(root)
    if (fromRef === null) {
      throw new ReleasesError(
        'CONFLICT',
        'gateway is not running under the launcher (current missing)',
      )
    }

    this.deps.store.updateUpdate(updateId, { status: 'running', phase: 'prepared' })
    this.deps.emit(updateId)

    await mkdir(releasesDir(root), { recursive: true })
    await this.materializeRelease(targetDir, toRef, artifact)

    prepareSwitch({
      root,
      from: fromRef,
      to: toRef,
      txnId: updateId,
      meta: { updateId, version, kind: 'gateway' },
    })

    // 维护态：写类 API 503，broker 帧不再落库，直到本进程退出。
    this.maintenance = true
    this.deps.store.updateUpdate(updateId, { phase: 'preparing' })
    this.deps.emit(updateId)

    const prepared = readLastResult(root)
    try {
      const snapshot = join(stateDir(root), `db.pre-${updateId}.sqlite`)
      rmSync(snapshot, { force: true })
      this.deps.store.vacuumInto(snapshot)
      this.pruneSnapshots(snapshot)

      const selfCheckDb = join(stateDir(root), `db.selfcheck-${updateId}.sqlite`)
      copyFileSync(snapshot, selfCheckDb)
      this.deps.store.updateUpdate(updateId, { phase: 'confirming' })
      this.deps.emit(updateId)
      try {
        await this.runSelfCheck(join(targetDir, 'main.mjs'), selfCheckDb)
      } finally {
        rmSync(selfCheckDb, { force: true })
        rmSync(`${selfCheckDb}-wal`, { force: true })
        rmSync(`${selfCheckDb}-shm`, { force: true })
      }
    } catch (error) {
      // 未切链：把 prepared 事务收尾为 rolled_back，避免 launcher 下次启动时误做回滚。
      if (prepared !== null) {
        writeTxn(root, {
          ...prepared,
          phase: 'rolled_back',
          reason: `selfcheck_failed: ${error instanceof Error ? error.message : String(error)}`,
        })
      }
      throw error
    }

    this.deps.store.updateUpdate(updateId, { phase: 'switching' })
    this.deps.emit(updateId)
    switchCurrent({
      root,
      from: fromRef,
      to: toRef,
      txnId: updateId,
      meta: { updateId, version, kind: 'gateway' },
    })
    this.deps.logger.info(`gateway switched to ${toRef}; exiting 75 for launcher`)
    process.exit(75)
  }

  /**
   * 把 gateway 制品解压到 `<root>/releases/<version>`。
   *
   * install-hub 会先把同版本制品解压到 releases/<version>，再交给 launcher；
   * 因此目录已存在时若内容与制品一致（manifest.json 与已验签制品的原始 manifest
   * 逐字节相同，且 main.mjs 存在），视为已安装并继续，避免一键更新因目录已存在
   * 而失败。内容不一致时仍然拒绝。解压顺序保持「先解压、最后写 manifest.json」，
   * 所以缺 manifest 的目录一定是未完成的解压，不会被误当成已安装。
   */
  private async materializeRelease(
    targetDir: string,
    toRef: string,
    artifact: StoredArtifact,
  ): Promise<void> {
    const manifestBytes = await readFile(artifact.manifestPath)
    if (existsSync(targetDir)) {
      let existingManifest: Buffer
      try {
        existingManifest = await readFile(join(targetDir, 'manifest.json'))
      } catch {
        throw new ReleasesError(
          'CONFLICT',
          `release directory already exists without a readable manifest.json: ${toRef}`,
        )
      }
      if (!existingManifest.equals(manifestBytes) || !existsSync(join(targetDir, 'main.mjs'))) {
        throw new ReleasesError(
          'CONFLICT',
          `release directory already exists with different contents: ${toRef}`,
        )
      }
      this.deps.logger.info(
        `release ${toRef} already matches ${artifact.name}@${artifact.version}; reusing it`,
      )
      return
    }
    await extractTarGzStrict({ archive: artifact.tgzPath, destDir: targetDir })
    await writeFile(join(targetDir, 'manifest.json'), manifestBytes, { mode: 0o600 })
  }

  private runSelfCheck(entry: string, dbPath: string): Promise<void> {
    return new Promise((resolveCheck, rejectCheck) => {
      const child = spawn(process.execPath, [entry, '--selfcheck', '--db', dbPath], {
        cwd: this.deps.root,
        env: { ...process.env, STARHIVE_ROOT: this.deps.root },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let stderr = ''
      child.stderr?.on('data', chunk => {
        stderr += String(chunk)
      })
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        rejectCheck(
          new ReleasesError(
            'TIMEOUT',
            `selfcheck timed out after ${this.deps.timeouts.selfCheckTimeoutMs}ms`,
          ),
        )
      }, this.deps.timeouts.selfCheckTimeoutMs)
      timer.unref()
      child.on('error', error => {
        clearTimeout(timer)
        rejectCheck(
          new ReleasesError('INTERNAL', `selfcheck failed to start: ${String(error)}`),
        )
      })
      child.on('exit', code => {
        clearTimeout(timer)
        if (code === 0) {
          resolveCheck()
          return
        }
        rejectCheck(
          new ReleasesError(
            'BAD_REQUEST',
            `selfcheck exited with ${String(code)}${stderr === '' ? '' : `: ${stderr.trim()}`}`,
          ),
        )
      })
    })
  }

  private pruneSnapshots(keepPath: string): void {
    const dir = stateDir(this.deps.root)
    let names: string[]
    try {
      names = readdirSync(dir).filter(
        name => name.startsWith('db.pre-') && name.endsWith('.sqlite'),
      )
    } catch {
      return
    }
    const files = names
      .map(name => join(dir, name))
      .map(path => ({ path, mtime: statSync(path).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime)
    const keep = new Set(
      files.slice(0, Math.max(1, this.deps.timeouts.snapshotKeep)).map(file => file.path),
    )
    keep.add(keepPath)
    for (const file of files) {
      if (keep.has(file.path)) continue
      rmSync(file.path, { force: true })
    }
  }

  private reconcileTxn(txn: UpdateTxn | null, reason: string): void {
    if (txn === null) return
    const updateId = typeof txn.meta?.updateId === 'string' ? txn.meta.updateId : undefined
    if (updateId === undefined) return
    const row = this.deps.store.getUpdate(updateId)
    if (row === undefined) return

    if (txn.phase === 'committed') {
      this.applyTxnResult(updateId, 'succeeded', `gateway ${reason}: committed`)
      return
    }
    if (txn.phase === 'rolled_back') {
      this.applyTxnResult(updateId, 'rolled_back', `gateway ${reason}: rolled_back`)
      return
    }
    if (txn.phase === 'halted') {
      this.applyTxnResult(updateId, 'halted', `gateway ${reason}: halted`)
      return
    }
    // prepared/switched/confirming：候选版本已交给 launcher，等待 committed。
    this.pendingTxnUpdateId = updateId
    this.confirmDeadline = this.deps.clock() + this.deps.timeouts.gatewayConfirmTimeoutMs
    if (this.ready) this.scheduleConfirmPoll()
  }

  private applyTxnResult(updateId: string, status: UpdateStatus, detail: string): void {
    const row = this.deps.store.getUpdate(updateId)
    if (row === undefined) return
    if (
      row.status === 'succeeded' ||
      row.status === 'failed' ||
      row.status === 'rolled_back' ||
      row.status === 'halted'
    ) {
      return
    }
    this.deps.store.updateUpdate(updateId, {
      status,
      detail,
      finishedAt: nowIso(this.deps.clock),
    })
    this.deps.emit(updateId)
  }

  private scheduleConfirmPoll(): void {
    if (this.closing || this.pendingTxnUpdateId === undefined) return
    if (this.confirmPollTimer !== undefined) return
    this.confirmPollTimer = setTimeout(() => {
      this.confirmPollTimer = undefined
      if (this.closing || this.pendingTxnUpdateId === undefined) return
      let txn: UpdateTxn | null
      try {
        txn = readLastResult(this.deps.root)
      } catch (error) {
        this.deps.logger.warn(`cannot read update transaction while confirming: ${String(error)}`)
        return
      }
      this.pendingTxnUpdateId = undefined
      this.reconcileTxn(txn, 'confirm')
      if (this.pendingTxnUpdateId !== undefined && this.deps.clock() < this.confirmDeadline) {
        this.scheduleConfirmPoll()
      }
    }, Math.max(10, this.deps.timeouts.gatewayConfirmPollMs))
    this.confirmPollTimer.unref()
  }
}

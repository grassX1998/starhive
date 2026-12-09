import { chmodSync, mkdirSync } from 'node:fs'
import { rename, rm } from 'node:fs/promises'
import { dirname } from 'node:path'

import { atomicWriteFile as durableAtomicWrite } from '@starhive/launcher/txn'

/**
 * 持久化原子写文件（temp → fsync → rename → fsyncDir），并显式 chmod 消除 umask 影响。
 */
export function atomicWriteFileSync(
  filePath: string,
  data: string | Uint8Array,
  mode = 0o600,
): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
  durableAtomicWrite(filePath, data, { mode })
  try {
    chmodSync(filePath, mode)
  } catch {
    // 非 POSIX 文件系统忽略 chmod
  }
}

/** 原子写入格式化 JSON（尾随换行）。 */
export function atomicWriteJsonSync(filePath: string, value: unknown, mode = 0o600): void {
  atomicWriteFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, mode)
}

/**
 * 安全替换目录（先将旧目录改名备份为 backupDir，再将 tmpDir 移入 finalDir；
 * 若移入失败自动回滚恢复旧目录，成功后由调用方在指针发布完毕后调用 cleanup 删除备份）。
 */
export async function replaceDirectorySafely(
  tmpDir: string,
  finalDir: string,
  backupDir: string,
  onReplaced?: () => Promise<void>,
): Promise<void> {
  let backedUp = false
  try {
    await rename(finalDir, backupDir)
    backedUp = true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  try {
    await rename(tmpDir, finalDir)
  } catch (error) {
    if (backedUp) {
      await rename(backupDir, finalDir).catch(() => undefined)
    }
    throw error
  }
  if (onReplaced !== undefined) {
    try {
      await onReplaced()
    } catch (error) {
      await rm(finalDir, { recursive: true, force: true }).catch(() => undefined)
      if (backedUp) {
        await rename(backupDir, finalDir).catch(() => undefined)
      }
      throw error
    }
  }
  if (backedUp) {
    await rm(backupDir, { recursive: true, force: true }).catch(() => undefined)
  }
}

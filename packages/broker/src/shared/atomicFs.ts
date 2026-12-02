import { chmodSync, mkdirSync } from 'node:fs'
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

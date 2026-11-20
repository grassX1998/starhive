/**
 * `scripts/install-hub.mjs` 中可供测试调用的导出。
 * 脚本本身是纯 JS；这里只声明测试用到的接口，避免测试文件被隐式 any 卡住。
 */
export interface InstallTxnRecord {
  [key: string]: unknown
  phase: string
}

export function readInstallTxn(root: string): InstallTxnRecord | null
export function assertSwitchSafe(txn: InstallTxnRecord | null): void
export function switchCurrentToRelease(root: string, version: string): string

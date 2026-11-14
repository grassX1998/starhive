/** release 工具的错误码全集；gateway/broker 可据此区分拒绝原因。 */
export const RELEASE_ERROR_CODES = [
  /** 归档条目路径或类型不安全（绝对路径、`..`、symlink、设备文件等）。 */
  'UNSAFE_ENTRY',
  /** 超出打包/解包限额（条目数、总字节、单文件，或 ustar 字段装不下）。 */
  'LIMIT_EXCEEDED',
  /** manifest 签名不匹配任何受信公钥。 */
  'BAD_SIGNATURE',
  /** tgz 的 sha256 与 manifest 不一致。 */
  'DIGEST_MISMATCH',
  /** manifest 结构不符合 `artifactManifestSchema`，或不是合法 JSON/UTF-8。 */
  'BAD_MANIFEST',
  /** 目标目录已存在（严格解包拒绝覆盖）。 */
  'DEST_EXISTS',
  /** tar/gzip 数据损坏或被截断。 */
  'ARCHIVE_CORRUPT',
  /** 签名私钥/受信公钥不可用或不是 ed25519。 */
  'BAD_KEY',
  /** 其他文件系统读写失败。 */
  'IO_ERROR',
] as const

export type ReleaseErrorCode = (typeof RELEASE_ERROR_CODES)[number]

/** 带机器可判错误码的 release 错误；错误信息不含私钥/签名内容。 */
export class ReleaseError extends Error {
  readonly code: ReleaseErrorCode

  constructor(code: ReleaseErrorCode, message: string) {
    super(message)
    this.name = 'ReleaseError'
    this.code = code
  }
}

export function isReleaseError(value: unknown): value is ReleaseError {
  return value instanceof ReleaseError
}

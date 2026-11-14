import { chmod, mkdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { atomicWriteFile } from '@starhive/launcher/txn'
import { fingerprintPublicKey } from '@starhive/release'

/**
 * 受信发布者公钥列表：`<root>/state/trust.json`，内容为 PEM 字符串数组。
 *
 * 只保存公钥；私钥永远留在构建机。`trust add` 与 enroll `--trust` 都按
 * 指纹去重，写入走 launcher txn 库的原子写（临时文件 → fsync → rename）。
 */
export function trustPath(root: string): string {
  return join(root, 'state', 'trust.json')
}

/** 读取受信公钥。文件不存在返回空数组；格式错误或含非字符串项时抛错。 */
export async function readTrustKeys(root: string): Promise<string[]> {
  let raw: string
  try {
    raw = await readFile(trustPath(root), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw new Error(`cannot read trust file ${trustPath(root)}: ${(error as Error).message}`)
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  } catch {
    throw new Error(`trust file is not valid JSON: ${trustPath(root)}`)
  }
  if (!Array.isArray(parsed) || !parsed.every(entry => typeof entry === 'string')) {
    throw new Error(`trust file must be an array of PEM strings: ${trustPath(root)}`)
  }
  return parsed
}

export interface AddTrustKeyResult {
  added: boolean
  fingerprint: string
}

/**
 * 追加一个受信公钥（PEM）。密钥必须是合法的 ed25519 公钥；已存在同指纹则
 * 不重复写入。返回本次是否新增以及指纹。
 */
export async function addTrustKey(root: string, publicKeyPem: string): Promise<AddTrustKeyResult> {
  let fingerprint: string
  try {
    fingerprint = fingerprintPublicKey(publicKeyPem)
  } catch (error) {
    throw new Error(`invalid public key: ${(error as Error).message}`)
  }

  const keys = await readTrustKeys(root)
  const known = new Set(keys.map(key => fingerprintPublicKey(key)))
  if (known.has(fingerprint)) return { added: false, fingerprint }

  keys.push(publicKeyPem.trim().endsWith('\n') ? publicKeyPem.trim() : `${publicKeyPem.trim()}\n`)
  const dir = dirname(trustPath(root))
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await chmod(dir, 0o700)
  atomicWriteFile(trustPath(root), `${JSON.stringify(keys, null, 2)}\n`, { mode: 0o600 })
  return { added: true, fingerprint }
}

/** 从 PEM 文件导入公钥。 */
export async function addTrustKeyFile(root: string, keyFile: string): Promise<AddTrustKeyResult> {
  const pem = await readFile(keyFile, 'utf8')
  return addTrustKey(root, pem)
}

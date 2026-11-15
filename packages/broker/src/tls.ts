import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

/** 设备侧钉扎的 gateway CA 证书；enroll --ca 成功后写入。 */
export function gatewayCaPath(root: string): string {
  return join(root, 'state', 'gateway-ca.pem')
}

export interface GatewayCaOptions {
  /** broker root；不传 caPath 时读取 `<root>/state/gateway-ca.pem`。 */
  root?: string
  /** 显式 CA 文件路径（测试/嵌入式使用）。 */
  caPath?: string
}

/**
 * 读取 gateway CA PEM。文件不存在返回 null（由调用方决定是否接受系统 CA）；
 * 其他读取错误向上抛，避免把权限/损坏问题静默成「没有 CA」。
 */
export async function loadGatewayCa(options: GatewayCaOptions = {}): Promise<string | null> {
  const path =
    options.caPath ?? (options.root !== undefined ? gatewayCaPath(options.root) : undefined)
  if (path === undefined) return null
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

/** gateway 地址是否走 TLS（https / wss）。 */
export function isSecureGatewayUrl(gatewayUrl: string): boolean {
  try {
    const protocol = new URL(gatewayUrl).protocol
    return protocol === 'https:' || protocol === 'wss:'
  } catch {
    return false
  }
}

/**
 * 严格 TLS 选项：始终 `rejectUnauthorized: true`，传入 CA 时只信任该 CA。
 * 传 null 表示未钉扎 CA，仍使用系统 CA 严格校验（绝不降级成不校验）。
 */
export function strictTlsOptions(ca: string | null): {
  rejectUnauthorized: true
  ca?: string
} {
  return {
    rejectUnauthorized: true,
    ...(ca !== null ? { ca } : {}),
  }
}

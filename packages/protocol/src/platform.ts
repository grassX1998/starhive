/**
 * 具体设备平台（引擎制品与设备平台共用这一份定义）。
 * 新增平台时只改这里；`ARTIFACT_PLATFORMS` 在其上追加 `any`。
 */
export const DEVICE_PLATFORMS = ['linux-x64', 'darwin-arm64', 'darwin-x64', 'win32-x64'] as const

export type DevicePlatform = (typeof DEVICE_PLATFORMS)[number]

/**
 * 制品平台标识（Node 风格）。设备平台由 hello 的 os/arch 推出；
 * launcher 是纯 JS，制品可标记为 `any`。
 */
export const ARTIFACT_PLATFORMS = [...DEVICE_PLATFORMS, 'any'] as const

export type ArtifactPlatform = (typeof ARTIFACT_PLATFORMS)[number]

export const ANY_PLATFORM: ArtifactPlatform = 'any'

/** 下载接口不带平台参数时的默认值：兼容旧 install.sh 与旧 broker。 */
export const DEFAULT_ARTIFACT_PLATFORM: DevicePlatform = 'linux-x64'

const OS_ALIASES: Record<string, string> = {
  linux: 'linux',
  darwin: 'darwin',
  macos: 'darwin',
  mac: 'darwin',
  win32: 'win32',
  windows: 'win32',
  win: 'win32',
}

const ARCH_ALIASES: Record<string, string> = {
  x64: 'x64',
  amd64: 'x64',
  x86_64: 'x64',
  arm64: 'arm64',
  aarch64: 'arm64',
}

export function isArtifactPlatform(value: string): value is ArtifactPlatform {
  return (ARTIFACT_PLATFORMS as readonly string[]).includes(value)
}

export function isDevicePlatform(value: string): value is DevicePlatform {
  return value !== ANY_PLATFORM && isArtifactPlatform(value)
}

/**
 * 由设备的 `os`/`arch`（process.platform / process.arch 或 uname 结果）推出平台标识。
 * 未知组合返回 undefined：未知平台没有任何可用制品。
 */
export function normalizePlatform(os: string, arch: string): DevicePlatform | undefined {
  const osKey = OS_ALIASES[os.trim().toLowerCase()]
  const archKey = ARCH_ALIASES[arch.trim().toLowerCase()]
  if (osKey === undefined || archKey === undefined) return undefined
  const platform = `${osKey}-${archKey}`
  return isDevicePlatform(platform) ? platform : undefined
}

/**
 * 制品平台是否适用于目标设备平台。
 * `allowAny` 只给 launcher 用：launcher 制品可标记 `any`；
 * 旧 Linux launcher 制品（linux-x64）用精确匹配继续兼容 Linux 设备。
 */
export function platformMatches(
  artifactPlatform: string,
  devicePlatform: string | undefined,
  options: { allowAny?: boolean } = {},
): boolean {
  if (devicePlatform === undefined || devicePlatform === '') return false
  if (artifactPlatform === devicePlatform) return true
  return options.allowAny === true && artifactPlatform === ANY_PLATFORM
}

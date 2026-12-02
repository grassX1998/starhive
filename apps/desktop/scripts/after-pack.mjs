import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

/**
 * electron-builder `afterPack` 钩子：
 * 当以无 Apple 开发者证书模式（`--unsigned` / 未配置 `CSC_LINK`）构建 macOS 应用时，
 * 显式对打包后的 `.app` 执行干净的 ad-hoc 签名（`codesign --force --deep --sign -`），
 * 避免 electron-builder 改写 Info.plist/资源后残留失效签名导致 Apple Silicon 拒绝启动。
 */
export default async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') return
  const hasSigningCert =
    typeof process.env.CSC_LINK === 'string' &&
    process.env.CSC_LINK.trim().length > 0 &&
    process.env.CSC_IDENTITY_AUTO_DISCOVERY !== 'false'
  if (hasSigningCert) return

  const productFilename = context.packager?.appInfo?.productFilename ?? 'Starhive'
  const appPath = join(context.appOutDir, `${productFilename}.app`)
  if (!existsSync(appPath)) return

  execFileSync('codesign', ['--force', '--deep', '--sign', '-', appPath], {
    stdio: 'inherit',
  })
}

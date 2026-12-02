#!/usr/bin/env node
/**
 * 将 `packages/web/dist` 同步到 Android 打包目录（`apps/android/dist-web` 与 Gradle `assets/public`）。
 * 同时校验 `index.html` 存在且移动端入口未静态引入 `monaco-editor`。
 */
import { existsSync } from 'node:fs'
import { cp, mkdir, readFile, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const androidAppDir = resolve(scriptDir, '..')
const repoRoot = resolve(androidAppDir, '../..')

export async function syncAndroidWebAssets(options = {}) {
  const srcDir = resolve(options.srcDir ?? join(repoRoot, 'packages/web/dist'))
  const distWebDir = resolve(options.distWebDir ?? join(androidAppDir, 'dist-web'))
  const assetsPublicDir = resolve(
    options.assetsPublicDir ?? join(androidAppDir, 'android/app/src/main/assets/public'),
  )

  const indexPath = join(srcDir, 'index.html')
  if (!existsSync(indexPath)) {
    throw new Error(`Missing built web entry: ${indexPath}. Run pnpm --filter @starhive/web build first.`)
  }
  const indexHtml = await readFile(indexPath, 'utf8')
  if (/monaco-editor/i.test(indexHtml)) {
    throw new Error('Android web entry index.html must not eagerly preload monaco-editor')
  }

  // Android AAPT2 AssetMerger strips `.gz`/`.br` suffixes when detecting duplicate assets
  // (e.g. `index.html` vs `index.html.gz` -> Duplicate resources), and APK already ZIP-compresses assets.
  const copyFilter = src => !/\.(?:gz|br)$/i.test(src)

  for (const dest of [distWebDir, assetsPublicDir]) {
    await rm(dest, { recursive: true, force: true })
    await mkdir(dest, { recursive: true })
    await cp(srcDir, dest, { recursive: true, dereference: true, filter: copyFilter })
  }

  return { srcDir, distWebDir, assetsPublicDir }
}

const isCli =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))

if (isCli) {
  const result = await syncAndroidWebAssets()
  process.stdout.write(
    `[android-sync] synced ${result.srcDir} -> ${result.distWebDir} & ${result.assetsPublicDir}\n`,
  )
}

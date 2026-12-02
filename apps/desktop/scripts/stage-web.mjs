#!/usr/bin/env node
/**
 * 将 `packages/web/dist` 静态产物同步至 `apps/desktop/resources/web`。
 */
import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const DESKTOP_DIR = resolve(HERE, '..')
const REPO_ROOT = resolve(DESKTOP_DIR, '..', '..')

export function stageDesktopWeb(options = {}) {
  const srcDir = options.srcDir ?? join(REPO_ROOT, 'packages', 'web', 'dist')
  const destDir = options.destDir ?? join(DESKTOP_DIR, 'resources', 'web')
  if (!existsSync(join(srcDir, 'index.html'))) {
    throw new Error(`missing @starhive/web build output at ${srcDir}; run pnpm --filter @starhive/web build first`)
  }
  rmSync(destDir, { recursive: true, force: true })
  mkdirSync(destDir, { recursive: true })
  cpSync(srcDir, destDir, { recursive: true })
  return { srcDir, destDir }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const res = stageDesktopWeb()
  process.stdout.write(`Staged web assets: ${res.srcDir} -> ${res.destDir}\n`)
}

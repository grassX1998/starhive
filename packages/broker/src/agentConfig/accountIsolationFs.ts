import { chmod, copyFile, cp, lstat, readdir, readlink, stat, symlink, unlink } from 'node:fs/promises'
import { join, resolve as resolvePath } from 'node:path'

import {
  assertValidAccountId,
  ensurePrivateDirNoFollow,
} from '../accounts/store.js'

export async function isRegularNonEmptyFile(filePath: string): Promise<boolean> {
  const st = await stat(filePath).catch(() => null)
  return st !== null && st.isFile() && st.size > 0
}

export async function isExistingDirectory(dirPath: string): Promise<boolean> {
  const st = await stat(dirPath).catch(() => null)
  return st !== null && st.isDirectory()
}

export async function hasAgyCredentialsInGeminiDir(geminiDir: string): Promise<boolean> {
  for (const candidate of [
    join(geminiDir, 'antigravity-cli', 'antigravity-oauth-token'),
    join(geminiDir, 'oauth_creds.json'),
    join(geminiDir, 'google_accounts.json'),
  ]) {
    if (await isRegularNonEmptyFile(candidate)) return true
  }
  return false
}

async function ensureLinkedEntry(
  sourcePath: string,
  linkPath: string,
  isDirectory: boolean,
): Promise<void> {
  const existing = await lstat(linkPath).catch(err => {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  })
  if (existing !== null) {
    if (existing.isSymbolicLink()) {
      const currentTarget = await readlink(linkPath).catch(() => null)
      if (currentTarget === sourcePath) return
      await unlink(linkPath).catch(() => undefined)
    } else {
      return
    }
  }
  try {
    await symlink(
      sourcePath,
      linkPath,
      isDirectory && process.platform === 'win32' ? 'junction' : undefined,
    )
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return
    if (isDirectory) {
      await cp(sourcePath, linkPath, { recursive: true, force: true })
    } else {
      await copyFile(sourcePath, linkPath)
    }
  }
}

async function syncAccountAuthLink(authJsonPath: string, linkPath: string): Promise<void> {
  const hasSource = await isRegularNonEmptyFile(authJsonPath)
  const existing = await lstat(linkPath).catch(err => {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  })
  if (!hasSource) {
    if (existing?.isSymbolicLink()) await unlink(linkPath).catch(() => undefined)
    return
  }
  if (existing !== null) {
    if (existing.isSymbolicLink()) {
      const currentTarget = await readlink(linkPath).catch(() => null)
      if (currentTarget === authJsonPath) return
      await unlink(linkPath).catch(() => undefined)
    } else if (existing.isFile()) {
      await unlink(linkPath).catch(() => undefined)
    }
  }
  try {
    await symlink(authJsonPath, linkPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return
    await copyFile(authJsonPath, linkPath)
    await chmod(linkPath, 0o600).catch(() => undefined)
  }
}

/**
 * 按 `(configRev, accountId)` 物化独立的 `CODEX_HOME`（`<rev>/codex-homes/<accountId>/`）：
 * - 软链共享的 `config.toml`、`instructions.md`、`.agents`、`model-catalog.json`（跳过 `auth.json`）；
 * - 独立软链该账号对应的 `auth.json`，保证多账号并发互不污染。
 */
export async function materializeCodexAccountHome(input: {
  revDir: string
  baseConfigDir: string
  accountId: string
  authJsonPath: string
}): Promise<string> {
  const validId = assertValidAccountId(input.accountId)
  const codexHomesRoot = join(resolvePath(input.revDir), 'codex-homes')
  const targetHome = join(codexHomesRoot, validId)
  await ensurePrivateDirNoFollow(codexHomesRoot, targetHome)

  const entries = await readdir(input.baseConfigDir, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    if (entry.name === 'auth.json') continue
    const src = join(input.baseConfigDir, entry.name)
    const dst = join(targetHome, entry.name)
    const isDir = entry.isDirectory()
    if (!isDir && !entry.isFile() && !entry.isSymbolicLink()) continue
    await ensureLinkedEntry(src, dst, isDir)
  }

  await syncAccountAuthLink(resolvePath(input.authJsonPath), join(targetHome, 'auth.json'))
  return targetHome
}

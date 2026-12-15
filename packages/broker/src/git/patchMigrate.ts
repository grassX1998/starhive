import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'

import { GitError } from './env.js'
import type { GitChange } from './parser.js'
import type { GitExecOptions } from './worktreeOps.js'

export interface GitDirtyInspection {
  dirty: boolean
  dirtyFiles: number
  samplePaths: string[]
}

export interface GitMigrateUncommittedInput {
  sourceRoot: string
  targetWorktreePath: string
}

export interface GitMigrateUncommittedResult {
  migratedFiles: number
}

export interface GitPatchMigrateDeps {
  resolveRoot: (input: string, opts?: { forbidAncestors?: boolean }) => Promise<string>
  resolveRepoTopLevel: (root: string) => Promise<string>
  resolveRepoLockKey: (root: string) => Promise<string>
  serialize: <T>(root: string, task: () => Promise<T>) => Promise<T>
  execGit: (
    root: string,
    args: string[],
    exec?: GitExecOptions,
  ) => Promise<{ stdout: Buffer; stderr: string }>
  execGitWithStatus: (
    root: string,
    args: string[],
    exec?: GitExecOptions,
  ) => Promise<{ stdout: Buffer; stderr: string; exitCode: number | null }>
  readStatus: (
    root: string,
    untrackedMode: 'all' | 'normal',
  ) => Promise<{ branch: string | null; changes: GitChange[] }>
}

function isWithinRoot(target: string, root: string): boolean {
  const rel = relative(root, target)
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel)
}

export function createGitPatchMigrateOps(deps: GitPatchMigrateDeps) {
  /** 检查主目录是否存在未提交改动（含已暂存、未暂存与未跟踪文件）。 */
  async function inspectDirtyWorkingTree(rootInput: string): Promise<GitDirtyInspection> {
    const repoRoot = await deps.resolveRepoTopLevel(await deps.resolveRoot(rootInput))
    const status = await deps.readStatus(repoRoot, 'all')
    return {
      dirty: status.changes.length > 0,
      dirtyFiles: status.changes.length,
      samplePaths: status.changes.slice(0, 20).map(c => c.path),
    }
  }

  /**
   * 将主目录的未提交改动通过 `git diff --binary HEAD` + `git apply --binary` 与未跟踪文件复制
   * 迁移到目标 Worktree，仅在目标应用全部成功后才恢复主目录至干净 HEAD（严禁使用 `git stash`）。
   */
  async function migrateUncommittedToWorktree(
    input: GitMigrateUncommittedInput,
  ): Promise<GitMigrateUncommittedResult> {
    const sourceRoot = await deps.resolveRepoTopLevel(await deps.resolveRoot(input.sourceRoot))
    const targetRoot = await deps.resolveRepoTopLevel(await deps.resolveRoot(input.targetWorktreePath))
    const lockKey = await deps.resolveRepoLockKey(sourceRoot)

    return deps.serialize(lockKey, async () => {
      const status = await deps.readStatus(sourceRoot, 'all')
      if (status.changes.length === 0) {
        return { migratedFiles: 0 }
      }

      const untrackedPaths = status.changes
        .filter(c => c.kind === 'untracked')
        .map(c => c.path)
      const trackedCount = status.changes.length - untrackedPaths.length

      // 1. 导出已跟踪文件的完整 patch（同时覆盖 staged + unstaged，含二进制文件）
      let patchBuf: Buffer = Buffer.alloc(0)
      if (trackedCount > 0) {
        const diffRes = await deps.execGit(sourceRoot, [
          'diff',
          '--no-ext-diff',
          '--no-textconv',
          '--binary',
          'HEAD',
        ])
        patchBuf = diffRes.stdout
      }

      // 2. 在目标 Worktree 上校验并应用 patch（失败时主目录原封不动）
      if (patchBuf.length > 0) {
        const patchFile = join(tmpdir(), `starhive-promote-${randomUUID()}.patch`)
        await writeFile(patchFile, patchBuf, { mode: 0o600 })
        try {
          const check = await deps.execGitWithStatus(
            targetRoot,
            ['apply', '--check', '--binary', patchFile],
            { write: true },
          )
          if (check.exitCode !== 0) {
            const detail = check.stderr.trim() || 'patch 与目标基准分支存在冲突'
            throw new GitError('CONFLICT', `无法将未提交改动应用到新 Worktree：${detail}`)
          }
          const applied = await deps.execGitWithStatus(
            targetRoot,
            ['apply', '--binary', patchFile],
            { write: true },
          )
          if (applied.exitCode !== 0) {
            const detail = applied.stderr.trim() || 'git apply 失败'
            throw new GitError('CONFLICT', `无法将未提交改动应用到新 Worktree：${detail}`)
          }
        } finally {
          await rm(patchFile, { force: true }).catch(() => undefined)
        }
      }

      // 3. 复制未跟踪文件到目标 Worktree
      const copiedUntracked: string[] = []
      for (const relPath of untrackedPaths) {
        const src = resolve(sourceRoot, relPath)
        const dest = resolve(targetRoot, relPath)
        if (!isWithinRoot(src, sourceRoot) || !isWithinRoot(dest, targetRoot)) continue
        await mkdir(dirname(dest), { recursive: true })
        await copyFile(src, dest)
        copiedUntracked.push(relPath)
      }

      // 4. 目标已完全就绪，恢复主目录到干净 HEAD 并移除已迁移的未跟踪文件
      if (trackedCount > 0) {
        await deps.execGit(sourceRoot, ['reset', '--hard', 'HEAD'], { write: true })
      }
      for (const relPath of copiedUntracked) {
        const src = resolve(sourceRoot, relPath)
        if (!isWithinRoot(src, sourceRoot)) continue
        await rm(src, { force: true }).catch(() => undefined)
      }

      return { migratedFiles: status.changes.length }
    })
  }

  return {
    inspectDirtyWorkingTree,
    migrateUncommittedToWorktree,
  }
}

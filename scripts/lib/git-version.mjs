import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export function expandHome(filePath) {
  if (filePath === '~') return homedir()
  if (filePath.startsWith('~/')) return join(homedir(), filePath.slice(2))
  return filePath
}

export function gitText(repoRoot, args) {
  return execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).trim()
}

function gitBuffer(repoRoot, args) {
  return execFileSync('git', args, {
    cwd: repoRoot,
    encoding: null,
    maxBuffer: 256 * 1024 * 1024,
  })
}

/**
 * 脏工作区内容指纹：`git diff HEAD --binary` + 未跟踪且未忽略文件的路径与内容。
 * 同一份脏代码重复构建得到同一指纹；任一源码/未跟踪文件变化都会改变指纹。
 */
export function dirtyFingerprint(repoRoot) {
  const hash = createHash('sha256')
  const diff = gitBuffer(repoRoot, ['diff', 'HEAD', '--binary'])
  hash.update('diff\0')
  hash.update(String(diff.byteLength))
  hash.update('\0')
  hash.update(diff)
  hash.update('\0')

  const untracked = gitBuffer(repoRoot, ['ls-files', '--others', '--exclude-standard', '-z'])
    .toString('utf8')
    .split('\0')
    .filter(Boolean)
    .sort()
  for (const relative of untracked) {
    const absolute = resolve(repoRoot, relative)
    let info
    try {
      info = lstatSync(absolute)
    } catch {
      hash.update(`missing\0${relative}\0`)
      continue
    }
    if (info.isSymbolicLink()) {
      hash.update(`link\0${relative}\0`)
      hash.update(readlinkSync(absolute))
      hash.update('\0')
      continue
    }
    if (info.isFile()) {
      const data = readFileSync(absolute)
      hash.update(`file\0${relative}\0${data.byteLength}\0`)
      hash.update(data)
      hash.update('\0')
      continue
    }
    hash.update(`other\0${relative}\0${info.mode}\0`)
  }
  return hash.digest('hex').slice(0, 8)
}

export function dirtySuffix(repoRoot) {
  let status
  try {
    status = gitText(repoRoot, ['status', '--porcelain'])
  } catch {
    return ''
  }
  return status === '' ? '' : `.dirty.${dirtyFingerprint(repoRoot)}`
}

export function sanitizeSuffix(value) {
  return value.replace(/[^A-Za-z0-9._+-]/g, '-')
}

export function makeVersion(repoRoot, pkgVersion, suffix) {
  const shortSha = gitText(repoRoot, ['rev-parse', '--short=8', 'HEAD'])
  const base = `${pkgVersion}-${shortSha}${dirtySuffix(repoRoot)}`
  return suffix === undefined ? base : `${base}-${sanitizeSuffix(suffix)}`
}

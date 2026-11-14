#!/usr/bin/env node
/**
 * check-package-deps.mjs — package-level compile-dependency bans (docs/21 §2).
 *
 * Source-level edges are enforced by dependency-cruiser; this script covers the
 * package manifests themselves, which depcruise does not read:
 *
 *   D-1 contracts depends on zod (+ framework @deepseek-ai/*) only — no
 *       @starhive/* package in any section.
 *   D-2 node must not declare control/vault/web in any section.
 *   D-3 vault must not declare control/node/web in any section (no manifest
 *       exists yet; the rule is ready for when it does).
 *   D-4 web must not declare control/node/vault in any section.
 *
 * Usage: node scripts/check-package-deps.mjs
 * Exit code 0 = all pass, 1 = violations.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

/** Every dependency section that contributes an install-time edge. */
const SECTIONS = [
  'dependencies',
  'optionalDependencies',
  'peerDependencies',
  'devDependencies',
]

/** All keys declared by a manifest, across sections. */
export function declaredNames(pkg) {
  const names = new Set()
  for (const section of SECTIONS) {
    for (const name of Object.keys(pkg?.[section] ?? {})) names.add(name)
  }
  return names
}

const isStarhive = (name) => name.startsWith('@starhive/')
const isFramework = (name) => name.startsWith('@deepseek-ai/')

/**
 * Check parsed manifests keyed by package directory (`contracts`, `node`, ...).
 *
 * @param {Record<string, object | null>} manifests
 * @returns {{ rule: string, file: string, message: string }[]}
 */
export function checkPackageManifests(manifests) {
  const violations = []
  const fail = (rule, dir, message) =>
    violations.push({ rule, file: `packages/${dir}/package.json`, message })

  // D-1: only zod + @deepseek-ai/* at runtime; no other @starhive/* anywhere.
  const contracts = manifests.contracts
  if (contracts) {
    for (const section of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
      for (const name of Object.keys(contracts[section] ?? {})) {
        const runtimeOk = name === 'zod' || isFramework(name)
        if (!runtimeOk && !isStarhive(name)) {
          fail('D-1', 'contracts', `${section} may only contain zod/@deepseek-ai/*, found ${name}`)
        }
      }
    }
    for (const name of declaredNames(contracts)) {
      if (isStarhive(name)) {
        fail('D-1', 'contracts', `must not depend on other @starhive/* packages: ${name}`)
      }
    }
  }

  // D-2: node must not touch control/vault/web at compile time.
  const node = manifests.node
  if (node) {
    for (const name of declaredNames(node)) {
      if (['@starhive/control', '@starhive/vault', '@starhive/web'].includes(name)) {
        fail('D-2', 'node', `must not declare ${name} (node↔control is message-only)`)
      }
    }
  }

  // D-3: vault must not import business domains.
  const vault = manifests.vault
  if (vault) {
    for (const name of declaredNames(vault)) {
      if (['@starhive/control', '@starhive/node', '@starhive/web'].includes(name)) {
        fail('D-3', 'vault', `must not declare business domain ${name}`)
      }
    }
  }

  // D-9: assembly package dsh may bridge control+web; nothing may depend on it
  // and it carries no @starhive/* peer edges beyond control.
  const dsh = manifests.dsh
  if (dsh) {
    for (const name of declaredNames(dsh)) {
      if (name.startsWith('@starhive/') && !['@starhive/control', '@starhive/web'].includes(name)) {
        fail('D-9', 'dsh', `assembly package may only depend on control/web, found ${name}`)
      }
    }
  }

  // D-4: web client must not import server packages.
  const web = manifests.web
  if (web) {
    for (const name of declaredNames(web)) {
      if (['@starhive/control', '@starhive/node', '@starhive/vault'].includes(name)) {
        fail('D-4', 'web', `must not declare server package ${name}`)
      }
    }
  }

  return violations
}

/** Read the real workspace manifests (vault has none yet). */
function readManifests(root = ROOT) {
  const manifests = {}
  for (const dir of ['contracts', 'node', 'vault', 'web', 'dsh']) {
    try {
      manifests[dir] = JSON.parse(readFileSync(join(root, 'packages', dir, 'package.json'), 'utf8'))
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      manifests[dir] = null
    }
  }
  return manifests
}

function main() {
  const violations = checkPackageManifests(readManifests())
  for (const v of violations) console.log(`FAIL  ${v.rule} ${v.file}: ${v.message}`)
  console.log(
    `\n${violations.length === 0 ? 'OK' : 'FAILED'}: package-level dependency rules ` +
      `(D-1..D-4), ${violations.length} violation(s)`,
  )
  process.exit(violations.length === 0 ? 0 : 1)
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) main()

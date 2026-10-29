#!/usr/bin/env node
/**
 * check-web-externals.mjs — lightweight D-4 build-manifest check (docs/21 §2).
 *
 * The web client is a prebuilt lazy-CJS bundle (build.client.mjs). Host-provided
 * baseline modules must stay external, otherwise React et al. get bundled twice.
 * This check keeps the external list and package.json in sync without executing
 * the build:
 *
 *   W-1 every BASELINE_EXTERNALS entry is declared in package.json
 *       (dependencies / devDependencies / peerDependencies / dsh.client.inject)
 *       or is a documented DSH-host-provided module.
 *   W-2 every bare import in client source (`src/`, excluding the host seat
 *       `index.ts`) is matched by BASELINE_EXTERNALS, so nothing third-party is
 *       silently bundled. Module ids registered by the same bundle (e.g.
 *       `@starhive/web-icons`) are allowed.
 *
 * Usage: node scripts/check-web-externals.mjs
 * Exit code 0 = all pass, 1 = violations.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import ts from 'typescript'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const WEB_DIR = join(ROOT, 'packages', 'web')

const SECTIONS = ['dependencies', 'optionalDependencies', 'peerDependencies', 'devDependencies']

/** Baseline modules the DSH host provides; they need no package.json entry. */
const HOST_PROVIDED_MODULES = new Set(['zod', 'react-dom'])
const HOST_PROVIDED_SCOPES = ['@tanstack/']

/** Parse the BASELINE_EXTERNALS string-literal array from build.client.mjs. */
export function parseBaselineExternals(source) {
  const match = /const\s+BASELINE_EXTERNALS\s*=\s*\[([\s\S]*?)\]/.exec(source)
  if (!match) throw new Error('BASELINE_EXTERNALS array not found in build.client.mjs')
  return [...match[1].matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1])
}

/** Parse the BUNDLED_MODULES string-literal array (intentional in-bundle deps). */
export function parseBundledModules(source) {
  const match = /const\s+BUNDLED_MODULES\s*=\s*\[([\s\S]*?)\]/.exec(source)
  if (!match) return []
  return [...match[1].matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1])
}

/** Package names declared by the web manifest (incl. dsh.client.inject). */
export function declaredNames(pkg) {
  const names = new Set()
  for (const section of SECTIONS) {
    for (const name of Object.keys(pkg?.[section] ?? {})) names.add(name)
  }
  for (const entry of pkg?.dsh?.client?.inject ?? []) {
    if (typeof entry === 'string') names.add(entry)
  }
  return names
}

const matchesExternal = (specifier, external) =>
  external.endsWith('/*')
    ? specifier.startsWith(external.slice(0, -1))
    : specifier === external

/** Package name behind a module specifier (`react/jsx-runtime` → `react`). */
const packageNameOf = (specifier) =>
  specifier.startsWith('@')
    ? specifier.split('/').slice(0, 2).join('/')
    : specifier.split('/')[0]

/** Bare (non-relative, non-absolute) module specifiers imported by a file. */
export function bareImports(source) {
  const info = ts.preProcessFile(source, true, true)
  return [...new Set(info.importedFiles.map((f) => f.fileName))].filter(
    (spec) => !spec.startsWith('.') && !spec.startsWith('/'),
  )
}

/** Ids registered by the same bundle (e.g. `@starhive/web-icons`). */
export function registeredModuleIds(buildSource) {
  const ids = new Set()
  for (const m of buildSource.matchAll(/const\s+\w*_ID\s*=\s*['"]([^'"]+)['"]/g)) ids.add(m[1])
  for (const m of buildSource.matchAll(/\bid:\s*['"]([^'"]+)['"]/g)) ids.add(m[1])
  return ids
}

/**
 * @param {{ pkg: object, buildSource: string, files: { file: string, source: string }[] }} input
 * @returns {{ rule: string, file: string, message: string }[]}
 */
export function checkWebExternals({ pkg, buildSource, files }) {
  const violations = []
  const externals = parseBaselineExternals(buildSource)
  const bundled = parseBundledModules(buildSource)
  const declared = declaredNames(pkg)
  const registered = registeredModuleIds(buildSource)
  const webManifest = 'packages/web/package.json'

  // W-1b: intentionally bundled third-party modules must be declared, so the
  // bundle stays reproducible and the dependency is visible to pnpm.
  for (const moduleName of bundled) {
    const packageName = packageNameOf(moduleName)
    if (!declared.has(packageName)) {
      violations.push({
        rule: 'W-1b',
        file: webManifest,
        message: `bundled module ${moduleName} is not declared in package.json`,
      })
    }
  }

  for (const external of externals) {
    if (external.endsWith('/*')) {
      const scope = external.slice(0, -1)
      const base = external.slice(0, -2)
      const declaredInScope =
        declared.has(base) || [...declared].some((name) => name.startsWith(scope))
      const hostScope = HOST_PROVIDED_SCOPES.some((s) => scope === s)
      if (!declaredInScope && !hostScope) {
        violations.push({
          rule: 'W-1',
          file: webManifest,
          message: `external scope ${external} has no declared dependency or host-provided allowance`,
        })
      }
      continue
    }
    const packageName = packageNameOf(external)
    const ok =
      declared.has(packageName) ||
      HOST_PROVIDED_MODULES.has(packageName) ||
      registered.has(external)
    if (!ok) {
      violations.push({
        rule: 'W-1',
        file: webManifest,
        message: `external ${external} is not declared in package.json`,
      })
    }
  }

  for (const { file, source } of files) {
    for (const spec of bareImports(source)) {
      if (registered.has(spec)) continue
      if (bundled.some((moduleName) => matchesExternal(spec, moduleName))) continue
      if (externals.some((external) => matchesExternal(spec, external))) continue
      violations.push({
        rule: 'W-2',
        file,
        message: `${spec} is imported by client source but missing from BASELINE_EXTERNALS`,
      })
    }
  }

  return violations
}

function clientSourceFiles(root = WEB_DIR) {
  const srcDir = join(root, 'src')
  const files = []
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name)
      if (statSync(full).isDirectory()) {
        walk(full)
        continue
      }
      if (!/\.(ts|tsx)$/.test(name) || name.endsWith('.d.ts')) continue
      // Tests are not part of the client bundle; vitest imports are irrelevant.
      if (/\.test\.(ts|tsx)$/.test(name)) continue
      // index.ts is the host-side seat, not part of the browser bundle.
      if (relative(srcDir, full) === 'index.ts') continue
      files.push({ file: relative(ROOT, full), source: readFileSync(full, 'utf8') })
    }
  }
  walk(srcDir)
  return files
}

function main() {
  const pkg = JSON.parse(readFileSync(join(WEB_DIR, 'package.json'), 'utf8'))
  const buildSource = readFileSync(join(WEB_DIR, 'build.client.mjs'), 'utf8')
  const violations = checkWebExternals({ pkg, buildSource, files: clientSourceFiles() })
  for (const v of violations) console.log(`FAIL  ${v.rule} ${v.file}: ${v.message}`)
  console.log(
    `\n${violations.length === 0 ? 'OK' : 'FAILED'}: web client external manifest ` +
      `(D-4), ${violations.length} violation(s)`,
  )
  process.exit(violations.length === 0 ? 0 : 1)
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) main()

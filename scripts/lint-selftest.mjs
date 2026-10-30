#!/usr/bin/env node
/**
 * lint-selftest.mjs — prove the docs/21 §2 lint rules are not decorative.
 *
 * For each forbidden shape we materialize a real source sample inside the
 * actual workspace, run the **full** `pnpm lint` pipeline, assert it fails with
 * the expected rule id, then delete the sample. Nothing is left behind.
 *
 * Covered:
 *   D-1 contracts → @starhive/control
 *   D-2 node → @starhive/web
 *   D-3 vault → @starhive/node            (vault has no src yet)
 *   D-4 web client → @starhive/control
 *   D-5 control cross-domain deep import bypassing index.ts
 *   D-5 control domain whitelist (store → transport reverse edge)
 *   D-5 import cycle
 *   D-2/D-4 package-manifest layer (pure checker assertions)
 *   D-4 web external manifest layer (pure checker assertions)
 *
 * Usage: node scripts/lint-selftest.mjs
 * Exit code 0 = every sample was rejected, 1 = a rule is ineffective.
 */
import { mkdirSync, rmSync, rmdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { checkPackageManifests } from './check-package-deps.mjs'
import { checkWebExternals } from './check-web-externals.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const results = []

const pass = (name) => results.push({ ok: true, name })
const fail = (name, detail) => results.push({ ok: false, name, detail })

/** Run a command from the repo root and return its merged output + status. */
function run(command, args) {
  const proc = spawnSync(command, args, {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
    env: process.env,
  })
  return {
    status: proc.status,
    output: `${proc.stdout ?? ''}${proc.stderr ?? ''}`,
  }
}

/** Write fixture files and register cleanup even when the run throws. */
function withFixtures(files, fn) {
  const dirs = new Set()
  for (const [file, content] of Object.entries(files)) {
    const full = join(ROOT, file)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content)
    dirs.add(dirname(full))
  }
  try {
    return fn()
  } finally {
    for (const dir of dirs) {
      rmSync(dir, { recursive: true, force: true })
      // Remove packages/vault/src when it only existed for this sample.
      try {
        rmdirSync(dirname(dir))
      } catch {
        /* parent still has real files, or was already gone */
      }
    }
  }
}

/** Assert the full lint pipeline rejects a fixture with the expected rule id. */
function expectLintRejects(name, files, marker, { eslint = false } = {}) {
  withFixtures(files, () => {
    const { status, output } = run('pnpm', ['lint'])
    if (status === 0) {
      fail(name, 'pnpm lint exited 0 — violation was NOT caught')
      return
    }
    if (!output.includes(marker)) {
      fail(name, `lint failed but marker "${marker}" missing; output:\n${output.slice(0, 2000)}`)
      return
    }
    pass(`${name}  [${marker}]`)

    // depcruise runs first, so prove the ESLint lexical layer independently.
    if (eslint) {
      const eslintRun = run('pnpm', ['exec', 'eslint', ...Object.keys(files)])
      if (eslintRun.status !== 0 && eslintRun.output.includes('no-restricted-imports')) {
        pass(`${name} — eslint layer  [no-restricted-imports]`)
      } else {
        fail(
          `${name} — eslint layer`,
          `eslint did not reject the bare import; output:\n${eslintRun.output.slice(0, 1000)}`,
        )
      }
    }
  })
}

/** Assert the full lint pipeline accepts a fixture (a newly allowed edge). */
function expectLintAccepts(name, files) {
  withFixtures(files, () => {
    const { status, output } = run('pnpm', ['lint'])
    if (status === 0) pass(name)
    else fail(name, `pnpm lint rejected an allowed edge; output:\n${output.slice(0, 2000)}`)
  })
}

// ---------------------------------------------------------------------------
// Source-level samples (real lint pipeline)
// ---------------------------------------------------------------------------
const SOURCE_CASES = [
  {
    name: 'D-1 contracts imports @starhive/control',
    files: {
      'packages/contracts/src/__lint_selftest__/d1.ts':
        "import '@starhive/control'\nexport const d1 = 1\n",
    },
    marker: 'd1-contracts-only-zod',
    eslint: true,
  },
  {
    name: 'D-2 node imports @starhive/web',
    files: {
      'packages/node/src/__lint_selftest__/d2.ts': "import '@starhive/web'\nexport const d2 = 1\n",
    },
    marker: 'd2-node-isolated-from-control',
    eslint: true,
  },
  {
    name: 'D-3 vault imports @starhive/node',
    files: {
      'packages/vault/src/__lint_selftest__/d3.ts':
        "import '@starhive/node'\nexport const d3 = 1\n",
    },
    marker: 'd3-vault-no-business-domain',
    eslint: true,
  },
  {
    name: 'D-4 web client imports @starhive/control',
    files: {
      'packages/web/src/__lint_selftest__/d4.tsx':
        "import '@starhive/control'\nexport const d4 = 1\n",
    },
    marker: 'd4-web-no-server-package',
    eslint: true,
  },
  {
    name: 'D-5 control cross-domain deep import bypasses index.ts',
    files: {
      'packages/control/src/transport/__lint_selftest__/d5.ts':
        "import '../../core/store/util.js'\nexport const d5 = 1\n",
    },
    marker: 'd5-control-public-entry-core-store',
  },
  {
    name: 'D-5 control domain whitelist rejects store → transport',
    files: {
      'packages/control/src/core/store/__lint_selftest__/d5-whitelist.ts':
        "import '../../../transport/index.js'\nexport const d5w = 1\n",
    },
    marker: 'd5-control-whitelist-core-store-to-transport',
  },
  {
    name: 'D-5 control domain whitelist rejects transport → devices',
    files: {
      'packages/control/src/transport/__lint_selftest__/d5-devices.ts':
        "import '../../devices/index.js'\nexport const d5d = 1\n",
    },
    marker: 'd5-control-whitelist-transport-to-devices',
  },
  {
    name: 'D-2 node imports @starhive/control',
    files: {
      'packages/node/src/__lint_selftest__/d2-control.ts':
        "import '@starhive/control'\nexport const d2c = 1\n",
    },
    marker: 'd2-node-isolated-from-control',
    eslint: true,
  },
  {
    name: 'D-5 import cycle',
    files: {
      'packages/node/src/__lint_selftest__/cycle-a.ts':
        "import './cycle-b.js'\nexport const cycleA = 1\n",
      'packages/node/src/__lint_selftest__/cycle-b.ts':
        "import './cycle-a.js'\nexport const cycleB = 1\n",
    },
    marker: 'no-circular',
  },
]

// ---------------------------------------------------------------------------
// Package-manifest layer (pure checker; no real files touched)
// ---------------------------------------------------------------------------
function checkPackageManifestsCases() {
  const clean = checkPackageManifests({
    contracts: { dependencies: { zod: '3.25.76' }, peerDependencies: { '@deepseek-ai/cordis': '*' } },
    node: { dependencies: { '@starhive/contracts': 'workspace:*' } },
    vault: null,
    web: { dependencies: { '@deepseek-ai/schemastery': '*' } },
  })
  if (clean.length === 0) pass('package manifests: clean sample accepted')
  else fail('package manifests: clean sample accepted', JSON.stringify(clean))

  const cases = [
    {
      rule: 'D-1',
      manifests: { contracts: { dependencies: { '@starhive/node': 'workspace:*' } } },
      name: 'package manifests: D-1 contracts declares @starhive/node',
    },
    {
      rule: 'D-2',
      manifests: { node: { devDependencies: { '@starhive/web': 'workspace:*' } } },
      name: 'package manifests: D-2 node declares @starhive/web',
    },
    {
      rule: 'D-3',
      manifests: { vault: { dependencies: { '@starhive/control': 'workspace:*' } } },
      name: 'package manifests: D-3 vault declares @starhive/control',
    },
    {
      rule: 'D-4',
      manifests: { web: { peerDependencies: { '@starhive/node': 'workspace:*' } } },
      name: 'package manifests: D-4 web declares @starhive/node',
    },
  ]
  for (const { rule, manifests, name } of cases) {
    const found = checkPackageManifests(manifests)
    if (found.some((v) => v.rule === rule)) pass(`${name}  [${rule}]`)
    else fail(name, `expected ${rule}, got ${JSON.stringify(found)}`)
  }
}

// ---------------------------------------------------------------------------
// Web external-manifest layer (pure checker; no real files touched)
// ---------------------------------------------------------------------------
function checkWebExternalsCases() {
  const buildSource = [
    'const ICONS_ID = \'@starhive/web-icons\'',
    'const BASELINE_EXTERNALS = [',
    "  'react',",
    "  'react/*',",
    "  '@deepseek-ai/*',",
    ']',
  ].join('\n')
  const pkg = {
    dependencies: { '@deepseek-ai/cordis': '*' },
    devDependencies: { react: '*' },
  }
  const cleanFiles = [
    {
      file: 'packages/web/src/client.tsx',
      source:
        "import 'react'\nimport '@deepseek-ai/cordis'\nimport '@starhive/web-icons'\nexport {}\n",
    },
  ]
  const clean = checkWebExternals({ pkg, buildSource, files: cleanFiles })
  if (clean.length === 0) pass('web externals: clean sample accepted')
  else fail('web externals: clean sample accepted', JSON.stringify(clean))

  const undeclared = checkWebExternals({
    pkg: { dependencies: {} },
    buildSource,
    files: [],
  })
  if (undeclared.some((v) => v.rule === 'W-1')) pass('web externals: W-1 undeclared external  [W-1]')
  else fail('web externals: W-1 undeclared external', JSON.stringify(undeclared))

  const unexternalized = checkWebExternals({
    pkg,
    buildSource,
    files: [{ file: 'packages/web/src/client.tsx', source: "import 'lodash'\nexport {}\n" }],
  })
  if (unexternalized.some((v) => v.rule === 'W-2')) {
    pass('web externals: W-2 unexternalized client import  [W-2]')
  } else {
    fail('web externals: W-2 unexternalized client import', JSON.stringify(unexternalized))
  }
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------
checkPackageManifestsCases()
checkWebExternalsCases()
for (const { name, files, marker, eslint } of SOURCE_CASES) {
  expectLintRejects(name, files, marker, { eslint })
}

// Positive control: the WP08 whitelist additions must be usable, not just
// tolerated in theory. Both files are materialized and linted in one run.
expectLintAccepts('D-5 whitelist allows devices → core/policy and agents → devices', {
  'packages/control/src/devices/__lint_selftest__/d5-allowed-policy.ts':
    "import type { PolicyService } from '../../core/policy/index.js'\nexport type AllowedPolicy = PolicyService\n",
  'packages/control/src/agents/__lint_selftest__/d5-allowed-devices.ts':
    "import type { DeviceService } from '../../devices/index.js'\nexport type AllowedDevices = DeviceService\n",
})

// Fixtures must be gone and the real tree must lint clean.
const cleanRun = run('pnpm', ['lint'])
if (cleanRun.status === 0) pass('clean tree: pnpm lint exits 0')
else fail('clean tree: pnpm lint exits 0', cleanRun.output.slice(0, 2000))

for (const r of results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}`)
  if (!r.ok && r.detail) console.log(`      ${r.detail.replace(/\n/g, '\n      ')}`)
}
const failures = results.filter((r) => !r.ok).length
console.log(
  `\n${failures === 0 ? 'OK' : 'FAILED'}: ${results.length - failures}/${results.length} ` +
    `selftest assertions passed (${SOURCE_CASES.length} live lint samples)`,
)
process.exit(failures === 0 ? 0 : 1)

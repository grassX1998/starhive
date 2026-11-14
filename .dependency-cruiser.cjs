/**
 * Compile-dependency boundaries for starhive (docs/21-插件与模块机制.md §2).
 *
 * docs/21 separates three edge kinds: ① compile deps (this file), ② runtime
 * service deps (Cordis `inject`), ③ message deps (transport + contracts
 * envelopes). Only ① is mechanically checkable here.
 *
 * dependency-cruiser owns D-1..D-5 *and* cycle detection because it resolves
 * the real source graph (workspace package names + `.js`-suffixed TS imports
 * are mapped through `tsconfig.depcruise.json`). Cycle detection cannot be
 * expressed with eslint-plugin-boundaries, and boundaries' node resolver does
 * not follow workspace symlinks / bundler-style extensions, so depcruise is the
 * single authoritative engine. ESLint keeps a fast lexical layer for bare
 * package imports (eslint.config.mjs).
 *
 * Scope: `packages/*\/src` + root `scripts` only; `lib/`, `node_modules`,
 * generated output and docs are excluded.
 *
 * @type {import('dependency-cruiser').IConfiguration}
 */

const CONTROL_DOMAINS = {
  // Dependency whitelist from docs/21 §1.1 ("A ← B" means A depends on B).
  // No domain may import another domain that is not listed here.
  'core/store': [],
  'core/policy': ['core/store'],
  transport: ['core/store', 'artifacts'],
  // `transport` is used only by the artifact HTTP integration test, which must
  // mount the real listener (path ACL + TLS). Production modules do not import it.
  artifacts: ['core/store', 'transport'],
  devices: ['core/store', 'core/policy', 'transport', 'artifacts'],
  agents: ['core/store', 'core/policy', 'transport', 'devices'],
  tasks: ['core/store', 'core/policy', 'transport', 'agents'],
  scenarios: ['core/store'],
  flow: ['core/store', 'tasks', 'todo', 'core/policy'],
  review: ['core/store', 'flow', 'todo'],
  'sessions-mgmt': ['core/store', 'core/dshkit'],
  todo: ['core/store', 'tasks'],
  memory: ['core/store', 'flow', 'tasks', 'todo'],
  vaultsvc: ['core/store', 'core/policy'],
  mainagent: ['tasks', 'agents', 'devices', 'todo'],
}

/** Escape a domain path for use inside a regular expression. */
const escapeRe = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const slug = (value) => value.replace(/\//g, '-')

/** D-5: cross-domain imports may only target the target domain's index.ts. */
const entryRules = Object.keys(CONTROL_DOMAINS).map((target) => ({
  name: `d5-control-public-entry-${slug(target)}`,
  severity: 'error',
  comment:
    `docs/21 D-5: cross-domain imports into control/${target} must use its ` +
    `public entry index.ts (tests may use fixtures/test-helpers directly).`,
  from: {
    // Not inside the target domain, and not a test file.
    path: `^packages/control/src/(?!${escapeRe(target)}/)(?!.*\\.test\\.ts$).*`,
  },
  to: {
    path: `^packages/control/src/${escapeRe(target)}/`,
    pathNot: `^packages/control/src/${escapeRe(target)}/index\\.ts$`,
  },
}))

/** D-5: only whitelisted domain→domain edges are allowed. */
const whitelistRules = []
for (const [from, allowed] of Object.entries(CONTROL_DOMAINS)) {
  for (const to of Object.keys(CONTROL_DOMAINS)) {
    if (to === from || allowed.includes(to)) continue
    whitelistRules.push({
      name: `d5-control-whitelist-${slug(from)}-to-${slug(to)}`,
      severity: 'error',
      comment:
        `docs/21 §1.1: control/${from} is not allowed to depend on ` +
        `control/${to} at compile time.`,
      from: { path: `^packages/control/src/${escapeRe(from)}/` },
      to: { path: `^packages/control/src/${escapeRe(to)}/` },
    })
  }
}

module.exports = {
  forbidden: [
    {
      name: 'd1-contracts-only-zod',
      severity: 'error',
      comment:
        'docs/21 D-1: contracts depends on zod only; it must not import any ' +
        'other @starhive/* package or business domain.',
      from: { path: '^packages/contracts/src/' },
      to: { path: '^packages/(?!contracts/)[^/]+/src/' },
    },
    {
      name: 'd2-node-isolated-from-control',
      severity: 'error',
      comment:
        'docs/21 D-2: node must not import control/vault/web; node↔control is ' +
        'message-only (contracts envelopes over transport/node-core).',
      from: { path: '^packages/node/src/' },
      to: { path: '^packages/(control|vault|web)/' },
    },
    {
      name: 'd3-vault-no-business-domain',
      severity: 'error',
      comment:
        'docs/21 D-3: vault must not import business domains; it is used via ' +
        'interfaces + capabilities only.',
      from: { path: '^packages/vault/' },
      to: { path: '^packages/(control|node|web)/' },
    },
    {
      name: 'd4-web-no-server-package',
      severity: 'error',
      comment:
        'docs/21 D-4: the web client must not import server packages ' +
        '(@starhive/control|node|vault); it talks to them over RPC/WS.',
      from: { path: '^packages/web/src/' },
      to: { path: '^packages/(control|node|vault)/' },
    },
    {
      name: 'd5-control-no-node-client',
      severity: 'error',
      comment:
        'docs/21 §2: control↔node has no compile edge; only message edges. ' +
        'Integration tests may mount the node client in-process.',
      from: {
        path: '^packages/control/src/',
        pathNot: '\\.test\\.ts$',
      },
      to: { path: '^packages/(node|web)/' },
    },
    ...entryRules,
    ...whitelistRules,
    {
      name: 'd9-only-dsh-may-bridge-control-and-web',
      severity: 'error',
      comment:
        'docs/21 D-9: packages/dsh is the only package that may depend on both ' +
        'control and web; it is pure assembly and nothing may depend on it.',
      from: { path: '^packages/(?!dsh/)[^/]+/src/' },
      to: { path: '^packages/dsh/' },
    },
    {
      name: 'no-circular',
      severity: 'error',
      comment:
        'docs/21 D-5: any import cycle (same package or cross-package) fails.',
      from: {},
      to: { circular: true },
    },
  ],
  options: {
    doNotFollow: { path: '(^|/)node_modules/' },
    exclude: {
      path: '(^|/)(node_modules|lib|coverage|\\.artifacts|docs)(/|$)',
    },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: 'tsconfig.depcruise.json' },
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['import', 'require', 'node', 'default'],
    },
    reporterOptions: {
      text: { highlightFocused: true },
    },
  },
}

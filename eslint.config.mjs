/**
 * ESLint flat config.
 *
 * Package boundaries (Zero-Hub 6-package DAG):
 * - protocol: pure schemas / compat / domain, imports no other @starhive/* package.
 * - launcher: zero external dependencies, imports no other @starhive/* package.
 * - release: depends only on @starhive/protocol.
 * - web-server: depends only on @starhive/protocol (reusable local Web BFF).
 * - broker: depends on protocol, launcher, release, web-server (never web).
 * - web: browser SPA, depends only on @starhive/protocol (HTTP/WS only).
 */
import tseslint from 'typescript-eslint'

/** Build a no-restricted-imports pattern list with a boundary message. */
const ban = (names, hint) => ({
  'no-restricted-imports': ['error', { patterns: [{ group: names, message: hint }] }],
})

export default [
  {
    ignores: ['**/node_modules/**', '**/lib/**', '**/dist/**', '.artifacts/**', '.tmp/**', '**/*.d.ts'],
  },
  {
    files: ['**/*.{js,mjs}'],
    languageOptions: { ecmaVersion: 'latest', sourceType: 'module' },
  },
  {
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: { ecmaVersion: 'latest', sourceType: 'module' },
    },
  },
  // ---------------------------------------------------------------------------
  // Cross-package boundaries (strict DAG)
  // ---------------------------------------------------------------------------
  {
    files: ['packages/protocol/src/**/*.{ts,tsx}'],
    rules: ban(['@starhive/*'], 'protocol is pure and must not import another @starhive/* package.'),
  },
  {
    files: ['packages/launcher/src/**/*.{ts,tsx}'],
    rules: ban(['@starhive/*'], 'launcher must stay zero-dependency and business-agnostic.'),
  },
  {
    files: ['packages/release/src/**/*.{ts,tsx}'],
    rules: ban(
      ['@starhive/broker', '@starhive/web', '@starhive/web-server', '@starhive/launcher'],
      'release may only depend on @starhive/protocol.',
    ),
  },
  {
    files: ['packages/web-server/src/**/*.{ts,tsx}'],
    rules: ban(
      ['@starhive/broker', '@starhive/web', '@starhive/launcher', '@starhive/release'],
      'web-server must stay decoupled from broker, web, launcher, and release.',
    ),
  },
  {
    files: ['packages/broker/src/**/*.{ts,tsx}'],
    rules: ban(['@starhive/web'], 'broker must never import the browser SPA package.'),
  },
  {
    files: ['packages/web/src/**/*.{ts,tsx}'],
    rules: ban(
      ['@starhive/broker', '@starhive/launcher', '@starhive/release', '@starhive/web-server'],
      'web must communicate over HTTP/WS only, not import server/runtime packages.',
    ),
  },
  // ---------------------------------------------------------------------------
  // packages/launcher internal layering
  // ---------------------------------------------------------------------------
  {
    files: ['packages/launcher/src/txn.ts'],
    rules: ban(
      ['./launcher', './launcher.*', './cli', './cli.*', './staleChild*', './rollbackHook*', './processControl*'],
      'launcher/txn is a leaf persistence library and must not depend on launcher runtime helpers.',
    ),
  },
  {
    files: [
      'packages/launcher/src/staleChild.ts',
      'packages/launcher/src/rollbackHook.ts',
      'packages/launcher/src/processControl.ts',
      'packages/launcher/src/cli.ts',
    ],
    rules: ban(['./launcher', './launcher.*'], 'launcher helper modules must not import back into ./launcher.'),
  },
  // ---------------------------------------------------------------------------
  // packages/protocol internal layering
  // ---------------------------------------------------------------------------
  {
    files: ['packages/protocol/src/ui.ts', 'packages/protocol/src/uiBodies.ts', 'packages/protocol/src/uiProject.ts', 'packages/protocol/src/rest.ts'],
    rules: ban(['./broker', './broker.js'], 'protocol UI/REST schemas must import shared schemas from ./common.js, ./artifacts.js, ./fs.js, or ./git.js, not ./broker.js.'),
  },
  {
    files: ['packages/protocol/src/ui.ts'],
    rules: ban(['./uiProject', './uiProject.*'], 'protocol/ui.ts must not re-export ./uiProject.js (avoid ui <-> uiProject cycle).'),
  },
  {
    files: ['packages/protocol/src/uiProject.ts'],
    rules: ban(['./ui', './ui.js'], 'protocol/uiProject.ts must import types from ./uiBodies.js, not ./ui.js.'),
  },
  {
    files: ['packages/protocol/src/chatSchemas/**/*.ts'],
    rules: ban(['../chat', '../chat.*'], 'chatSchemas submodules must not import the ../chat barrel.'),
  },
  {
    files: ['packages/protocol/src/agentConfigSchemas/**/*.ts'],
    rules: ban(['../agentConfig', '../agentConfig.*'], 'agentConfigSchemas submodules must not import the ../agentConfig barrel.'),
  },
  // ---------------------------------------------------------------------------
  // packages/web-server internal layering
  // ---------------------------------------------------------------------------
  {
    files: ['packages/web-server/src/types.ts'],
    rules: ban(['./http/*', './auth/*', './ui/*', './routes/*', './server*'], 'web-server/types must stay at L0 with no upward imports.'),
  },
  {
    files: ['packages/web-server/src/http/**/*.ts', 'packages/web-server/src/auth/**/*.ts'],
    ignores: ['**/*.test.ts'],
    rules: ban(['../ui/*', '../routes/*', '../server*'], 'web-server http/auth primitives must not depend on ui, routes, or server.'),
  },
  {
    files: ['packages/web-server/src/ui/**/*.ts', 'packages/web-server/src/routes/**/*.ts'],
    ignores: ['**/*.test.ts'],
    rules: ban(['../server', '../server.*'], 'web-server ui/routes must not import back into ../server.'),
  },
  // ---------------------------------------------------------------------------
  // packages/broker internal layering (non-chat & chat)
  // ---------------------------------------------------------------------------
  {
    files: ['packages/broker/src/shared/**/*.ts'],
    rules: ban(
      [
        '../client',
        '../client.*',
        '../rpc/*',
        '../mesh/*',
        '../workspace/*',
        '../chat/*',
        '../scm/*',
        '../git/*',
        '../engines/*',
        '../agentConfig/*',
        '../agentPlugins/*',
        '../releases/*',
        '../tailnet/*',
      ],
      'broker/shared L0 primitives must stay dependency-free of upper domain and transport layers.',
    ),
  },
  {
    files: ['packages/broker/src/git/**/*.ts'],
    ignores: ['**/*.test.ts'],
    rules: ban(
      ['../scm/*', '../rpc/*', '../mesh/*', '../client', '../client.*', '../chat/*'],
      'broker/git L1 layer must not depend on scm, rpc, mesh, client, or chat.',
    ),
  },
  {
    files: ['packages/broker/src/agentPlugins/**/*.ts'],
    ignores: ['**/*.test.ts'],
    rules: ban(['../agentConfig/*'], 'broker/agentPlugins must not depend on agentConfig; share helpers via ../shared/.'),
  },
  {
    files: ['packages/broker/src/engines/**/*.ts'],
    ignores: ['**/*.test.ts'],
    rules: ban(['../scm/*', '../rpc/*', '../mesh/*', '../client', '../client.*'], 'broker/engines must not depend on scm, rpc, mesh, or client.'),
  },
  {
    files: ['packages/broker/src/agentConfig/scan.ts'],
    rules: ban(['./render', './render.*'], 'agentConfig scanner must not depend on renderer; share helpers via ../shared/naming.js or ./parsers/.'),
  },
  {
    files: ['packages/broker/src/rpc/**/*.ts'],
    rules: ban(['../client', '../client.*'], 'broker/rpc submodules must not import back into ../client.'),
  },
  {
    files: ['packages/broker/src/mesh/**/*.ts'],
    ignores: ['**/*.test.ts'],
    rules: ban(['../client', '../client.*'], 'broker/mesh modules must not import back into ../client.'),
  },
  {
    files: ['packages/broker/src/workspace/**/*.ts'],
    ignores: ['**/*.test.ts'],
    rules: ban(
      ['../agentConfig/*', '../rpc/*', '../mesh/*'],
      'broker/workspace core layer must stay decoupled from agentConfig, rpc, and mesh transport.',
    ),
  },
  {
    files: ['packages/broker/src/chat/shared/**/*.ts'],
    rules: ban(
      ['../storage/*', '../adapters/*', '../host/*', '../managerParts/*', '../agent-host*', '../manager*', '../log*'],
      'chat/shared primitives must not depend on storage, adapters, host, or manager.',
    ),
  },
  {
    files: ['packages/broker/src/chat/storage/**/*.ts'],
    ignores: ['**/*.test.ts'],
    rules: ban(
      ['../adapters/*', '../adapters/**', '../host/*', '../host/**', '../managerParts/*', '../managerParts/**', '../agent-host*', '../manager*', '../log*'],
      'chat/storage persistence layer must not import adapters, host, manager, or log barrel.',
    ),
  },
  {
    files: ['packages/broker/src/chat/adapters/shared/**/*.ts'],
    ignores: ['**/*.test.ts'],
    rules: ban(
      ['../claude', '../claude.*', '../claude/**', '../codex', '../codex.*', '../codex/**', '../opencode', '../opencode.*', '../opencode/**', '../agy', '../agy.*', '../agy/**', '../../host/*', '../../managerParts/*', '../../storage/*', '../../agent-host*', '../../manager*'],
      'chat/adapters/shared primitives must stay adapter- and host-agnostic.',
    ),
  },
  {
    files: ['packages/broker/src/chat/adapters/**/*.ts'],
    ignores: ['**/*.test.ts'],
    rules: ban(
      ['../host/*', '../../host/*', '../agent-host*', '../../agent-host*', '../manager*', '../../manager*', '../managerParts/*', '../../managerParts/*', '../storage/*', '../../storage/*'],
      'chat/adapters must not import upward into host, manager, or storage.',
    ),
  },
  {
    files: ['packages/broker/src/chat/managerParts/**/*.ts'],
    ignores: ['**/*.test.ts'],
    rules: ban(['../manager', '../manager.*', '../host/*', '../agent-host*'], 'chat/managerParts must not import manager or agent-host/host.'),
  },
  {
    files: ['packages/broker/src/chat/host/**/*.ts'],
    ignores: ['**/*.test.ts'],
    rules: ban(['../agent-host', '../agent-host.*', '../manager', '../manager.*', '../managerParts/*'], 'chat/host controllers must not import back into agent-host or manager.'),
  },
  {
    files: ['packages/broker/src/chat/adapters/claude/**/*.ts'],
    rules: ban(['../claude', '../claude.*'], 'claude adapter submodules must not import back into ../claude.'),
  },
  {
    files: ['packages/broker/src/chat/adapters/codex/**/*.ts'],
    rules: ban(['../codex', '../codex.*'], 'codex adapter submodules must not import back into ../codex.'),
  },
  {
    files: ['packages/broker/src/chat/adapters/opencode/**/*.ts'],
    rules: ban(['../opencode', '../opencode.*'], 'opencode adapter submodules must not import back into ../opencode.'),
  },
  {
    files: ['packages/broker/src/chat/adapters/agy/**/*.ts'],
    rules: ban(['../agy', '../agy.*'], 'agy adapter submodules must not import back into ../agy.'),
  },
  // ---------------------------------------------------------------------------
  // packages/web internal layering (L0 theme -> L1 ui -> L2 layout -> L3 app)
  // ---------------------------------------------------------------------------
  {
    files: ['packages/web/src/theme/**/*.{ts,tsx}'],
    ignores: ['**/*.test.{ts,tsx}'],
    rules: ban(
      ['../ui/*', '../components/*', '../layout/*', '../hooks/*', '../state/*', '../conn/*', '../api/*', '../App', '../App.*'],
      'web/theme L0 foundation must not depend on ui, components, layout, hooks, state, api, transport, or App.',
    ),
  },
  {
    files: ['packages/web/src/ui/**/*.{ts,tsx}'],
    ignores: ['**/*.test.{ts,tsx}'],
    rules: ban(
      ['../layout/*', '../components/*', '../hooks/*', '../state/*', '../conn/*', '../api/*', '../App', '../App.*'],
      'web/ui L1 atomic primitives must stay decoupled from layout, components, hooks, stores, api, transport, and App.',
    ),
  },
  {
    files: ['packages/web/src/layout/**/*.{ts,tsx}'],
    ignores: ['**/*.test.{ts,tsx}'],
    rules: ban(
      ['../components/*', '../state/*', '../conn/*', '../api/*', '../App', '../App.*'],
      'web/layout L2 container primitives must stay decoupled from feature components, stores, api, transport, and App.',
    ),
  },
  {
    files: ['packages/web/src/conn/**/*.{ts,tsx}'],
    ignores: ['**/*.test.{ts,tsx}'],
    rules: ban(
      ['../state/*', '../components/*', '../hooks/*', '../api/*', '../App', '../App.*'],
      'web/conn transport layer must not depend on state stores, api, hooks, or components.',
    ),
  },
  {
    files: ['packages/web/src/api/**/*.{ts,tsx}'],
    ignores: ['**/*.test.{ts,tsx}'],
    rules: ban(
      ['../state/*', '../components/*', '../hooks/*', '../conn/*', '../App', '../App.*'],
      'web/api HTTP client layer must not depend on state, hooks, conn, or components.',
    ),
  },
  {
    files: ['packages/web/src/state/**/*.{ts,tsx}'],
    ignores: ['**/*.test.{ts,tsx}'],
    rules: ban(
      ['../copy', '../copy.*', '../../copy', '../../copy.*', '../components/*', '../../components/*', '../hooks/*', '../../hooks/*', '../App', '../App.*'],
      'web/state layer must stay decoupled from copy tables, hooks, and React components.',
    ),
  },
  {
    files: ['packages/web/src/components/editor/use*.ts'],
    rules: ban(['./EditorArea', './EditorArea.*', './FileTree', './FileTree.*'], 'editor hooks must import shared types from ./editorTypes instead of UI components.'),
  },
  {
    files: ['packages/web/src/components/chat/use*.ts'],
    rules: ban(['./ToolBlobOutput', './ToolBlobOutput.*', './ChatSession', './ChatSession.*'], 'chat hooks must not import upward into TSX components.'),
  },
  {
    files: [
      'packages/web/src/components/editor/projectFilesHelpers.ts',
      'packages/web/src/components/editor/useProjectFileOps.ts',
      'packages/web/src/components/editor/useProjectScene.ts',
    ],
    rules: ban(['./useProjectFiles', './useProjectFiles.*'], 'editor project-file submodules must not import back into ./useProjectFiles.'),
  },
  {
    files: [
      'packages/web/src/components/agent/**/*.{ts,tsx}',
      'packages/web/src/components/chat/**/*.{ts,tsx}',
      'packages/web/src/components/editor/**/*.{ts,tsx}',
      'packages/web/src/components/network/**/*.{ts,tsx}',
      'packages/web/src/components/settings/**/*.{ts,tsx}',
      'packages/web/src/components/sidebar/**/*.{ts,tsx}',
      'packages/web/src/components/project/**/*.{ts,tsx}',
    ],
    ignores: ['**/*.test.{ts,tsx}'],
    rules: ban(
      ['../shell/*', '../../shell/*'],
      'web feature components must not import upward into components/shell; share pure helpers via state/ or lib/.',
    ),
  },
  {
    files: ['packages/web/src/hooks/**/*.{ts,tsx}'],
    ignores: ['**/*.test.{ts,tsx}'],
    rules: ban(['../App', '../App.*'], 'app hooks must not import back into ../App.'),
  },
  {
    files: ['packages/web/src/mobile/**/*.{ts,tsx}'],
    ignores: ['**/*.test.{ts,tsx}'],
    rules: ban(
      ['monaco-editor', 'monaco-editor/*', '../components/editor/*', '../App', '../App.*'],
      'mobile shell must never load monaco-editor/EditorWorkspace or import back into ../App.',
    ),
  },
  {
    files: ['packages/*/src/**/*.{ts,tsx}'],
    rules: ban(
      ['../../apps/*', '../../../apps/*', '../../../../apps/*', '@starhive/desktop', '@starhive/android'],
      'core 6 packages must never depend on apps/* wrappers.',
    ),
  },
  {
    files: ['apps/desktop/src/**/*.{ts,tsx}'],
    ignores: ['**/*.test.ts'],
    rules: ban(
      ['@starhive/broker', '@starhive/web', '@starhive/web-server', '@starhive/launcher', '@starhive/release'],
      'apps/desktop thin shell must interact with bundled desktop-host via IPC/HTTP only, not import core runtime packages directly.',
    ),
  },
  // ---------------------------------------------------------------------------
  // scripts/ guardrails
  // ---------------------------------------------------------------------------
  {
    files: ['scripts/lib/**/*.mjs'],
    rules: ban(
      ['../build-release*', '../dev-local*', '../install-net*', '../check-privacy*', '../check-cycles*', '../resolve-next-version*', '../generate-changelog*'],
      'scripts/lib shared helpers must not import back into CLI entry scripts.',
    ),
  },
  {
    files: ['packages/*/src/**/*.{ts,tsx}', 'apps/*/src/**/*.{ts,tsx}', 'apps/*/scripts/**/*.{js,mjs}', 'scripts/**/*.{js,mjs}'],
    ignores: ['**/*.test.*', '**/*.spec.*', '**/__fixtures__/**', '**/test/**', '**/contract/**'],
    rules: {
      'max-lines': ['error', { max: 650, skipBlankLines: false, skipComments: false }],
    },
  },
]

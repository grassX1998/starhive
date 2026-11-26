/**
 * ESLint flat config.
 *
 * Package boundaries (docs/architecture.md §包边界): protocol is pure and
 * imports no other @starhive/* package; web talks to gateway over HTTP/WS only;
 * gateway and broker never import each other (message edges only).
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
  {
    files: ['packages/protocol/src/**/*.{ts,tsx}'],
    rules: ban(['@starhive/*'], 'protocol is pure and must not import another @starhive/* package.'),
  },
  {
    files: ['packages/web-server/src/**/*.{ts,tsx}'],
    rules: ban(
      ['@starhive/gateway', '@starhive/broker', '@starhive/web', '@starhive/launcher', '@starhive/release'],
      'web-server must stay decoupled from gateway, broker, web, launcher, and release.',
    ),
  },
  {
    files: ['packages/launcher/src/**/*.{ts,tsx}'],
    rules: ban(['@starhive/gateway', '@starhive/broker', '@starhive/web'], 'launcher must stay business-agnostic.'),
  },
  {
    files: ['packages/gateway/src/**/*.{ts,tsx}'],
    ignores: ['**/*.e2e.test.ts'],
    rules: ban(['@starhive/broker', '@starhive/web'], 'gateway↔broker is message-only; web is served as built assets.'),
  },
  {
    files: ['packages/broker/src/**/*.{ts,tsx}'],
    rules: ban(['@starhive/gateway', '@starhive/web'], 'broker↔gateway is message-only.'),
  },
  {
    files: ['packages/web/src/**/*.{ts,tsx}'],
    rules: ban(['@starhive/gateway', '@starhive/broker', '@starhive/launcher'], 'web must use HTTP/WS, not server packages.'),
  },
  // Intra-package layering guardrails (prevent upward/reverse dependencies)
  {
    files: ['packages/protocol/src/ui.ts', 'packages/protocol/src/rest.ts'],
    rules: ban(['./broker', './broker.js'], 'protocol UI/REST schemas must import shared domain schemas from ./common.js, ./fs.js, or ./git.js, not ./broker.js.'),
  },
  {
    files: ['packages/web/src/conn/**/*.{ts,tsx}'],
    ignores: ['**/*.test.{ts,tsx}'],
    rules: ban(['../state/appState', '../state/appState.*', '../state/workspaceState', '../state/workspaceState.*'], 'web/conn transport layer must not depend on React state stores; share types via conn/types.ts.'),
  },
  {
    files: ['packages/web/src/components/editor/use*.ts'],
    rules: ban(['./EditorArea', './EditorArea.*', './FileTree', './FileTree.*'], 'editor hooks must import shared types from ./editorTypes instead of UI components.'),
  },
  {
    files: ['packages/broker/src/agentConfig/scan.ts'],
    rules: ban(['./render', './render.*'], 'agentConfig scanner must not depend on renderer; share helpers via ./naming.js or ./parsers/.'),
  },
  {
    files: ['packages/broker/src/chat/storage/**/*.ts'],
    rules: ban(['../adapters/*', '../agent-host', '../agent-host.*', '../manager', '../manager.*'], 'chat/storage is a persistence layer and must not import adapters or runtime hosts.'),
  },
  {
    files: ['packages/broker/src/chat/adapters/shared/**/*.ts'],
    rules: ban(['../claude', '../claude.*', '../codex', '../codex.*', '../opencode', '../opencode.*', '../agy', '../agy.*', '../../agent-host', '../../agent-host.*', '../../manager', '../../manager.*'], 'chat/adapters/shared primitives must stay adapter-agnostic.'),
  },
  {
    files: ['packages/protocol/src/chatSchemas/**/*.ts'],
    rules: ban(['../chat', '../chat.*'], 'chatSchemas submodules must not import the ../chat barrel.'),
  },
  {
    files: ['packages/protocol/src/agentConfigSchemas/**/*.ts'],
    rules: ban(['../agentConfig', '../agentConfig.*'], 'agentConfigSchemas submodules must not import the ../agentConfig barrel.'),
  },
  {
    files: ['packages/gateway/src/storeRepos/**/*.ts'],
    rules: ban(['../store', '../store.*', '../server', '../server.*', '../uiHub', '../uiHub.*', '../ui/*', '../brokerHub', '../brokerHub.*'], 'gateway/storeRepos persistence layer must not import facades, HTTP servers, or hubs.'),
  },
  {
    files: ['packages/gateway/src/ui/**/*.ts'],
    rules: ban(['../uiHub', '../uiHub.*', '../server', '../server.*'], 'gateway/ui helpers must not import back into uiHub or server.'),
  },
  {
    files: ['packages/broker/src/chat/managerParts/**/*.ts'],
    rules: ban(['../manager', '../manager.*'], 'chat/managerParts must not import back into ../manager.'),
  },
  {
    files: ['packages/broker/src/chat/host/**/*.ts'],
    rules: ban(['../agent-host', '../agent-host.*'], 'chat/host controllers must not import back into ../agent-host.'),
  },
  {
    files: ['packages/broker/src/chat/adapters/claude/**/*.ts'],
    rules: ban(['../claude', '../claude.*'], 'claude adapter submodules must not import back into ../claude.'),
  },
  {
    files: ['packages/broker/src/chat/adapters/opencode/**/*.ts'],
    rules: ban(['../opencode', '../opencode.*'], 'opencode adapter submodules must not import back into ../opencode.'),
  },
  {
    files: ['packages/broker/src/chat/adapters/agy/**/*.ts'],
    rules: ban(['../agy', '../agy.*'], 'agy adapter submodules must not import back into ../agy.'),
  },
  // Phase 3 intra-package layering guardrails
  {
    files: ['packages/gateway/src/releases/**/*.ts'],
    rules: ban(['../releases', '../releases.*'], 'gateway/releases submodules must not import back into ../releases.'),
  },
  {
    files: ['packages/gateway/src/broker/**/*.ts'],
    rules: ban(['../brokerHub', '../brokerHub.*'], 'gateway/broker submodules must not import back into ../brokerHub.'),
  },
  {
    files: ['packages/gateway/src/provisioning/**/*.ts'],
    rules: ban(['../install-script', '../install-script.*', '../join-script', '../join-script.*'], 'gateway/provisioning helpers must not import back into install-script or join-script.'),
  },
  {
    files: ['packages/broker/src/chat/adapters/codex/**/*.ts'],
    rules: ban(['../codex', '../codex.*'], 'codex adapter submodules must not import back into ../codex.'),
  },
  {
    files: ['packages/broker/src/rpc/**/*.ts'],
    rules: ban(['../client', '../client.*'], 'broker/rpc submodules must not import back into ../client.'),
  },
  {
    files: ['packages/launcher/src/staleChild.ts', 'packages/launcher/src/rollbackHook.ts', 'packages/launcher/src/processControl.ts', 'packages/launcher/src/cli.ts'],
    rules: ban(['./launcher', './launcher.*'], 'launcher helper modules must not import back into ./launcher.'),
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
    files: ['packages/web/src/components/chat/useChatSessionActions.ts'],
    rules: ban(['./ChatSession', './ChatSession.*'], 'useChatSessionActions must not import back into ./ChatSession.'),
  },
  // Phase 4 intra-package layering & file-size guardrails
  {
    files: ['packages/broker/src/shared/**/*.ts'],
    rules: ban(['../client', '../client.*', '../rpc/*', '../chat/*'], 'broker/shared primitives must stay dependency-free of transport and chat layers.'),
  },
  {
    files: [
      'packages/web/src/state/chatStore.ts',
      'packages/web/src/state/chat/snapshot.ts',
      'packages/web/src/state/chat/types.ts',
      'packages/web/src/state/chat/coalesce.ts',
    ],
    rules: ban(['../copy', '../copy.*', '../../copy', '../../copy.*', '../components/*', '../../components/*'], 'chat state reducer must stay decoupled from UI copy tables and React components.'),
  },
  {
    files: ['packages/web/src/theme/**/*.{ts,tsx}'],
    ignores: ['**/*.test.{ts,tsx}'],
    rules: ban(
      [
        '../ui/*',
        '../components/*',
        '../layout/*',
        '../hooks/*',
        '../state/*',
        '../conn/*',
        '../App',
        '../App.*',
      ],
      'web/theme L0 foundation must not depend on ui, components, layout, hooks, state, transport, or App.',
    ),
  },
  {
    files: ['packages/web/src/ui/**/*.{ts,tsx}'],
    ignores: ['**/*.test.{ts,tsx}'],
    rules: ban(
      [
        '../layout/*',
        '../components/*',
        '../hooks/*',
        '../state/*',
        '../conn/*',
        '../App',
        '../App.*',
      ],
      'web/ui L1 atomic primitives must stay decoupled from layout, components, hooks, stores, transport, and App.',
    ),
  },
  {
    files: ['packages/web/src/layout/**/*.{ts,tsx}'],
    ignores: ['**/*.test.{ts,tsx}'],
    rules: ban(
      ['../components/*', '../state/*', '../conn/*', '../App', '../App.*'],
      'web/layout L2 container primitives must stay decoupled from feature components, stores, transport, and App.',
    ),
  },
  {
    files: ['packages/web/src/hooks/useAppWorkspaceDerived.ts'],
    rules: ban(['../App', '../App.*'], 'app hooks must not import back into ../App.'),
  },
  {
    files: ['scripts/lib/**/*.mjs'],
    rules: ban(['../build-release*', '../dev-local*', '../install-hub*', '../install-net*'], 'scripts/lib shared helpers must not import back into CLI entry scripts.'),
  },
  {
    files: ['packages/*/src/**/*.{ts,tsx}', 'scripts/**/*.{js,mjs}'],
    ignores: ['**/*.test.*', '**/*.spec.*', '**/__fixtures__/**', '**/test/**', '**/contract/**'],
    rules: {
      'max-lines': ['error', { max: 1000, skipBlankLines: false, skipComments: false }],
    },
  },
]

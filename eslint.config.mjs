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
]

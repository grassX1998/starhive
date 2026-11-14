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
]

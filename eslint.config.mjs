/**
 * ESLint flat config — fast lexical layer for docs/21 §2 compile deps.
 *
 * dependency-cruiser (.dependency-cruiser.cjs) resolves the real source graph
 * and is authoritative for D-1..D-5 including cycles. ESLint complements it by
 * rejecting bare `@starhive/*` imports in the wrong package at edit time (no
 * resolution needed), and by covering the non-typechecked scripts/ files.
 */
import tseslint from 'typescript-eslint'

/** Build a no-restricted-imports pattern list with a D-rule message. */
const ban = (rule, names, hint) => ({
  'no-restricted-imports': [
    'error',
    {
      patterns: [{ group: names, message: `${rule}: ${hint}` }],
    },
  ],
})

export default [
  {
    ignores: ['**/node_modules/**', '**/lib/**', 'docs/**', '.artifacts/**', '**/*.d.ts'],
  },
  {
    files: ['**/*.{js,mjs}'],
    languageOptions: { ecmaVersion: 'latest', sourceType: 'module' },
  },
  {
    files: ['**/*.cjs'],
    languageOptions: { ecmaVersion: 'latest', sourceType: 'commonjs' },
  },
  {
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: { ecmaVersion: 'latest', sourceType: 'module' },
    },
  },
  {
    files: ['packages/contracts/src/**/*.{ts,tsx}'],
    rules: ban(
      'D-1',
      ['@starhive/*'],
      'contracts depends on zod only; it must not import another @starhive/* package.',
    ),
  },
  {
    files: ['packages/node/src/**/*.{ts,tsx}'],
    rules: ban(
      'D-2',
      ['@starhive/control', '@starhive/control/*', '@starhive/vault', '@starhive/vault/*', '@starhive/web', '@starhive/web/*'],
      'node must not import control/vault/web (node↔control is message-only).',
    ),
  },
  {
    files: ['packages/vault/src/**/*.{ts,tsx}'],
    rules: ban(
      'D-3',
      ['@starhive/control', '@starhive/control/*', '@starhive/node', '@starhive/node/*', '@starhive/web', '@starhive/web/*'],
      'vault must not import business domains; use interfaces + capabilities.',
    ),
  },
  {
    files: ['packages/web/src/**/*.{ts,tsx}'],
    rules: ban(
      'D-4',
      ['@starhive/control', '@starhive/control/*', '@starhive/node', '@starhive/node/*', '@starhive/vault', '@starhive/vault/*'],
      'the web client must not import server packages; use RPC/WS.',
    ),
  },
  {
    files: ['packages/control/src/**/*.{ts,tsx}'],
    ignores: ['**/*.test.ts'],
    rules: ban(
      'D-5',
      ['@starhive/node', '@starhive/node/*', '@starhive/web', '@starhive/web/*'],
      'control↔node has no compile edge; only message edges. Integration tests are exempt.',
    ),
  },
  {
    // D-9: packages/dsh is the only package bridging control + web; it is pure
    // assembly, so its host half must not pull browser code or node/vault.
    files: ['packages/dsh/src/**/*.{ts,tsx}'],
    rules: ban(
      'D-9',
      ['@starhive/web', '@starhive/web/*', '@starhive/node', '@starhive/node/*', '@starhive/vault', '@starhive/vault/*'],
      'the assembly package may import control only; the browser half is built, not imported.',
    ),
  },
]

/**
 * Build the DSH **client** artifact for @starhive/web.
 *
 * DSH 0.2.2-alpha.2 serves client plugins as prebuilt lazy-CJS factories
 * registered on `window.__ModuleLoader__.load({ id, factory })`; the host does
 * NOT compile plugin source. Baseline modules (`react`, `react/jsx-runtime`,
 * `@deepseek-ai/dsh-client-ui-primitives`, ...) are provided by the shell and
 * must stay external.
 *
 * Output: lib/client.js
 */
import { build } from 'esbuild'
import { mkdir, writeFile } from 'node:fs/promises'

const ID = '@starhive/web'

const result = await build({
  entryPoints: ['src/client.tsx'],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'browser',
  target: 'es2022',
  jsx: 'automatic',
  sourcemap: true,
  logLevel: 'info',
  // Shell-provided baseline modules and React are resolved by the loader at
  // runtime; bundling them would duplicate React and break hooks.
  external: [
    'react',
    'react/jsx-runtime',
    'react-dom',
    'react-dom/client',
    '@deepseek-ai/*',
    'zod',
    '@tanstack/*',
  ],
})

const out = result.outputFiles.find((file) => !file.path.endsWith('.map'))
const map = result.outputFiles.find((file) => file.path.endsWith('.map'))
if (!out) throw new Error('esbuild produced no JS output')

const wrapped = `window.__ModuleLoader__.load({
\tid: ${JSON.stringify(ID)},
\tfactory: (require) => {
\t\tvar module = { exports: {} };
\t\tvar exports = module.exports;
${out.text}
\t\treturn module.exports;
\t}
});
${map ? `//# sourceMappingURL=client.js.map\n` : ''}`

await mkdir('lib', { recursive: true })
await writeFile('lib/client.js', wrapped)
if (map) await writeFile('lib/client.js.map', map.text)
console.log(`built lib/client.js (${wrapped.length} bytes)`)

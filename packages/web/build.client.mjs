/**
 * Build the DSH **client** artifact for @starhive/web.
 *
 * DSH 0.2.2-alpha.2 serves client plugins as prebuilt lazy-CJS factories
 * registered on `window.__ModuleLoader__.load({ id, factory })`; the host does
 * NOT compile plugin source. Baseline modules (`react`, `react/jsx-runtime`,
 * `@deepseek-ai/dsh-client-ui-primitives`, ...) are provided by the shell and
 * must stay external.
 *
 * M0 registers two modules from one file:
 *   - `@starhive/web-icons` (zero business dependencies)
 *   - `@starhive/web`       (shell: R1 layout wiring; requires the icons module)
 *
 * A DSH client bundle is addressed by its package name, so the shell module id
 * must equal the package name. The icons factory is registered by the same
 * script and materialized by the shell's `require('@starhive/web-icons')`.
 *
 * Output: lib/client.js (+ an indexed source map).
 */
import { build } from 'esbuild'
import { mkdir, writeFile } from 'node:fs/promises'

const SHELL_ID = '@starhive/web'
const ICONS_ID = '@starhive/web-icons'
const TERM_ID = '@starhive/web-term-xterm'

// Shell-provided baseline modules and React are resolved by the loader at
// runtime; bundling them would duplicate React and break hooks.
const BASELINE_EXTERNALS = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/*',
  'zod',
  '@tanstack/*',
]

/**
 * Intentionally bundled third-party modules (docs/21 §4.4 xterm form).
 *
 * They are compiled into the `@starhive/web-term-xterm` registration, whose
 * factory only runs when the terminal panel first mounts. `check-web-externals`
 * reads this list so the D-4 manifest check distinguishes "bundled on purpose"
 * from "silently leaked into the browser bundle".
 */
const BUNDLED_MODULES = ['@xterm/xterm', '@xterm/addon-fit', '@xterm/xterm/css/xterm.css']

const ENTRIES = [
  {
    id: ICONS_ID,
    entry: 'src/client-icons.ts',
    external: BASELINE_EXTERNALS,
  },
  {
    id: TERM_ID,
    entry: 'src/client-xterm.ts',
    external: BASELINE_EXTERNALS,
    loader: { '.css': 'text' },
    // xterm is ~120KB gzip; minify the lazy module so its cost stays bounded.
    minify: true,
  },
  {
    id: SHELL_ID,
    entry: 'src/client.tsx',
    external: [...BASELINE_EXTERNALS, ICONS_ID, TERM_ID],
  },
]

/** Compile one lazy-CJS module body and return its code + raw source map. */
async function compile(entry, external, loader, minify = false) {
  const result = await build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'browser',
    target: 'es2022',
    jsx: 'automatic',
    charset: 'utf8',
    // The lazy xterm module skips maps: xterm ships a ~1.9MB map that esbuild
    // would otherwise inline (the terminal bundle would balloon to ~3MB).
    sourcemap: !minify,
    logLevel: 'info',
    external,
    minify,
    ...(loader === undefined ? {} : { loader }),
  })
  const out = result.outputFiles.find((file) => !file.path.endsWith('.map'))
  const map = result.outputFiles.find((file) => file.path.endsWith('.map'))
  if (!out) throw new Error(`esbuild produced no JS output for ${entry}`)
  // `write:false` + sourcemap bubbles dependency maps in as inline data URLs;
  // strip them and keep the indexed section map assembled below instead.
  const code = out.text.replace(/\n?\/\/# sourceMappingURL=data:[^\n]*/g, '')
  return { code, map: map ? JSON.parse(map.text) : null }
}

const pieces = []
const sections = []
let output = '/** @starhive/web — lazy-CJS client bundle: starhive-web-icons + starhive-web-shell */\n'

for (const { id, entry, external, loader, minify } of ENTRIES) {
  const compiled = await compile(entry, external, loader, minify === true)
  // The wrapper keeps the compiled body at column 0 so indexed source-map
  // sections line up without column adjustment.
  const prefix =
    `window.__ModuleLoader__.load({\n` +
    `\tid: ${JSON.stringify(id)},\n` +
    `\tfactory: (require) => {\n` +
    `\t\tvar module = { exports: {} };\n` +
    `\t\tvar exports = module.exports;\n`
  const lineOffset = (output + prefix).split('\n').length - 1
  const code = compiled.code.endsWith('\n') ? compiled.code : `${compiled.code}\n`
  output += `${prefix}${code}\t\treturn module.exports;\n\t}\n});\n`
  if (compiled.map) sections.push({ offset: { line: lineOffset, column: 0 }, map: compiled.map })
  pieces.push(id)
}

output += '//# sourceMappingURL=client.js.map\n'

await mkdir('lib', { recursive: true })
await writeFile('lib/client.js', output)
await writeFile('lib/client.js.map', JSON.stringify({ version: 3, file: 'client.js', sections }))
console.log(`built lib/client.js (${output.length} bytes; registrations: ${pieces.join(', ')})`)

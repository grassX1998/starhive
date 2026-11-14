/**
 * Build the DSH **client** artifact of the single starhive plugin.
 *
 * The web source lives here, but the artifact is shipped by `@starhive/dsh`
 * (docs/21 §1.4): DSH reads `dsh.client` only from a Loader row's exact package
 * name and the browser module id must equal that name. `packages/dsh` runs
 * this script with `--out ../dsh/lib`.
 *
 * DSH 0.2.2-alpha.2 serves client plugins as prebuilt lazy-CJS factories
 * registered on `window.__ModuleLoader__.load({ id, factory })`; the host does
 * NOT compile plugin source. Baseline modules (`react`, `react/jsx-runtime`,
 * `@deepseek-ai/dsh-client-ui-primitives`, ...) are provided by the shell and
 * must stay external.
 *
 * Default target (`node build.client.mjs`) registers the two modules every page
 * needs from one file:
 *   - `@starhive/web-icons` (zero business dependencies)
 *   - `@starhive/dsh`       (shell: keyed main=starhive + native-direct chat)
 *
 * A DSH client bundle is addressed by its package name, so the shell module id
 * must equal the package name. The icons factory is registered by the same
 * script and materialized by the shell's `require('@starhive/web-icons')`.
 *
 * Optional target (`node build.client.mjs --term`, package script `build:term`)
 * emits the P1 terminal module `@starhive/web-term-xterm` to `lib/client.term.js`
 * instead. It is deliberately **not** part of the default main bundle: xterm is
 * ~120KB gzip and the Device page loads it lazily through
 * `views/device/terminal-xterm.ts` (recovery steps in `packages/web/README.md`).
 *
 * Output: <out>/client.js (+ an indexed source map), or <out>/client.term.js;
 * `<out>` defaults to `packages/web/lib` (`--out <dir>` overrides).
 */
import { build } from 'esbuild'
import { mkdir, writeFile } from 'node:fs/promises'

const SHELL_ID = '@starhive/dsh'
const ICONS_ID = '@starhive/web-icons'
const TERM_ID = '@starhive/web-term-xterm'

const TERM_ONLY = process.argv.includes('--term')
const outFlag = process.argv.indexOf('--out')
const OUT_DIR = outFlag === -1 ? '' : process.argv[outFlag + 1]
if (OUT_DIR === undefined || OUT_DIR.startsWith('--')) throw new Error('--out requires a directory')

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
 * They are compiled into the `@starhive/web-term-xterm` registration (the
 * optional `--term` target), whose factory only runs when the terminal panel
 * mounts. `check-web-externals` reads this list so the D-4 manifest check
 * distinguishes "bundled on purpose" from "silently leaked into the browser
 * bundle".
 */
const BUNDLED_MODULES = ['@xterm/xterm', '@xterm/addon-fit', '@xterm/xterm/css/xterm.css']

const TERM_ENTRY = {
  id: TERM_ID,
  entry: 'src/client-xterm.ts',
  external: BASELINE_EXTERNALS,
  loader: { '.css': 'text' },
  // xterm is ~120KB gzip; minify the lazy module so its cost stays bounded.
  minify: true,
}

const ENTRIES = TERM_ONLY
  ? [TERM_ENTRY]
  : [
      {
        id: ICONS_ID,
        entry: 'src/client-icons.ts',
        external: BASELINE_EXTERNALS,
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
    // A path is required for external source maps even with `write: false`;
    // nothing is written to disk here.
    outfile: 'module.js',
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
  // The wrapper supplies its own indexed section map, so drop esbuild's
  // per-module reference (and any inline data URL variant).
  const code = out.text.replace(/\n?\/\/# sourceMappingURL=[^\n]*/g, '')
  return { code, map: map ? JSON.parse(map.text) : null }
}

const pieces = []
const sections = []
let output = TERM_ONLY
  ? '/** @starhive/dsh — optional P1 lazy-CJS terminal module: starhive-web-term-xterm */\n'
  : '/** @starhive/dsh — lazy-CJS client bundle: starhive-web-icons + starhive-web-shell */\n'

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

const outName = TERM_ONLY ? 'client.term.js' : 'client.js'
const outFile = OUT_DIR === '' ? `lib/${outName}` : `${OUT_DIR}/${outName}`
if (sections.length > 0) output += `//# sourceMappingURL=${outName}.map\n`

await mkdir(OUT_DIR === '' ? 'lib' : OUT_DIR, { recursive: true })
await writeFile(outFile, output)
if (sections.length > 0) {
  await writeFile(
    `${outFile}.map`,
    JSON.stringify({ version: 3, file: outName, sections }),
  )
}
console.log(
  `built ${outFile} (${output.length} bytes; registrations: ${pieces.join(', ')})`,
)

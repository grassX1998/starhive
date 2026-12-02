#!/usr/bin/env node
/**
 * 将 `packages/broker/src/desktopHostEntry.ts` 打包为纯 JS 单文件 `apps/desktop/resources/host/desktop-host.mjs`：
 * - 供 Electron 主进程以 `ELECTRON_RUN_AS_NODE=1` 运行；
 * - 静态断言打包产物与依赖图中零 `.node` 原生二进制、零 `node-pty`、零 `tmux`。
 */
import { mkdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const DESKTOP_DIR = resolve(HERE, '..')
const REPO_ROOT = resolve(DESKTOP_DIR, '..', '..')

const FORBIDDEN_INPUT_PATTERNS = [
  /node-pty/i,
  /\.node$/i,
  /(?:^|\/)packages\/broker\/src\/tmux\.ts$/,
  /(?:^|\/)packages\/broker\/src\/terminal\.ts$/,
  /(?:^|\/)packages\/broker\/src\/mesh\/peerSession\.ts$/,
]

/** 动态定位仓库已安装的 esbuild（支持直接依赖或 pnpm 嵌套依赖）。 */
async function loadEsbuild() {
  const req = createRequire(import.meta.url)
  try {
    return req('esbuild')
  } catch {
    const tsupEntry = req.resolve('tsup', { paths: [REPO_ROOT] })
    const tsupReq = createRequire(tsupEntry)
    return tsupReq('esbuild')
  }
}

/** 校验 esbuild metafile 与输出源码不含任何原生模块或节点端终端模块。 */
export function assertZeroNativeHostBundle(metafile, outFilePath) {
  const inputs = Object.keys(metafile.inputs ?? {}).map(p => p.replace(/\\/g, '/'))
  for (const inputPath of inputs) {
    for (const pattern of FORBIDDEN_INPUT_PATTERNS) {
      if (pattern.test(inputPath)) {
        throw new Error(`desktop-host bundle violated zero-native invariant: matched ${pattern} in ${inputPath}`)
      }
    }
  }
  const code = readFileSync(outFilePath, 'utf8')
  if (/['"]node-pty['"]/.test(code) || /\.node['"]/.test(code)) {
    throw new Error('desktop-host bundle output contains forbidden node-pty or .node reference')
  }
  return { inputCount: inputs.length, bytes: Buffer.byteLength(code, 'utf8') }
}

export async function buildDesktopHostBundle(options = {}) {
  const entryPoint =
    options.entryPoint ?? join(REPO_ROOT, 'packages', 'broker', 'src', 'desktopHostEntry.ts')
  const outFile =
    options.outFile ?? join(DESKTOP_DIR, 'resources', 'host', 'desktop-host.mjs')
  mkdirSync(dirname(outFile), { recursive: true })

  const esbuild = await loadEsbuild()
  const result = await esbuild.build({
    entryPoints: [entryPoint],
    outfile: outFile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    conditions: ['source', 'node', 'import', 'default'],
    sourcemap: false,
    metafile: true,
    // ESM 产物中兼容 CJS 依赖（如 ws 可选依赖）的 createRequire shim
    banner: {
      js: "import { createRequire as __shCreateRequire } from 'node:module'; const require = __shCreateRequire(import.meta.url);",
    },
    external: ['bufferutil', 'utf-8-validate'],
  })

  const stats = assertZeroNativeHostBundle(result.metafile, outFile)
  return { outFile, ...stats }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const res = await buildDesktopHostBundle()
  process.stdout.write(
    `Built desktop-host bundle: ${res.outFile} (${(res.bytes / 1024).toFixed(1)} KiB, ${res.inputCount} inputs, 0 native addons)\n`,
  )
}

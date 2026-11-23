import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { DARWIN_PLATFORMS, darwinPackageName } from '../../packages/gateway/src/join-script.ts'
import { GO_SHA256, GO_VERSION, TAILSCALE_VERSION } from './constants.mjs'
import { sha256File } from './templates.mjs'
import { hubPaths, netPaths } from './args.mjs'
import { log, rerenderJoinScript, run, verifyTailscalePackage } from './exec.mjs'

function ensureGoToolchain(options) {
  const toolchainDir = join(options.netRoot, 'toolchain')
  const goRoot = join(toolchainDir, `go${GO_VERSION}`)
  const goBin = join(goRoot, 'bin', 'go')
  if (existsSync(goBin)) return goBin
  const url = `https://go.dev/dl/go${GO_VERSION}.linux-amd64.tar.gz`
  if (options.dryRun) {
    log(`[dry-run] download ${url} -> ${goRoot}`)
    return goBin
  }
  mkdirSync(toolchainDir, { recursive: true, mode: 0o700 })
  const archive = join(toolchainDir, `go${GO_VERSION}.tgz.tmp-${process.pid}`)
  const staging = `${goRoot}.tmp-${process.pid}`
  try {
    execFileSync('curl', ['-fsSL', '--retry', '3', '-o', archive, url], { stdio: 'inherit' })
    const actual = sha256File(archive)
    if (actual !== GO_SHA256) throw new Error(`go toolchain sha256 mismatch: ${actual}`)
    mkdirSync(staging, { recursive: true })
    execFileSync('tar', ['-xzf', archive, '-C', staging, '--strip-components=1'])
    renameSync(staging, goRoot)
  } finally {
    rmSync(archive, { force: true })
    rmSync(staging, { recursive: true, force: true })
  }
  log(`go toolchain installed: ${goRoot}`)
  return goBin
}

function buildDarwinPackages(options, hub, goBin) {
  const toolchainDir = join(options.netRoot, 'toolchain')
  const gopath = join(toolchainDir, 'gopath')
  const { GOBIN: _ignored, ...inherited } = process.env // 交叉编译的 go install 不允许设置 GOBIN
  const env = {
    ...inherited,
    GOPATH: gopath,
    GOCACHE: join(toolchainDir, 'gocache'),
    GOTOOLCHAIN: 'local',
    GOFLAGS: '-trimpath',
    CGO_ENABLED: '0',
    GOOS: 'darwin',
  }
  for (const platform of DARWIN_PLATFORMS) {
    const goarch = platform.slice('darwin-'.length)
    const target = join(hub.bootstrapDir, darwinPackageName(platform))
    if (options.dryRun) {
      log(`[dry-run] build tailscale ${TAILSCALE_VERSION} for ${platform} -> ${target}`)
      continue
    }
    run(
      goBin,
      [
        'install',
        '-ldflags=-s -w',
        `tailscale.com/cmd/tailscale@v${TAILSCALE_VERSION}`,
        `tailscale.com/cmd/tailscaled@v${TAILSCALE_VERSION}`,
      ],
      { env: { ...env, GOARCH: goarch } },
    )
    mkdirSync(hub.bootstrapDir, { recursive: true, mode: 0o700 })
    const tmp = `${target}.tmp-${process.pid}`
    try {
      execFileSync('tar', ['-czf', tmp, '-C', join(gopath, 'bin', `darwin_${goarch}`), 'tailscale', 'tailscaled'])
      verifyTailscalePackage(tmp)
      chmodSync(tmp, 0o644)
      renameSync(tmp, target)
    } finally {
      rmSync(tmp, { force: true })
    }
    log(`tailscale package: ${target}`)
  }
}

export async function runMacos(options) {
  if (process.platform !== 'linux' || process.arch !== 'x64') {
    throw new Error('macOS 包只能在 Linux x86_64 的 hub 上构建')
  }
  const hub = hubPaths(options.hubRoot)
  if (!existsSync(hub.config) && !options.dryRun) {
    throw new Error(`hub config not found: ${hub.config}（先运行 install-net.mjs init）`)
  }
  const goBin = ensureGoToolchain(options)
  buildDarwinPackages(options, hub, goBin)
  if (options.dryRun) {
    log(`[dry-run] join.sh re-render -> ${hub.bootstrapDir}/join.sh`)
    return 0
  }
  const tailnet = JSON.parse(readFileSync(hub.config, 'utf8'))?.tailnet
  if (typeof tailnet !== 'object' || tailnet === null) {
    throw new Error('hub state/config.json 没有 tailnet 段：先运行 install-net.mjs init')
  }
  rerenderJoinScript(tailnet, hub)
  log('join.sh re-rendered（含 macOS 包）')
  return 0
}


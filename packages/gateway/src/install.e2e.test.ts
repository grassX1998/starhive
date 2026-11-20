import { spawn, spawnSync } from 'node:child_process'
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  statSync,
  writeSync,
} from 'node:fs'
import { join } from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

import { fingerprintPublicKey } from '@starhive/release'

import {
  BUILD_RELEASE_SCRIPT,
  LAUNCHER_BUNDLE,
  REPO_ROOT,
  makeArtifact,
  makeSigningKey,
  writeTrust,
  type SigningMaterial,
} from './release-test-utils.js'
import { httpsCall, loginHttps, runCleanup, startTlsGateway, tempDir } from './tls-test-utils.js'

interface Uploadable {
  tgz: Uint8Array
  manifestBytes: Uint8Array
  signature: string
}

let signingPromise: Promise<SigningMaterial> | undefined

function signing(): Promise<SigningMaterial> {
  signingPromise ??= makeSigningKey(tempDir('starhive-install-e2e-signing-'))
  return signingPromise
}

function latestFile(dir: string, pattern: RegExp): string {
  const match = readdirSync(dir)
    .filter(name => pattern.test(name))
    .sort()
    .at(-1)
  if (match === undefined) throw new Error(`no file matching ${String(pattern)} in ${dir}`)
  return join(dir, match)
}

function upload(harness: Awaited<ReturnType<typeof startTlsGateway>>, cookie: string, artifact: Uploadable) {
  return httpsCall(`${harness.gateway.url}/api/artifacts`, {
    method: 'POST',
    ca: harness.ca,
    headers: { 'content-type': 'application/json', cookie, origin: harness.gateway.url },
    body: JSON.stringify({
      tgzBase64: Buffer.from(artifact.tgz).toString('base64'),
      manifestBase64: Buffer.from(artifact.manifestBytes).toString('base64'),
      signature: artifact.signature,
    }),
    timeoutMs: 120_000,
  })
}

async function installCommandFor(
  harness: Awaited<ReturnType<typeof startTlsGateway>>,
  cookie: string,
): Promise<{ token: string; command: string }> {
  const response = await httpsCall(`${harness.gateway.url}/api/join-tokens`, {
    method: 'POST',
    ca: harness.ca,
    headers: { 'content-type': 'application/json', cookie, origin: harness.gateway.url },
    body: JSON.stringify({}),
  })
  if (response.status !== 200) throw new Error(`join token failed: HTTP ${response.status}`)
  const body = JSON.parse(response.body.toString('utf8')) as {
    token: string
    installCommand: string
  }
  return { token: body.token, command: body.installCommand }
}

function runInstall(
  command: string,
  root: string,
  home: string,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  // 测试机常带 http(s)_proxy / ALL_PROXY；剥离后模拟设备的干净环境（ZT 地址本就不走代理）。
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of [
    'http_proxy',
    'https_proxy',
    'all_proxy',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'ALL_PROXY',
  ]) {
    delete env[key]
  }
  // 必须用异步 spawn：spawnSync 会阻塞事件循环，让同进程的 TLS gateway 无法完成握手。
  return new Promise(resolveRun => {
    const child = spawn('sh', ['-c', command], {
      env: {
        ...env,
        HOME: home,
        STARHIVE_INSTALL_ROOT: root,
        STARHIVE_NO_SYSTEMD: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => {
      stdout += String(chunk)
    })
    child.stderr.on('data', chunk => {
      stderr += String(chunk)
    })
    const timer = setTimeout(() => child.kill('SIGKILL'), 120_000)
    child.on('close', code => {
      clearTimeout(timer)
      resolveRun({ status: code, stdout, stderr })
    })
  })
}

afterAll(async () => {
  await runCleanup()
})

describe('install.sh end to end', () => {
  it('verifies signed artifacts, installs the layout, enrolls, repairs idempotently, and rejects tampering', async () => {
    const material = await signing()
    const harness = await startTlsGateway({ publicUrl: true })
    writeTrust(harness.root, material.publicKeyPem, material.fingerprint)
    const cookie = await loginHttps(harness)

    // 真实 broker 制品（含 node-pty）由 build-release 构建并用同一把测试密钥签名。
    const dist = tempDir('starhive-install-e2e-dist-')
    const build = spawnSync(
      process.execPath,
      [
        BUILD_RELEASE_SCRIPT,
        '--out',
        dist,
        '--key',
        material.keyPath,
        '--only',
        'broker',
        // e2e 只需要本机 linux-x64 制品，避免测试触发跨平台下载。
        '--platform',
        'linux-x64',
      ],
      { cwd: REPO_ROOT, encoding: 'utf8', timeout: 120_000 },
    )
    expect(build.status, build.stderr).toBe(0)
    const brokerTgz = latestFile(dist, /^starhive-broker-.*\.tgz$/)
    const brokerManifest = latestFile(dist, /^starhive-broker-.*\.manifest\.json$/)
    const brokerSignature = latestFile(dist, /^starhive-broker-.*\.manifest\.sig$/)
    const brokerVersion = (
      JSON.parse(readFileSync(brokerManifest, 'utf8')) as { version: string }
    ).version
    const brokerArtifact: Uploadable = {
      tgz: readFileSync(brokerTgz),
      manifestBytes: readFileSync(brokerManifest),
      signature: readFileSync(brokerSignature, 'utf8').trim(),
    }

    const runtimeArtifact = await makeArtifact({
      kind: 'broker',
      version: 'node-test-linux-x64',
      files: {
        node: `#!/bin/sh\nexec '${process.execPath}' "$@"\n`,
      },
      signing: material,
      manifest: { name: '@starhive/runtime', node: process.version, platform: 'linux-x64' },
    })
    const launcherArtifact = await makeArtifact({
      kind: 'broker',
      version: 'launcher-test',
      files: { 'launcher.mjs': readFileSync(LAUNCHER_BUNDLE) },
      signing: material,
      manifest: { name: '@starhive/launcher' },
    })

    for (const artifact of [runtimeArtifact, launcherArtifact, brokerArtifact]) {
      const response = await upload(harness, cookie, artifact)
      expect(response.status).toBe(200)
    }

    const root = tempDir('starhive-install-e2e-root-')
    const home = tempDir('starhive-install-e2e-home-')
    const first = await installCommandFor(harness, cookie)
    const firstRun = await runInstall(first.command, root, home)
    expect(firstRun.status, firstRun.stderr).toBe(0)
    expect(firstRun.stdout).toContain('正在 enroll')
    expect(firstRun.stdout).toContain('已接入：')

    // 布局与凭据。
    expect(statSync(join(root, 'runtime', 'node')).mode & 0o111).not.toBe(0)
    expect(existsSync(join(root, 'launcher.mjs'))).toBe(true)
    expect(readlinkSync(join(root, 'current'))).toBe(`releases/${brokerVersion}`)
    expect(readFileSync(join(root, 'state', 'gateway-ca.pem'), 'utf8')).toBe(harness.ca)
    expect(readFileSync(join(root, 'tmux.conf'), 'utf8')).toContain('set -g exit-empty off')
    const credentials = JSON.parse(
      readFileSync(join(root, 'state', 'credentials.json'), 'utf8'),
    ) as { gatewayUrl: string; deviceId: string; deviceSecret: string }
    expect(credentials.gatewayUrl).toBe(harness.gateway.url)
    expect(credentials.deviceId.length).toBeGreaterThan(0)
    expect(credentials.deviceSecret.length).toBeGreaterThan(0)

    // 设备侧 trust.json 是 PEM 字符串数组（broker 格式）。
    const trusted = JSON.parse(readFileSync(join(root, 'state', 'trust.json'), 'utf8')) as string[]
    expect(trusted.map(key => fingerprintPublicKey(key))).toContain(material.fingerprint)

    // 设备已 enroll（未运行 broker，因此离线）。
    const devices = await httpsCall(`${harness.gateway.url}/api/devices`, {
      ca: harness.ca,
      headers: { cookie, origin: harness.gateway.url },
    })
    const list = (JSON.parse(devices.body.toString('utf8')) as { devices: Array<{ deviceId: string }> })
      .devices
    expect(list.map(device => device.deviceId)).toContain(credentials.deviceId)

    // 重复运行：凭据已存在 → 走设备 Bearer 修复路径，不重复 enroll。
    const credentialsBefore = readFileSync(join(root, 'state', 'credentials.json'))
    const second = await installCommandFor(harness, cookie)
    const secondRun = await runInstall(second.command, root, home)
    expect(secondRun.status, secondRun.stderr).toBe(0)
    expect(secondRun.stdout).toContain('检测到已有凭据')
    expect(secondRun.stdout).not.toContain('正在 enroll')
    expect(readFileSync(join(root, 'state', 'credentials.json'))).toEqual(credentialsBefore)
    // 修复路径用 Bearer，新的 join token 未被消耗：脚本端点仍可用。
    const tokenStillValid = await httpsCall(`${harness.gateway.url}/i/${second.token}`, {
      ca: harness.ca,
    })
    expect(tokenStillValid.status).toBe(200)

    // 篡改已存储的 broker tgz 一字节：sha256 校验失败，current 不变。
    const artifactsDir = join(harness.root, 'state', 'artifacts')
    const brokerDir = readdirSync(artifactsDir)
      .map(name => join(artifactsDir, name))
      .find(dir => {
        try {
          const meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8')) as {
            manifest?: { name?: string }
          }
          return meta.manifest?.name === '@starhive/broker'
        } catch {
          return false
        }
      })
    expect(brokerDir).toBeDefined()
    const storedTgz = join(brokerDir as string, 'artifact.tgz')
    const fd = openSync(storedTgz, 'r+')
    try {
      writeSync(fd, Buffer.from([0xff]), 0, 1, 0)
    } finally {
      closeSync(fd)
    }

    const third = await installCommandFor(harness, cookie)
    const thirdRun = await runInstall(third.command, root, home)
    expect(thirdRun.status).not.toBe(0)
    expect(`${thirdRun.stderr}${thirdRun.stdout}`).toMatch(/sha256 不匹配|签名校验失败/)
    expect(readlinkSync(join(root, 'current'))).toBe(`releases/${brokerVersion}`)
    expect(readFileSync(join(root, 'state', 'credentials.json'))).toEqual(credentialsBefore)
  }, 180_000)

})

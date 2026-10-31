#!/usr/bin/env node
/**
 * Password canary leak scan (WP-P1 checkpoint C5).
 *
 * Drives the built control modules through the password registration and
 * credential failure paths with one canary password, then scans every durable
 * and diagnostic surface that must never contain it:
 *
 *   - control SQLite database + WAL;
 *   - audit rows, device DTO, deployment operation/step/error JSON;
 *   - adapter recovery results for wrong password, missing sshpass, spawn
 *     failure and an undecryptable credential key.
 *
 * Each surface is checked for the plaintext, base64 and hex forms.
 *
 * Usage: node scripts/m5-password-leak-scan.mjs
 * Assumes the packages are built (`node scripts/m5-deploy-assert.mjs` builds).
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const REPO = join(import.meta.dirname, '..')
const CANARY = 'CANARY-password-scan-7d2e-唯一'

const results = []
function check(name, value, detail) {
  results.push({ name, pass: value === true })
  console.log(
    `${value === true ? 'PASS' : 'FAIL'} ${name}` +
      (detail === undefined ? '' : ` :: ${JSON.stringify(detail)}`),
  )
  return value === true
}

function encoded(value) {
  return [value, Buffer.from(value, 'utf8').toString('base64'), Buffer.from(value, 'utf8').toString('hex')]
}

function assertClean(label, surfaces) {
  const text = surfaces.join('\n')
  for (const value of encoded(CANARY)) {
    if (text.includes(value)) {
      check(`${label}: canary absent`, false, { encoding: value.slice(0, 12) })
      return false
    }
  }
  return check(`${label}: canary absent (plain/base64/hex)`, true)
}

function writeExecutable(path, content) {
  writeFileSync(path, content, { mode: 0o755 })
  chmodSync(path, 0o755)
}

async function load(relative) {
  return import(pathToFileURL(join(REPO, relative)).href)
}

function minimalManifest(arch) {
  return {
    schemaVersion: 1,
    id: 'leak-scan',
    target: { os: 'linux', arch, libc: 'glibc', tmuxMinVersion: '3.2' },
    items: [],
    compatibleUpTo: [],
    releaseDigest: 'e'.repeat(64),
    createdAt: new Date(0).toISOString(),
  }
}

const FAKE_SSH = `#!/bin/sh
cat > /tmp/__starhive_leakscan_stdin.$$
if grep -q 'root_exists=' /tmp/__starhive_leakscan_stdin.$$; then
  printf 'root_exists=0\\ncurrent=\\nprevious=\\npid=\\npid_alive=0\\nrelease_exists=0\\ntmp_exists=0\\nmarker=\\ninstalled=\\n'
  rm -f /tmp/__starhive_leakscan_stdin.$$; exit 0
fi
printf 'os=Linux\\narch=%s\\nlibc=glibc\\nhome=/tmp/leakscan-home\\navail_kb=999999999\\nnode_path=\\nnode_version=\\ntmux_path=/usr/bin/tmux\\ntmux_version=3.4\\n' '${process.arch === 'arm64' ? 'arm64' : 'x64'}'
rm -f /tmp/__starhive_leakscan_stdin.$$
`

async function main() {
  const root = mkdtempSync(join(tmpdir(), 'starhive-leakscan-'))
  chmodSync(root, 0o700)
  try {
    const { StoreService } = await load('packages/control/lib/core/store/index.js')
    const devices = await load('packages/control/lib/devices/index.js')
    const transport = await load('packages/control/lib/transport/index.js')

    // ---------------------------------------------------------------- success
    const home = join(root, 'home')
    const store = new StoreService({ home })
    const service = new devices.DeviceService({
      store,
      transport: { onDeviceSeen: () => () => {}, getDevice: () => undefined },
      sshBootstrap: new transport.LocalLoopbackSshBootstrap({
        root: join(root, 'bootstrap'),
        connectionAppears: true,
      }),
      autoExecuteDeployments: false,
    })
    const enrolled = service.enrollPassword({
      requestKey: 'scan-enroll',
      requestHash: 'a'.repeat(64),
      host: '198.51.100.7',
      port: 22,
      username: 'deploy',
      password: CANARY,
      name: 'scan-node',
      toolchainManifestId: 'manifest-1',
    })
    service.setCredential({
      requestKey: 'scan-cred',
      requestHash: 'b'.repeat(64),
      deviceId: enrolled.deviceId,
      password: CANARY,
    })
    await service.deployments.execute(enrolled.operationId)
    service.clearCredential(enrolled.deviceId)

    const durable = []
    for (const file of ['starhive.db', 'starhive.db-wal']) {
      const path = join(home, file)
      if (existsSync(path)) durable.push(readFileSync(path).toString('latin1'))
    }
    assertClean('success: db+wal', durable)
    assertClean('success: audit', [JSON.stringify(service.store.listAudit({ limit: 500 }))])
    assertClean('success: dto+operation', [
      JSON.stringify(service.getV2(enrolled.deviceId)),
      JSON.stringify(service.deployments.get(enrolled.operationId)),
    ])
    store.close()

    // ------------------------------------------------------- adapter failures
    const bin = join(root, 'bin')
    const keyscan = join(bin, 'ssh-keyscan')
    const ssh = join(bin, 'ssh')
    const sshpass = join(bin, 'sshpass')
    const knownHosts = join(bin, 'device-hostkeys')
    const releaseDirectory = join(root, 'release')
    mkdirSync(bin, { recursive: true, mode: 0o700 })
    mkdirSync(releaseDirectory, { recursive: true, mode: 0o700 })
    writeExecutable(
      keyscan,
      `#!/bin/sh\nprintf '%s\\n' '198.51.100.7 ssh-ed25519 ${Buffer.from('key').toString('base64')}'\n`,
    )
    writeExecutable(ssh, FAKE_SSH)
    const request = {
      operationId: 'op_scan',
      deviceId: 'dev_scan',
      kind: 'install',
      requestKey: 'scan',
      sshTargetRef: 'dynamic:dev_scan',
    }
    const adapter = (sshpassBinary, password = CANARY) =>
      new transport.SystemSshBootstrap({
        targets: [],
        resolveTarget: () => ({
          target: {
            ref: 'dynamic:dev_scan',
            name: 'scan',
            host: '198.51.100.7',
            user: 'deploy',
            port: 22,
            authMode: 'password',
            password,
          },
        }),
        releaseDirectory,
        manifest: minimalManifest(process.arch === 'arm64' ? 'arm64' : 'x64'),
        controlUrl: 'wss://127.0.0.1:8790/node',
        controlSpkiSha256: 'c'.repeat(64),
        sshBinary: ssh,
        scpBinary: ssh,
        sshKeyscanBinary: keyscan,
        sshPassBinary: sshpassBinary,
        deviceKnownHostsFile: knownHosts,
        timeouts: { sshMs: 2_000, scpMs: 2_000, activateMs: 2_000 },
      })

    // sshpass 1.09: exit 5 = invalid/incorrect password.
    writeExecutable(sshpass, '#!/bin/sh\ncat <&3 > /dev/null\nexit 5\n')
    assertClean('failure: wrong password', [JSON.stringify(await adapter(sshpass).recover(request))])

    assertClean('failure: sshpass missing', [
      JSON.stringify(await adapter(join(bin, 'missing-sshpass')).recover(request)),
    ])

    writeExecutable(
      sshpass,
      `#!/bin/sh\ncat <&3 > /dev/null\nprintf '%s\\n' '${CANARY}' >&2\nexit 255\n`,
    )
    assertClean('failure: spawn/stderr error', [
      JSON.stringify(await adapter(sshpass).recover(request)),
    ])

    // Corrupt key: decrypt is refused, and the failure names no secret.
    const corruptHome = join(root, 'corrupt')
    const corruptStore = new StoreService({ home: corruptHome })
    const corruptService = new devices.DeviceService({
      store: corruptStore,
      transport: { onDeviceSeen: () => () => {}, getDevice: () => undefined },
      sshBootstrap: new transport.LocalLoopbackSshBootstrap({
        root: join(root, 'bootstrap-2'),
        connectionAppears: true,
      }),
      autoExecuteDeployments: false,
    })
    const corruptEnrolled = corruptService.enrollPassword({
      requestKey: 'scan-corrupt',
      requestHash: 'd'.repeat(64),
      host: '198.51.100.8',
      port: 22,
      username: 'deploy',
      password: CANARY,
      name: 'scan-corrupt',
      toolchainManifestId: 'manifest-1',
    })
    writeFileSync(join(corruptHome, 'pki', 'device-cred.key'), Buffer.alloc(5), {
      mode: 0o600,
    })
    const corruptError = JSON.stringify(
      corruptService.resolveSshDeploymentTarget({
        ...request,
        deviceId: corruptEnrolled.deviceId,
        sshTargetRef: `dynamic:${corruptEnrolled.deviceId}`,
      }),
    )
    assertClean('failure: corrupt credential key', [corruptError])
    corruptStore.close()

    const failed = results.filter((entry) => !entry.pass)
    console.log(`\nsummary: ${results.length - failed.length}/${results.length} PASS`)
    console.log(`RESULT: ${failed.length === 0 ? 'PASS' : 'FAIL'}`)
    process.exit(failed.length === 0 ? 0 : 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})

import { createHash, generateKeyPairSync } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  artifactBaseName,
  assertIntegrity,
  assertMachOArch,
  decodeSigningKeyEnv,
  deriveSigningKeyInfoFromPem,
  machoArchOfPlatform,
  normalizeExplicitVersion,
  parseArgs,
  prepareNodePtyDarwin,
  readMachOCpuTypes,
  readNodePtyIntegrity,
  verifyIntegrity,
} from './build-release.mjs'

const CPU_ARM64 = 0x0100000c
const CPU_X64 = 0x01000007

function thinMachO(cpuType, { bigEndian = false } = {}) {
  const buffer = Buffer.alloc(32)
  if (bigEndian) {
    buffer.writeUInt32BE(0xfeedfacf, 0)
    buffer.writeUInt32BE(cpuType, 4)
  } else {
    buffer.writeUInt32LE(0xfeedfacf, 0)
    buffer.writeUInt32LE(cpuType, 4)
  }
  return buffer
}

function fatMachO(cpuTypes, { is64 = false } = {}) {
  const entryBytes = is64 ? 32 : 20
  const buffer = Buffer.alloc(8 + cpuTypes.length * entryBytes)
  buffer.writeUInt32BE(is64 ? 0xcafebabf : 0xcafebabe, 0)
  buffer.writeUInt32BE(cpuTypes.length, 4)
  cpuTypes.forEach((cpuType, index) => {
    buffer.writeUInt32BE(cpuType, 8 + index * entryBytes)
  })
  return buffer
}

async function writeFileTree(root, files) {
  for (const [relative, content] of Object.entries(files)) {
    const absolute = join(root, relative)
    await mkdir(join(absolute, '..'), { recursive: true })
    await writeFile(absolute, content)
  }
}

describe('Mach-O 头部解析', () => {
  it('识别 thin arm64（小端）', () => {
    const buffer = thinMachO(CPU_ARM64)
    expect(readMachOCpuTypes(buffer)).toEqual([CPU_ARM64])
    expect(assertMachOArch(buffer, 'arm64', 'pty.node')).toEqual([CPU_ARM64])
    expect(() => assertMachOArch(buffer, 'x64', 'pty.node')).toThrow(/does not match x64/)
  })

  it('识别 thin x86_64（大端文件头）', () => {
    const buffer = thinMachO(CPU_X64, { bigEndian: true })
    expect(readMachOCpuTypes(buffer)).toEqual([CPU_X64])
    expect(assertMachOArch(buffer, 'x64', 'node')).toEqual([CPU_X64])
  })

  it('识别同时含两种架构的 fat 包', () => {
    const buffer = fatMachO([CPU_ARM64, CPU_X64])
    expect(readMachOCpuTypes(buffer)).toEqual([CPU_ARM64, CPU_X64])
    expect(assertMachOArch(buffer, 'arm64', 'node')).toContain(CPU_ARM64)
    expect(assertMachOArch(buffer, 'x64', 'node')).toContain(CPU_X64)
  })

  it('识别 fat64 头', () => {
    const buffer = fatMachO([CPU_ARM64, CPU_X64], { is64: true })
    expect(readMachOCpuTypes(buffer)).toEqual([CPU_ARM64, CPU_X64])
  })

  it('拒绝架构不符的包', () => {
    const buffer = fatMachO([CPU_ARM64])
    expect(() => assertMachOArch(buffer, 'x64', 'node')).toThrow(/does not match x64/)
  })

  it('非 Mach-O 与截断头返回 undefined', () => {
    expect(readMachOCpuTypes(Buffer.from('#!/bin/sh\necho hi\n'))).toBeUndefined()
    expect(readMachOCpuTypes(Buffer.from([0xcf, 0xfa]))).toBeUndefined()
    expect(() => assertMachOArch(Buffer.from('not mach-o at all'), 'arm64', 'node')).toThrow(
      /not a Mach-O binary/,
    )
  })

  it('平台到架构的映射', () => {
    expect(machoArchOfPlatform('darwin-arm64')).toBe('arm64')
    expect(machoArchOfPlatform('darwin-x64')).toBe('x64')
    expect(() => machoArchOfPlatform('linux-arm64')).toThrow(/no Mach-O arch/)
  })
})

describe('node-pty darwin 布局', () => {
  it('只保留 package.json、lib 与目标平台 prebuilds，spawn-helper 为 0755', async () => {
    const root = await mkdtemp(join(tmpdir(), 'build-release-node-pty-test-'))
    const extractedDir = join(root, 'extracted')
    const targetDir = join(root, 'payload')
    await writeFileTree(extractedDir, {
      'package/package.json': '{"name":"node-pty","version":"1.1.0"}',
      'package/lib/index.js': 'module.exports = {}\n',
      'package/build/Release/pty.node': 'linux build output',
      'package/build/Debug/pty.node': 'linux debug output',
      'package/prebuilds/darwin-arm64/pty.node': thinMachO(CPU_ARM64),
      'package/prebuilds/darwin-arm64/spawn-helper': thinMachO(CPU_ARM64),
      'package/prebuilds/darwin-x64/pty.node': thinMachO(CPU_X64),
      'package/prebuilds/win32-x64/pty.node': 'win32',
    })
    await chmod(join(extractedDir, 'package/prebuilds/darwin-arm64/spawn-helper'), 0o644)

    const target = await prepareNodePtyDarwin({ extractedDir, targetDir, arch: 'arm64' })

    expect(target).toBe(join(targetDir, 'node_modules', 'node-pty'))
    expect(existsSync(join(target, 'package.json'))).toBe(true)
    expect(existsSync(join(target, 'lib', 'index.js'))).toBe(true)
    expect(existsSync(join(target, 'build'))).toBe(false)
    expect(existsSync(join(target, 'prebuilds', 'darwin-arm64', 'pty.node'))).toBe(true)
    expect(existsSync(join(target, 'prebuilds', 'darwin-x64'))).toBe(false)
    expect(existsSync(join(target, 'prebuilds', 'win32-x64'))).toBe(false)
    const mode = (await stat(join(target, 'prebuilds', 'darwin-arm64', 'spawn-helper'))).mode & 0o777
    expect(mode).toBe(0o755)
  })

  it('tarball 缺少目标平台 prebuilds 时失败', async () => {
    const root = await mkdtemp(join(tmpdir(), 'build-release-node-pty-test-'))
    const extractedDir = join(root, 'extracted')
    await writeFileTree(extractedDir, {
      'package/package.json': '{}',
      'package/lib/index.js': '',
    })
    await expect(
      prepareNodePtyDarwin({ extractedDir, targetDir: join(root, 'payload'), arch: 'arm64' }),
    ).rejects.toThrow(/prebuilds\/darwin-arm64/)
  })
})

describe('下载校验', () => {
  it('按 pnpm-lock 的 sha512 integrity 校验内容', () => {
    const data = Buffer.from('node-pty tarball bytes')
    const integrity = `sha512-${createHash('sha512').update(data).digest('base64')}`
    expect(verifyIntegrity(data, integrity)).toBe(true)
    expect(verifyIntegrity(data, 'sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==')).toBe(false)
    expect(assertIntegrity(data, integrity, 'node-pty')).toBe(data)
    expect(() =>
      assertIntegrity(data, 'sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==', 'node-pty'),
    ).toThrow(/node-pty integrity mismatch/)
  })

  it('从 pnpm-lock.yaml 读出 node-pty integrity', () => {
    const lock = [
      'packages:',
      '',
      '  node-pty@1.1.0:',
      '    resolution: {integrity: sha512-20JqtutY6JPXTUnL0ij1uad7Qe1baT46lyolh2sSENDd4sTzKZ4nmAFkeAARDKwmlLjPx6XKRlwRUxwjOy+lUg==}',
      '',
    ].join('\n')
    expect(readNodePtyIntegrity(lock)).toBe(
      'sha512-20JqtutY6JPXTUnL0ij1uad7Qe1baT46lyolh2sSENDd4sTzKZ4nmAFkeAARDKwmlLjPx6XKRlwRUxwjOy+lUg==',
    )
    expect(() => readNodePtyIntegrity('packages:\n  node-pty@2.0.0:\n')).toThrow(
      /no node-pty@1\.1\.0 integrity/,
    )
  })
})

describe('制品命名与参数', () => {
  it('文件名包含平台，launcher 用 any', () => {
    expect(artifactBaseName('broker', '0.1.0', 'linux-x64')).toBe(
      'starhive-broker-0.1.0-linux-x64',
    )
    expect(artifactBaseName('runtime', 'node-v22.22.0-darwin-arm64', 'darwin-arm64')).toBe(
      'starhive-runtime-node-v22.22.0-darwin-arm64-darwin-arm64',
    )
    expect(artifactBaseName('launcher', '0.1.0', 'any')).toBe('starhive-launcher-0.1.0-any')
  })

  it('--platform 可重复，缺省为空（上层再展开为三平台）', () => {
    expect(parseArgs([]).platforms).toEqual([])
    expect(parseArgs(['--platform', 'darwin-arm64', '--platform=darwin-x64']).platforms).toEqual([
      'darwin-arm64',
      'darwin-x64',
    ])
    expect(parseArgs(['--platform', 'linux-x64', '--only', 'broker'])).toMatchObject({
      platforms: ['linux-x64'],
      only: ['broker'],
    })
  })

  it('非法平台与缺值报错', () => {
    expect(() => parseArgs(['--platform', 'windows-x64'])).toThrow(/--platform must be one of/)
    expect(() => parseArgs(['--platform'])).toThrow(/missing value for --platform/)
  })

  it('支持 --version 显式版本号与 STARHIVE_RELEASE_SIGNING_KEY 解析', () => {
    expect(parseArgs(['--version', 'v0.2.0'])).toMatchObject({ version: '0.2.0' })
    expect(normalizeExplicitVersion('0.2.0-rc.1')).toBe('0.2.0-rc.1')
    expect(() => normalizeExplicitVersion('../bad')).toThrow(/invalid --version/)

    const pem = '-----BEGIN PRIVATE KEY-----\nTEST\n-----END PRIVATE KEY-----'
    expect(decodeSigningKeyEnv(pem)).toBe(`${pem}\n`)
    expect(decodeSigningKeyEnv(Buffer.from(pem).toString('base64'))).toBe(`${pem}\n`)
    expect(decodeSigningKeyEnv('')).toBeUndefined()
    expect(() => decodeSigningKeyEnv('not-a-key')).toThrow(/STARHIVE_RELEASE_SIGNING_KEY/)

    // 在内存中直接派生 Ed25519 公钥与 16 位指纹，绝不落盘私钥
    const ed = generateKeyPairSync('ed25519')
    const edPrivPem = ed.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const edPubPem = ed.publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const expectedFp = createHash('sha256')
      .update(ed.publicKey.export({ type: 'spki', format: 'der' }))
      .digest('hex')
      .slice(0, 16)
    const derived = deriveSigningKeyInfoFromPem(edPrivPem)
    expect(derived.publicKeyPem).toBe(edPubPem)
    expect(derived.fingerprint).toBe(expectedFp)

    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const rsaPrivPem = rsa.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    expect(() => deriveSigningKeyInfoFromPem(rsaPrivPem)).toThrow(/Ed25519/)
  })
})

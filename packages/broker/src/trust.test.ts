import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { generateSigningKey } from '@starhive/release'
import { afterEach, describe, expect, it } from 'vitest'

import { parseCliArgs } from './main.js'
import { addTrustKey, addTrustKeyFile, readTrustKeys, trustPath } from './trust.js'

const roots: string[] = []

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'starhive-broker-trust-'))
  roots.push(root)
  return root
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

describe('trust store', () => {
  it('trust add 写入 PEM 列表并按指纹去重', async () => {
    const root = await tempRoot()
    const key = await generateSigningKey(join(root, 'signing.key'))

    const first = await addTrustKey(root, key.publicKeyPem)
    expect(first.added).toBe(true)
    expect(first.fingerprint).toBe(key.fingerprint)

    const second = await addTrustKey(root, key.publicKeyPem)
    expect(second).toEqual({ added: false, fingerprint: key.fingerprint })
    expect(await readTrustKeys(root)).toHaveLength(1)

    const pemFile = join(root, 'release.pub.pem')
    await writeFile(pemFile, key.publicKeyPem, 'utf8')
    const viaFile = await addTrustKeyFile(root, pemFile)
    expect(viaFile.added).toBe(false)
    expect(viaFile.fingerprint).toBe(key.fingerprint)
  })

  it('拒绝非法公钥，且 readTrustKeys 对缺失/损坏文件的行为明确', async () => {
    const root = await tempRoot()
    await expect(addTrustKey(root, 'not a pem')).rejects.toThrow(/invalid public key/)
    expect(await readTrustKeys(root)).toEqual([])

    await mkdir(join(root, 'state'), { recursive: true })
    await writeFile(trustPath(root), '{not json', 'utf8')
    await expect(readTrustKeys(root)).rejects.toThrow(/not valid JSON/)
  })
})

describe('CLI parsing (trust / enroll --trust / drain-ms)', () => {
  it('trust add <pubkey.pem> --root', () => {
    const command = parseCliArgs(['trust', 'add', '/tmp/key.pem', '--root', '/data/root'])
    expect(command.name).toBe('trust')
    expect(command.trustKeyFile).toBe('/tmp/key.pem')
    expect(command.root).toBe('/data/root')
  })

  it('enroll --trust 与 run --drain-ms', () => {
    const enroll = parseCliArgs([
      'enroll',
      '--gateway',
      'http://127.0.0.1:1',
      '--token',
      't',
      '--trust',
      '/tmp/key.pem',
    ])
    expect(enroll.trustKeyFile).toBe('/tmp/key.pem')

    const run = parseCliArgs(['run', '--drain-ms', '250'])
    expect(run.drainTimeoutMs).toBe(250)
    expect(() => parseCliArgs(['run', '--drain-ms', '0'])).toThrow(/--drain-ms/)
    expect(() => parseCliArgs(['trust', 'add'])).toThrow(/requires a public key/)
  })
})

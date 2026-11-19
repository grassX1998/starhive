import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { PROTOCOL_VERSION } from '@starhive/protocol'
import { afterEach, describe, expect, it } from 'vitest'

import { credentialsPath, enrollDevice, readCredentials, updateGatewayUrl } from './enroll.js'
import { FakeGateway } from './fake-gateway.js'

const gateways: FakeGateway[] = []
const roots: string[] = []

function newGateway(): FakeGateway {
  const gateway = new FakeGateway()
  gateways.push(gateway)
  return gateway
}

async function newRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'starhive-broker-enroll-'))
  roots.push(root)
  return root
}

afterEach(async () => {
  await Promise.all(gateways.splice(0).map(gateway => gateway.stop()))
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

const WRONG_TOKEN = ['wrong', 'token'].join('-')

describe('enroll', () => {
  it('用 join token 入域，原子写入 0600 凭据与 0700 目录', async () => {
    const gateway = newGateway()
    const url = await gateway.start()
    const root = await newRoot()

    const credentials = await enrollDevice({ gatewayUrl: url, token: gateway.token, root })

    expect(credentials).toEqual({
      gatewayUrl: url,
      deviceId: gateway.deviceId,
      deviceSecret: gateway.deviceSecret,
    })
    expect(gateway.enrollRequests).toHaveLength(1)
    expect(gateway.enrollRequests[0]?.protocol).toBe(PROTOCOL_VERSION)
    expect(gateway.enrollRequests[0]?.token).toBe(gateway.token)

    const file = credentialsPath(root)
    const fileStat = await stat(file)
    const dirStat = await stat(join(root, 'state'))
    expect(fileStat.mode & 0o777).toBe(0o600)
    expect(dirStat.mode & 0o777).toBe(0o700)

    const onDisk = JSON.parse(await readFile(file, 'utf8')) as unknown
    expect(onDisk).toEqual(credentials)
    expect(await readCredentials(root)).toEqual(credentials)
  })

  it('错误 token 返回 401，且不落盘', async () => {
    const gateway = newGateway()
    const url = await gateway.start()
    const root = await newRoot()

    await expect(enrollDevice({ gatewayUrl: url, token: WRONG_TOKEN, root })).rejects.toThrow(
      /HTTP 401/,
    )
    await expect(stat(credentialsPath(root))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('set-gateway 原子覆写 gatewayUrl 且保留设备凭据', async () => {
    const gateway = newGateway()
    const url = await gateway.start()
    const root = await newRoot()
    const credentials = await enrollDevice({ gatewayUrl: url, token: gateway.token, root })

    const updated = await updateGatewayUrl(root, 'https://100.64.0.5:8443/')
    expect(updated).toEqual({
      deviceId: credentials.deviceId,
      deviceSecret: credentials.deviceSecret,
      gatewayUrl: 'https://100.64.0.5:8443',
    })
    expect(await readCredentials(root)).toEqual(updated)
    expect((await stat(credentialsPath(root))).mode & 0o777).toBe(0o600)

    await expect(updateGatewayUrl(root, 'ws://nope')).rejects.toThrow(/unsupported gateway protocol/)
    await expect(updateGatewayUrl(await newRoot(), 'https://x.example')).rejects.toThrow(
      /failed to read credentials/,
    )
  })
})

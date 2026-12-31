import { describe, expect, it, vi } from 'vitest'

import {
  ENGINE_LOCK,
  type BrokerFeature,
  type BrokerRequestFrame,
} from '@starhive/protocol'

import type { Logger } from '../log.js'
import { BrokerRequestError, dispatchBrokerRequest } from './router.js'

type RouterContext = Parameters<typeof dispatchBrokerRequest>[1]

const legacyOmoLockEntry = {
  version: '5.1.193',
  tarballUrl:
    'https://github.com/code-yeongyu/oh-my-openagent/releases/download/v5.1.193/omo-linux-x64',
  integrity: `sha256-${Buffer.alloc(32, 7).toString('base64')}`,
  bin: 'omo',
  unpackedSize: 1024,
  futureField: 'compat',
}

function makeCtx(negotiated: readonly BrokerFeature[] = ['engines.v1', 'engines.v2']) {
  const ensureMock = vi.fn(async () => 'accepted')
  const updateSystemMock = vi.fn(async () => undefined)
  const loginStartMock = vi.fn(async () => ({
    sessionId: 'login-1',
    engine: 'codex' as const,
    status: 'awaiting_browser' as const,
    needsInput: false,
    startedAt: 1,
    updatedAt: 1,
  }))
  const warnMock = vi.fn()
  const logger: Logger = {
    debug: () => undefined,
    info: () => undefined,
    warn: warnMock,
    error: () => undefined,
  }
  const ctx = {
    negotiated,
    peer: { deviceId: 'mba-m4', role: 'member' as const },
    hasFeature: (feature: BrokerFeature) => negotiated.includes(feature),
    requireFeature: (feature: BrokerFeature) => {
      if (!negotiated.includes(feature)) {
        throw new BrokerRequestError('BAD_REQUEST', `${feature} is not negotiated on this connection`)
      }
    },
    requireEngines: () => ({ ensure: ensureMock }),
    systemEngines: { update: updateSystemMock },
    engineLogin: { start: loginStartMock },
    logger,
  } as unknown as RouterContext
  return { ctx, ensureMock, updateSystemMock, loginStartMock, warnMock }
}

describe('dispatchBrokerRequest engines.* 前向兼容与安全收窄', () => {
  it.each([
    ['engines.ensure', 'omo', 'retired'],
    ['engines.ensure', 'opencode', 'retired'],
    ['engines.ensure', 'future-engine', 'not supported'],
    ['engines.updateSystem', 'omo', 'retired'],
    ['engines.updateSystem', 'opencode', 'retired'],
    ['engines.updateSystem', 'future-engine', 'not supported'],
    ['engines.loginStart', 'omo', 'retired'],
    ['engines.loginStart', 'opencode', 'retired'],
    ['engines.loginStart', 'future-engine', 'not supported'],
  ] as const)(
    '%s 收到不支持引擎 %s 时返回 UNSUPPORTED_BY_DEVICE、记 warn 且不触碰下游服务',
    async (op, engine, expectedMessagePart) => {
      const { ctx, ensureMock, updateSystemMock, loginStartMock, warnMock } = makeCtx()
      const frame: BrokerRequestFrame =
        op === 'engines.ensure'
          ? { t: 'req', id: 'e1', op, body: { engine, version: '1.0.0' } }
          : op === 'engines.updateSystem'
            ? { t: 'req', id: 'u1', op, body: { engine } }
            : { t: 'req', id: 'l1', op, body: { engine } }

      await expect(dispatchBrokerRequest(frame, ctx)).rejects.toMatchObject({
        code: 'UNSUPPORTED_BY_DEVICE',
        message: expect.stringContaining(expectedMessagePart),
      })
      expect(warnMock).toHaveBeenCalledWith(expect.stringContaining('mba-m4'))
      expect(warnMock).toHaveBeenCalledWith(expect.stringContaining(op))
      expect(warnMock).toHaveBeenCalledWith(expect.stringContaining(engine))
      expect(ensureMock).not.toHaveBeenCalled()
      expect(updateSystemMock).not.toHaveBeenCalled()
      expect(loginStartMock).not.toHaveBeenCalled()
    },
  )

  it('engines.ensure 收到 omo 携带历史 GitHub lockEntry 时直接返回 UNSUPPORTED_BY_DEVICE，不触发 lockEntry 校验或安装', async () => {
    const { ctx, ensureMock } = makeCtx()
    await expect(
      dispatchBrokerRequest(
        {
          t: 'req',
          id: 'omo-lock',
          op: 'engines.ensure',
          body: { engine: 'omo', version: '5.1.193', lockEntry: legacyOmoLockEntry },
        },
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_BY_DEVICE' })
    expect(ensureMock).not.toHaveBeenCalled()
  })

  it('engines.ensure 收到已知引擎 codex 携带非白名单或多余字段 lockEntry 时返回 BAD_REQUEST 且不调用安装器', async () => {
    const { ctx, ensureMock } = makeCtx()
    await expect(
      dispatchBrokerRequest(
        {
          t: 'req',
          id: 'codex-bad-lock',
          op: 'engines.ensure',
          body: { engine: 'codex', version: '0.172.0', lockEntry: legacyOmoLockEntry },
        },
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    expect(ensureMock).not.toHaveBeenCalled()
  })

  it('engines.ensure 收到已知引擎 codex 携带合法 lockEntry 时正常透传', async () => {
    const { ctx, ensureMock } = makeCtx()
    const validLock = ENGINE_LOCK.codex['linux-x64']
    await expect(
      dispatchBrokerRequest(
        {
          t: 'req',
          id: 'codex-ok-lock',
          op: 'engines.ensure',
          body: { engine: 'codex', version: validLock.version, lockEntry: validLock },
        },
        ctx,
      ),
    ).resolves.toEqual({})
    expect(ensureMock).toHaveBeenCalledWith('codex', validLock.version, validLock)
  })

  it.each([
    { t: 'req', id: 'f1', op: 'engines.ensure', body: { engine: 'omo', version: '5.1.193' } },
    { t: 'req', id: 'f2', op: 'engines.updateSystem', body: { engine: 'omo' } },
    { t: 'req', id: 'f3', op: 'engines.loginStart', body: { engine: 'future-engine' } },
  ] satisfies BrokerRequestFrame[])(
    '未协商 engines.v1 时 $op（即使携带未知引擎）仍按原契约抛出 BAD_REQUEST',
    async frame => {
      const { ctx, ensureMock, updateSystemMock, loginStartMock } = makeCtx([])
      await expect(dispatchBrokerRequest(frame, ctx)).rejects.toMatchObject({ code: 'BAD_REQUEST' })
      expect(ensureMock).not.toHaveBeenCalled()
      expect(updateSystemMock).not.toHaveBeenCalled()
      expect(loginStartMock).not.toHaveBeenCalled()
    },
  )
})

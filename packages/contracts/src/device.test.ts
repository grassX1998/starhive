import { describe, expect, it } from 'vitest'
import { newAgentId, newDeviceId } from './ids.js'
import { deviceDtoSchema } from './device.js'

function makeDevice(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: newDeviceId(),
    name: 'ivo-wsl',
    capabilities: { os: 'linux', runtimes: ['dsh', 'tty'] },
    online: true,
    ...overrides,
  }
}

describe('Device DTO', () => {
  it('accepts a valid online device with lastSeenAt', () => {
    expect(
      deviceDtoSchema.safeParse(
        makeDevice({ lastSeenAt: '2026-10-29T00:00:00.000Z' }),
      ).success,
    ).toBe(true)
  })

  it('accepts an offline device without lastSeenAt', () => {
    expect(deviceDtoSchema.safeParse(makeDevice({ online: false })).success).toBe(true)
  })

  it('requires the derived online boolean', () => {
    const device = makeDevice()
    delete device.online
    expect(deviceDtoSchema.safeParse(device).success).toBe(false)
    expect(deviceDtoSchema.safeParse(makeDevice({ online: 'yes' })).success).toBe(false)
  })

  it('requires a dev_-prefixed id', () => {
    expect(deviceDtoSchema.safeParse(makeDevice({ id: newAgentId() })).success).toBe(false)
    expect(deviceDtoSchema.safeParse(makeDevice({ id: 'dev_' })).success).toBe(false)
  })

  it('requires a non-empty name and an object capabilities map', () => {
    expect(deviceDtoSchema.safeParse(makeDevice({ name: '' })).success).toBe(false)
    expect(deviceDtoSchema.safeParse(makeDevice({ capabilities: [] })).success).toBe(false)
    expect(deviceDtoSchema.safeParse(makeDevice({ capabilities: 'linux' })).success).toBe(false)
  })

  it('rejects unknown keys (strict)', () => {
    expect(deviceDtoSchema.safeParse(makeDevice({ status: 'online' })).success).toBe(false)
  })

  it('requires an ISO lastSeenAt when present', () => {
    expect(deviceDtoSchema.safeParse(makeDevice({ lastSeenAt: 'yesterday' })).success).toBe(false)
  })
})

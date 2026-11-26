import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { makeDevice } from '../test/fixtures'
import { DeviceIcon, resolveDeviceIconKind, resolveDeviceIconStatus } from './DeviceIcon'

describe('DeviceIcon', () => {
  it('按系统平台与主机名自动识别设备图标形态', () => {
    expect(resolveDeviceIconKind({ os: 'darwin', hostname: 'GrassdeMacBook-Air.local' })).toBe(
      'laptop',
    )
    expect(resolveDeviceIconKind({ os: 'darwin', hostname: 'office-mac-mini.local' })).toBe(
      'monitor',
    )
    expect(resolveDeviceIconKind({ os: 'linux', hostname: 'glu-server' })).toBe('server')
    expect(resolveDeviceIconKind({ os: 'linux', hostname: 'glu-research' })).toBe('server')
    expect(resolveDeviceIconKind({ os: 'linux', hostname: 'DP-DEV-ZHANGJP' })).toBe('monitor')
    expect(resolveDeviceIconKind({ os: 'linux', hostname: 'ivo-wsl' })).toBe('monitor')
    expect(resolveDeviceIconKind({ os: 'linux', hostname: 'dev-server-01' })).toBe('server')
    expect(resolveDeviceIconKind({ os: 'linux', hostname: 'thinkpad-x1' })).toBe('laptop')
    expect(resolveDeviceIconKind({ os: 'win32', hostname: 'WORK-PC' })).toBe('monitor')
    expect(resolveDeviceIconKind({ os: 'win32', hostname: 'surface-laptop' })).toBe('laptop')
  })

  it('按连接状态与在线状态映射角标语义', () => {
    expect(resolveDeviceIconStatus({ status: 'online' }, 'open')).toBe('online')
    expect(resolveDeviceIconStatus({ status: 'offline' }, 'open')).toBe('offline')
    expect(resolveDeviceIconStatus({ status: 'online' }, 'reconnecting')).toBe('idle')
    expect(resolveDeviceIconStatus({ status: 'offline' }, 'connecting')).toBe('idle')
  })

  it('渲染线性图标与对应状态角标，支持显式 status 覆盖', () => {
    const mac = makeDevice({ os: 'darwin', hostname: 'GrassdeMacBook-Air.local', status: 'online' })
    const { container, rerender } = render(<DeviceIcon device={mac} connection="open" />)
    const root = container.firstElementChild as HTMLElement
    expect(root).toHaveAttribute('data-device-icon', 'laptop')
    expect(root).toHaveAttribute('data-device-status', 'online')
    expect(root.querySelector('svg.i')).not.toBeNull()

    rerender(<DeviceIcon device={{ ...mac, status: 'offline' }} connection="open" />)
    expect(container.firstElementChild).toHaveAttribute('data-device-status', 'offline')

    rerender(<DeviceIcon device={mac} connection="reconnecting" />)
    expect(container.firstElementChild).toHaveAttribute('data-device-status', 'idle')

    rerender(<DeviceIcon device={mac} connection="open" status="offline" surface="card" size="sm" />)
    expect(container.firstElementChild).toHaveAttribute('data-device-status', 'offline')
  })
})

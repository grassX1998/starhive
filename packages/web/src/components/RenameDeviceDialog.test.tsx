import type { DeviceSummary } from '@starhive/protocol'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { DeviceInfoDialog } from './DeviceInfoDialog'
import { RenameDeviceDialog } from './RenameDeviceDialog'
import { buildDeviceMenu } from './shell/appMenus'

const sampleDevice: DeviceSummary = {
  deviceId: 'dev-1',
  hostname: 'hub-node',
  os: 'linux',
  arch: 'x64',
  version: '0.2.0',
  status: 'online',
  lastSeenAt: '2026-11-27T07:00:00.000Z',
}

describe('设备重命名交互', () => {
  it('RenameDeviceDialog 支持保存新名称与恢复默认', async () => {
    const onRename = vi.fn<(name: string | null) => Promise<void>>(async () => undefined)
    const onClose = vi.fn()

    render(
      <RenameDeviceDialog
        device={sampleDevice}
        connection="open"
        canWrite={true}
        onClose={onClose}
        onRename={onRename}
      />,
    )

    const input = screen.getByLabelText('设备名称') as HTMLInputElement
    expect(input.value).toBe('hub-node')

    fireEvent.change(input, { target: { value: '  生产主节点  ' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => expect(onRename).toHaveBeenCalledWith('生产主节点'))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('RenameDeviceDialog 点击恢复默认时传 null', async () => {
    const onRename = vi.fn<(name: string | null) => Promise<void>>(async () => undefined)
    const onClose = vi.fn()

    render(
      <RenameDeviceDialog
        device={{ ...sampleDevice, hostname: '生产主节点' }}
        connection="open"
        canWrite={true}
        onClose={onClose}
        onRename={onRename}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '恢复默认' }))

    await waitFor(() => expect(onRename).toHaveBeenCalledWith(null))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('DeviceInfoDialog 支持标题栏原地重命名，且按 Esc 仅退出编辑不关闭弹窗', async () => {
    const onRename = vi.fn<(name: string | null) => Promise<void>>(async () => undefined)
    const onClose = vi.fn()

    render(
      <DeviceInfoDialog
        device={sampleDevice}
        connection="open"
        config={undefined}
        updates={[]}
        ackedUpdates={[]}
        availableVersion={undefined}
        gatewayUpdating={false}
        now={Date.now()}
        canWrite={true}
        onClose={onClose}
        onUpdate={() => {}}
        onAck={() => {}}
        onNewSession={() => {}}
        onRunCommand={() => {}}
        onRemove={() => {}}
        onRename={onRename}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '重命名设备' }))
    const input = screen.getByLabelText('设备名称') as HTMLInputElement
    expect(input.value).toBe('hub-node')

    // Esc 只取消行内编辑，不关闭外层 Modal
    fireEvent.change(input, { target: { value: '临时名字' } })
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(screen.queryByLabelText('设备名称')).not.toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()

    // 再次进入编辑并提交新名称
    fireEvent.click(screen.getByRole('button', { name: '重命名设备' }))
    const input2 = screen.getByLabelText('设备名称') as HTMLInputElement
    fireEvent.change(input2, { target: { value: '研发主机' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => expect(onRename).toHaveBeenCalledWith('研发主机'))
    await waitFor(() => expect(screen.queryByLabelText('设备名称')).not.toBeInTheDocument())
    expect(onClose).not.toHaveBeenCalled()
  })

  it('设备右键菜单包含重命名项，且离线设备依然允许重命名', () => {
    const onRenameDevice = vi.fn()
    const menu = buildDeviceMenu({
      x: 10,
      y: 20,
      device: { ...sampleDevice, status: 'offline' },
      online: false,
      canWrite: true,
      gatewayUpdating: false,
      availableVersion: undefined,
      onNewSession: () => {},
      onOpenFolder: () => {},
      onRunCommand: () => {},
      onDeviceInfo: () => {},
      onRenameDevice,
      onDeviceUpdate: () => {},
      onCopyId: () => {},
    })

    const renameEntry = menu.items.find(item => !('separator' in item) && item.label === '重命名…')
    expect(renameEntry).toBeDefined()
    if (renameEntry !== undefined && !('separator' in renameEntry)) {
      expect(renameEntry.disabled).toBe(false)
      renameEntry.onSelect()
      expect(onRenameDevice).toHaveBeenCalledTimes(1)
    }
  })

  it('DeviceInfoDialog 优先展示 Windows cpuPercent 进度条、多分区 disks 与 sampledAt，并兼容旧节点回退', () => {
    const winDevice: DeviceSummary = {
      ...sampleDevice,
      os: 'win32',
      metrics: {
        cpuLoad: { load1: 0, load5: 0, load15: 0 },
        cpuPercent: 53.2,
        cpuCores: 8,
        sampledAt: '2026-12-22T08:10:00.000Z',
        mem: { totalBytes: 32 * 1024 ** 3, usedBytes: 16 * 1024 ** 3 },
        disk: { totalBytes: 500 * 1024 ** 3, usedBytes: 250 * 1024 ** 3 },
        disks: [
          { mount: 'C:', totalBytes: 500 * 1024 ** 3, usedBytes: 250 * 1024 ** 3 },
          { mount: 'D:', totalBytes: 1000 * 1024 ** 3, usedBytes: 400 * 1024 ** 3 },
        ],
        uptimeSec: 3600,
      },
    }
    const { rerender } = render(
      <DeviceInfoDialog
        device={winDevice}
        connection="open"
        config={undefined}
        updates={[]}
        ackedUpdates={[]}
        availableVersion={undefined}
        gatewayUpdating={false}
        now={Date.now()}
        onClose={() => {}}
        onUpdate={() => {}}
        onAck={() => {}}
        onNewSession={() => {}}
        onRunCommand={() => {}}
        onRemove={() => {}}
      />,
    )
    expect(screen.getByText('53.2%（8 核）')).toBeInTheDocument()
    expect(screen.getByText('磁盘 (C:)')).toBeInTheDocument()
    expect(screen.getByText('磁盘 (D:)')).toBeInTheDocument()
    expect(screen.getByText('指标采样')).toBeInTheDocument()

    // 旧节点无 cpuPercent / disks 时回退 CPU 负载与单磁盘
    rerender(
      <DeviceInfoDialog
        device={{
          ...sampleDevice,
          metrics: {
            cpuLoad: { load1: 1.45, load5: 1.1, load15: 0.9 },
            mem: { totalBytes: 16 * 1024 ** 3, usedBytes: 8 * 1024 ** 3 },
            disk: { totalBytes: 500 * 1024 ** 3, usedBytes: 100 * 1024 ** 3 },
            uptimeSec: 3600,
          },
        }}
        connection="open"
        config={undefined}
        updates={[]}
        ackedUpdates={[]}
        availableVersion={undefined}
        gatewayUpdating={false}
        now={Date.now()}
        onClose={() => {}}
        onUpdate={() => {}}
        onAck={() => {}}
        onNewSession={() => {}}
        onRunCommand={() => {}}
        onRemove={() => {}}
      />,
    )
    expect(screen.getByText('CPU 负载')).toBeInTheDocument()
    expect(screen.getByText('1.45')).toBeInTheDocument()
  })

  it('DeviceInfoDialog 非 Root 时禁用移除设备并展示原因提示，Root 时正常可用', () => {
    const onRemove = vi.fn()
    const { rerender } = render(
      <DeviceInfoDialog
        device={sampleDevice}
        connection="open"
        config={undefined}
        updates={[]}
        ackedUpdates={[]}
        availableVersion={undefined}
        gatewayUpdating={false}
        canWrite={true}
        canRemoveDevice={false}
        now={Date.now()}
        onClose={() => {}}
        onUpdate={() => {}}
        onAck={() => {}}
        onNewSession={() => {}}
        onRunCommand={() => {}}
        onRemove={onRemove}
      />,
    )
    expect(screen.getByTestId('device-info-remove-btn')).toBeDisabled()
    expect(screen.getByTestId('device-info-remove-root-hint')).toBeInTheDocument()

    rerender(
      <DeviceInfoDialog
        device={sampleDevice}
        connection="open"
        config={undefined}
        updates={[]}
        ackedUpdates={[]}
        availableVersion={undefined}
        gatewayUpdating={false}
        canWrite={true}
        canRemoveDevice={true}
        now={Date.now()}
        onClose={() => {}}
        onUpdate={() => {}}
        onAck={() => {}}
        onNewSession={() => {}}
        onRunCommand={() => {}}
        onRemove={onRemove}
      />,
    )
    expect(screen.getByTestId('device-info-remove-btn')).not.toBeDisabled()
    expect(screen.queryByTestId('device-info-remove-root-hint')).toBeNull()
  })
})

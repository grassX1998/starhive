import type { DeviceSummary } from '@starhive/protocol'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { DeviceInfoDialog } from './DeviceInfoDialog'
import { RenameDeviceDialog } from './RenameDeviceDialog'
import { buildDeviceMenu } from './shell/appMenus'

const sampleDevice: DeviceSummary = {
  deviceId: 'dev-1',
  hostname: 'glu-server',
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
    expect(input.value).toBe('glu-server')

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
    expect(input.value).toBe('glu-server')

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
})

import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { makeDevice } from '../test/fixtures'
import { DeviceSelect, buildDeviceDisambiguators } from './DeviceSelect'
import { Modal } from './Modal'

describe('DeviceSelect', () => {
  it('仅为同名 hostname 生成最短可区分的 deviceId 尾缀', () => {
    const map = buildDeviceDisambiguators([
      { deviceId: 'dev-aaaa3d61', hostname: 'DP-DEV-ZHANGJP' },
      { deviceId: 'dev-bbbb9f20', hostname: 'DP-DEV-ZHANGJP' },
      { deviceId: 'dev-cccc1111', hostname: 'unique-host' },
      { deviceId: 'node-0001abcd', hostname: 'dup-tail' },
      { deviceId: 'node-0002abcd', hostname: 'dup-tail' },
    ])

    expect(map.get('dev-aaaa3d61')).toBe('3d61')
    expect(map.get('dev-bbbb9f20')).toBe('9f20')
    expect(map.has('dev-cccc1111')).toBe(false)
    expect(map.get('node-0001abcd')).toBe('01abcd')
    expect(map.get('node-0002abcd')).toBe('02abcd')
  })

  it('展示本机/远端标识、重名尾缀，且离线设备排在后方不可选', () => {
    const onChange = vi.fn()
    const devices = [
      makeDevice({ deviceId: 'dev-off1', hostname: 'offline-node', status: 'offline' }),
      makeDevice({ deviceId: 'dev-a3d61', hostname: 'DP-DEV-ZHANGJP', linkMode: 'local' }),
      makeDevice({ deviceId: 'dev-b9f20', hostname: 'DP-DEV-ZHANGJP', linkMode: 'direct' }),
    ]

    render(<DeviceSelect devices={devices} value="dev-a3d61" onChange={onChange} />)

    const trigger = screen.getByRole('combobox', { name: '目标设备' })
    expect(trigger).toHaveTextContent('DP-DEV-ZHANGJP')
    expect(trigger).toHaveTextContent('3d61')
    expect(trigger).toHaveTextContent('本机')

    fireEvent.click(trigger)

    const options = screen.getAllByRole('option')
    expect(options).toHaveLength(3)
    expect(options[0]).toHaveTextContent('3d61')
    expect(options[0]).toHaveAttribute('aria-selected', 'true')
    expect(options[1]).toHaveTextContent('9f20')
    expect(options[1]).toHaveTextContent('远端')
    expect(options[2]).toHaveTextContent('offline-node')
    expect(options[2]).toHaveTextContent('离线')
    expect(options[2]).toBeDisabled()

    fireEvent.click(options[1]!)
    expect(onChange).toHaveBeenCalledWith('dev-b9f20')
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
  })

  it('超过 5 台设备时自动显示搜索框，支持按 hostname 或 deviceId 过滤及键盘选择', () => {
    const onChange = vi.fn()
    const devices = [
      makeDevice({ deviceId: 'id-0001', hostname: 'alpha-dev' }),
      makeDevice({ deviceId: 'id-0002', hostname: 'beta-dev' }),
      makeDevice({ deviceId: 'id-0003', hostname: 'gamma-gpu' }),
      makeDevice({ deviceId: 'id-0004', hostname: 'delta-node' }),
      makeDevice({ deviceId: 'id-0005', hostname: 'DP-DEV-ZHANGJP' }),
      makeDevice({ deviceId: 'id-9f20', hostname: 'DP-DEV-ZHANGJP' }),
    ]

    render(<DeviceSelect devices={devices} value="id-0001" onChange={onChange} />)

    fireEvent.click(screen.getByRole('combobox', { name: '目标设备' }))
    const search = screen.getByLabelText('搜索设备')
    fireEvent.change(search, { target: { value: '9f20' } })

    const options = screen.getAllByRole('option')
    expect(options).toHaveLength(1)
    expect(options[0]).toHaveTextContent('DP-DEV-ZHANGJP')
    expect(options[0]).toHaveTextContent('9f20')

    fireEvent.keyDown(search, { key: 'Enter' })
    expect(onChange).toHaveBeenCalledWith('id-9f20')
  })

  it('在 Modal 内按 Escape 仅关闭下拉列表，不误关外层弹窗', () => {
    const onCloseModal = vi.fn()
    const devices = [
      makeDevice({ deviceId: 'd-1', hostname: 'alpha' }),
      makeDevice({ deviceId: 'd-2', hostname: 'beta' }),
    ]

    render(
      <Modal label="测试弹窗" onClose={onCloseModal}>
        <DeviceSelect devices={devices} value="d-1" onChange={vi.fn()} />
      </Modal>,
    )

    fireEvent.click(screen.getByRole('combobox', { name: '目标设备' }))
    expect(screen.getByRole('listbox')).toBeInTheDocument()

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
    expect(onCloseModal).not.toHaveBeenCalled()
  })
})

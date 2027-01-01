// @vitest-environment jsdom
import type { Metrics } from '@starhive/protocol'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { useDevicesMetricsSync } from '../hooks/useDevicesMetricsSync'
import { DeviceMetricsStrip } from './DeviceMetricsStrip'

const GB = 1024 ** 3

const SAMPLE_METRICS: Metrics = {
  cpuLoad: { load1: 1.4, load5: 1.1, load15: 0.9 },
  cpuPercent: 28.4,
  cpuCores: 8,
  mem: { totalBytes: 16 * GB, usedBytes: 12.8 * GB }, // 80% warn
  disk: { totalBytes: 250 * GB, usedBytes: 240 * GB },
  disks: [
    { mount: '/', totalBytes: 250 * GB, usedBytes: 230 * GB }, // 92% danger
    { mount: '/mnt/data', totalBytes: 1000 * GB, usedBytes: 400 * GB },
  ],
  uptimeSec: 3600,
}

describe('DeviceMetricsStrip 双端展示与降级', () => {
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  it('离线节点不渲染指标条；在线无 metrics 时显示灰色占位', () => {
    const { container } = render(
      <DeviceMetricsStrip metrics={SAMPLE_METRICS} offline variant="sidebar" />,
    )
    expect(container.firstChild).toBeNull()

    render(<DeviceMetricsStrip metrics={undefined} offline={false} variant="mobile" />)
    expect(screen.getByText('CPU — · 内存 — · 磁盘 —')).toBeTruthy()
  })

  it('按常规/预警/告警高水位渲染三项指标，并支持移动端与概览区展开附加磁盘', () => {
    const { rerender } = render(
      <DeviceMetricsStrip metrics={SAMPLE_METRICS} offline={false} variant="mobile" />,
    )
    const root = screen.getByTestId('device-metrics-mobile')
    expect(root.querySelector('[data-metric="cpu"]')?.getAttribute('data-severity')).toBe('normal')
    expect(root.querySelector('[data-metric="mem"]')?.getAttribute('data-severity')).toBe('warn')
    expect(root.querySelector('[data-metric="disk"]')?.getAttribute('data-severity')).toBe('danger')

    expect(screen.queryByTestId('device-metrics-extra-list')).toBeNull()
    fireEvent.click(screen.getByTestId('device-metrics-extra-toggle'))
    expect(screen.getByTestId('device-metrics-extra-list').textContent).toContain('/mnt/data')

    rerender(<DeviceMetricsStrip metrics={SAMPLE_METRICS} offline={false} variant="sidebar" />)
    expect(screen.getByTestId('device-metrics-sidebar').getAttribute('title')).toContain('/mnt/data')
  })

  it('useDevicesMetricsSync：WS open 零多余轮询，非 open 可见期 10s 兜底，切后台立即停转', () => {
    vi.useFakeTimers()
    const onRefresh = vi.fn()

    function Harness({ active, phase }: { active: boolean; phase: string }) {
      useDevicesMetricsSync({ active, connectionPhase: phase, onRefreshDevices: onRefresh })
      return null
    }

    const { rerender } = render(<Harness active={false} phase="open" />)
    expect(onRefresh).toHaveBeenCalledTimes(0)

    // 打开视图：补拉一次；WS open 下推进 30s 不再轮询
    rerender(<Harness active phase="open" />)
    expect(onRefresh).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(30_000)
    expect(onRefresh).toHaveBeenCalledTimes(1)

    // WS 变为 reconnecting：可见期每 10s 兜底一次
    rerender(<Harness active phase="reconnecting" />)
    vi.advanceTimersByTime(20_000)
    expect(onRefresh).toHaveBeenCalledTimes(3)

    // 页面进入后台：彻底停转
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
    document.dispatchEvent(new Event('visibilitychange'))
    vi.advanceTimersByTime(30_000)
    expect(onRefresh).toHaveBeenCalledTimes(3)

    // 恢复可见状态以免污染后续用例
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
    document.dispatchEvent(new Event('visibilitychange'))
  })
})

import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { ChatViewBanners } from './ChatViewBanners'

describe('ChatViewBanners', () => {
  it('displays actionable detail message for auth errors', () => {
    render(
      <ChatViewBanners
        connectionOpen
        deviceOnline
        reconcile={false}
        offline={false}
        inChildView={false}
        error={{
          kind: 'auth',
          message:
            '引擎启动失败：Antigravity 未登录或后台服务无法访问 macOS 登录钥匙串：请在「设置 → Agent 配置 → Antigravity」中对该设备重新点击「网页登录」。',
        }}
      />,
    )

    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('引擎登录或模型服务凭据无效，请在 Agent 配置里检查')
    expect(alert).toHaveTextContent('macOS 登录钥匙串')
    expect(alert.querySelector('.cerror-detail')).not.toBeNull()
  })

  it('displays network error details and wires retry and dismiss actions', () => {
    const onRetryLast = vi.fn()
    const onDismissError = vi.fn()

    render(
      <ChatViewBanners
        connectionOpen
        deviceOnline
        reconcile={false}
        offline={false}
        inChildView={false}
        canRetryLast
        onRetryLast={onRetryLast}
        onDismissError={onDismissError}
        error={{
          kind: 'network',
          message: 'unexpected status 503 Service Unavailable: Unknown error, url: http://10.0.0.40:3425/v1/responses',
        }}
      />,
    )

    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('模型服务暂时不可用或连接异常，请稍后重试或检查代理配置')
    expect(alert).toHaveTextContent('503 Service Unavailable')
    expect(alert.querySelector('.cerror-detail')).not.toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '重试上一条' }))
    expect(onRetryLast).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: '关闭提示' }))
    expect(onDismissError).toHaveBeenCalledTimes(1)
  })
})

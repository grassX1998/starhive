import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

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
})

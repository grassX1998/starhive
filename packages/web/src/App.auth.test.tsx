import { fireEvent, screen, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { ApiError } from './api/client'
import { makeDevice } from './test/fixtures'
import { createFakeApi, renderApp, waitForLogin, waitForMain } from './test/harness'

describe('登录', () => {
  it('登录成功后进入主界面', async () => {
    const api = createFakeApi({ devices: [makeDevice({ hostname: 'alpha' })] })
    api.getDevices.mockRejectedValueOnce(new ApiError(401, 'UNAUTHORIZED', 'expired'))
    renderApp(api)

    await waitForLogin()
    expect(screen.getByText('登录已过期，请重新输入访问令牌。')).toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('访问令牌'), { target: { value: 'secret-token' } })
    fireEvent.click(screen.getByRole('button', { name: '登录' }))

    await waitForMain()
    expect(api.login).toHaveBeenCalledWith('secret-token')
    expect(
      within(screen.getByRole('complementary', { name: '设备与会话' })).getByText('alpha'),
    ).toBeInTheDocument()
  })

  it('令牌错误时在输入框下显示红字，不进入主界面', async () => {
    const api = createFakeApi()
    api.getDevices.mockRejectedValueOnce(new ApiError(401, 'UNAUTHORIZED', 'expired'))
    api.login.mockRejectedValueOnce(new ApiError(401, 'UNAUTHORIZED', 'bad token'))
    renderApp(api)

    await waitForLogin()
    fireEvent.change(screen.getByLabelText('访问令牌'), { target: { value: 'wrong' } })
    fireEvent.click(screen.getByRole('button', { name: '登录' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('令牌不正确，请检查后重试。')
    expect(screen.queryByRole('button', { name: /搜索或运行命令/ })).not.toBeInTheDocument()
  })

  it('空令牌不发请求并提示', async () => {
    const api = createFakeApi()
    api.getDevices.mockRejectedValueOnce(new ApiError(401, 'UNAUTHORIZED', 'expired'))
    renderApp(api)

    await waitForLogin()
    fireEvent.click(screen.getByRole('button', { name: '登录' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('请输入访问令牌。')
    expect(api.login).not.toHaveBeenCalled()
  })
})

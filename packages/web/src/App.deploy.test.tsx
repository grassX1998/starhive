import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ApiError } from './api/client'
import { makeDevice, makeSession } from './test/fixtures'
import {
  createFakeApi,
  openFirstSession,
  renderApp,
  subscribe,
  waitForMain,
} from './test/harness'

const INSTALL_COMMAND =
  "curl -fsSk --pinnedpubkey 'sha256//test' https://10.156.217.13:8443/i/sj_test_token | sh"

const TLS = {
  caFingerprint: '00112233445566778899aabbccddeeff',
  serverPin: 'sha256//test',
  caUrl: 'https://10.156.217.13:8443/ca.crt',
}

function expectNoInternalWords(): void {
  const text = (document.body.textContent ?? '').toLowerCase()
  for (const word of ['conngen', 'configrev', 'phase', 'updateid', 'channel']) {
    expect(text).not.toContain(word)
  }
}

async function openSettingsAccount(): Promise<HTMLElement> {
  fireEvent.click(screen.getByRole('button', { name: '设置' }))
  const dialog = await screen.findByRole('dialog', { name: '设置' })
  fireEvent.click(within(dialog).getByRole('button', { name: '账户' }))
  return dialog
}

afterEach(() => {
  Reflect.deleteProperty(navigator, 'clipboard')
})

describe('终端入口', () => {
  it('新建终端浮层提供 Shell / Claude / OpenCode / Antigravity / Codex，未安装的置灰并给出提示', async () => {
    const device = makeDevice({
      deviceId: 'd-1',
      hostname: 'alpha',
      tools: { codex: false, claude: true, opencode: true, agy: true },
    })
    const api = createFakeApi({ devices: [device] })
    const { sockets } = renderApp(api)
    await waitForMain()
    await subscribe(sockets, [device])

    const sidebar = screen.getByRole('complementary', { name: '设备与会话' })
    fireEvent.contextMenu(within(sidebar).getByText('alpha'))
    fireEvent.click(await screen.findByRole('menuitem', { name: /新建终端/ }))
    const dialog = await screen.findByRole('dialog', { name: '新建终端' })

    expect(within(dialog).getByRole('button', { name: '新建终端' })).toBeEnabled()
    expect(within(dialog).getByRole('button', { name: '新建 Claude 会话' })).toBeEnabled()
    expect(within(dialog).getByRole('button', { name: '新建 OpenCode 会话' })).toBeEnabled()
    expect(within(dialog).getByRole('button', { name: '新建 Antigravity 会话' })).toBeEnabled()
    expect(within(dialog).getByRole('button', { name: '新建 Codex 会话' })).toBeDisabled()
    expect(within(dialog).getByText('这台设备上没有安装 Codex')).toBeInTheDocument()
  })

  it('空状态卡片与命令面板同样列出所有 tmux 会话类型并按工具可用性禁用', async () => {
    const device = makeDevice({
      deviceId: 'd-1',
      hostname: 'alpha',
      tools: { codex: false, claude: true, opencode: false, agy: true },
    })
    const api = createFakeApi({ devices: [device], sessions: { 'd-1': [] } })
    const { sockets } = renderApp(api)
    await waitForMain()
    await subscribe(sockets, [device])

    expect(screen.getByRole('button', { name: '新建终端' })).toBeEnabled()
    expect(screen.getByRole('button', { name: '新建 Claude 会话' })).toBeEnabled()
    expect(screen.getByRole('button', { name: '新建 Antigravity 会话' })).toBeEnabled()
    expect(screen.getByRole('button', { name: '新建 OpenCode 会话' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '新建 Codex 会话' })).toBeDisabled()
    expect(screen.getByText('这台设备上没有安装 Codex')).toBeInTheDocument()

    fireEvent.keyDown(document.body, { key: 'F1', code: 'F1' })
    const palette = await screen.findByRole('dialog', { name: '命令面板' })
    const terminal = await within(palette).findByRole('option', { name: /新建终端/ })
    expect(terminal).not.toHaveAttribute('aria-disabled', 'true')
    expect(within(palette).getByRole('option', { name: /新建 Claude 会话/ })).not.toHaveAttribute(
      'aria-disabled',
      'true',
    )
    expect(within(palette).getByRole('option', { name: /新建 Antigravity 会话/ })).not.toHaveAttribute(
      'aria-disabled',
      'true',
    )
    expect(within(palette).getByRole('option', { name: /新建 Codex 会话/ })).toHaveAttribute(
      'aria-disabled',
      'true',
    )
  })
})

describe('添加设备安装命令', () => {
  it('优先显示服务端生成的一行安装命令与所需工具说明', async () => {
    const api = createFakeApi({ installCommand: INSTALL_COMMAND })
    const { sockets } = renderApp(api)
    await waitForMain()
    await subscribe(sockets, [makeDevice()])

    fireEvent.click(screen.getByRole('button', { name: '添加设备' }))
    const dialog = await screen.findByRole('dialog', { name: '添加设备' })

    expect(await within(dialog).findByText(INSTALL_COMMAND)).toBeInTheDocument()
    expect(
      within(dialog).getByText(
        '在要接入的机器上运行这条命令（需要 curl、openssl、tmux），会自动安装并保持后台运行',
      ),
    ).toBeInTheDocument()
    expect(within(dialog).getByText(/命令只能使用一次/)).toBeInTheDocument()
  })

  it('没有安装命令时回退到 enroll 命令', async () => {
    const api = createFakeApi()
    const { sockets } = renderApp(api)
    await waitForMain()
    await subscribe(sockets, [makeDevice()])

    fireEvent.click(screen.getByRole('button', { name: '添加设备' }))
    const dialog = await screen.findByRole('dialog', { name: '添加设备' })

    expect(await within(dialog).findByText(/starhive-broker enroll --gateway/)).toBeInTheDocument()
    expect(within(dialog).getByText('在要接入的机器上运行这条命令：')).toBeInTheDocument()
  })
})

describe('移除设备', () => {
  it('二次确认后调用移除接口，侧栏与相关标签一起消失', async () => {
    const device = makeDevice({ deviceId: 'd-1', hostname: 'alpha' })
    const api = createFakeApi({
      devices: [device],
      sessions: { 'd-1': [makeSession({ name: 'shell-mi3x8k-a1b2c3', kind: 'shell' })] },
    })
    const { sockets } = renderApp(api)
    await waitForMain()
    const socket = await subscribe(sockets, [device])
    await openFirstSession(sockets, /Shell · starhive/, 1)

    fireEvent.click(screen.getByRole('button', { name: 'alpha 的设备信息' }))
    const info = await screen.findByRole('dialog', { name: 'alpha 的设备信息' })
    fireEvent.click(within(info).getByRole('button', { name: '移除设备' }))

    const confirm = await screen.findByRole('dialog', { name: '移除设备' })
    expect(
      within(confirm).getByText(
        '该设备将无法再连接，需重新安装才能接入；设备上已打开的会话不受影响。',
      ),
    ).toBeInTheDocument()
    expect(api.removeDevice).not.toHaveBeenCalled()

    fireEvent.click(within(confirm).getByRole('button', { name: '移除设备' }))
    await waitFor(() => expect(api.removeDevice).toHaveBeenCalledWith('d-1'))
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'alpha 的设备信息' })).not.toBeInTheDocument(),
    )
    await waitFor(() => expect(screen.queryByRole('tablist', { name: '项目终端' })).not.toBeInTheDocument())
    expect(await screen.findByText('alpha 已移除')).toBeInTheDocument()
    expect(api.killSession).not.toHaveBeenCalled()
  })

  it('收到 device.removed 推送后侧栏与相关标签一起消失', async () => {
    const device = makeDevice({ deviceId: 'd-1', hostname: 'alpha' })
    const api = createFakeApi({
      devices: [device],
      sessions: { 'd-1': [makeSession({ name: 'shell-mi3x8k-a1b2c3', kind: 'shell' })] },
    })
    const { sockets } = renderApp(api)
    await waitForMain()
    const socket = await subscribe(sockets, [device])
    await openFirstSession(sockets, /Shell · starhive/, 1)
    expect(screen.getByRole('tablist', { name: '项目终端' })).toBeInTheDocument()

    act(() => socket.event('device.removed', { deviceId: 'd-1' }))

    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'alpha 的设备信息' })).not.toBeInTheDocument(),
    )
    await waitFor(() => expect(screen.queryByRole('tablist', { name: '项目终端' })).not.toBeInTheDocument())
    expect(api.removeDevice).not.toHaveBeenCalled()
    expect(api.killSession).not.toHaveBeenCalled()
  })

  it('移除失败时用人话提示并保留设备', async () => {
    const device = makeDevice({ deviceId: 'd-1', hostname: 'alpha' })
    const api = createFakeApi({ devices: [device], sessions: { 'd-1': [makeSession()] } })
    api.removeDevice.mockRejectedValueOnce(new ApiError(404, 'NOT_FOUND', 'missing'))
    const { sockets } = renderApp(api)
    await waitForMain()
    await subscribe(sockets, [device])

    fireEvent.click(screen.getByRole('button', { name: 'alpha 的设备信息' }))
    const info = await screen.findByRole('dialog', { name: 'alpha 的设备信息' })
    fireEvent.click(within(info).getByRole('button', { name: '移除设备' }))
    const confirm = await screen.findByRole('dialog', { name: '移除设备' })
    fireEvent.click(within(confirm).getByRole('button', { name: '移除设备' }))

    expect(await screen.findByText('找不到对应的内容，可能已被移除。')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'alpha 的设备信息' })).toBeInTheDocument()
  })
})

describe('安全连接信息', () => {
  it('启用 TLS 时显示加密状态、分组指纹、下载链接与安装指引', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })
    const api = createFakeApi({ gatewayTls: TLS })
    renderApp(api)
    await waitForMain()

    const dialog = await openSettingsAccount()
    expect(await within(dialog).findByText('已启用加密连接')).toBeInTheDocument()
    expect(within(dialog).getByText('00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF')).toBeInTheDocument()

    expect(within(dialog).getByRole('link', { name: '下载根证书' })).toHaveAttribute(
      'href',
      TLS.caUrl,
    )
    fireEvent.click(within(dialog).getByRole('button', { name: '复制' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(TLS.caFingerprint))
    expect(await within(dialog).findByText('已复制')).toBeInTheDocument()

    expect(within(dialog).getByText(/macOS：双击证书/)).toBeInTheDocument()
    expect(within(dialog).getByText(/Windows：双击证书/)).toBeInTheDocument()
    expect(within(dialog).getByText(/Linux：在浏览器设置中导入证书/)).toBeInTheDocument()
  })

  it('没有 TLS 信息时说明是开发模式的明文连接', async () => {
    const api = createFakeApi()
    renderApp(api)
    await waitForMain()

    const dialog = await openSettingsAccount()
    expect(within(dialog).getByText('当前为本机明文连接（开发模式）')).toBeInTheDocument()
    expect(within(dialog).queryByText('已启用加密连接')).not.toBeInTheDocument()
  })
})

describe('新增界面的文案', () => {
  it('添加设备、移除确认与安全连接都不出现内部字段名', async () => {
    const device = makeDevice({
      deviceId: 'd-1',
      hostname: 'alpha',
      tools: { codex: false, claude: false },
    })
    const api = createFakeApi({ devices: [device], gatewayTls: TLS, installCommand: INSTALL_COMMAND })
    const { sockets } = renderApp(api)
    await waitForMain()
    await subscribe(sockets, [device])

    expectNoInternalWords()

    fireEvent.click(screen.getByRole('button', { name: '添加设备' }))
    expect(await screen.findByRole('dialog', { name: '添加设备' })).toBeInTheDocument()
    expectNoInternalWords()

    fireEvent.click(screen.getByRole('button', { name: '关闭' }))
    fireEvent.click(screen.getByRole('button', { name: 'alpha 的设备信息' }))
    const info = await screen.findByRole('dialog', { name: 'alpha 的设备信息' })
    fireEvent.click(within(info).getByRole('button', { name: '移除设备' }))
    expect(await screen.findByRole('dialog', { name: '移除设备' })).toBeInTheDocument()
    expectNoInternalWords()

    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    const prefs = await openSettingsAccount()
    expect(within(prefs).getByText('安全连接')).toBeInTheDocument()
    expectNoInternalWords()
  })
})

import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { ApiError, ApiTransport } from '../api/transport'
import { ConnectionError } from '../conn/types'
import { apiErrorText, networkErrorText } from '../copy'
import { humanError } from '../lib/errors'
import { ToastList, resolveToastTone } from './Toasts'

const okSchema = {
  safeParse: (value: unknown) => ({ success: true as const, data: value as { ok: boolean } }),
}

describe('ApiTransport 与错误文案透传', () => {
  it('解析服务端 JSON 错误体中的 message 并经 humanError 保留可读原因', async () => {
    const transport = new ApiTransport({
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            error: {
              code: 'FORBIDDEN',
              message: 'cross-origin API request rejected',
            },
          }),
          { status: 403, headers: { 'content-type': 'application/json' } },
        ),
    })

    let caught: unknown
    try {
      await transport.request('POST', '/api/releases/sync', okSchema, {
        force: true,
      })
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(ApiError)
    const apiErr = caught as ApiError
    expect(apiErr.status).toBe(403)
    expect(apiErr.code).toBe('FORBIDDEN')
    expect(apiErr.serverMessage).toBe('cross-origin API request rejected')
    expect(humanError(apiErr)).toBe('请求被拒绝：cross-origin API request rejected')
  })

  it('403 带中文权限说明时直接呈现原句，不再误报登录已过期或吞成兜底文案', () => {
    const err = new ApiError(
      403,
      'UNAUTHORIZED',
      '当前节点为非管理角色（untrusted），无权同步 GitHub 发布列表',
      '当前节点为非管理角色（untrusted），无权同步 GitHub 发布列表',
    )
    expect(humanError(err)).toBe('当前节点为非管理角色（untrusted），无权同步 GitHub 发布列表')
    expect(apiErrorText(403, 'FORBIDDEN')).toBe('当前没有权限执行此操作。')
    expect(apiErrorText(401, 'UNAUTHORIZED')).toBe('登录已过期，请重新输入访问令牌。')
  })

  it('fetch 网络异常抛出的 ApiError(0) 正确映射到 networkErrorText', async () => {
    const transport = new ApiTransport({
      fetchImpl: async () => {
        throw new TypeError('Failed to fetch')
      },
    })

    let caught: unknown
    try {
      await transport.request('POST', '/api/releases/sync', okSchema, {})
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(ApiError)
    expect(humanError(caught)).toBe(networkErrorText())
  })

  it('响应 schema 校验失败时抛出 PROTOCOL_UNSUPPORTED 并提示刷新/更新客户端，不伪装成服务端 500', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const failingSchema = {
        safeParse: () => ({ success: false as const, error: new Error('unknown key: futureField') }),
      }
      const transport = new ApiTransport({
        fetchImpl: async () =>
          new Response(JSON.stringify({ ok: true, futureField: 1 }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      })

      let caught: unknown
      try {
        await transport.request('POST', '/api/workspace/invites', failingSchema, {})
      } catch (error) {
        caught = error
      }

      expect(caught).toBeInstanceOf(ApiError)
      const apiErr = caught as ApiError
      expect(apiErr.status).toBe(200)
      expect(apiErr.code).toBe('PROTOCOL_UNSUPPORTED')
      const message = humanError(apiErr)
      expect(message).toBe('客户端版本过旧或与服务协议不兼容，请刷新页面或重启更新客户端。')
      expect(resolveToastTone({ message })).toBe('error')
      expect(warnSpy).toHaveBeenCalledTimes(1)
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('400/413/429 及 ConnectionError 正确映射并过滤内部技术噪音', () => {
    expect(apiErrorText(400, 'BAD_REQUEST', 'repo must be in owner/name format')).toBe(
      '请求参数有误：repo must be in owner/name format',
    )
    expect(apiErrorText(400, 'BAD_REQUEST', '仓库格式不正确')).toBe('仓库格式不正确')
    expect(apiErrorText(400, 'BAD_REQUEST', 'request failed: POST /api/x')).toBe(
      '请求参数有误，请检查后重试。',
    )
    expect(apiErrorText(413, 'BAD_REQUEST')).toBe('提交的内容过大，请精简后重试。')
    expect(apiErrorText(429, 'BAD_REQUEST')).toBe('请求过于频繁，请稍后再试。')
    expect(humanError(new ConnectionError('TIMEOUT', 'rpc timeout'))).toBe('操作超时，请稍后再试。')
    expect(humanError(new ConnectionError('UNAUTHORIZED', 'denied'))).toBe(
      '登录已过期，请重新输入访问令牌。',
    )
  })

  it('502/BAD_GATEWAY 保留中文或非泛化英文诊断信息，过滤泛化 Bad Gateway 与内部噪音', () => {
    expect(apiErrorText(502, 'BAD_GATEWAY', '内嵌安全网络接入失败：control unreachable')).toBe(
      '内嵌安全网络接入失败：control unreachable',
    )
    expect(apiErrorText(502, 'BAD_GATEWAY', 'SocketTimeoutException: connect timed out')).toBe(
      '无法连接远程节点：SocketTimeoutException: connect timed out',
    )
    expect(apiErrorText(502, 'BAD_GATEWAY', 'Bad Gateway')).toBe(
      '无法连接远程节点，请检查网络后重试。',
    )
    expect(apiErrorText(502, 'BAD_GATEWAY', '502 Bad Gateway')).toBe(
      '无法连接远程节点，请检查网络后重试。',
    )
    expect(apiErrorText(502, 'BAD_GATEWAY', 'request failed: POST /api/desktop/pair/start')).toBe(
      '无法连接远程节点，请检查网络后重试。',
    )
    expect(apiErrorText(502, 'BAD_GATEWAY')).toBe('无法连接远程节点，请检查网络后重试。')
  })
})

describe('ToastList 视觉级别与图标区分', () => {
  it('resolveToastTone 按显式 tone 优先、缺省按消息语义区分 success/error/warn/info', () => {
    expect(resolveToastTone({ message: '操作没有成功，请稍后再试。' })).toBe('error')
    expect(resolveToastTone({ message: '没有保存成功，更改还在，可以重试。' })).toBe('error')
    expect(resolveToastTone({ message: '附件没有上传成功，请稍后再试' })).toBe('error')
    expect(resolveToastTone({ message: '保存失败：请求参数有误（更改还在，可以重试）。' })).toBe('error')
    expect(resolveToastTone({ message: '请求被拒绝：cross-origin API request rejected' })).toBe('error')
    expect(resolveToastTone({ message: '无法连接 starhive 服务，请检查网络后重试。' })).toBe('error')
    expect(resolveToastTone({ message: '检查桌面客户端更新失败：network error' })).toBe('error')
    expect(resolveToastTone({ message: '配置里有未填完或不合规范的项，先补齐再保存。' })).toBe('warn')
    expect(resolveToastTone({ message: '同步完成但有告警：GitHub Releases API returned HTTP 403' })).toBe(
      'warn',
    )
    expect(resolveToastTone({ message: '请先填写工作目录' })).toBe('warn')
    expect(resolveToastTone({ message: '正在重新连接，稍候…' })).toBe('info')
    expect(resolveToastTone({ message: '已检查 GitHub Releases，当前已是最新' })).toBe('success')
    expect(resolveToastTone({ message: '已保存，4 台在线设备已更新；离线设备上线后更新' })).toBe('success')
    expect(resolveToastTone({ message: '设备离线，恢复后再试。' })).toBe('error')
    expect(resolveToastTone({ message: '自定义文案', tone: 'error' })).toBe('error')
  })

  it('错误 Toast 使用 role=alert 与 data-tone=error，不渲染对勾字符 ✓', () => {
    render(
      <ToastList
        toasts={[
          { id: 1, message: '请求被拒绝：cross-origin API request rejected' },
          { id: 2, message: '已检查 GitHub Releases，当前已是最新' },
          { id: 3, message: '同步完成但有告警：HTTP 429' },
        ]}
        onDismiss={vi.fn()}
      />,
    )

    const errToast = screen.getByRole('alert')
    expect(errToast).toHaveAttribute('data-tone', 'error')
    expect(errToast).toHaveTextContent('请求被拒绝：cross-origin API request rejected')
    expect(errToast.textContent).not.toContain('✓')

    const statuses = screen.getAllByRole('status')
    expect(statuses[0]).toHaveAttribute('data-tone', 'success')
    expect(statuses[1]).toHaveAttribute('data-tone', 'warn')
  })

  it('ToastList 限制最多显示 3 条并提供关闭按钮', () => {
    const onDismiss = vi.fn()
    render(
      <ToastList
        toasts={[
          { id: 1, message: '第 1 条提示' },
          { id: 2, message: '第 2 条提示' },
          { id: 3, message: '第 3 条提示' },
          { id: 4, message: '第 4 条提示' },
          { id: 5, message: '第 5 条提示' },
        ]}
        onDismiss={onDismiss}
      />,
    )

    expect(screen.queryByText('第 1 条提示')).toBeNull()
    expect(screen.queryByText('第 2 条提示')).toBeNull()
    expect(screen.getByText('第 3 条提示')).toBeTruthy()
    expect(screen.getByText('第 4 条提示')).toBeTruthy()
    expect(screen.getByText('第 5 条提示')).toBeTruthy()

    const closeBtns = screen.getAllByTestId('toast-dismiss-btn')
    expect(closeBtns).toHaveLength(3)
    expect(closeBtns[0]).toHaveClass('ib', 'toast-close')
    expect(closeBtns[0]).not.toHaveClass('ibtn')
    fireEvent.click(closeBtns[2]!)
    expect(onDismiss).toHaveBeenCalledWith(5)
  })
})

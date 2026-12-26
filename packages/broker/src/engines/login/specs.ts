import type { EngineLoginMethod, EngineName } from '@starhive/protocol'

export interface ResolvedLoginSpec {
  method: EngineLoginMethod
  args: string[]
  needsInput: boolean
  inputHint?: string
  initialMessage: string
  awaitingMessage: string
  /** 优先使用 shim URL（如 agy / codex browser）还是 PTY URL（如 claude 人工码链接）。 */
  preferPtyUrl: boolean
  /** 成功后进程不会自动退出，需靠凭据探测主动结束（如 agy）。 */
  completeViaAuthProbe: boolean
}

export function resolveLoginSpec(
  engine: EngineName,
  requestedMethod?: EngineLoginMethod,
): ResolvedLoginSpec {
  switch (engine) {
    case 'codex': {
      const method: EngineLoginMethod = requestedMethod === 'browser' ? 'browser' : 'device'
      if (method === 'browser') {
        return {
          method,
          args: ['login'],
          needsInput: true,
          inputHint: '粘贴浏览器跳转后的 http://127.0.0.1:1455/auth/callback?... 地址',
          initialMessage: '正在启动 Codex 浏览器 OAuth 登录…',
          awaitingMessage:
            '请在网页完成 ChatGPT 授权；若页面提示无法连接 localhost，请复制地址栏回调链接粘贴到下方',
          preferPtyUrl: false,
          completeViaAuthProbe: false,
        }
      }
      return {
        method,
        args: ['login', '--device-auth'],
        needsInput: false,
        initialMessage: '正在向 OpenAI 申请 Codex 一次性设备登录码…',
        awaitingMessage: '请打开下方网页并输入一次性验证码，完成后此处会自动检测登录成功',
        preferPtyUrl: true,
        completeViaAuthProbe: false,
      }
    }
    case 'claude': {
      const method: EngineLoginMethod = requestedMethod === 'console' ? 'console' : 'claudeai'
      return {
        method,
        args: method === 'console' ? ['auth', 'login', '--console'] : ['auth', 'login'],
        needsInput: true,
        inputHint: '粘贴浏览器显示的授权码（或跳转后的 http://localhost:... 回调链接）',
        initialMessage: '正在启动 Claude 网页登录…',
        awaitingMessage: '请在打开的 Anthropic 网页完成登录，并将页面显示的授权码粘贴到下方提交',
        preferPtyUrl: true,
        completeViaAuthProbe: false,
      }
    }
    case 'opencode': {
      const method: EngineLoginMethod = requestedMethod === 'openai' ? 'openai' : 'opencode'
      if (method === 'openai') {
        return {
          method,
          args: ['auth', 'login', 'openai'],
          needsInput: true,
          inputHint: '粘贴浏览器跳转后的 http://127.0.0.1:... 回调链接',
          initialMessage: '正在启动 OpenCode (ChatGPT / OpenAI) 网页登录…',
          awaitingMessage:
            '请在网页完成授权；如浏览器无法直连目标设备，请复制跳转后的回调链接粘贴到下方',
          preferPtyUrl: false,
          completeViaAuthProbe: false,
        }
      }
      return {
        method,
        args: ['auth', 'login', 'opencode'],
        needsInput: false,
        initialMessage: '正在启动 OpenCode 账号网页登录…',
        awaitingMessage: '请打开下方网页确认授权码，完成后此处会自动检测登录成功',
        preferPtyUrl: false,
        completeViaAuthProbe: false,
      }
    }
    case 'agy':
      return {
        method: 'google',
        args: [],
        needsInput: true,
        inputHint: '粘贴 Google 授权完成页面显示的授权码（Authorization Code）',
        initialMessage: '正在启动 Antigravity Google 网页登录…',
        awaitingMessage: '请在打开的 Google 页面完成授权，然后复制页面显示的授权码粘贴到下方提交',
        preferPtyUrl: false,
        completeViaAuthProbe: true,
      }
    case 'dsh':
      return {
        method: requestedMethod ?? 'browser',
        args: [],
        needsInput: false,
        initialMessage: '正在启动 DeepSeek Harness (dsh) 登录…',
        awaitingMessage: '请在打开的页面完成授权，完成后此处会自动检测登录成功',
        preferPtyUrl: false,
        completeViaAuthProbe: true,
      }
    case 'omo':
      return {
        method: requestedMethod ?? 'device',
        args: ['login', '--device', '--no-browser'],
        needsInput: false,
        initialMessage: '正在向 OmO 申请设备登录码…',
        awaitingMessage: '请打开下方网页并输入一次性设备验证码，完成后此处会自动检测登录成功',
        preferPtyUrl: true,
        completeViaAuthProbe: false,
      }
  }
}

export function shouldAutoSendEnter(
  engine: EngineName,
  method: EngineLoginMethod,
  plainOutput: string,
): boolean {
  return (
    (engine === 'agy' && /Select login method|1\.\s*Google OAuth/i.test(plainOutput)) ||
    (engine === 'opencode' &&
      method === 'opencode' &&
      /Select login method/i.test(plainOutput) &&
      /OpenCode account/i.test(plainOutput)) ||
    (engine === 'opencode' &&
      method === 'openai' &&
      /Select login method/i.test(plainOutput) &&
      /Sign in with ChatGPT/i.test(plainOutput))
  )
}

export function needsDeviceCodeBeforeReady(
  engine: EngineName,
  method: EngineLoginMethod,
): boolean {
  return (
    (engine === 'codex' && method === 'device') ||
    (engine === 'opencode' && method === 'opencode') ||
    (engine === 'omo' && method === 'device')
  )
}

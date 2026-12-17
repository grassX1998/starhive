import { describe, expect, it } from 'vitest'

import {
  applyExtraPathDirs,
  collectSecretValues,
  prependPathDirs,
  redactAdapterEvent,
  redactSecrets,
  redactToolDetail,
} from './redactor.js'

describe('redactor: proxy credential extraction & tool event redaction', () => {
  it('skipProxyEnv=true 时不脱敏普通代理地址，但始终提取含密码代理的凭据与完整 URL', () => {
    const secrets = collectSecretValues(
      {
        HTTP_PROXY: 'http://127.0.0.1:7890',
        HTTPS_PROXY: 'http://alice:S3cr3tProxyPass@proxy.corp:8080',
        OPENAI_API_KEY: 'sk-test-secret-token-1234',
        STARHIVE_CHAT_ID: 'chat-visible-id-1234',
      },
      [],
      {
        skipProxyEnv: true,
        proxyUrls: ['http://bob:AnotherPass999@gw.internal:3128'],
      },
    )

    const text =
      'lan=http://127.0.0.1:7890 corp=http://alice:S3cr3tProxyPass@proxy.corp:8080 pass=S3cr3tProxyPass ' +
      'gw=AnotherPass999 key=sk-test-secret-token-1234 chat=chat-visible-id-1234'
    const redacted = redactSecrets(text, secrets)

    expect(redacted).toContain('lan=http://127.0.0.1:7890')
    expect(redacted).toContain('chat=chat-visible-id-1234')
    expect(redacted).not.toContain('S3cr3tProxyPass')
    expect(redacted).not.toContain('AnotherPass999')
    expect(redacted).not.toContain('sk-test-secret-token-1234')
  })

  it('redactAdapterEvent 统一脱敏 tool_call(input/output/summary/detail)、tool_output 与 error', () => {
    const secrets = collectSecretValues(
      { API_TOKEN: 'tok-super-secret-value' },
      [],
      { proxyUrls: ['http://u:myProxySecret99@10.0.0.1:8080'] },
    )
    const redact = (text: string): string => redactSecrets(text, secrets)

    const toolEv = redactAdapterEvent(
      {
        type: 'tool_call',
        id: 't1',
        name: 'Bash',
        status: 'succeeded',
        summary: 'curl -x http://u:myProxySecret99@10.0.0.1:8080',
        input: '{"cmd":"echo tok-super-secret-value"}',
        output: 'result: tok-super-secret-value via myProxySecret99',
        kind: 'shell',
        detail: { command: 'curl -H tok-super-secret-value http://u:myProxySecret99@10.0.0.1:8080' },
      },
      redact,
    )
    expect(toolEv.type).toBe('tool_call')
    if (toolEv.type === 'tool_call') {
      expect(toolEv.summary).not.toContain('myProxySecret99')
      expect(toolEv.input).not.toContain('tok-super-secret-value')
      expect(toolEv.output).not.toContain('tok-super-secret-value')
      expect(toolEv.output).not.toContain('myProxySecret99')
      expect(JSON.stringify(toolEv.detail)).not.toContain('tok-super-secret-value')
      expect(JSON.stringify(toolEv.detail)).not.toContain('myProxySecret99')
    }

    const outEv = redactAdapterEvent(
      { type: 'tool_output', id: 't1', cursor: 10, text: 'leaked tok-super-secret-value' },
      redact,
    )
    expect(outEv.type === 'tool_output' && outEv.text).toBe('leaked [REDACTED]')

    const errEv = redactAdapterEvent(
      { type: 'error', kind: 'network', message: 'proxy failed: myProxySecret99' },
      redact,
    )
    expect(errEv.type === 'error' && errEv.message).toBe('proxy failed: [REDACTED]')

    const noticeEv = redactAdapterEvent(
      { type: 'notice', level: 'warn', code: 'codex_retrying', message: 'retrying: myProxySecret99' },
      redact,
    )
    expect(noticeEv.type === 'notice' && noticeEv.message).toBe('retrying: [REDACTED]')

    const webDetail = redactToolDetail(
      { url: 'https://example.com?token=tok-super-secret-value' },
      redact,
    )
    expect(webDetail).toEqual({ url: 'https://example.com?token=[REDACTED]' })
  })

  it('不误伤 worktree 等非敏感环境变量值，同时严格脱敏显式密钥与含密码连接串', () => {
    const secrets = collectSecretValues({
      STARHIVE_TASK_WORKSPACE_MODE: 'worktree',
      STARHIVE_TASK_VCS: 'git-remote',
      STARHIVE_TASK_DELIVERY_MODE: 'local-merge',
      STARHIVE_SUDO_BRIDGE_SOCKET: '/tmp/starhive-sudo.sock',
      STARHIVE_TASK_BRIDGE_TOKEN: 'bridge-tok-987654321',
      STARHIVE_SUDO_BRIDGE_TOKEN: 'sudo-tok-123456789',
      STARHIVE_SECRET_CUSTOM: 'custom-secret-value-001',
      STARHIVE_PROVIDER_KEY_ALT: 'prov-key-abcdef1234',
      ANTHROPIC_API_KEY: 'sk-ant-real-key-9999',
      SSH_AUTH_SOCK: '/tmp/ssh-agent-worktree.sock',
      CUSTOM_LABEL: 'worktree',
      DATABASE_URL: 'postgres://admin:DbP4ssw0rd99@db.local:5432/app',
    })

    const text =
      'cwd=/data/worktrees/starhive/task-1 mode=worktree vcs=git-remote delivery=local-merge ' +
      'sock=/tmp/starhive-sudo.sock ssh=/tmp/ssh-agent-worktree.sock ' +
      'b=bridge-tok-987654321 s=sudo-tok-123456789 c=custom-secret-value-001 ' +
      'p=prov-key-abcdef1234 a=sk-ant-real-key-9999 db=DbP4ssw0rd99'
    const redacted = redactSecrets(text, secrets)

    expect(redacted).toContain('/data/worktrees/starhive/task-1')
    expect(redacted).toContain('mode=worktree')
    expect(redacted).toContain('vcs=git-remote')
    expect(redacted).toContain('delivery=local-merge')
    expect(redacted).toContain('sock=/tmp/starhive-sudo.sock')
    expect(redacted).toContain('ssh=/tmp/ssh-agent-worktree.sock')
    expect(redacted).not.toContain('bridge-tok-987654321')
    expect(redacted).not.toContain('sudo-tok-123456789')
    expect(redacted).not.toContain('custom-secret-value-001')
    expect(redacted).not.toContain('prov-key-abcdef1234')
    expect(redacted).not.toContain('sk-ant-real-key-9999')
    expect(redacted).not.toContain('DbP4ssw0rd99')
  })

  it('applyExtraPathDirs 与 prependPathDirs 在 win32 下归一化 Path/PATH 并大小写不敏感去重', () => {
    const env: NodeJS.ProcessEnv = {
      Path: '"C:\\Windows\\System32";C:\\Tools',
      OTHER: 'ok',
    }
    applyExtraPathDirs(env, ['C:\\Users\\demo\\AppData\\Roaming\\npm', 'c:\\windows\\system32\\'], 'win32')
    expect(env.Path).toBeUndefined()
    expect(env.PATH).toBe('C:\\Users\\demo\\AppData\\Roaming\\npm;c:\\windows\\system32\\;C:\\Tools')
    expect(env.OTHER).toBe('ok')
    expect(
      prependPathDirs('C:\\Windows\\System32', ['C:\\Program Files\\nodejs', 'c:\\windows\\system32'], 'win32'),
    ).toBe('C:\\Program Files\\nodejs;c:\\windows\\system32')
  })
})

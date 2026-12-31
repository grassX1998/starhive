import { describe, expect, it } from 'vitest'

import {
  applyExtraPathDirs,
  collectSecretValues,
  createRedactedEventEmitter,
  detectSuspiciousSecretValues,
  prependPathDirs,
  redactAdapterEvent,
  redactSecrets,
  redactToolDetail,
  type RedactionAnomaly,
} from './redactor.js'
import type { AdapterEvent } from '../../contracts.js'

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

  it('redactAdapterEvent 覆盖 text_delta/assistant_message/reasoning_delta/file_diff/approval/question/todo/title 脱敏且不破坏正常格式', () => {
    const secrets = collectSecretValues(
      {
        OPENAI_API_KEY: 'sk-test-provider-key-9999',
        STARHIVE_SECRET_DEPLOY: 'starhive-secret-deploy-7777',
      },
      [],
      { proxyUrls: ['http://bot:ProxyPassSecret88@proxy.internal:8080'] },
    )
    const redact = (text: string): string => redactSecrets(text, secrets)

    const textDelta = redactAdapterEvent(
      { type: 'text_delta', text: 'key=sk-test-provider-key-9999\nnormal line' },
      redact,
    )
    expect(textDelta).toEqual({ type: 'text_delta', text: 'key=[REDACTED]\nnormal line' })

    const assistantMsg = redactAdapterEvent(
      { type: 'assistant_message', text: 'deploy=starhive-secret-deploy-7777 ok' },
      redact,
    )
    expect(assistantMsg).toEqual({ type: 'assistant_message', text: 'deploy=[REDACTED] ok' })

    const reasoning = redactAdapterEvent(
      { type: 'reasoning_delta', blockId: 'think-1', text: 'via http://bot:ProxyPassSecret88@proxy.internal:8080' },
      redact,
    )
    expect(reasoning).toEqual({ type: 'reasoning_delta', blockId: 'think-1', text: 'via [REDACTED]' })

    const fileDiff = redactAdapterEvent(
      {
        type: 'file_diff',
        path: 'src/config.ts',
        added: 1,
        removed: 0,
        patch: '@@ -1,1 +1,2 @@\n+const token = "sk-test-provider-key-9999"\n',
      },
      redact,
    )
    expect(fileDiff).toEqual({
      type: 'file_diff',
      path: 'src/config.ts',
      added: 1,
      removed: 0,
      patch: '@@ -1,1 +1,2 @@\n+const token = "[REDACTED]"\n',
    })

    const approval = redactAdapterEvent(
      {
        type: 'approval',
        nativeRef: 'req-1',
        kind: 'edit',
        tool: 'Edit',
        summary: 'edit with sk-test-provider-key-9999',
        target: 'http://bot:ProxyPassSecret88@proxy.internal:8080',
        command: 'curl -H starhive-secret-deploy-7777',
        choices: ['once', 'reject'],
        proposal: {
          path: 'src/app.ts',
          tool: 'Edit',
          added: 1,
          removed: 0,
          patch: '+sk-test-provider-key-9999',
          preview: 'preview ProxyPassSecret88',
          baseState: 'present',
          baseHash: 'abc123',
          editable: false,
        },
        plan: {
          text: '1. use starhive-secret-deploy-7777',
          path: '/tmp/plan.md',
          editable: true,
        },
      },
      redact,
    )
    expect(approval.type).toBe('approval')
    if (approval.type === 'approval') {
      expect(approval.summary).toBe('edit with [REDACTED]')
      expect(approval.target).toBe('[REDACTED]')
      expect(approval.command).toBe('curl -H [REDACTED]')
      expect(approval.proposal?.path).toBe('src/app.ts')
      expect(approval.proposal?.patch).toBe('+[REDACTED]')
      expect(approval.proposal?.preview).toBe('preview [REDACTED]')
      expect(approval.plan?.text).toBe('1. use [REDACTED]')
      expect(approval.plan?.path).toBe('/tmp/plan.md')
    }

    const question = redactAdapterEvent(
      {
        type: 'question',
        nativeRef: 'q-1',
        ownerRef: 'sess-1',
        questions: [
          {
            key: 'env',
            header: 'Token sk-test-provider-key-9999',
            question: 'Confirm starhive-secret-deploy-7777?',
            multiSelect: false,
            allowOther: true,
            required: true,
            options: [
              {
                value: 'use-ProxyPassSecret88',
                label: 'Proxy http://bot:ProxyPassSecret88@proxy.internal:8080',
                description: 'with sk-test-provider-key-9999',
              },
            ],
          },
        ],
      },
      redact,
    )
    expect(question).toEqual({
      type: 'question',
      nativeRef: 'q-1',
      ownerRef: 'sess-1',
      questions: [
        {
          key: 'env',
          header: 'Token [REDACTED]',
          question: 'Confirm [REDACTED]?',
          multiSelect: false,
          allowOther: true,
          required: true,
          options: [
            {
              value: 'use-[REDACTED]',
              label: 'Proxy [REDACTED]',
              description: 'with [REDACTED]',
            },
          ],
        },
      ],
    })

    const todo = redactAdapterEvent(
      {
        type: 'todo',
        items: [
          { id: '1', text: 'rotate sk-test-provider-key-9999', status: 'in_progress' },
          { id: '2', text: 'normal task item', status: 'pending' },
        ],
      },
      redact,
    )
    expect(todo).toEqual({
      type: 'todo',
      items: [
        { id: '1', text: 'rotate [REDACTED]', status: 'in_progress' },
        { id: '2', text: 'normal task item', status: 'pending' },
      ],
    })

    const title = redactAdapterEvent(
      { type: 'title', title: 'Fix starhive-secret-deploy-7777 leak' },
      redact,
    )
    expect(title).toEqual({ type: 'title', title: 'Fix [REDACTED] leak' })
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

  it.each([
    { label: '常见路径词', secrets: ['worktree', 'sk-real-secret-1234'], cwd: '/srv/app', expectSummary: 'suspicious_secret_value:common_path_word' },
    { label: '绝对路径形式密钥', secrets: ['/Users/alice/repo'], cwd: '/srv/app', expectSummary: 'suspicious_secret_value:path_like_secret' },
    { label: '命中工作区路径子串', secrets: ['my-super-proj'], cwd: '/data/my-super-proj/sub', expectSummary: 'suspicious_secret_value:workspace_path_overlap' },
    { label: '正常高熵密钥不告警', secrets: ['sk-test-mock-key-1234567890'], cwd: '/data/my-super-proj', expectSummary: undefined },
  ])('detectSuspiciousSecretValues 源头检测：$label', ({ secrets, cwd, expectSummary }) => {
    const anomalies = detectSuspiciousSecretValues(secrets, cwd)
    if (expectSummary === undefined) {
      expect(anomalies).toEqual([])
    } else {
      expect(anomalies).toHaveLength(1)
      expect(anomalies[0]).toMatchObject({ reason: 'suspicious_secret_value', summary: expectSummary })
      for (const s of secrets) {
        expect(anomalies[0]!.summary).not.toContain(s)
      }
    }
  })

  it('createRedactedEventEmitter 仅在 detail.path/cwd 被脱敏或可疑密钥时发去重 redaction_anomaly 且零秘密回显', () => {
    const leakedWord = 'secret-path-seg-99'
    const normalSecret = 'tok-normal-secret-888'
    const secrets = [normalSecret, leakedWord]
    const redact = (text: string): string => redactSecrets(text, secrets)
    const pushed: AdapterEvent[] = []
    const guard = createRedactedEventEmitter(ev => pushed.push(ev), redact)

    // 1. 正常密钥在 tool_call.output / detail.command 中脱敏不触发 redaction_anomaly
    guard.emit({
      type: 'tool_call',
      id: 't-normal',
      name: 'Bash',
      status: 'succeeded',
      summary: `echo ${normalSecret}`,
      output: `out=${normalSecret}`,
      detail: { command: `echo ${normalSecret}`, path: '/workspace/app/index.ts' },
    })
    expect(pushed).toHaveLength(1)
    expect(pushed.some(e => e.type === 'notice' && e.code === 'redaction_anomaly')).toBe(false)

    // 2. detail.path / detail.cwd 被脱敏时发出结构化 notice，且同字段去重节流、不回显密钥、不递归
    const anomalies: RedactionAnomaly[] = []
    redactToolDetail({ path: `/repo/${leakedWord}/a.ts`, cwd: `/repo/${leakedWord}` }, redact, a => anomalies.push(a))
    expect(anomalies.map(a => a.field)).toEqual(['path', 'cwd'])

    guard.emit({
      type: 'tool_call',
      id: 't-path-1',
      name: 'Read',
      status: 'succeeded',
      summary: 'read file',
      detail: { path: `/repo/${leakedWord}/a.ts`, cwd: `/repo/${leakedWord}` },
    })
    guard.emit({
      type: 'tool_call',
      id: 't-path-2',
      name: 'Read',
      status: 'succeeded',
      summary: 'read file 2',
      detail: { path: `/repo/${leakedWord}/b.ts` },
    })
    const notices = pushed.filter(e => e.type === 'notice' && e.code === 'redaction_anomaly')
    expect(notices).toHaveLength(2)
    for (const n of notices) {
      if (n.type === 'notice') {
        expect(n.level).toBe('warn')
        expect(n.message).not.toContain(leakedWord)
        expect(n.message).not.toContain(normalSecret)
      }
    }

    // 3. checkSecrets 命中工作区路径重叠发告警且不泄露路径/密钥
    guard.checkSecrets(secrets, `/repo/${leakedWord}/src`)
    const allNotices = pushed.filter(e => e.type === 'notice' && e.code === 'redaction_anomaly')
    expect(allNotices).toHaveLength(3)
    const last = allNotices[2]!
    expect(last.type === 'notice' && last.message).toContain('suspicious_secret_value:workspace_path_overlap')
    expect(last.type === 'notice' && last.message).not.toContain(leakedWord)
  })
})

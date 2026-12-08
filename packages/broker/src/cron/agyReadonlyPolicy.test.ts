import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { CronJob } from '@starhive/protocol'

import { parseAgyPermissionRequest } from '../chat/adapters/agy/protocol.js'
import { chatPaths, type ChatApprovalRequestEvent } from '../chat/log.js'
import type { ChatManager } from '../chat/manager.js'
import {
  evaluateAgyReadonlyApproval,
  loadAgyPermissions,
  matchAgyCommandPermission,
  matchAgyReadFilePermission,
  parseAgyPermissionRule,
} from './agyReadonlyPolicy.js'
import { inspectShellCommandSafety } from './readonlyCommandGuard.js'
import { runScoutSubtask } from './scoutRunner.js'

const tempDirs: string[] = []
function makeTempDir(prefix = 'starhive-agy-ro-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function writeAgySettings(homeDir: string, settings: unknown): void {
  const dir = join(homeDir, '.gemini', 'antigravity-cli')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'settings.json'), JSON.stringify(settings, null, 2), 'utf8')
}

function writeFakeAgyChatFiles(
  brokerRoot: string,
  chatId: string,
  events: Array<{ seq: number; event: Record<string, unknown> }>,
): void {
  const paths = chatPaths(brokerRoot, chatId)
  mkdirSync(paths.dir, { recursive: true })
  writeFileSync(
    paths.metaPath,
    JSON.stringify({
      chatId,
      engine: 'agy',
      cwd: '/tmp',
      mode: 'plan',
      createdAt: '2026-12-07T00:00:00.000Z',
      updatedAt: '2026-12-07T00:00:00.000Z',
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    }),
    'utf8',
  )
  const lines = events.map(e => JSON.stringify(e)).join('\n')
  writeFileSync(paths.eventsPath, lines ? `${lines}\n` : '', 'utf8')
}

function makeApproval(overrides: Partial<ChatApprovalRequestEvent>): ChatApprovalRequestEvent {
  return {
    type: 'approval_req',
    requestId: 'abcd1234-1',
    kind: 'command',
    tool: 'run_command',
    summary: '运行命令 date',
    command: 'date',
    choices: ['once', 'reject'],
    ...overrides,
  }
}

describe('agyReadonlyPolicy & readonlyCommandGuard', () => {
  it('parses agy settings.json rules including nested parentheses and degrades safely on missing/invalid file', () => {
    const emptyHome = makeTempDir()
    expect(loadAgyPermissions(emptyHome)).toEqual({ allow: [], ask: [], deny: [] })

    const badHome = makeTempDir()
    mkdirSync(join(badHome, '.gemini', 'antigravity-cli'), { recursive: true })
    writeFileSync(join(badHome, '.gemini', 'antigravity-cli', 'settings.json'), '{bad json', 'utf8')
    expect(loadAgyPermissions(badHome)).toEqual({ allow: [], ask: [], deny: [] })

    const home = makeTempDir()
    writeAgySettings(home, {
      permissions: {
        allow: ['command(*)', 'read_file(*)', 'command(LATEST=$(ls -t) && echo ok)'],
        ask: ['command(git status)'],
        deny: ['command(rm -rf *)', 'read_file(.env)'],
      },
    })
    const loaded = loadAgyPermissions(home)
    expect(loaded.allow.map(r => [r.action, r.pattern])).toEqual([
      ['command', '*'],
      ['read_file', '*'],
      ['command', 'LATEST=$(ls -t) && echo ok'],
    ])
    expect(loaded.ask.map(r => r.raw)).toEqual(['command(git status)'])
    expect(loaded.deny.map(r => r.raw)).toEqual(['command(rm -rf *)', 'read_file(.env)'])
    expect(parseAgyPermissionRule('invalid')).toBeNull()
  })

  it('enforces deny > ask > allow priority for command and read_file rules', () => {
    const home = makeTempDir()
    writeAgySettings(home, {
      permissions: {
        allow: ['command(*)', 'read_file(*)'],
        ask: ['command(date)', 'read_file(config/*)'],
        deny: ['command(cat /etc/*)', 'read_file(.env)', 'read_file(~/.ssh/*)'],
      },
    })
    const perms = loadAgyPermissions(home)

    expect(matchAgyCommandPermission('ls -la', perms)).toBe('allow')
    expect(matchAgyCommandPermission('date', perms)).toBe('ask')
    expect(matchAgyCommandPermission('date -u', perms)).toBe('ask')
    expect(matchAgyCommandPermission('cat /etc/hosts', perms)).toBe('deny')
    // 复合命令与命令替换也会命中 deny / ask
    expect(matchAgyCommandPermission('ls && cat /etc/passwd', perms)).toBe('deny')
    expect(matchAgyCommandPermission('echo $(date)', perms)).toBe('ask')

    expect(matchAgyReadFilePermission('/repo/src/index.ts', perms, home)).toBe('allow')
    expect(matchAgyReadFilePermission('/repo/.env', perms, home)).toBe('deny')
    expect(matchAgyReadFilePermission(join(home, '.ssh', 'id_rsa'), perms, home)).toBe('deny')
    expect(matchAgyReadFilePermission('config/app.json', perms, home)).toBe('ask')
  })

  it('matches narrow command rules cleanly without allowing combinator bypass', () => {
    const home = makeTempDir()
    writeAgySettings(home, {
      permissions: {
        allow: ['command(ls)', 'command(head)', 'command(git status)'],
      },
    })
    const perms = loadAgyPermissions(home)

    expect(matchAgyCommandPermission('ls', perms)).toBe('allow')
    expect(matchAgyCommandPermission('ls -la', perms)).toBe('allow')
    expect(matchAgyCommandPermission('git status -s', perms)).toBe('allow')
    expect(matchAgyCommandPermission('ls -la | head -n 5', perms)).toBe('allow')
    // 含未放行子命令的复合命令不得通过前缀匹配绕过
    expect(matchAgyCommandPermission('ls && date', perms)).toBe('unmatched')
    expect(matchAgyCommandPermission('date', perms)).toBe('unmatched')
  })

  it('allows common read-only inspection commands and blocks write/destructive commands', () => {
    const safeCommands = [
      'date',
      'ls -la',
      'cat package.json',
      'head -n 20 README.md',
      'rg "rm -rf" packages/',
      "grep 'a > b' file.txt",
      'find . -name "*.ts" 2>/dev/null | head -n 20',
      'ls -la >/dev/null 2>&1',
      "ps aux | awk '$3 > 10 {print $2, $11}'",
      'git status',
      'git -C /workspace/repo log -n 5 --oneline',
      'git diff HEAD~1',
      'git branch -l',
      'git config --list',
      'git stash list',
      'git worktree list',
      'gh pr list',
      'gh api repos/org/repo',
      'systemctl status starhive-broker',
      'journalctl --user -u starhive-broker -n 20 --no-pager',
      'docker ps',
      'kubectl -n default get pods',
      'pnpm --filter @starhive/broker test',
      'curl -sS https://example.com',
      'tar -tf archive.tar.gz',
      'unzip -l bundle.zip',
      'gzip -c file.txt | head -c 16',
      'bash -c "date && ls -la"',
      'timeout 5s ls -la',
      'NODE_ENV=test pnpm typecheck',
    ]
    for (const cmd of safeCommands) {
      expect(inspectShellCommandSafety(cmd), `expected safe: ${cmd}`).toBeUndefined()
    }

    const unsafeCommands = [
      'rm -rf /tmp/x',
      'mv a.txt b.txt',
      'cp a.txt b.txt',
      'touch newfile',
      'chmod 777 a.txt',
      'echo hi > out.txt',
      'cat a.txt >> b.txt',
      'ls 1>/tmp/out',
      'ls &>/tmp/out',
      'ls | tee out.txt',
      'cat >(cat)',
      'ls &',
      'sed -i "s/a/b/g" file.ts',
      'sed -Ei "s/a/b/" file.ts',
      'sort -o out.txt a.txt',
      'sort --output=out.txt a.txt',
      'yq -i ".a = 1" config.yaml',
      'git format-patch -1',
      'find . -name "*.tmp" -delete',
      'find . -exec rm {} ;',
      'ls | xargs rm',
      'awk \'{print $0 > "/tmp/x"}\' a.txt',
      "awk 'BEGIN{system(\"id\")}'",
      'python3 -c "open(\'x\',\'w\').write(\'1\')"',
      'node -e "require(\'fs\').writeFileSync(\'x\',\'1\')"',
      'bash deploy.sh',
      'bash -c "ls && rm -rf /tmp/x"',
      'echo $(rm -rf /tmp/x)',
      'echo `touch /tmp/x`',
      'sudo ls',
      'kill -9 1234',
      'git commit -m "bad"',
      'git push origin master',
      'git -C /repo reset --hard',
      'git checkout -b evil',
      'git branch -D old',
      'git branch new-branch',
      'git tag v1.0.0',
      'git config user.name evil',
      'git stash pop',
      'git worktree add /tmp/wt',
      'gh pr create --title x',
      'gh api -X POST repos/org/repo',
      'systemctl restart starhive-broker',
      'docker rm c1',
      'kubectl -n prod delete pod p1',
      'pnpm --filter @starhive/broker install',
      'npm publish',
      'curl -o /tmp/a https://example.com',
      'curl -X POST https://example.com',
      'wget https://example.com/a',
      'tar -xf archive.tar.gz',
      'unzip bundle.zip',
      'gzip file.txt',
      'echo "unclosed quote',
    ]
    for (const cmd of unsafeCommands) {
      expect(inspectShellCommandSafety(cmd), `expected blocked: ${cmd}`).toBeDefined()
    }
  })

  it('evaluates agy approval requests with file-write and unknown-tool guardrails', () => {
    const home = makeTempDir()
    writeAgySettings(home, {
      permissions: {
        allow: ['command(*)', 'read_file(*)'],
        deny: ['read_file(.env)'],
      },
    })
    const perms = loadAgyPermissions(home)

    expect(evaluateAgyReadonlyApproval(makeApproval({ command: 'date' }), perms, home).allow).toBe(true)
    expect(evaluateAgyReadonlyApproval(makeApproval({ command: 'rm -rf .' }), perms, home).allow).toBe(false)
    expect(
      evaluateAgyReadonlyApproval(
        makeApproval({ kind: 'file', tool: 'write_file', target: '/repo/a.ts', command: undefined }),
        perms,
        home,
      ).allow,
    ).toBe(false)
    expect(
      evaluateAgyReadonlyApproval(
        makeApproval({ kind: 'tool', tool: 'read_file', target: '/etc/hosts', command: undefined }),
        perms,
        home,
      ).allow,
    ).toBe(true)
    expect(
      evaluateAgyReadonlyApproval(
        makeApproval({ kind: 'tool', tool: 'read_file', target: '/repo/.env', command: undefined }),
        perms,
        home,
      ).allow,
    ).toBe(false)
    expect(
      evaluateAgyReadonlyApproval(
        makeApproval({ kind: 'tool', tool: 'mcp_custom_write', target: '/repo/a', command: undefined }),
        perms,
        home,
      ).allow,
    ).toBe(false)
  })

  it('allows built-in read-only inspection commands & mixed pipelines while staying fail-closed on unknown/path-spoofed/denied commands', () => {
    const home = makeTempDir()
    writeAgySettings(home, {
      permissions: {
        allow: ['command(git log)', 'command(pnpm --filter @starhive/broker test)'],
        ask: ['command(git show)'],
        deny: ['command(cat /etc/*)'],
      },
    })
    const perms = loadAgyPermissions(home)
    const emptyPerms = loadAgyPermissions(makeTempDir())

    // 真实回归场景：settings.json 未配 head / find / sort，但均属于标准只读巡检命令
    expect(
      evaluateAgyReadonlyApproval(
        makeApproval({ command: 'git log -n 40 --oneline --stat --summary | head -n 120' }),
        perms,
        home,
      ).allow,
    ).toBe(true)
    expect(
      evaluateAgyReadonlyApproval(
        makeApproval({ command: "find packages/broker/src/tasks -type f -name '*.ts' | sort" }),
        perms,
        home,
      ).allow,
    ).toBe(true)
    // 空 settings.json 下标准只读检索、管道、xargs 只读命令与命令替换均自动放行
    expect(
      evaluateAgyReadonlyApproval(
        makeApproval({ command: "find packages -name '*.ts' | xargs wc -l | sort -nr | head -n 20" }),
        emptyPerms,
        home,
      ).allow,
    ).toBe(true)
    expect(
      evaluateAgyReadonlyApproval(
        makeApproval({ command: 'echo $(git rev-parse --short HEAD) && /usr/bin/rg -n "TODO" packages/' }),
        emptyPerms,
        home,
      ).allow,
    ).toBe(true)
    // 混合管道：前段命中 settings.json allow，后段命中内置只读白名单
    expect(
      evaluateAgyReadonlyApproval(
        makeApproval({ command: 'pnpm --filter @starhive/broker test | tail -n 30' }),
        perms,
        home,
      ).allow,
    ).toBe(true)

    // settings.json deny / ask 优先级始终高于内置只读白名单
    expect(
      evaluateAgyReadonlyApproval(makeApproval({ command: 'cat /etc/hosts' }), perms, home),
    ).toMatchObject({ allow: false, reason: expect.stringContaining('permissions.deny') })
    expect(
      evaluateAgyReadonlyApproval(makeApproval({ command: 'git show HEAD' }), perms, home),
    ).toMatchObject({ allow: false, reason: expect.stringContaining('permissions.ask') })

    // fail-closed：未知命令、相对/非标准路径伪装、xargs 未知命令、命令替换含未知命令一律拦截
    for (const blockedCmd of [
      'custom-audit-tool --scan',
      './scripts/check.sh',
      './ls -la',
      '/tmp/evil/ls -la',
      '/usr/bin/../tmp/ls -la',
      'find . -type f | xargs ./custom-script.sh',
      'echo $(./custom-script.sh)',
      'git log -n 5 | custom-formatter',
    ]) {
      expect(
        evaluateAgyReadonlyApproval(makeApproval({ command: blockedCmd }), emptyPerms, home).allow,
        `expected blocked: ${blockedCmd}`,
      ).toBe(false)
    }

    // 写参数与重定向即使主命令在内置白名单中，也一律被只读安全护栏拦截
    for (const unsafeBuiltinCmd of [
      'find . -name "*.tmp" -delete',
      'sort -o out.txt file.txt',
      'yq -i ".a = 1" a.yaml',
      'git push origin master',
      'git log -n 5 > out.txt',
    ]) {
      expect(
        evaluateAgyReadonlyApproval(makeApproval({ command: unsafeBuiltinCmd }), emptyPerms, home),
        `expected guardrail block: ${unsafeBuiltinCmd}`,
      ).toMatchObject({ allow: false, reason: expect.stringContaining('只读安全护栏') })
    }
  })

  it('extracts lowercase rawInput.command fallback in parseAgyPermissionRequest', () => {
    const parsed = parseAgyPermissionRequest(
      'number:1',
      {
        toolCall: {
          toolCallId: 'call_1',
          name: 'run_command',
          kind: 'execute',
          rawInput: { command: 'date -u' },
        },
        options: [
          { optionId: 'allow', kind: 'allow_once' },
          { optionId: 'deny', kind: 'reject_once' },
        ],
      },
      () => undefined,
      text => text,
    )
    expect(parsed.approval?.command).toBe('date -u')
  })
})

describe('scoutRunner agy readonly approval integration', () => {
  it('auto-approves allowed read-only agy run_command in report_only and proposal modes without aborting', async () => {
    const root = makeTempDir('starhive-scout-agy-')
    const home = makeTempDir('starhive-home-agy-')
    writeAgySettings(home, {
      permissions: {
        allow: ['command(*)', 'read_file(*)'],
      },
    })

    const scoutChatId = 'scoutagyok01'
    const ops: Array<{ op: string; body: Record<string, unknown> }> = []
    let events: Array<{ seq: number; event: Record<string, unknown> }> = []

    const fakeChat: ChatManager = {
      start: async () => undefined,
      stop: async () => undefined,
      onAgentConfigApplied: () => undefined,
      hasRunningChatInCheckout: async () => false,
      syncWorktreeBranch: async () => undefined,
      dispatch: async (op, body) => {
        const rec = (body ?? {}) as Record<string, unknown>
        ops.push({ op, body: rec })
        if (op === 'task.create') return { chatId: scoutChatId }
        if (op === 'chat.send') {
          events = [
            { seq: 1, event: { type: 'turn_state', state: 'running', turnId: 't-1' } },
            {
              seq: 2,
              event: {
                type: 'approval_req',
                requestId: 'abcd1234-1',
                kind: 'command',
                tool: 'run_command',
                summary: '运行命令 date',
                command: 'date',
                choices: ['once', 'reject'],
              },
            },
          ]
          writeFakeAgyChatFiles(root, scoutChatId, events)
        }
        if (op === 'chat.approve' && rec.requestId === 'abcd1234-1' && rec.decision === 'once') {
          // 模拟 approval_res 延迟写入，确认轮询不会对同一 requestId 重复派发 chat.approve
          setTimeout(() => {
            events = [
              ...events,
              {
                seq: 3,
                event: {
                  type: 'approval_res',
                  requestId: 'abcd1234-1',
                  status: 'decided',
                  decision: 'once',
                  by: 'user',
                },
              },
              {
                seq: 4,
                event: {
                  type: 'approval_req',
                  requestId: 'abcd1234-2',
                  kind: 'command',
                  tool: 'run_command',
                  summary: '运行命令 ls -la',
                  command: 'ls -la',
                  choices: ['once', 'reject'],
                },
              },
            ]
            writeFakeAgyChatFiles(root, scoutChatId, events)
          }, 30)
        }
        if (op === 'chat.approve' && rec.requestId === 'abcd1234-2' && rec.decision === 'once') {
          events = [
            ...events,
            {
              seq: 5,
              event: {
                type: 'approval_res',
                requestId: 'abcd1234-2',
                status: 'decided',
                decision: 'once',
                by: 'user',
              },
            },
            {
              seq: 6,
              event: {
                type: 'message',
                message: {
                  role: 'assistant',
                  text: '巡检完成，系统时间正常。\n```json-proposals\n[{"title":"补齐超时检查","summary":"发现边界问题","context":"ctx","proposedPlan":"plan","severity":"medium","category":"bug","fingerprint":"fp-agy-1"}]\n```',
                  at: '2026-12-07T00:00:02.000Z',
                },
              },
            },
            { seq: 7, event: { type: 'turn_state', state: 'idle', turnId: 't-1' } },
          ]
          writeFakeAgyChatFiles(root, scoutChatId, events)
        }
        return { ok: true }
      },
    }

    const job: CronJob = {
      id: 'cron-agy-ok',
      scope: { kind: 'project', projectPath: root },
      name: 'AGY 只读巡检',
      enabled: true,
      trigger: { kind: 'schedule', expr: '0 3 * * *' },
      action: { mode: 'proposal', engine: 'agy', promptTemplate: '检查系统时间与文件列表' },
      guardrails: { maxConcurrent: 1, maxConsecutiveFailures: 2, timeoutMs: 10_000 },
      createdAt: '2026-12-07T00:00:00.000Z',
      updatedAt: '2026-12-07T00:00:00.000Z',
      consecutiveFailures: 0,
    }

    const res = await runScoutSubtask({
      brokerRoot: root,
      homeDir: home,
      job,
      gate: { pass: true, reason: 'ok' },
      memory: '',
      dismissed: [],
      chat: fakeChat,
      pollIntervalMs: 10,
    })

    expect(res.timedOut).toBe(false)
    expect(res.aborted).toBe(false)
    expect(res.summary).toContain('巡检完成')
    expect(res.proposals).toHaveLength(1)
    expect(res.proposals[0]?.fingerprint).toBe('fp-agy-1')

    const approvals = ops.filter(o => o.op === 'chat.approve')
    expect(approvals).toHaveLength(2)
    expect(approvals.every(a => a.body.decision === 'once')).toBe(true)
    expect(ops.some(o => o.op === 'task.archive')).toBe(true)
  })

  it('rejects and aborts agy scout on destructive run_command, file write, or unallowed command even with command(*)', async () => {
    const cases: Array<{
      name: string
      allowRules: string[]
      denyRules?: string[]
      approval: Record<string, unknown>
      expectedError: RegExp
    }> = [
      {
        name: 'destructive command blocked by guardrail despite command(*)',
        allowRules: ['command(*)'],
        approval: {
          type: 'approval_req',
          requestId: 'abcd1234-9',
          kind: 'command',
          tool: 'run_command',
          summary: '运行命令 rm -rf /tmp/foo',
          command: 'rm -rf /tmp/foo',
          choices: ['once', 'reject'],
        },
        expectedError: /审批阻塞.*只读安全护栏/,
      },
      {
        name: 'file write approval always blocked',
        allowRules: ['command(*)', 'read_file(*)', '*'],
        approval: {
          type: 'approval_req',
          requestId: 'abcd1234-10',
          kind: 'file',
          tool: 'write_file',
          summary: '修改文件 src/app.ts',
          target: 'src/app.ts',
          choices: ['once', 'reject'],
        },
        expectedError: /审批阻塞.*禁止写文件/,
      },
      {
        name: 'unknown command not listed in settings.json allow or built-in readonly whitelist is blocked',
        allowRules: ['command(ls)'],
        approval: {
          type: 'approval_req',
          requestId: 'abcd1234-11',
          kind: 'command',
          tool: 'run_command',
          summary: '运行命令 custom-audit-tool --check',
          command: 'custom-audit-tool --check',
          choices: ['once', 'reject'],
        },
        expectedError: /审批阻塞.*permissions\.allow/,
      },
      {
        name: 'command matched by settings.json deny is blocked despite command(*)',
        allowRules: ['command(*)'],
        denyRules: ['command(cat /etc/*)'],
        approval: {
          type: 'approval_req',
          requestId: 'abcd1234-12',
          kind: 'command',
          tool: 'run_command',
          summary: '运行命令 cat /etc/hosts',
          command: 'cat /etc/hosts',
          choices: ['once', 'reject'],
        },
        expectedError: /审批阻塞.*permissions\.deny/,
      },
    ]

    for (const tc of cases) {
      const root = makeTempDir('starhive-scout-blk-')
      const home = makeTempDir('starhive-home-blk-')
      writeAgySettings(home, {
        permissions: {
          allow: tc.allowRules,
          ...(tc.denyRules ? { deny: tc.denyRules } : {}),
        },
      })
      const scoutChatId = 'scoutagyblk1'
      const ops: Array<{ op: string; body: Record<string, unknown> }> = []
      const fakeChat: ChatManager = {
        start: async () => undefined,
        stop: async () => undefined,
        onAgentConfigApplied: () => undefined,
        hasRunningChatInCheckout: async () => false,
        syncWorktreeBranch: async () => undefined,
        dispatch: async (op, body) => {
          ops.push({ op, body: (body ?? {}) as Record<string, unknown> })
          if (op === 'chat.create') return { chatId: scoutChatId }
          if (op === 'chat.send') {
            writeFakeAgyChatFiles(root, scoutChatId, [
              { seq: 1, event: { type: 'turn_state', state: 'running', turnId: 't-1' } },
              { seq: 2, event: tc.approval },
            ])
          }
          return { ok: true }
        },
      }
      const job: CronJob = {
        id: 'cron-agy-blk',
        scope: { kind: 'device' },
        name: tc.name,
        enabled: true,
        trigger: { kind: 'schedule', expr: '0 3 * * *' },
        action: { mode: 'report_only', engine: 'agy', promptTemplate: '巡检' },
        guardrails: { maxConcurrent: 1, maxConsecutiveFailures: 2, timeoutMs: 10_000 },
        createdAt: '2026-12-07T00:00:00.000Z',
        updatedAt: '2026-12-07T00:00:00.000Z',
        consecutiveFailures: 0,
      }

      await expect(
        runScoutSubtask({
          brokerRoot: root,
          homeDir: home,
          job,
          gate: { pass: true, reason: 'ok' },
          memory: '',
          dismissed: [],
          chat: fakeChat,
          pollIntervalMs: 10,
        }),
        tc.name,
      ).rejects.toThrow(tc.expectedError)

      const rejectCall = ops.find(o => o.op === 'chat.approve')
      expect(rejectCall?.body.decision, tc.name).toBe('reject')
      expect(ops.some(o => o.op === 'chat.archive'), tc.name).toBe(true)
    }
  })

  it('auto-approves agy report_only device-scope run_command and does not apply agy rules to non-agy engines', async () => {
    const root = makeTempDir('starhive-scout-ro-')
    const home = makeTempDir('starhive-home-ro-')
    writeAgySettings(home, {
      permissions: {
        allow: ['command(date)', 'command(cat)'],
      },
    })

    // 1. agy report_only device scope -> auto-approved
    const agyChatId = 'scoutagyro01'
    const agyOps: Array<{ op: string; body: Record<string, unknown> }> = []
    let agyEvents: Array<{ seq: number; event: Record<string, unknown> }> = []
    const agyChat: ChatManager = {
      start: async () => undefined,
      stop: async () => undefined,
      onAgentConfigApplied: () => undefined,
      hasRunningChatInCheckout: async () => false,
      syncWorktreeBranch: async () => undefined,
      dispatch: async (op, body) => {
        const rec = (body ?? {}) as Record<string, unknown>
        agyOps.push({ op, body: rec })
        if (op === 'chat.create') return { chatId: agyChatId }
        if (op === 'chat.send') {
          agyEvents = [
            { seq: 1, event: { type: 'turn_state', state: 'running', turnId: 't-1' } },
            {
              seq: 2,
              event: {
                type: 'approval_req',
                requestId: 'abcd1234-21',
                kind: 'command',
                tool: 'run_command',
                summary: '运行命令 cat /etc/hostname',
                command: 'cat /etc/hostname',
                choices: ['once', 'reject'],
              },
            },
          ]
          writeFakeAgyChatFiles(root, agyChatId, agyEvents)
        }
        if (op === 'chat.approve' && rec.decision === 'once') {
          agyEvents = [
            ...agyEvents,
            {
              seq: 3,
              event: {
                type: 'approval_res',
                requestId: 'abcd1234-21',
                status: 'decided',
                decision: 'once',
                by: 'user',
              },
            },
            {
              seq: 4,
              event: {
                type: 'message',
                message: { role: 'assistant', text: '设备巡检一切正常。', at: '2026-12-07T00:00:02.000Z' },
              },
            },
            { seq: 5, event: { type: 'turn_state', state: 'idle', turnId: 't-1' } },
          ]
          writeFakeAgyChatFiles(root, agyChatId, agyEvents)
        }
        return { ok: true }
      },
    }

    const reportRes = await runScoutSubtask({
      brokerRoot: root,
      homeDir: home,
      job: {
        id: 'cron-agy-ro',
        scope: { kind: 'device' },
        name: '设备只读巡检',
        enabled: true,
        trigger: { kind: 'schedule', expr: '0 3 * * *' },
        action: { mode: 'report_only', engine: 'agy', promptTemplate: '检查主机状态' },
        guardrails: { maxConcurrent: 1, maxConsecutiveFailures: 2, timeoutMs: 10_000 },
        createdAt: '2026-12-07T00:00:00.000Z',
        updatedAt: '2026-12-07T00:00:00.000Z',
        consecutiveFailures: 0,
      },
      gate: { pass: true, reason: 'ok' },
      memory: '',
      dismissed: [],
      chat: agyChat,
      pollIntervalMs: 10,
    })

    expect(reportRes.summary).toContain('设备巡检一切正常')
    expect(reportRes.proposals).toEqual([])
    expect(agyOps.filter(o => o.op === 'chat.approve').map(o => o.body.decision)).toEqual(['once'])

    // 2. non-agy engine (claude) still rejects even if agy settings.json allows command(date)
    const claudeChatId = 'scoutcldblk1'
    const claudeOps: Array<{ op: string; body: Record<string, unknown> }> = []
    const claudeChat: ChatManager = {
      start: async () => undefined,
      stop: async () => undefined,
      onAgentConfigApplied: () => undefined,
      hasRunningChatInCheckout: async () => false,
      syncWorktreeBranch: async () => undefined,
      dispatch: async (op, body) => {
        claudeOps.push({ op, body: (body ?? {}) as Record<string, unknown> })
        if (op === 'chat.create') return { chatId: claudeChatId }
        if (op === 'chat.send') {
          writeFakeAgyChatFiles(root, claudeChatId, [
            { seq: 1, event: { type: 'turn_state', state: 'running', turnId: 't-1' } },
            {
              seq: 2,
              event: {
                type: 'approval_req',
                requestId: 'abcd1234-22',
                kind: 'command',
                tool: 'run_command',
                summary: '运行命令 date',
                command: 'date',
                choices: ['once', 'reject'],
              },
            },
          ])
        }
        return { ok: true }
      },
    }

    await expect(
      runScoutSubtask({
        brokerRoot: root,
        homeDir: home,
        job: {
          id: 'cron-claude-blk',
          scope: { kind: 'device' },
          name: 'Claude 审批阻断',
          enabled: true,
          trigger: { kind: 'schedule', expr: '0 3 * * *' },
          action: { mode: 'report_only', engine: 'claude', promptTemplate: '检查' },
          guardrails: { maxConcurrent: 1, maxConsecutiveFailures: 2, timeoutMs: 10_000 },
          createdAt: '2026-12-07T00:00:00.000Z',
          updatedAt: '2026-12-07T00:00:00.000Z',
          consecutiveFailures: 0,
        },
        gate: { pass: true, reason: 'ok' },
        memory: '',
        dismissed: [],
        chat: claudeChat,
        pollIntervalMs: 10,
      }),
    ).rejects.toThrow(/审批阻塞/)
    expect(claudeOps.find(o => o.op === 'chat.approve')?.body.decision).toBe('reject')
  })
})

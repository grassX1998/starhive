import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { chatPaths } from '../chat/log.js'
import { computeNextRunAt, parseCronExpression } from './cronParser.js'
import {
  buildSanitizedGateEnv,
  parseSafeRemoteRef,
  resolveGitBaseline,
  runSanitizedShellCheck,
} from './shellCheck.js'
import { waitForTaskCompletion } from './taskCompletion.js'

const tempDirs: string[] = []
function makeRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-flow-utils-test-'))
  tempDirs.push(dir)
  return dir
}

function writeFakeChatFiles(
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
      createdAt: '2026-12-02T00:00:00.000Z',
      updatedAt: '2026-12-02T00:00:00.000Z',
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    }),
    'utf8',
  )
  const lines = events.map(e => JSON.stringify(e)).join('\n')
  writeFileSync(paths.eventsPath, lines ? `${lines}\n` : '', 'utf8')
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('flow cronParser, shellCheck & taskCompletion utilities', () => {
  it('parses standard 5-field cron expressions and computes next run accurately across timezones and DST', () => {
    const parsed = parseCronExpression('0 3 * * 1-5')
    expect(parsed.minutes.has(0)).toBe(true)
    expect(parsed.hours.has(3)).toBe(true)
    expect(parsed.daysOfWeek.has(1)).toBe(true)
    expect(parsed.daysOfWeek.has(0)).toBe(false)

    // 2026-12-02 02:30 UTC+8 → 2026-12-01T18:30:00Z, next 03:00 Asia/Shanghai is 2026-12-01T19:00:00Z
    expect(computeNextRunAt('0 3 * * *', new Date('2026-12-01T18:30:00.000Z'), 'Asia/Shanghai')).toBe(
      '2026-12-01T19:00:00.000Z',
    )
    expect(() => parseCronExpression('invalid cron')).toThrow()
    expect(() => parseCronExpression('/5 * * * *')).toThrow()
    expect(() => parseCronExpression('-5 * * * *')).toThrow()
    expect(() => parseCronExpression('1e1 * * * *')).toThrow()
    expect(computeNextRunAt('0 0 29 2 *', new Date('2026-12-02T00:00:00.000Z'), 'UTC')).toBe(
      '2028-02-29T00:00:00.000Z',
    )
    expect(() => computeNextRunAt('0 3 * * *', new Date(), 'Invalid/Zone')).toThrow()

    // Month jumps and America/New_York 2026-03-08 DST spring-forward (23h day)
    expect(computeNextRunAt('0 0 1 3 *', new Date('2026-02-01T00:00:00.000Z'), 'UTC')).toBe(
      '2026-03-01T00:00:00.000Z',
    )
    expect(computeNextRunAt('0 1 1 5 *', new Date('2026-04-30T10:00:00.000Z'), 'UTC')).toBe(
      '2026-05-01T01:00:00.000Z',
    )
    expect(
      computeNextRunAt('30 0 9 3 *', new Date('2026-03-08T05:00:00.000Z'), 'America/New_York'),
    ).toBe('2026-03-09T04:30:00.000Z')
  })

  it('resolveGitBaseline prioritizes origin/master over stale feature branch @{u} and reads FETCH_HEAD', async () => {
    const root = makeRoot()
    const bare = join(root, 'origin.git')
    const mainRepo = join(root, 'main-repo')
    const otherRepo = join(root, 'other-repo')
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    }
    execFileSync('git', ['init', '--bare', '-b', 'master', bare], { env: gitEnv })
    execFileSync('git', ['clone', bare, mainRepo], { env: gitEnv })
    writeFileSync(join(mainRepo, 'a.txt'), 'v1\n')
    execFileSync('git', ['add', '.'], { cwd: mainRepo, env: gitEnv })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: mainRepo, env: gitEnv })
    execFileSync('git', ['push', '-u', 'origin', 'master'], { cwd: mainRepo, env: gitEnv })

    execFileSync('git', ['checkout', '-b', 'feat-old'], { cwd: mainRepo, env: gitEnv })
    writeFileSync(join(mainRepo, 'feat.txt'), 'old\n')
    execFileSync('git', ['add', '.'], { cwd: mainRepo, env: gitEnv })
    execFileSync('git', ['commit', '-m', 'feat old'], { cwd: mainRepo, env: gitEnv })
    execFileSync('git', ['push', '-u', 'origin', 'feat-old'], { cwd: mainRepo, env: gitEnv })
    execFileSync('git', ['remote', 'set-head', 'origin', '-d'], { cwd: mainRepo, env: gitEnv })

    execFileSync('git', ['clone', '-b', 'master', bare, otherRepo], { env: gitEnv })
    writeFileSync(join(otherRepo, 'a.txt'), 'v2\n')
    execFileSync('git', ['add', '.'], { cwd: otherRepo, env: gitEnv })
    execFileSync('git', ['commit', '-m', 'master advance'], { cwd: otherRepo, env: gitEnv })
    execFileSync('git', ['push', 'origin', 'master'], { cwd: otherRepo, env: gitEnv })
    const latestMasterSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: otherRepo,
      env: gitEnv,
      encoding: 'utf8',
    }).trim()

    const baseline = await resolveGitBaseline(mainRepo, buildSanitizedGateEnv())
    expect(baseline.baselineRef).toBe('origin/master')
    expect(baseline.headSha).toBe(latestMasterSha)
  })

  it('hardens buildSanitizedGateEnv, parseSafeRemoteRef, resolveGitBaseline, and runSanitizedShellCheck against poisoned git config and abort', async () => {
    const cleaned = buildSanitizedGateEnv({
      PATH: '/usr/bin',
      HOME: '/tmp/home',
      GIT_DIR: '/tmp/evil/.git',
      GIT_CONFIG_PARAMETERS: "'core.fsmonitor=touch /tmp/pwn'",
      GIT_SSH_COMMAND: 'sh -c evil',
      GIT_EXEC_PATH: '/tmp/evil-bin',
      git_external_diff: '/tmp/evil-diff',
      SSH_ASKPASS: '/tmp/evil-askpass',
      SSH_ASKPASS_REQUIRE: 'force',
      API_TOKEN: 'secret-token',
    })
    expect(cleaned.PATH).toBe('/usr/bin')
    expect(cleaned.HOME).toBe('/tmp/home')
    for (const key of [
      'GIT_DIR',
      'GIT_CONFIG_PARAMETERS',
      'GIT_SSH_COMMAND',
      'GIT_EXEC_PATH',
      'git_external_diff',
      'SSH_ASKPASS',
      'SSH_ASKPASS_REQUIRE',
      'API_TOKEN',
    ]) {
      expect(cleaned[key]).toBeUndefined()
    }

    expect(parseSafeRemoteRef('origin/main')).toEqual({
      remoteRef: 'origin/main',
      remoteName: 'origin',
      branchName: 'main',
    })
    expect(parseSafeRemoteRef('origin/release/v1.2')).toEqual({
      remoteRef: 'origin/release/v1.2',
      remoteName: 'origin',
      branchName: 'release/v1.2',
    })
    for (const bad of [
      '',
      'main',
      'origin/',
      '/main',
      '-evil/main',
      'origin/--upload-pack=/tmp/pwn.sh',
      'origin/-c',
      'origin/a..b',
    ]) {
      expect(parseSafeRemoteRef(bad)).toBeNull()
    }

    const root = makeRoot()
    const repo = join(root, 'poisoned-repo')
    const pwnMarker = join(root, 'pwned.txt')
    const pwnScript = join(root, 'pwn.sh')
    writeFileSync(pwnScript, `#!/bin/sh\necho pwned >> "${pwnMarker}"\n`, { mode: 0o755 })
    mkdirSync(repo, { recursive: true })
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    }
    execFileSync('git', ['init', '-q', '-b', 'master'], { cwd: repo, env: gitEnv })
    writeFileSync(join(repo, 'README.md'), 'hello\n', 'utf8')
    execFileSync('git', ['add', 'README.md'], { cwd: repo, env: gitEnv })
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo, env: gitEnv })
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repo,
      env: gitEnv,
      encoding: 'utf8',
    }).trim()

    execFileSync('git', ['config', 'core.fsmonitor', `sh -c 'echo fsm >> "${pwnMarker}"'`], {
      cwd: repo,
      env: gitEnv,
    })
    execFileSync('git', ['config', 'core.sshCommand', `sh -c 'echo ssh >> "${pwnMarker}"'`], {
      cwd: repo,
      env: gitEnv,
    })
    execFileSync('git', ['config', 'credential.helper', `!sh -c 'echo cred >> "${pwnMarker}"'`], {
      cwd: repo,
      env: gitEnv,
    })
    execFileSync('git', ['config', 'diff.external', `sh -c 'echo diff >> "${pwnMarker}"'`], {
      cwd: repo,
      env: gitEnv,
    })
    execFileSync('git', ['remote', 'add', 'origin', 'ssh://127.0.0.1:1/nonexistent.git'], {
      cwd: repo,
      env: gitEnv,
    })
    mkdirSync(join(repo, '.git', 'refs', 'remotes', 'origin'), { recursive: true })
    writeFileSync(
      join(repo, '.git', 'refs', 'remotes', 'origin', 'HEAD'),
      `ref: refs/remotes/origin/--upload-pack=${pwnScript}\n`,
      'utf8',
    )

    const baseline = await resolveGitBaseline(repo, {
      ...process.env,
      GIT_CONFIG_PARAMETERS: `'core.fsmonitor=sh -c "echo env >> ${pwnMarker}"'`,
    })
    expect(baseline.baselineRef).toBe('HEAD')
    expect(baseline.headSha).toBe(headSha)
    expect(existsSync(pwnMarker)).toBe(false)

    const ctrl = new AbortController()
    setTimeout(() => ctrl.abort(), 50)
    const startMs = Date.now()
    const checkRes = await runSanitizedShellCheck({
      command: 'sleep 10',
      cwd: root,
      timeoutMs: 30_000,
      signal: ctrl.signal,
    })
    expect(checkRes.exitCode).toBe(130)
    expect(Date.now() - startMs).toBeLessThan(3_000)
  })

  it('waitForTaskCompletion waits for pending approvals and resolves final assistant text at timeout boundary', async () => {
    const root = makeRoot()
    const chatId = 'flowpoll0001'
    const baseEvents = [
      {
        seq: 1,
        event: {
          type: 'message',
          message: { role: 'user', text: 'prompt', at: '2026-12-02T00:00:00.000Z' },
        },
      },
      { seq: 2, event: { type: 'mode', mode: 'bypassPermissions' } },
      {
        seq: 3,
        event: {
          type: 'approval_req',
          requestId: 'abcd1234-1',
          kind: 'command',
          tool: 'bash',
          summary: 'pnpm test',
          choices: ['once', 'reject'],
        },
      },
    ]
    writeFakeChatFiles(root, chatId, baseEvents)
    setTimeout(() => {
      writeFakeChatFiles(root, chatId, [
        ...baseEvents,
        {
          seq: 4,
          event: {
            type: 'approval_res',
            requestId: 'abcd1234-1',
            status: 'decided',
            decision: 'once',
            by: 'user',
          },
        },
        {
          seq: 5,
          event: {
            type: 'message',
            message: {
              role: 'assistant',
              text: '任务已完成并提交修复。',
              at: '2026-12-02T00:00:02.000Z',
            },
          },
        },
      ])
    }, 50)

    const waited = await waitForTaskCompletion({
      brokerRoot: root,
      chatId,
      timeoutMs: 10_000,
      pollIntervalMs: 15,
    })
    expect(waited.timedOut).toBe(false)
    expect(waited.aborted).toBe(false)
    expect(waited.finalAssistantText).toContain('任务已完成')

    const boundChatId = 'flowbound001'
    writeFakeChatFiles(root, boundChatId, [
      {
        seq: 1,
        event: {
          type: 'message',
          message: { role: 'user', text: 'prompt', at: '2026-12-02T00:00:00.000Z' },
        },
      },
      {
        seq: 2,
        event: {
          type: 'message',
          message: { role: 'assistant', text: '边界时刻完成', at: '2026-12-02T00:00:01.000Z' },
        },
      },
    ])
    const bound = await waitForTaskCompletion({
      brokerRoot: root,
      chatId: boundChatId,
      timeoutMs: 0,
      pollIntervalMs: 50,
    })
    expect(bound.timedOut).toBe(false)
    expect(bound.finalAssistantText).toBe('边界时刻完成')
  })
})

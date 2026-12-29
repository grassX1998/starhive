import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { CreateInternalSessionInput, TmuxManager } from '../tmux.js'
import type { AdapterHostApi, EngineRuntime } from './contracts.js'
import {
  applyDefaultRuntimeGuardrailEnv,
  buildAgentHostGuardrailEnv,
  DEFAULT_AGENT_RUNTIME_GUARDRAIL_ENV,
  prepareAdapterStartOptions,
} from './host/helpers.js'
import { createTmuxAgentHostLauncher } from './launcher.js'
import type { ChatMeta, ReconstructedChat } from './log.js'

const tempDirs: string[] = []

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

describe('default runtime guardrail env', () => {
  it('injects default guardrail vars only when neither explicit nor inherited env sets them', () => {
    expect(applyDefaultRuntimeGuardrailEnv({}, {})).toEqual(DEFAULT_AGENT_RUNTIME_GUARDRAIL_ENV)

    expect(
      applyDefaultRuntimeGuardrailEnv(
        { VITEST_MAX_WORKERS: '6', CUSTOM_FLAG: '1' },
        { STARHIVE_VITEST_MAX_WORKERS: '4' },
      ),
    ).toEqual({
      VITEST_MAX_WORKERS: '6',
      CUSTOM_FLAG: '1',
      UV_THREADPOOL_SIZE: '4',
    })

    // 空白字符串视为未配置，回落默认值
    expect(
      applyDefaultRuntimeGuardrailEnv({ UV_THREADPOOL_SIZE: '   ' }, { VITEST_MAX_WORKERS: '' }),
    ).toEqual(DEFAULT_AGENT_RUNTIME_GUARDRAIL_ENV)
  })

  it('buildAgentHostGuardrailEnv respects explicit host overrides and fills defaults otherwise', () => {
    expect(buildAgentHostGuardrailEnv({})).toEqual(DEFAULT_AGENT_RUNTIME_GUARDRAIL_ENV)
    expect(
      buildAgentHostGuardrailEnv({
        STARHIVE_VITEST_MAX_WORKERS: '8',
        UV_THREADPOOL_SIZE: '16',
      }),
    ).toEqual({
      STARHIVE_VITEST_MAX_WORKERS: '8',
      VITEST_MAX_WORKERS: '2',
      UV_THREADPOOL_SIZE: '16',
    })
  })

  it('passes guardrail env to tmux.createInternal when launching agent-host', async () => {
    const createInternal = vi.fn(async (_input: CreateInternalSessionInput) => undefined)
    const tmux = {
      has: vi.fn(async () => false),
      createInternal,
      kill: vi.fn(async () => undefined),
    } as unknown as TmuxManager

    const launcher = createTmuxAgentHostLauncher({
      tmux,
      nodePath: '/usr/bin/node',
      entryPath: '/srv/starhive/current/main.mjs',
      env: { VITEST_MAX_WORKERS: '5' },
    })

    await launcher.ensure({
      chatId: 'chat12345678',
      root: '/srv/starhive',
      cwd: '/srv/project',
    })

    expect(createInternal).toHaveBeenCalledTimes(1)
    const input = createInternal.mock.calls[0]![0]
    expect(input.env).toEqual({
      STARHIVE_VITEST_MAX_WORKERS: '2',
      VITEST_MAX_WORKERS: '5',
      UV_THREADPOOL_SIZE: '4',
    })
  })

  it('applies guardrail env in prepareAdapterStartOptions without mutating caller runtime.env', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sh-guardrail-'))
    tempDirs.push(root)

    const originalEnv: Record<string, string> = {
      STARHIVE_TEST_MARKER: 'keep',
      UV_THREADPOOL_SIZE: '8',
    }
    const runtime: EngineRuntime = {
      engine: 'codex',
      version: '1.0.0',
      binPath: '/usr/bin/codex',
      configDir: root,
      configRev: 1,
      env: originalEnv,
    }
    const meta = {
      chatId: 'chatguard123',
      engine: 'codex',
      cwd: root,
      mode: 'agent',
      createdAt: '2026-12-29T00:00:00.000Z',
      updatedAt: '2026-12-29T00:00:00.000Z',
      hostInstances: [],
      pendingNativeConfirms: [],
    } as unknown as ChatMeta
    const state = {
      lastSeq: 0,
      turnState: 'idle',
      pending: [],
      questions: [],
      runningTools: [],
      approvalPrefixes: [],
    } as unknown as ReconstructedChat

    const savedStarhive = process.env.STARHIVE_VITEST_MAX_WORKERS
    const savedVitest = process.env.VITEST_MAX_WORKERS
    delete process.env.STARHIVE_VITEST_MAX_WORKERS
    delete process.env.VITEST_MAX_WORKERS
    try {
      const startOptions = await prepareAdapterStartOptions({
        root,
        meta,
        state,
        runtime,
        signal: new AbortController().signal,
        host: {} as AdapterHostApi,
        persistMetaInBarrier: async () => undefined,
      })

      expect(startOptions.runtime.env).toEqual({
        STARHIVE_TEST_MARKER: 'keep',
        STARHIVE_VITEST_MAX_WORKERS: '2',
        VITEST_MAX_WORKERS: '2',
        UV_THREADPOOL_SIZE: '8',
      })
      // 不修改原始对象
      expect(originalEnv).toEqual({
        STARHIVE_TEST_MARKER: 'keep',
        UV_THREADPOOL_SIZE: '8',
      })
    } finally {
      if (savedStarhive !== undefined) process.env.STARHIVE_VITEST_MAX_WORKERS = savedStarhive
      if (savedVitest !== undefined) process.env.VITEST_MAX_WORKERS = savedVitest
    }
  })
})

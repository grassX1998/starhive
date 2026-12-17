import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ProjectDeliveryDefaults, TaskDeliveryOverride } from '@starhive/protocol'

import { ensureChatDir, patchChatMeta, writeChatMeta, type ChatMeta } from '../chat/log.js'
import { createGitManager } from '../git/runner.js'
import { createTaskRuntimePatchResolver } from '../rpc/taskRuntimePatch.js'
import { createDeliveryAutopilot } from './deliveryAutopilot.js'
import { createScmManager } from './manager.js'
import { createTaskBridgeServer, type TaskBridgeServer } from './taskBridge.js'

const execFileAsync = promisify(execFile)

async function gitCmd(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd })
  return stdout.trim()
}

function callBridgeRpc(
  socketPath: string,
  token: string,
  action: string,
  payload: Record<string, unknown>,
): Promise<{ status: number; body: { ok: boolean; data?: Record<string, unknown>; error?: string } }> {
  return new Promise((resolve, reject) => {
    const raw = JSON.stringify({ action, payload })
    const req = http.request(
      {
        socketPath,
        path: '/rpc',
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(raw, 'utf8'),
        },
      },
      res => {
        const chunks: Buffer[] = []
        res.on('data', chunk => chunks.push(chunk as Buffer))
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
              ok: boolean
              data?: Record<string, unknown>
              error?: string
            },
          })
        })
      },
    )
    req.on('error', reject)
    req.write(raw)
    req.end()
  })
}

async function setupFixture(opts: {
  deliveryDefaults?: ProjectDeliveryDefaults
  deliveryOverride?: TaskDeliveryOverride
  triggerOrigin?: 'local' | 'external'
  taskIntent?: 'execute' | 'plan' | 'explore' | 'ops'
  changedFiles: Array<{ relPath: string; content: string }>
}) {
  const brokerRoot = await mkdtemp(join(tmpdir(), 'starhive-bridge-delivery-'))
  const repoDir = join(brokerRoot, 'repo')
  await mkdir(repoDir, { recursive: true })
  await gitCmd(repoDir, ['init', '-b', 'main'])
  await gitCmd(repoDir, ['config', 'user.email', 'test@example.com'])
  await gitCmd(repoDir, ['config', 'user.name', 'Test'])
  await gitCmd(repoDir, ['remote', 'add', 'origin', 'https://github.com/org/demo.git'])
  await writeFile(join(repoDir, 'README.md'), '# init\n', 'utf8')
  await gitCmd(repoDir, ['add', 'README.md'])
  await gitCmd(repoDir, ['commit', '-m', 'init'])
  await gitCmd(repoDir, ['checkout', '-b', 'task/demo'])

  for (const file of opts.changedFiles) {
    const abs = join(repoDir, file.relPath)
    await mkdir(join(abs, '..'), { recursive: true })
    await writeFile(abs, file.content, 'utf8')
  }
  await gitCmd(repoDir, ['add', '-A'])
  await gitCmd(repoDir, ['commit', '-m', 'feat: task changes'])

  const git = createGitManager({ home: brokerRoot })
  const createPrSpy = vi.fn(async (input: { title: string; draft?: boolean }) => ({
    pr: {
      number: 101,
      title: input.title,
      url: 'https://github.com/org/demo/pull/101',
      state: 'open' as const,
      draft: input.draft === true,
    },
    headSha: 'abc1234',
  }))
  const enableAutoMergeSpy = vi.fn(async () => ({
    ok: true,
    mode: 'native' as const,
  }))
  const fetchStatusSpy = vi.fn(async () => ({
    ci: { state: 'none' as const, total: 0, passed: 0, failed: 0, pending: 0, checks: [] },
  }))

  const scm = createScmManager({
    brokerRoot,
    getGit: () => git,
    github: {
      testAccount: vi.fn(),
      createPr: createPrSpy,
      updatePr: vi.fn(),
      fetchBranchRemoteStatus: fetchStatusSpy,
      pollBranchRemoteStatus: vi.fn(),
      enableAutoMerge: enableAutoMergeSpy,
      disableAutoMerge: vi.fn(async () => ({ ok: true })),
      mergePr: vi.fn(),
      fetchFailedCheckLog: vi.fn(),
    } as never,
  })

  await scm.accountPut({
    provider: 'github',
    name: 'GH',
    host: 'github.com',
    token: 'ghp_demo_token_1234',
    proxyMode: 'direct',
  })
  if (opts.deliveryDefaults !== undefined) {
    await scm.projectPut(repoDir, {
      remoteName: 'origin',
      ciMonitorEnabled: true,
      deliveryDefaults: opts.deliveryDefaults,
    })
  }

  const autopilot = createDeliveryAutopilot({
    brokerRoot,
    scm,
    getGit: () => git,
    getChatBridge: () => null,
    sendTaskRemoteStatus: () => true,
  })

  const chatId = 'taskdeliv01'
  const meta: ChatMeta = {
    chatId,
    engine: 'agy',
    cwd: repoDir,
    mode: 'agent',
    kind: 'task',
    projectPath: repoDir,
    worktree: { path: repoDir, branch: 'task/demo', baseBranch: 'main', managed: true },
    workspace: {
      mode: 'worktree',
      rootPath: repoDir,
      vcsKind: 'git-remote',
      ...(opts.taskIntent === 'explore' ? { readonly: true } : {}),
    },
    ...(opts.deliveryOverride !== undefined ? { deliveryOverride: opts.deliveryOverride } : {}),
    ...(opts.triggerOrigin !== undefined ? { triggerOrigin: opts.triggerOrigin } : {}),
    ...(opts.taskIntent !== undefined ? { taskIntent: opts.taskIntent } : {}),
    createdAt: '2026-12-14T00:00:00.000Z',
    updatedAt: '2026-12-14T00:00:00.000Z',
    configRev: 0,
    baseSeq: 0,
    hostInstances: [],
    pendingNativeConfirms: [],
  }
  await ensureChatDir(brokerRoot, chatId)
  await writeChatMeta(brokerRoot, meta)

  const bridge = createTaskBridgeServer({
    brokerRoot,
    scm,
    getGit: () => git,
    getTaskMonitor: () => null,
    getDeliveryAutopilot: () => autopilot,
  })
  const ctx = await bridge.issueForChat(chatId)

  return {
    brokerRoot,
    repoDir,
    chatId,
    meta,
    scm,
    autopilot,
    bridge,
    ctx,
    createPrSpy,
    enableAutoMergeSpy,
  }
}

describe('taskBridge PR delivery autopilot & high-risk Draft downgrade', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.().catch(() => undefined)
    }
  })

  function track(bridge: TaskBridgeServer, brokerRoot: string): void {
    cleanups.push(async () => {
      await bridge.stop()
      await rm(brokerRoot, { recursive: true, force: true })
    })
  }

  it('persists ProjectDeliveryDefaults and exposes effective mode in runtime env & bridge status', async () => {
    const fx = await setupFixture({
      deliveryDefaults: {
        mode: 'autopilot',
        autoMerge: true,
        autoFixCi: true,
        autoFixConflict: false,
        highRiskPaths: ['deploy/prod/**'],
      },
      changedFiles: [{ relPath: 'src/app.ts', content: 'export const x = 1\n' }],
    })
    track(fx.bridge, fx.brokerRoot)

    const proj = await fx.scm.projectGet(fx.repoDir)
    expect(proj.config.deliveryDefaults).toEqual({
      mode: 'autopilot',
      autoMerge: true,
      autoFixCi: true,
      autoFixConflict: false,
      highRiskPaths: ['deploy/prod/**'],
    })

    const resolvePatch = createTaskRuntimePatchResolver({ scm: fx.scm, taskBridge: fx.bridge })
    const autopilotPatch = await resolvePatch(fx.meta)
    expect(autopilotPatch?.env).toMatchObject({
      STARHIVE_TASK_DELIVERY_MODE: 'pr',
      STARHIVE_TASK_DELIVERY_POLICY_MODE: 'autopilot',
      STARHIVE_TASK_DELIVERY_PROMPT: '0',
    })

    const overridePatch = await resolvePatch({ ...fx.meta, deliveryOverride: { mode: 'prompt' } })
    expect(overridePatch?.env).toMatchObject({
      STARHIVE_TASK_DELIVERY_POLICY_MODE: 'prompt',
      STARHIVE_TASK_DELIVERY_PROMPT: '1',
    })

    const statusRes = await callBridgeRpc(fx.ctx.socketPath, fx.ctx.token, 'status', {})
    expect(statusRes.body.ok).toBe(true)
    expect(statusRes.body.data?.deliveryPolicy).toEqual({
      mode: 'autopilot',
      modeSource: 'project',
      autoMerge: true,
      autoFixCi: true,
      autoFixConflict: false,
      draft: false,
      highRiskPaths: ['deploy/prod/**'],
    })
  })

  it('resolves four-layer delivery precedence (Task > Project > Node > Global autopilot)', async () => {
    const fx = await setupFixture({
      changedFiles: [{ relPath: 'src/feature.ts', content: 'export const ok = true\n' }],
    })
    track(fx.bridge, fx.brokerRoot)
    const resolvePatch = createTaskRuntimePatchResolver({ scm: fx.scm, taskBridge: fx.bridge })

    // Global default: autopilot
    const globalPatch = await resolvePatch(fx.meta)
    expect(globalPatch?.env.STARHIVE_TASK_DELIVERY_POLICY_MODE).toBe('autopilot')
    expect(globalPatch?.env.STARHIVE_TASK_DELIVERY_PROMPT).toBe('0')

    // Node default overrides global
    await fx.scm.nodeDeliveryPut({ mode: 'prompt' })
    const nodePatch = await resolvePatch(fx.meta)
    expect(nodePatch?.env.STARHIVE_TASK_DELIVERY_POLICY_MODE).toBe('prompt')
    expect(nodePatch?.env.STARHIVE_TASK_DELIVERY_PROMPT).toBe('1')

    // Project default overrides node
    await fx.scm.projectPut(fx.repoDir, {
      remoteName: 'origin',
      ciMonitorEnabled: true,
      deliveryDefaults: { mode: 'manual' },
    })
    const projectPatch = await resolvePatch(fx.meta)
    expect(projectPatch?.env.STARHIVE_TASK_DELIVERY_POLICY_MODE).toBe('manual')
    expect(projectPatch?.env.STARHIVE_TASK_DELIVERY_PROMPT).toBe('0')

    // Task deliveryOverride overrides project
    const taskPatch = await resolvePatch({ ...fx.meta, deliveryOverride: { mode: 'autopilot' } })
    expect(taskPatch?.env.STARHIVE_TASK_DELIVERY_POLICY_MODE).toBe('autopilot')
  })

  it('auto-inherits autopilot policy on pr.create for safe files without extra flags', async () => {
    const fx = await setupFixture({
      deliveryDefaults: { mode: 'autopilot' },
      changedFiles: [{ relPath: 'src/feature.ts', content: 'export const ok = true\n' }],
    })
    track(fx.bridge, fx.brokerRoot)

    const res = await callBridgeRpc(fx.ctx.socketPath, fx.ctx.token, 'pr.create', {
      title: 'feat: safe change',
    })
    expect(res.status).toBe(200)
    expect(res.body.ok).toBe(true)
    expect(fx.createPrSpy).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'feat: safe change', draft: false }),
    )
    expect(fx.enableAutoMergeSpy).toHaveBeenCalledTimes(1)
    expect(res.body.data).toMatchObject({
      effectiveDeliveryMode: 'autopilot',
      delivery: {
        phase: 'watching',
        policy: {
          autoMerge: true,
          autoFixCi: true,
          autoResolveConflict: true,
        },
      },
    })
    expect(res.body.data?.downgradedToDraft).toBeUndefined()
  })

  it.each([
    ['prompt', { mode: 'prompt' as const }],
    ['manual', { mode: 'manual' as const }],
  ])('does not auto-enable autopilot in %s mode when flags are omitted', async (expectedMode, defaults) => {
    const fx = await setupFixture({
      ...(defaults !== undefined ? { deliveryDefaults: defaults } : {}),
      changedFiles: [{ relPath: 'src/feature.ts', content: 'export const ok = true\n' }],
    })
    track(fx.bridge, fx.brokerRoot)

    const res = await callBridgeRpc(fx.ctx.socketPath, fx.ctx.token, 'pr.create', {
      title: `feat: ${expectedMode} change`,
    })
    expect(res.body.ok).toBe(true)
    expect(fx.enableAutoMergeSpy).not.toHaveBeenCalled()
    expect(res.body.data).toMatchObject({
      effectiveDeliveryMode: expectedMode,
      delivery: null,
    })
  })

  it.each([
    ['default local (omitted)', undefined],
    ['explicit local', 'local' as const],
  ])('skips high-risk path downgrade for %s tasks even when touching builtin and custom high-risk paths', async (_label, triggerOrigin) => {
    const fx = await setupFixture({
      deliveryDefaults: { mode: 'autopilot', highRiskPaths: ['deploy/prod/**'] },
      ...(triggerOrigin !== undefined ? { triggerOrigin } : {}),
      changedFiles: [
        { relPath: '.github/workflows/ci.yml', content: 'name: CI\n' },
        { relPath: 'deploy/prod/app.yaml', content: 'replicas: 3\n' },
      ],
    })
    track(fx.bridge, fx.brokerRoot)

    const res = await callBridgeRpc(fx.ctx.socketPath, fx.ctx.token, 'pr.create', {
      title: 'ci: local workflow update',
    })
    expect(res.body.ok).toBe(true)
    expect(fx.createPrSpy).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'ci: local workflow update', draft: false }),
    )
    expect(fx.enableAutoMergeSpy).toHaveBeenCalledTimes(1)
    expect(res.body.data?.downgradedToDraft).toBeUndefined()
    expect(res.body.data?.highRiskMatchedPaths).toBeUndefined()
    expect(res.body.data).toMatchObject({
      effectiveDeliveryMode: 'autopilot',
      delivery: {
        phase: 'watching',
        policy: { autoMerge: true },
      },
    })
  })

  it('deterministically downgrades external tasks to Draft PR and disables auto-merge on builtin high-risk paths', async () => {
    const fx = await setupFixture({
      deliveryDefaults: { mode: 'autopilot' },
      triggerOrigin: 'external',
      changedFiles: [
        { relPath: '.github/workflows/ci.yml', content: 'name: CI\n' },
        { relPath: 'src/feature.ts', content: 'export const ok = true\n' },
      ],
    })
    track(fx.bridge, fx.brokerRoot)

    const res = await callBridgeRpc(fx.ctx.socketPath, fx.ctx.token, 'pr.create', {
      title: 'ci: update workflow',
    })
    expect(res.body.ok).toBe(true)
    expect(fx.createPrSpy).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'ci: update workflow', draft: true }),
    )
    expect(fx.enableAutoMergeSpy).not.toHaveBeenCalled()
    expect(res.body.data).toMatchObject({
      effectiveDeliveryMode: 'autopilot',
      downgradedToDraft: true,
      highRiskMatchedPaths: ['.github/workflows/ci.yml'],
      delivery: {
        phase: 'paused',
        policy: { autoMerge: false },
        highRiskMatchedPaths: ['.github/workflows/ci.yml'],
      },
    })
    expect(String(res.body.data?.downgradeReason)).toContain('.github/workflows/ci.yml')
    const persisted = await fx.autopilot.getState(fx.chatId)
    expect(persisted?.phase).toBe('paused')
    expect(persisted?.policy.autoMerge).toBe(false)
    expect(persisted?.downgradeReason).toContain('Draft PR')

    // 若用户在远端手动合并该 PR，delivery 切为 merged 并一并清理残留 downgradeReason / highRiskMatchedPaths
    await fx.autopilot.onRemoteStatus(fx.chatId, {
      provider: 'github',
      host: 'github.com',
      ownerRepo: 'org/repo',
      branch: 'task/delivery-test',
      baseBranch: 'master',
      pr: { number: 88, title: 'ci', url: 'https://github.com/org/repo/pull/88', state: 'merged', draft: false },
      ci: { state: 'passed', total: 1, passed: 1, failed: 0, pending: 0, checks: [] },
      mergedIntoBase: true,
      syncedAt: '2026-12-14T12:00:00.000Z',
    })
    const afterMerge = await fx.autopilot.getState(fx.chatId)
    expect(afterMerge?.phase).toBe('merged')
    expect(afterMerge?.pausedReason).toBeUndefined()
    expect(afterMerge?.downgradeReason).toBeUndefined()
    expect(afterMerge?.highRiskMatchedPaths).toBeUndefined()
  })

  it('deterministically downgrades external tasks to Draft PR on project custom highRiskPaths', async () => {
    const fx = await setupFixture({
      deliveryDefaults: { mode: 'autopilot', highRiskPaths: ['deploy/prod/**'] },
      triggerOrigin: 'external',
      changedFiles: [{ relPath: 'deploy/prod/app.yaml', content: 'replicas: 3\n' }],
    })
    track(fx.bridge, fx.brokerRoot)

    const res = await callBridgeRpc(fx.ctx.socketPath, fx.ctx.token, 'pr.create', {
      title: 'ops: scale prod',
      autoMerge: true,
    })
    expect(res.body.ok).toBe(true)
    expect(fx.createPrSpy).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'ops: scale prod', draft: true }),
    )
    expect(fx.enableAutoMergeSpy).not.toHaveBeenCalled()
    expect(res.body.data).toMatchObject({
      downgradedToDraft: true,
      highRiskMatchedPaths: ['deploy/prod/app.yaml'],
      delivery: {
        phase: 'paused',
        policy: { autoMerge: false },
      },
    })
  })

  it('enforces explore readonly/no-delivery gate and plan manual suspension with live hot-switch to execute', async () => {
    const exploreFx = await setupFixture({
      taskIntent: 'explore',
      changedFiles: [{ relPath: 'src/read.ts', content: 'export const v = 1\n' }],
    })
    track(exploreFx.bridge, exploreFx.brokerRoot)
    const resolveExplorePatch = createTaskRuntimePatchResolver({
      scm: exploreFx.scm,
      taskBridge: exploreFx.bridge,
    })
    const explorePatch = await resolveExplorePatch(exploreFx.meta)
    expect(explorePatch?.env).toMatchObject({
      STARHIVE_TASK_INTENT: 'explore',
      STARHIVE_TASK_DELIVERY_MODE: 'none',
      STARHIVE_TASK_DELIVERY_PROMPT: '0',
    })
    expect(explorePatch?.env.STARHIVE_TASK_DELIVERY_POLICY_MODE).toBeUndefined()

    const explorePush = await callBridgeRpc(exploreFx.ctx.socketPath, exploreFx.ctx.token, 'push', {})
    expect(explorePush.body.ok).toBe(false)
    expect(explorePush.body.error).toContain('explore')
    const explorePr = await callBridgeRpc(exploreFx.ctx.socketPath, exploreFx.ctx.token, 'pr.create', {
      title: 'should be blocked',
    })
    expect(explorePr.body.ok).toBe(false)
    expect(explorePr.body.error).toContain('explore')

    const planFx = await setupFixture({
      taskIntent: 'plan',
      changedFiles: [{ relPath: 'src/impl.ts', content: 'export const ok = true\n' }],
    })
    track(planFx.bridge, planFx.brokerRoot)
    const resolvePlanPatch = createTaskRuntimePatchResolver({
      scm: planFx.scm,
      taskBridge: planFx.bridge,
    })
    const planPatch = await resolvePlanPatch(planFx.meta)
    expect(planPatch?.env).toMatchObject({
      STARHIVE_TASK_INTENT: 'plan',
      STARHIVE_TASK_DELIVERY_MODE: 'none',
      STARHIVE_TASK_DELIVERY_PROMPT: '0',
    })
    expect(planPatch?.env.STARHIVE_TASK_DELIVERY_POLICY_MODE).toBeUndefined()

    const opsFx = await setupFixture({
      taskIntent: 'ops',
      changedFiles: [{ relPath: 'ops/check.txt', content: 'ok\n' }],
    })
    track(opsFx.bridge, opsFx.brokerRoot)
    const resolveOpsPatch = createTaskRuntimePatchResolver({
      scm: opsFx.scm,
      taskBridge: opsFx.bridge,
    })
    const opsPatch = await resolveOpsPatch(opsFx.meta)
    expect(opsPatch?.env).toMatchObject({
      STARHIVE_TASK_INTENT: 'ops',
      STARHIVE_TASK_DELIVERY_MODE: 'none',
      STARHIVE_TASK_DELIVERY_PROMPT: '0',
    })
    expect(opsPatch?.env.STARHIVE_TASK_DELIVERY_POLICY_MODE).toBeUndefined()
    const opsPush = await callBridgeRpc(opsFx.ctx.socketPath, opsFx.ctx.token, 'push', {})
    expect(opsPush.body.ok).toBe(false)
    expect(opsPush.body.error).toContain('ops')
    const opsPr = await callBridgeRpc(opsFx.ctx.socketPath, opsFx.ctx.token, 'pr.create', {
      title: 'blocked in ops',
    })
    expect(opsPr.body.ok).toBe(false)
    expect(opsPr.body.error).toContain('ops')

    const planStatus = await callBridgeRpc(planFx.ctx.socketPath, planFx.ctx.token, 'status', {})
    expect(planStatus.body.ok).toBe(true)
    expect(planStatus.body.data).toMatchObject({
      taskIntent: 'plan',
      deliveryPolicy: { mode: 'manual', autoMerge: false },
    })
    const blockedPlanPr = await callBridgeRpc(planFx.ctx.socketPath, planFx.ctx.token, 'pr.create', {
      title: 'blocked in plan',
    })
    expect(blockedPlanPr.body.ok).toBe(false)
    expect(blockedPlanPr.body.error).toContain('plan')

    await patchChatMeta(planFx.brokerRoot, planFx.chatId, { taskIntent: 'execute' })
    const afterHotSwitchPr = await callBridgeRpc(planFx.ctx.socketPath, planFx.ctx.token, 'pr.create', {
      title: 'feat: unlocked after hot-switch',
    })
    expect(afterHotSwitchPr.body.ok).toBe(true)
    expect(afterHotSwitchPr.body.data).toMatchObject({
      effectiveDeliveryMode: 'autopilot',
      delivery: { phase: 'watching', policy: { autoMerge: true } },
    })
  })

  it('rejects push, pr.create, and pr.update on readonly workspace even in execute intent while keeping status readable', async () => {
    const fx = await setupFixture({
      changedFiles: [{ relPath: 'src/ro.ts', content: 'export const ro = true\n' }],
    })
    track(fx.bridge, fx.brokerRoot)
    await patchChatMeta(fx.brokerRoot, fx.chatId, {
      workspace: { mode: 'worktree', rootPath: fx.repoDir, vcsKind: 'git-remote', readonly: true },
    })

    const statusRes = await callBridgeRpc(fx.ctx.socketPath, fx.ctx.token, 'status', {})
    expect(statusRes.body.ok).toBe(true)

    for (const [action, payload] of [
      ['push', {}],
      ['pr.create', { title: 'blocked readonly pr' }],
      ['pr.update', { title: 'blocked readonly update', autoMerge: true }],
    ] as const) {
      const res = await callBridgeRpc(fx.ctx.socketPath, fx.ctx.token, action, payload)
      expect(res.status).toBe(400)
      expect(res.body.ok).toBe(false)
      expect(res.body.error).toContain('只读')
    }
  })

  it.each<{
    name: string
    triggerOrigin?: 'local' | 'external'
    deliveryOverride?: TaskDeliveryOverride
    changedFiles: Array<{ relPath: string; content: string }>
    expectDowngraded: boolean
    reasonIncludes?: string
  }>([
    {
      name: 'external trigger within default Blast Radius (20 files / 1000 lines) passes straight through',
      triggerOrigin: 'external',
      changedFiles: [{ relPath: 'src/fix.ts', content: 'export const ok = true\n' }],
      expectDowngraded: false,
    },
    {
      name: 'external trigger exceeding file limit downgrades to Draft PR & pauses autopilot',
      triggerOrigin: 'external',
      deliveryOverride: { mode: 'autopilot', maxAutoMergeFiles: 2, maxAutoMergeDiffLines: 1000 },
      changedFiles: [
        { relPath: 'src/a.ts', content: 'export const a = 1\n' },
        { relPath: 'src/b.ts', content: 'export const b = 2\n' },
        { relPath: 'src/c.ts', content: 'export const c = 3\n' },
      ],
      expectDowngraded: true,
      reasonIncludes: '变更文件数 3 超过上限 2',
    },
    {
      name: 'external trigger exceeding diff line limit downgrades to Draft PR',
      triggerOrigin: 'external',
      deliveryOverride: { mode: 'autopilot', maxAutoMergeFiles: 20, maxAutoMergeDiffLines: 5 },
      changedFiles: [
        { relPath: 'src/big.ts', content: Array.from({ length: 8 }, (_, i) => `export const x${i} = ${i}`).join('\n') + '\n' },
      ],
      expectDowngraded: true,
      reasonIncludes: '变更总行数 8 超过上限 5',
    },
    {
      name: 'explicit 0 disables Blast Radius check even for large external PRs',
      triggerOrigin: 'external',
      deliveryOverride: { mode: 'autopilot', maxAutoMergeFiles: 0, maxAutoMergeDiffLines: 0 },
      changedFiles: Array.from({ length: 22 }, (_, i) => ({
        relPath: `src/f${i}.ts`,
        content: `export const v${i} = ${i}\n`,
      })),
      expectDowngraded: false,
    },
  ])('Blast Radius gate: $name', async ({ triggerOrigin, deliveryOverride, changedFiles, expectDowngraded, reasonIncludes }) => {
    const fx = await setupFixture({
      ...(triggerOrigin !== undefined ? { triggerOrigin } : {}),
      ...(deliveryOverride !== undefined ? { deliveryOverride } : {}),
      changedFiles,
    })
    track(fx.bridge, fx.brokerRoot)

    const res = await callBridgeRpc(fx.ctx.socketPath, fx.ctx.token, 'pr.create', {
      title: 'fix(ci): auto repair',
    })
    expect(res.body.ok).toBe(true)
    if (expectDowngraded) {
      expect(res.body.data).toMatchObject({
        downgradedToDraft: true,
        pr: { draft: true },
        delivery: { phase: 'paused', policy: { autoMerge: false } },
      })
      if (reasonIncludes !== undefined) {
        expect(String(res.body.data?.downgradeReason ?? '')).toContain(reasonIncludes)
      }
      expect(fx.enableAutoMergeSpy).not.toHaveBeenCalled()
    } else {
      expect(res.body.data?.downgradedToDraft).toBeUndefined()
      expect(res.body.data).toMatchObject({
        pr: { draft: false },
        delivery: { phase: 'watching', policy: { autoMerge: true } },
      })
      expect(fx.enableAutoMergeSpy).toHaveBeenCalledTimes(1)
    }
  })
})

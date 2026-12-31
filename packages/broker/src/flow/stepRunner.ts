import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'

import {
  areProjectPathsEqual,
  type BotDefinition, type EngineName, type FlowPreflightTarget, type FlowRemoteCheckResponse,
  type FlowSeverity, type FlowStep, type FlowStepResult, type ProjectVcsKind, type ScenarioFlow,
  type SourceTrust, type TaskIntent, type TaskRecyclePolicy, type TaskTriggerOrigin,
} from '@starhive/protocol'

import { computeDirFingerprint as defaultComputeDirFingerprint } from '../chat/storage/nonGitSnapshot.js'
import {
  buildSanitizedGateEnv, resolveGitBaseline as defaultResolveGitBaseline, runSanitizedShellCheck,
} from '../cron/gateRunner.js'
import {
  buildFindingOutputProtocol, extractFindingsWithStatus, hasFindingOutputProtocol, type ParsedScoutFinding,
} from './findingProtocol.js'
import { enforceFlowStepGuard, evaluateCommandExfilGuard } from './actionGuard.js'
import { computeFlowFingerprint, type FlowFindingParseFailure } from './attentionGate.js'
import { interpolateFlowTemplate } from './template.js'
import { isUntrustedFlowContext, type FlowTrustContext } from './trustGuard.js'

export { interpolateFlowTemplate }

export interface FlowDispatchTaskInput {
  botId: string
  targetDeviceId: string
  projectPath: string
  title: string
  prompt: string
  engine?: EngineName
  model?: string
  workspaceMode?: 'auto' | 'worktree' | 'inplace' | 'copy'
  flowRunId?: string
  triggerOrigin?: TaskTriggerOrigin
  sourceTrust?: SourceTrust
  taintSources?: string[]
  autoRecycleWorktree?: boolean
  cronActionMode?: 'plan' | 'report_only' | 'task'
  taskIntent?: TaskIntent
  recyclePolicy?: TaskRecyclePolicy
}

export interface FlowSynthesizeResult {
  summary: string
  anomalyDetected: boolean
  severity: FlowSeverity
  fingerprint?: string
  findings?: Array<{
    title: string
    summary: string
    rationale?: string
    prompt?: string
    projectPath?: string
  }>
}

export interface FlowStepFinding extends ParsedScoutFinding {
  projectPath?: string
  sourceChatId?: string
}

export interface FlowTaskCompletionResult {
  finalAssistantText: string
  timedOut: boolean
  aborted: boolean
  errorMessage?: string
}

export interface FlowStepRunnerDeps {
  selfDeviceId: string
  listKnownDeviceIds: () => string[]
  listDeviceProjects?: (deviceId: string) => string[]
  dispatchTask: (input: FlowDispatchTaskInput) => Promise<{ chatId: string; branch?: string }>
  waitForTaskCompletion?: (input: {
    deviceId: string
    chatId: string
    timeoutMs: number
    signal: AbortSignal
  }) => Promise<FlowTaskCompletionResult>
  resolveGitBaseline?: (
    cwd: string,
    signal: AbortSignal,
  ) => Promise<{ aborted?: boolean; headSha?: string; baselineRef: string }>
  computeDirFingerprint?: (cwd: string) => Promise<string | null>
  inspectProjectVcsKind?: (projectPath: string) => Promise<ProjectVcsKind | null>
  runRemoteCheck?: (
    deviceId: string,
    payload: { command: string; cwd?: string; timeoutMs?: number; callerBotId: string },
  ) => Promise<FlowRemoteCheckResponse>
  synthesize?: (input: {
    bot: BotDefinition
    flow: ScenarioFlow
    prompt: string
    outputSchema: 'report' | 'findings' | 'decision_request'
    stepResults: readonly FlowStepResult[]
  }) => Promise<FlowSynthesizeResult>
  now: () => number
}

export function defaultSynthesizeFlow(
  flow: ScenarioFlow,
  stepResults: readonly FlowStepResult[],
): FlowSynthesizeResult {
  const failedSteps = stepResults.filter(s => s.status === 'failed')
  const nonZeroOutputs = stepResults.flatMap(s =>
    (s.outputs ?? []).filter(o => typeof o.exitCode === 'number' && o.exitCode !== 0),
  )
  const anomalyDetected = failedSteps.length > 0 || nonZeroOutputs.length > 0
  const severity: FlowSeverity = failedSteps.length > 0 ? 'high' : anomalyDetected ? 'medium' : 'low'
  const lines = stepResults.map(s => `[${s.stepId}/${s.kind}] ${s.status}: ${s.summary}`)
  const summary =
    lines.length > 0
      ? `Flow「${flow.name}」执行完毕：\n${lines.join('\n')}`
      : `Flow「${flow.name}」执行完毕（无步骤输出）`
  const fpParts = [
    flow.id,
    severity,
    ...failedSteps.map(s => `${s.stepId}:failed`),
    ...nonZeroOutputs.map(o => `${o.deviceId ?? 'local'}:${String(o.exitCode)}`),
  ]
  return {
    summary: summary.slice(0, 2000),
    anomalyDetected,
    severity,
    fingerprint: computeFlowFingerprint(fpParts),
  }
}

/** 判断 Flow 是否匹配事件/指标上下文：含通配目标或无显式目标时匹配全部，否则要求至少一个显式目标命中。 */
export function doesFlowMatchContext(
  flow: ScenarioFlow,
  context?: { deviceId?: string; projectPath?: string },
): boolean {
  if (context?.deviceId === undefined) return true
  const explicit: Array<{ deviceId: string; projectPath?: string }> = []
  let wildcard = false
  if (flow.preflight?.target !== undefined) {
    if (typeof flow.preflight.target === 'string') wildcard = true
    else explicit.push({ deviceId: flow.preflight.target.deviceId })
  }
  for (const step of flow.steps) {
    if (step.kind !== 'remote_check' && step.kind !== 'dispatch_task') continue
    if (typeof step.target === 'string') wildcard = true
    else explicit.push(step.target)
  }
  if (wildcard || explicit.length === 0) return true
  return explicit.some(t =>
    t.deviceId === context.deviceId &&
    (context.projectPath === undefined || t.projectPath === undefined || areProjectPathsEqual(t.projectPath, context.projectPath)),
  )
}

function resolveTargetDevices(
  deps: FlowStepRunnerDeps,
  target: FlowPreflightTarget,
): string[] {
  if (typeof target === 'object') {
    return [target.deviceId]
  }
  const known = deps.listKnownDeviceIds()
  const candidates = known.length > 0 ? known : [deps.selfDeviceId]
  if (target === 'any_device') {
    return candidates
  }
  return candidates
}

async function execCheckOnDevice(
  deps: FlowStepRunnerDeps,
  bot: BotDefinition,
  deviceId: string,
  command: string,
  timeoutMs: number | undefined,
  signal: AbortSignal,
): Promise<FlowRemoteCheckResponse> {
  if (deviceId === deps.selfDeviceId) {
    return runSanitizedShellCheck({
      command,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      signal,
    })
  }
  if (deps.runRemoteCheck === undefined) {
    throw new Error(`remote check runner is unavailable for device ${deviceId}`)
  }
  return deps.runRemoteCheck(deviceId, {
    command,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    callerBotId: bot.id,
  })
}

function collectLocalPreflightProjects(deps: FlowStepRunnerDeps, flow: ScenarioFlow): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  const add = (p: string): void => {
    if (p.length > 0 && !seen.has(p)) {
      seen.add(p)
      out.push(p)
    }
  }
  for (const step of flow.steps) {
    if (step.kind !== 'dispatch_task') continue
    if (typeof step.target === 'object' && step.target.deviceId === deps.selfDeviceId) {
      if (step.target.projectPath !== undefined) add(step.target.projectPath)
      else for (const p of deps.listDeviceProjects?.(deps.selfDeviceId) ?? []) add(p)
    }
  }
  if (out.length === 0) {
    for (const p of deps.listDeviceProjects?.(deps.selfDeviceId) ?? []) add(p)
  }
  return out
}

export async function runFlowPreflight(
  deps: FlowStepRunnerDeps,
  bot: BotDefinition,
  flow: ScenarioFlow,
  signal: AbortSignal,
  triggerContext?: FlowTrustContext,
): Promise<{ pass: boolean; reason: string; headSha?: string; guardBlocks?: string[] }> {
  const preflight = flow.preflight
  if (preflight === undefined) return { pass: true, reason: '无预检配置' }

  let headSha: string | undefined
  if (
    preflight.requireGitChangesSinceLastRun === true ||
    preflight.requireDirChangesSinceLastRun === true
  ) {
    const projects = collectLocalPreflightProjects(deps, flow).filter(p => existsSync(p))
    if (projects.length > 0) {
      const resolveBaseline =
        deps.resolveGitBaseline ??
        ((cwd: string, sig: AbortSignal) => defaultResolveGitBaseline(cwd, buildSanitizedGateEnv(), sig))
      const dirFpFn = deps.computeDirFingerprint ?? ((cwd: string) => defaultComputeDirFingerprint(cwd).catch(() => null))
      const fingerprints: string[] = []
      for (const cwd of projects) {
        const baseline = await resolveBaseline(cwd, signal)
        if (baseline.aborted) return { pass: false, reason: '前置门控已中止' }
        let fp = baseline.headSha
        if (fp === undefined && preflight.requireDirChangesSinceLastRun === true) {
          const dirFp = await dirFpFn(cwd)
          if (dirFp !== null) fp = `dir:${dirFp}`
        }
        if (fp !== undefined) fingerprints.push(projects.length === 1 ? fp : `${cwd}=${fp}`)
      }
      if (fingerprints.length > 0) {
        headSha =
          fingerprints.length === 1
            ? fingerprints[0]!
            : createHash('sha256').update(fingerprints.sort().join('\n')).digest('hex').slice(0, 40)
        if (flow.lastHeadSha !== undefined && headSha === flow.lastHeadSha) {
          return {
            pass: false,
            reason: `自上次运行以来代码/目录无变化（${headSha.slice(0, 12)}），零 Token 跳过`,
            headSha,
          }
        }
      }
    }
  }

  if (preflight.command === undefined) {
    return {
      pass: true,
      reason: headSha !== undefined ? `检测到代码/目录变更（${headSha.slice(0, 12)}）` : '预检通过',
      ...(headSha !== undefined ? { headSha } : {}),
    }
  }
  if (isUntrustedFlowContext(triggerContext)) {
    const cmdCheck = evaluateCommandExfilGuard(preflight.command)
    if (!cmdCheck.allowed) {
      return {
        pass: false, reason: cmdCheck.reason ?? '预检命令被安全动作护栏拦截',
        guardBlocks: [cmdCheck.blockCode ?? 'blocked:preflight_command'],
        ...(headSha !== undefined ? { headSha } : {}),
      }
    }
  }
  const triggerOn = preflight.commandTriggerOn ?? 'non_zero'

  const targetDevices = resolveTargetDevices(deps, preflight.target)

  if (targetDevices.length === 0) {
    return { pass: false, reason: '无匹配目标设备，跳过预检', ...(headSha !== undefined ? { headSha } : {}) }
  }

  let matchedCount = 0
  const details: string[] = []
  for (const deviceId of targetDevices) {
    const res = await execCheckOnDevice(
      deps,
      bot,
      deviceId,
      preflight.command,
      preflight.timeoutMs,
      signal,
    )
    const matched = triggerOn === 'non_zero' ? res.exitCode !== 0 : res.exitCode === 0
    if (matched) matchedCount += 1
    details.push(`${deviceId}:exit=${res.exitCode}`)
  }

  const pass =
    preflight.target === 'all_devices'
      ? matchedCount === targetDevices.length
      : matchedCount > 0

  return {
    pass,
    reason: pass
      ? `预检命中（${details.join(', ')}）`
      : `预检未命中信号，零 Token 跳过（${details.join(', ')}）`,
    ...(headSha !== undefined ? { headSha } : {}),
  }
}

export async function runFlowStep(
  deps: FlowStepRunnerDeps,
  bot: BotDefinition,
  flow: ScenarioFlow,
  rawStep: FlowStep,
  runId: string,
  prevById: ReadonlyMap<string, FlowStepResult>,
  allPrev: readonly FlowStepResult[],
  signal: AbortSignal,
  triggerContext?: FlowTrustContext,
  triggerOrigin?: TaskTriggerOrigin,
): Promise<{
  result: FlowStepResult
  synth?: FlowSynthesizeResult
  findings?: FlowStepFinding[]
  findingParseFailures?: FlowFindingParseFailure[]
  guardBlocks?: string[]
  downgradedReason?: string
}> {
  const started = deps.now()
  const guard = enforceFlowStepGuard(rawStep, triggerContext)
  if (guard.blocked) {
    return {
      result: {
        stepId: rawStep.id,
        kind: rawStep.kind,
        status: 'failed',
        summary: guard.blockReason ?? '步骤被安全动作护栏拦截',
        durationMs: Math.max(0, deps.now() - started),
      },
      guardBlocks: guard.guardBlocks,
      ...(guard.downgradedReason !== undefined ? { downgradedReason: guard.downgradedReason } : {}),
    }
  }
  const step = guard.step
  const guardMeta = {
    ...(guard.guardBlocks.length > 0 ? { guardBlocks: guard.guardBlocks } : {}),
    ...(guard.downgradedReason !== undefined ? { downgradedReason: guard.downgradedReason } : {}),
  }

  if (step.kind === 'remote_check') {
    const devices = resolveTargetDevices(deps, step.target)

    if (devices.length === 0) {
      return {
        result: {
          stepId: step.id,
          kind: 'remote_check',
          status: 'skipped',
          summary: '无匹配目标设备',
          durationMs: Math.max(0, deps.now() - started),
        },
      }
    }

    const outputs = await Promise.all(
      devices.map(async deviceId => {
        try {
          const res = await execCheckOnDevice(
            deps,
            bot,
            deviceId,
            step.command,
            step.timeoutMs,
            signal,
          )
          return {
            deviceId,
            exitCode: res.exitCode,
            stdout: res.stdout.slice(0, 2000),
            stderr: res.stderr.slice(0, 1000),
          }
        } catch (err) {
          return {
            deviceId,
            exitCode: 1,
            error: err instanceof Error ? err.message : String(err),
          }
        }
      }),
    )

    const anyError = outputs.some(o => o.error !== undefined || o.exitCode !== 0)
    const summary = outputs
      .map(o =>
        o.error !== undefined
          ? `${o.deviceId}: error(${o.error})`
          : `${o.deviceId}: exit=${String(o.exitCode)} ${(o.stdout ?? '').trim().slice(0, 160)}`.trim(),
      )
      .join(' | ')

    return {
      result: {
        stepId: step.id,
        kind: 'remote_check',
        status: anyError ? 'failed' : 'ok',
        summary: summary.slice(0, 4000),
        outputs,
        durationMs: Math.max(0, deps.now() - started),
      },
    }
  }

  if (step.kind === 'dispatch_task') {
    const shouldAwait =
      step.awaitCompletion === true ||
      (flow.createdBy === 'cron_migration' &&
        step.mode === 'readonly_scout' &&
        step.awaitCompletion !== false)
    const expectsFindings =
      step.mode === 'readonly_scout' && shouldAwait && flow.approvalPolicy?.mode !== 'report_only'
    const basePrompt = interpolateFlowTemplate(step.promptTemplate, prevById, triggerContext)
    const prompt =
      expectsFindings && !hasFindingOutputProtocol(basePrompt)
        ? `${basePrompt.trimEnd()}\n\n${buildFindingOutputProtocol(step.engine)}`
        : basePrompt
    const targets: Array<{ deviceId: string; projectPath: string }> = []
    if (typeof step.target === 'object') {
      const projects =
        step.target.projectPath !== undefined
          ? [step.target.projectPath]
          : deps.listDeviceProjects?.(step.target.deviceId) ?? []
      for (const p of projects) targets.push({ deviceId: step.target.deviceId, projectPath: p })
    } else {
      const devices = resolveTargetDevices(deps, step.target)
      const selectedDevices =
        step.target === 'any_device' && devices.length > 0
          ? [devices.includes(deps.selfDeviceId) ? deps.selfDeviceId : devices[0]!]
          : devices
      for (const d of selectedDevices) {
        for (const p of deps.listDeviceProjects?.(d) ?? []) {
          targets.push({ deviceId: d, projectPath: p })
        }
      }
    }

    if (targets.length === 0) {
      return {
        result: {
          stepId: step.id,
          kind: 'dispatch_task',
          status: 'skipped',
          summary: '无匹配目标项目，跳过任务派发',
          durationMs: Math.max(0, deps.now() - started),
        },
      }
    }

    const shouldAutoRecycle =
      step.autoRecycleWorktree !== undefined
        ? step.autoRecycleWorktree
        : step.mode === 'readonly_scout'
    const cronActionMode: 'plan' | 'report_only' | 'task' =
      step.mode === 'worktree_task'
        ? 'task'
        : flow.approvalPolicy?.mode === 'report_only'
          ? 'report_only'
          : 'plan'
    const effectiveTaskIntent: TaskIntent =
      step.taskIntent ?? (step.mode === 'readonly_scout' ? 'explore' : 'execute')
    const recyclePolicy: TaskRecyclePolicy | undefined =
      step.autoRecycleWorktree === false
        ? 'manual'
        : shouldAutoRecycle
          ? shouldAwait
            ? 'on_stage_done'
            : 'on_idle_grace'
          : effectiveTaskIntent !== 'execute' && shouldAwait
            ? 'on_stage_done'
            : undefined

    const collectedFindings: FlowStepFinding[] = []
    const findingParseFailures: FlowFindingParseFailure[] = []
    const runOne = async (t: { deviceId: string; projectPath: string }) => {
      try {
        let workspaceMode: 'auto' | 'worktree' = step.mode === 'worktree_task' ? 'worktree' : 'auto'
        if (workspaceMode === 'worktree' && t.deviceId === deps.selfDeviceId && deps.inspectProjectVcsKind !== undefined) {
          const vcsKind = await deps.inspectProjectVcsKind(t.projectPath).catch(() => null)
          if (vcsKind === 'non-git') workspaceMode = 'auto'
        }
        const created = await deps.dispatchTask({
          botId: bot.id,
          targetDeviceId: t.deviceId,
          projectPath: t.projectPath,
          title: `[Flow] ${flow.name} · ${step.id}`,
          prompt,
          engine: step.engine,
          ...(step.model !== undefined ? { model: step.model } : {}),
          workspaceMode,
          flowRunId: runId,
          ...(triggerOrigin !== undefined ? { triggerOrigin } : {}),
          ...(triggerContext?.sourceTrust !== undefined ? { sourceTrust: triggerContext.sourceTrust } : {}),
          ...(triggerContext?.taintSources !== undefined && triggerContext.taintSources.length > 0
            ? { taintSources: triggerContext.taintSources }
            : {}),
          ...(shouldAutoRecycle ? { autoRecycleWorktree: true, cronActionMode } : {}),
          taskIntent: effectiveTaskIntent,
          ...(recyclePolicy !== undefined ? { recyclePolicy } : {}),
        })
        if (shouldAwait && deps.waitForTaskCompletion !== undefined) {
          const waited = await deps.waitForTaskCompletion({
            deviceId: t.deviceId,
            chatId: created.chatId,
            timeoutMs: flow.guardrails.timeoutMs,
            signal,
          })
          if (waited.errorMessage !== undefined) {
            return {
              deviceId: t.deviceId,
              projectPath: t.projectPath,
              chatId: created.chatId,
              error: waited.errorMessage,
            }
          }
          if (waited.timedOut) {
            return {
              deviceId: t.deviceId,
              projectPath: t.projectPath,
              chatId: created.chatId,
              error: `子任务超时未收敛 (${created.chatId})`,
            }
          }
          if (waited.aborted) {
            return {
              deviceId: t.deviceId,
              projectPath: t.projectPath,
              chatId: created.chatId,
              error: `子任务已中止 (${created.chatId})`,
            }
          }
          const extracted = extractFindingsWithStatus(waited.finalAssistantText)
          if (extracted.status === 'parsed') {
            for (const f of extracted.findings) {
              collectedFindings.push({
                ...f,
                projectPath: t.projectPath,
                sourceChatId: created.chatId,
              })
            }
          } else if (
            expectsFindings &&
            (extracted.status === 'missing_block' || extracted.status === 'invalid_json')
          ) {
            findingParseFailures.push({
              stepId: step.id,
              deviceId: t.deviceId,
              projectPath: t.projectPath,
              chatId: created.chatId,
              status: extracted.status,
              reason: extracted.reason ?? '未解析出合法的 json-findings 结构化发现块',
              excerpt: waited.finalAssistantText.replace(/\s+/g, ' ').trim().slice(0, 240),
            })
          }
          return {
            deviceId: t.deviceId,
            projectPath: t.projectPath,
            chatId: created.chatId,
            ...(waited.finalAssistantText.length > 0
              ? { stdout: waited.finalAssistantText.slice(0, 2000) }
              : {}),
          }
        }
        return { deviceId: t.deviceId, projectPath: t.projectPath, chatId: created.chatId }
      } catch (err) {
        return {
          deviceId: t.deviceId,
          projectPath: t.projectPath,
          error: err instanceof Error ? err.message : String(err),
        }
      }
    }

    const outputs =
      step.parallel === true
        ? await Promise.all(targets.map(runOne))
        : await targets.reduce<Promise<Array<Awaited<ReturnType<typeof runOne>>>>>(
            async (accP, t) => {
              const acc = await accP
              acc.push(await runOne(t))
              return acc
            },
            Promise.resolve([]),
          )

    const anyFailed = outputs.some(o => o.error !== undefined)
    const summary = outputs
      .map(o =>
        o.error !== undefined
          ? `${o.deviceId}:${o.projectPath} 失败(${o.error})`
          : `${o.deviceId}:${o.projectPath} -> chat:${o.chatId}`,
      )
      .join(' | ')

    return {
      result: {
        stepId: step.id,
        kind: 'dispatch_task',
        status: anyFailed ? 'failed' : 'ok',
        summary: summary.slice(0, 4000),
        outputs,
        durationMs: Math.max(0, deps.now() - started),
      },
      ...(collectedFindings.length > 0 ? { findings: collectedFindings } : {}),
      ...(findingParseFailures.length > 0 ? { findingParseFailures } : {}),
      ...guardMeta,
    }
  }

  const prompt = interpolateFlowTemplate(step.promptTemplate, prevById, triggerContext)
  const synth =
    deps.synthesize !== undefined
      ? await deps.synthesize({
          bot,
          flow,
          prompt,
          outputSchema: step.outputSchema,
          stepResults: allPrev,
        })
      : defaultSynthesizeFlow(flow, allPrev)

  return {
    result: {
      stepId: step.id,
      kind: 'bot_synthesize',
      status: 'ok',
      summary: synth.summary,
      durationMs: Math.max(0, deps.now() - started),
    },
    synth,
  }
}

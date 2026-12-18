import {
  DEFAULT_ENGINE, DEFAULT_FLOW_ATTENTION_GATE, ENGINE_NAMES, FLOW_EVENT_TRIGGERS, GITHUB_ISSUE_EVENTS,
  type EngineName, type FlowApprovalMode, type FlowEventTrigger,
  type FlowPublicWriteMode, type FlowStep, type FlowTrigger, type GitHubIssueEvent,
  type GitHubWorkflowRunConclusion, type GitHubWorkflowRunEvent,
  type ScenarioFlow, type ScenarioFlowUpsertInput, type SourceTrust,
} from '@starhive/protocol'
import { useState, type CSSProperties, type ReactNode } from 'react'

import { basename } from '../../copy'
import { Button } from '../../ui'
import {
  buildFlowApprovalPolicy,
  FlowAutoRepairGuardrailFields,
  initialGuardrailFormState,
  type AutoRepairGuardrailFormState,
} from './FlowAutoRepairGuardrailFields'
import { FlowWorkflowRunTriggerFields, type RepoSourceMode } from './FlowWorkflowRunTriggerFields'

export interface FlowEditorFormProps {
  hostDeviceId: string
  managedProjects?: readonly string[]
  initialFlow?: ScenarioFlow
  disabled?: boolean
  onSave: (flow: ScenarioFlowUpsertInput) => Promise<boolean>
  onCancel: () => void
}

type EditorTriggerKind = 'schedule' | 'github_issue' | 'github_workflow_run' | 'event'
type EditorStepKind = 'dispatch_task' | 'remote_check'
type IssueSourceMode = RepoSourceMode

const INPUT_STYLE: CSSProperties = {
  width: '100%', boxSizing: 'border-box', fontSize: 12, padding: '6px 8px', borderRadius: 6,
  border: '1px solid var(--line, rgba(255,255,255,0.14))', background: 'var(--bg, transparent)', color: 'var(--text, inherit)',
}
const LABEL_STYLE: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 11, minWidth: 0 }
const DEFAULT_SCOUT_PROMPT = '只读巡检目标项目近期变更、测试状态与潜在缺陷，仅在发现明确问题时输出 json-findings。'
const DEFAULT_ISSUE_PROMPT = '只读分诊 GitHub Issue：核验复现线索、定位受影响代码并输出结构化 json-findings；如需回复评论或贴标，仅生成 Staging Draft 供人工确认。'
const DEFAULT_WORKFLOW_RUN_PROMPT =
  '只读诊断主分支 CI/CD 失败：分析 Workflow「{{trigger.workflowName}}」(Run #{{trigger.runId}}) 的失败任务（{{trigger.failedJobs}}），定位根因并输出结构化 json-findings 与修复建议，不要直接修改代码。\n\n{{trigger.fencedText}}'
const DEFAULT_WORKFLOW_RUN_CONCLUSIONS: GitHubWorkflowRunConclusion[] = ['failure', 'timed_out']
const DEFAULT_WORKFLOW_RUN_EVENTS: GitHubWorkflowRunEvent[] = [
  'push',
  'workflow_dispatch',
  'schedule',
  'release',
]

function extractInitialStep(flow?: ScenarioFlow) {
  const first = flow?.steps[0]
  if (first?.kind === 'remote_check') {
    return { stepKind: 'remote_check' as EditorStepKind, projectPath: '', taskMode: 'readonly_scout' as const, engine: DEFAULT_ENGINE as EngineName, promptTemplate: DEFAULT_SCOUT_PROMPT, command: first.command }
  }
  if (first?.kind === 'dispatch_task') {
    const projectPath =
      typeof first.target === 'object' && 'projectPath' in first.target && first.target.projectPath !== undefined
        ? first.target.projectPath
        : ''
    return { stepKind: 'dispatch_task' as EditorStepKind, projectPath, taskMode: first.mode, engine: first.engine, promptTemplate: first.promptTemplate, command: '' }
  }
  return { stepKind: 'dispatch_task' as EditorStepKind, projectPath: '', taskMode: 'readonly_scout' as const, engine: DEFAULT_ENGINE as EngineName, promptTemplate: DEFAULT_SCOUT_PROMPT, command: '' }
}

/** Unified Flow 统一创建/编辑表单（适配 360px 抽屉宽度，支持定时 / GitHub Issue / 事件触发源与反注入安全策略）。 */
export function FlowEditorForm(props: FlowEditorFormProps): ReactNode {
  const { initialFlow, hostDeviceId, disabled } = props
  const managedProjects = props.managedProjects ?? []
  const initStep = extractInitialStep(initialFlow)
  const initTrigger = initialFlow?.trigger
  const initIssueSrc = initTrigger?.kind === 'github_issue' ? initTrigger.source : undefined
  const initWfSrc = initTrigger?.kind === 'github_workflow_run' ? initTrigger.source : undefined

  const [name, setName] = useState(initialFlow?.name ?? '')
  const [description, setDescription] = useState(initialFlow?.description ?? '')
  const [triggerKind, setTriggerKind] = useState<EditorTriggerKind>(
    initTrigger?.kind === 'github_issue'
      ? 'github_issue'
      : initTrigger?.kind === 'github_workflow_run'
        ? 'github_workflow_run'
        : initTrigger?.kind === 'event'
          ? 'event'
          : 'schedule',
  )
  const [cronExpr, setCronExpr] = useState(initTrigger?.kind === 'schedule' ? initTrigger.expr : '0 3 * * *')
  const [eventOn, setEventOn] = useState<FlowEventTrigger>(initTrigger?.kind === 'event' ? initTrigger.on : 'ci_failed')
  const [issueSourceMode, setIssueSourceMode] = useState<IssueSourceMode>(
    initIssueSrc !== undefined && 'owner' in initIssueSrc
      ? 'explicit'
      : managedProjects.length > 0 || (initIssueSrc !== undefined && 'projectPath' in initIssueSrc) ? 'project' : 'explicit',
  )
  const [issueProjectPath, setIssueProjectPath] = useState(
    initIssueSrc !== undefined && 'projectPath' in initIssueSrc ? initIssueSrc.projectPath : (managedProjects[0] ?? ''),
  )
  const [issueAccountId, setIssueAccountId] = useState(initIssueSrc !== undefined && 'accountId' in initIssueSrc ? initIssueSrc.accountId : '')
  const [issueOwner, setIssueOwner] = useState(initIssueSrc !== undefined && 'owner' in initIssueSrc ? initIssueSrc.owner : '')
  const [issueRepo, setIssueRepo] = useState(initIssueSrc !== undefined && 'repo' in initIssueSrc ? initIssueSrc.repo : '')
  const [issueEvents, setIssueEvents] = useState<GitHubIssueEvent[]>(
    initTrigger?.kind === 'github_issue' ? [...initTrigger.events] : ['opened', 'labeled'],
  )
  const [issueLabels, setIssueLabels] = useState(
    initTrigger?.kind === 'github_issue' ? (initTrigger.labelFilter ?? []).join(', ') : '',
  )
  const [requireMaintainerLabel, setRequireMaintainerLabel] = useState(
    initTrigger?.kind === 'github_issue' ? initTrigger.requireMaintainerLabel === true : false,
  )
  const [includeComments, setIncludeComments] = useState(
    initTrigger?.kind === 'github_issue' ? initTrigger.includeComments !== false : true,
  )
  const [pollIntervalSec, setPollIntervalSec] = useState(
    initTrigger?.kind === 'github_issue' ? String(initTrigger.pollIntervalSec ?? 120) : '120',
  )
  const [wfSourceMode, setWfSourceMode] = useState<RepoSourceMode>(
    initWfSrc !== undefined && 'owner' in initWfSrc
      ? 'explicit'
      : managedProjects.length > 0 || (initWfSrc !== undefined && 'projectPath' in initWfSrc) ? 'project' : 'explicit',
  )
  const [wfProjectPath, setWfProjectPath] = useState(
    initWfSrc !== undefined && 'projectPath' in initWfSrc ? initWfSrc.projectPath : (managedProjects[0] ?? ''),
  )
  const [wfAccountId, setWfAccountId] = useState(initWfSrc !== undefined && 'accountId' in initWfSrc ? initWfSrc.accountId : '')
  const [wfOwner, setWfOwner] = useState(initWfSrc !== undefined && 'owner' in initWfSrc ? initWfSrc.owner : '')
  const [wfRepo, setWfRepo] = useState(initWfSrc !== undefined && 'repo' in initWfSrc ? initWfSrc.repo : '')
  const [wfBranches, setWfBranches] = useState(
    initTrigger?.kind === 'github_workflow_run' ? initTrigger.branches.join(', ') : 'master, main',
  )
  const [wfWorkflows, setWfWorkflows] = useState(
    initTrigger?.kind === 'github_workflow_run' ? (initTrigger.workflows ?? []).join(', ') : '',
  )
  const [wfConclusions, setWfConclusions] = useState<GitHubWorkflowRunConclusion[]>(
    initTrigger?.kind === 'github_workflow_run' ? [...initTrigger.conclusions] : [...DEFAULT_WORKFLOW_RUN_CONCLUSIONS],
  )
  const [wfEvents, setWfEvents] = useState<GitHubWorkflowRunEvent[]>(
    initTrigger?.kind === 'github_workflow_run' ? [...initTrigger.events] : [...DEFAULT_WORKFLOW_RUN_EVENTS],
  )
  const [wfPollIntervalSec, setWfPollIntervalSec] = useState(
    initTrigger?.kind === 'github_workflow_run' ? String(initTrigger.pollIntervalSec) : '180',
  )
  const [wfAutoRerunEnabled, setWfAutoRerunEnabled] = useState(
    initTrigger?.kind === 'github_workflow_run' ? initTrigger.autoRerunTransient?.enabled === true : false,
  )
  const [wfMaxRetriesPerRun, setWfMaxRetriesPerRun] = useState(
    initTrigger?.kind === 'github_workflow_run' ? String(initTrigger.autoRerunTransient?.maxRetriesPerRun ?? 1) : '1',
  )
  const [stepKind, setStepKind] = useState<EditorStepKind>(initStep.stepKind)
  const [projectPath, setProjectPath] = useState(initStep.projectPath || (managedProjects[0] ?? ''))
  const [taskMode, setTaskMode] = useState<'readonly_scout' | 'worktree_task'>(initStep.taskMode)
  const [engine, setEngine] = useState<EngineName>(initStep.engine)
  const [promptTemplate, setPromptTemplate] = useState(initStep.promptTemplate)
  const [command, setCommand] = useState(initStep.command)
  const [sourceTrust, setSourceTrust] = useState<SourceTrust>(initialFlow?.sourceTrust ?? 'trusted')
  const [approvalMode, setApprovalMode] = useState<FlowApprovalMode>(initialFlow?.approvalPolicy?.mode ?? 'manual')
  const [publicWriteMode, setPublicWriteMode] = useState<FlowPublicWriteMode>(
    initialFlow?.approvalPolicy?.publicWriteMode ?? 'draft_for_approval',
  )
  const [guardrails, setGuardrails] = useState<AutoRepairGuardrailFormState>(() =>
    initialGuardrailFormState(initialFlow?.approvalPolicy),
  )
  const [saving, setSaving] = useState(false)

  const applyPreset = (
    preset: 'daily_scout' | 'github_issue' | 'github_workflow_run' | 'shell_check',
  ): void => {
    if (preset === 'daily_scout') {
      setName('每日代码巡检'); setTriggerKind('schedule'); setCronExpr('0 3 * * *')
      setStepKind('dispatch_task'); setTaskMode('readonly_scout'); setPromptTemplate(DEFAULT_SCOUT_PROMPT); setSourceTrust('trusted'); setApprovalMode('manual')
      return
    }
    if (preset === 'github_issue') {
      setName('GitHub Issue 自动分诊'); setTriggerKind('github_issue'); setIssueEvents(['opened', 'labeled'])
      setRequireMaintainerLabel(false); setIncludeComments(true); setPollIntervalSec('120')
      setStepKind('dispatch_task'); setTaskMode('readonly_scout'); setPromptTemplate(DEFAULT_ISSUE_PROMPT)
      setSourceTrust('untrusted'); setApprovalMode('manual'); setPublicWriteMode('draft_for_approval')
      return
    }
    if (preset === 'github_workflow_run') {
      setName('主分支 CI/CD 监控'); setTriggerKind('github_workflow_run')
      setWfBranches('master, main'); setWfWorkflows('CI, Release')
      setWfConclusions([...DEFAULT_WORKFLOW_RUN_CONCLUSIONS])
      setWfEvents([...DEFAULT_WORKFLOW_RUN_EVENTS])
      setWfPollIntervalSec('180'); setWfAutoRerunEnabled(false); setWfMaxRetriesPerRun('1')
      setStepKind('dispatch_task'); setTaskMode('readonly_scout')
      setPromptTemplate(DEFAULT_WORKFLOW_RUN_PROMPT); setSourceTrust('trusted'); setApprovalMode('manual')
      return
    }
    setName('节点健康巡检'); setTriggerKind('schedule'); setCronExpr('*/15 * * * *')
    setStepKind('remote_check'); setCommand('df -h'); setSourceTrust('trusted'); setApprovalMode('report_only')
  }

  const toggleIssueEvent = (ev: GitHubIssueEvent): void => {
    setIssueEvents(prev => (prev.includes(ev) ? (prev.length > 1 ? prev.filter(i => i !== ev) : prev) : [...prev, ev]))
  }

  const toggleWfConclusion = (c: GitHubWorkflowRunConclusion): void => {
    setWfConclusions(prev => (prev.includes(c) ? (prev.length > 1 ? prev.filter(i => i !== c) : prev) : [...prev, c]))
  }

  const toggleWfEvent = (ev: GitHubWorkflowRunEvent): void => {
    setWfEvents(prev => (prev.includes(ev) ? (prev.length > 1 ? prev.filter(i => i !== ev) : prev) : [...prev, ev]))
  }

  const canSubmit = (() => {
    if (!name.trim()) return false
    if (triggerKind === 'schedule' && !cronExpr.trim()) return false
    if (triggerKind === 'github_issue') {
      if (issueEvents.length === 0) return false
      if (issueSourceMode === 'project' && !issueProjectPath.trim()) return false
      if (issueSourceMode === 'explicit' && (!issueAccountId.trim() || !issueOwner.trim() || !issueRepo.trim())) return false
    }
    if (triggerKind === 'github_workflow_run') {
      const parsedBranches = wfBranches.split(/[,，]/).map(s => s.trim()).filter(Boolean)
      if (parsedBranches.length === 0 || wfConclusions.length === 0 || wfEvents.length === 0) return false
      if (wfSourceMode === 'project' && !wfProjectPath.trim()) return false
      if (wfSourceMode === 'explicit' && (!wfAccountId.trim() || !wfOwner.trim() || !wfRepo.trim())) return false
    }
    return stepKind === 'remote_check' ? command.trim().length > 0 : promptTemplate.trim().length > 0
  })()

  const handleSubmit = async (): Promise<void> => {
    if (!canSubmit || saving) return
    let trigger: FlowTrigger
    if (initialFlow?.trigger.kind === 'metric_threshold' && triggerKind === 'schedule') {
      trigger = initialFlow.trigger
    } else if (triggerKind === 'github_issue') {
      const parsedLabels = issueLabels.split(/[,，]/).map(s => s.trim()).filter(Boolean)
      const pollSec = Math.max(60, Math.min(3600, Number.parseInt(pollIntervalSec, 10) || 120))
      trigger = {
        kind: 'github_issue',
        source: issueSourceMode === 'project'
          ? { projectPath: issueProjectPath.trim(), deviceId: hostDeviceId }
          : { accountId: issueAccountId.trim(), owner: issueOwner.trim(), repo: issueRepo.trim() },
        events: issueEvents,
        ...(parsedLabels.length > 0 ? { labelFilter: parsedLabels } : {}),
        requireMaintainerLabel,
        includeComments,
        pollIntervalSec: pollSec,
      }
    } else if (triggerKind === 'github_workflow_run') {
      const parsedBranches = wfBranches.split(/[,，]/).map(s => s.trim()).filter(Boolean)
      const parsedWorkflows = wfWorkflows.split(/[,，]/).map(s => s.trim()).filter(Boolean)
      const pollSec = Math.max(60, Math.min(3600, Number.parseInt(wfPollIntervalSec, 10) || 180))
      const maxRetries = Math.max(1, Math.min(2, Number.parseInt(wfMaxRetriesPerRun, 10) || 1))
      const initWf = initialFlow?.trigger.kind === 'github_workflow_run' ? initialFlow.trigger : undefined
      trigger = {
        kind: 'github_workflow_run',
        source: wfSourceMode === 'project'
          ? { projectPath: wfProjectPath.trim(), deviceId: hostDeviceId }
          : { accountId: wfAccountId.trim(), owner: wfOwner.trim(), repo: wfRepo.trim() },
        branches: parsedBranches.length > 0 ? parsedBranches : ['master', 'main'],
        ...(parsedWorkflows.length > 0 ? { workflows: parsedWorkflows } : {}),
        conclusions: wfConclusions,
        events: wfEvents,
        pollIntervalSec: pollSec,
        includeFailedJobLogs: initWf?.includeFailedJobLogs ?? true,
        maxFailedJobs: initWf?.maxFailedJobs ?? 3,
        ...(wfAutoRerunEnabled
          ? {
              autoRerunTransient: {
                enabled: true,
                maxRetriesPerRun: maxRetries,
                cooldownSec: initWf?.autoRerunTransient?.cooldownSec ?? 300,
              },
            }
          : {}),
      }
    } else if (triggerKind === 'event') {
      trigger = { kind: 'event', on: eventOn }
    } else {
      trigger = { kind: 'schedule', expr: cronExpr.trim() || '0 3 * * *' }
    }

    const effectiveProject =
      triggerKind === 'github_issue' && issueSourceMode === 'project'
        ? issueProjectPath.trim()
        : triggerKind === 'github_workflow_run' && wfSourceMode === 'project'
          ? wfProjectPath.trim()
          : projectPath.trim()
    const isReadonlyTrigger = triggerKind === 'github_issue' || triggerKind === 'github_workflow_run'
    const steps: FlowStep[] = stepKind === 'remote_check'
      ? [
          { id: 'check-1', kind: 'remote_check', target: { deviceId: hostDeviceId }, command: command.trim() },
          { id: 'synth-1', kind: 'bot_synthesize', promptTemplate: '分析 {{prev.check-1.summary}}，仅异常时打扰用户。', outputSchema: 'report' },
        ]
      : [{
          id: 'step-1', kind: 'dispatch_task',
          target: { deviceId: hostDeviceId, ...(effectiveProject ? { projectPath: effectiveProject } : {}) },
          mode: isReadonlyTrigger ? 'readonly_scout' : taskMode,
          engine, promptTemplate: promptTemplate.trim(), awaitCompletion: true,
          autoRecycleWorktree: isReadonlyTrigger || taskMode === 'readonly_scout',
        }]

    const input: ScenarioFlowUpsertInput = {
      ...(initialFlow !== undefined ? { id: initialFlow.id } : {}),
      name: name.trim(),
      ...(description.trim() ? { description: description.trim() } : {}),
      enabled: initialFlow?.enabled ?? true,
      sourceTrust,
      trigger,
      ...(triggerKind === 'github_issue' ? { inputGuard: { allowAutoWriteOnUntrusted: false } } : {}),
      steps,
      approvalPolicy: buildFlowApprovalPolicy({
        approvalMode,
        isGithubIssue: triggerKind === 'github_issue',
        publicWriteMode,
        guardrails,
        ...(initialFlow?.approvalPolicy !== undefined ? { previousPolicy: initialFlow.approvalPolicy } : {}),
      }),
      attentionGate: initialFlow?.attentionGate ?? { ...DEFAULT_FLOW_ATTENTION_GATE },
      ...(initialFlow?.guardrails !== undefined ? { guardrails: initialFlow.guardrails } : {}),
      createdBy: initialFlow?.createdBy ?? 'user',
    }
    setSaving(true)
    try {
      if (await props.onSave(input)) props.onCancel()
    } finally {
      setSaving(false)
    }
  }

  return (
    <div
      data-testid="flow-create-form"
      style={{ border: '1px solid var(--line, rgba(255,255,255,0.14))', borderRadius: 8, padding: 10, display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 }}
    >
      <strong style={{ fontSize: 12 }}>{initialFlow ? `编辑 Flow · ${initialFlow.name}` : '新建 Unified Flow'}</strong>
      {!initialFlow ? (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }} data-testid="flow-presets">
          <Button disabled={disabled} data-testid="flow-preset-daily-scout" onClick={() => applyPreset('daily_scout')}>每日巡检</Button>
          <Button disabled={disabled} data-testid="flow-preset-github-issue" onClick={() => applyPreset('github_issue')}>GitHub Issue 分诊</Button>
          <Button disabled={disabled} data-testid="flow-preset-github-workflow-run" onClick={() => applyPreset('github_workflow_run')}>主分支 CI/CD 监控</Button>
          <Button disabled={disabled} data-testid="flow-preset-shell-check" onClick={() => applyPreset('shell_check')}>Shell 检查</Button>
        </div>
      ) : null}

      <label style={LABEL_STYLE}>
        <span>Flow 名称</span>
        <input type="text" style={INPUT_STYLE} placeholder="如：每日代码巡检 / GitHub Issue 分诊 / 主分支 CI/CD 监控" value={name} onChange={e => setName(e.target.value)} data-testid="flow-name-input" />
      </label>

      <label style={LABEL_STYLE}>
        <span>触发源类型</span>
        <select
          style={INPUT_STYLE} value={triggerKind} disabled={disabled} data-testid="flow-trigger-kind-select"
          onChange={e => {
            const next = e.target.value as EditorTriggerKind
            setTriggerKind(next)
            if (next === 'github_issue') {
              setStepKind('dispatch_task'); setTaskMode('readonly_scout')
              if (!initialFlow) setSourceTrust('untrusted')
              if (promptTemplate === DEFAULT_SCOUT_PROMPT || promptTemplate === DEFAULT_WORKFLOW_RUN_PROMPT) {
                setPromptTemplate(DEFAULT_ISSUE_PROMPT)
              }
            } else if (next === 'github_workflow_run') {
              setStepKind('dispatch_task'); setTaskMode('readonly_scout')
              if (!initialFlow) setSourceTrust('trusted')
              if (promptTemplate === DEFAULT_SCOUT_PROMPT || promptTemplate === DEFAULT_ISSUE_PROMPT) {
                setPromptTemplate(DEFAULT_WORKFLOW_RUN_PROMPT)
              }
            } else if (!initialFlow) {
              setSourceTrust('trusted')
            }
          }}
        >
          <option value="schedule">定时调度 (Cron)</option>
          <option value="github_issue">GitHub Issue 轮询 (ETag)</option>
          <option value="github_workflow_run">GitHub Actions CI/CD 轮询 (ETag)</option>
          <option value="event">系统事件触发</option>
        </select>
      </label>

      {triggerKind === 'schedule' ? (
        <label style={LABEL_STYLE}>
          <span>5 段 Cron 表达式</span>
          <input type="text" style={INPUT_STYLE} placeholder="0 3 * * *" value={cronExpr} onChange={e => setCronExpr(e.target.value)} data-testid="flow-cron-input" />
        </label>
      ) : null}

      {triggerKind === 'event' ? (
        <label style={LABEL_STYLE}>
          <span>触发事件</span>
          <select style={INPUT_STYLE} value={eventOn} onChange={e => setEventOn(e.target.value as FlowEventTrigger)} data-testid="flow-event-select">
            {FLOW_EVENT_TRIGGERS.map(ev => <option key={ev} value={ev}>{ev}</option>)}
          </select>
        </label>
      ) : null}

      {triggerKind === 'github_issue' ? (
        <div data-testid="flow-github-issue-config" style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: 8, borderRadius: 6, border: '1px solid var(--line, rgba(255,255,255,0.1))' }}>
          <div style={{ display: 'flex', gap: 8, fontSize: 11, flexWrap: 'wrap' }}>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <input type="radio" name="issue-source-mode" checked={issueSourceMode === 'project'} onChange={() => setIssueSourceMode('project')} />
              已注册项目
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <input type="radio" name="issue-source-mode" checked={issueSourceMode === 'explicit'} onChange={() => setIssueSourceMode('explicit')} data-testid="flow-issue-source-explicit" />
              显式仓库 (owner/repo)
            </label>
          </div>
          {issueSourceMode === 'project' ? (
            <label style={LABEL_STYLE}>
              <span>绑定项目路径</span>
              {managedProjects.length > 0 ? (
                <select style={INPUT_STYLE} value={issueProjectPath} onChange={e => setIssueProjectPath(e.target.value)} data-testid="flow-issue-project-select">
                  {managedProjects.map(p => <option key={p} value={p}>{basename(p)} ({p})</option>)}
                </select>
              ) : (
                <input type="text" style={INPUT_STYLE} placeholder="/path/to/repo" value={issueProjectPath} onChange={e => setIssueProjectPath(e.target.value)} data-testid="flow-issue-project-input" />
              )}
            </label>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <input type="text" style={INPUT_STYLE} placeholder="SCM Account ID（如：gh-main）" value={issueAccountId} onChange={e => setIssueAccountId(e.target.value)} data-testid="flow-issue-account-input" />
              <div style={{ display: 'flex', gap: 6 }}>
                <input type="text" style={INPUT_STYLE} placeholder="Owner" value={issueOwner} onChange={e => setIssueOwner(e.target.value)} data-testid="flow-issue-owner-input" />
                <input type="text" style={INPUT_STYLE} placeholder="Repo" value={issueRepo} onChange={e => setIssueRepo(e.target.value)} data-testid="flow-issue-repo-input" />
              </div>
            </div>
          )}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 11 }}>
            <span>监听事件</span>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
              {GITHUB_ISSUE_EVENTS.map(ev => (
                <label key={ev} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  <input type="checkbox" checked={issueEvents.includes(ev)} data-testid={`flow-issue-event-${ev}`} onChange={() => toggleIssueEvent(ev)} />
                  {ev}
                </label>
              ))}
            </div>
          </div>
          <label style={LABEL_STYLE}>
            <span>标签过滤（可选，逗号分隔）</span>
            <input type="text" style={INPUT_STYLE} placeholder="如：ai-triage, bug" value={issueLabels} onChange={e => setIssueLabels(e.target.value)} data-testid="flow-issue-labels-input" />
          </label>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, fontSize: 11 }}>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <input type="checkbox" checked={requireMaintainerLabel} onChange={e => setRequireMaintainerLabel(e.target.checked)} data-testid="flow-issue-maintainer-label" />
              仅认可维护者标签
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <input type="checkbox" checked={includeComments} onChange={e => setIncludeComments(e.target.checked)} />
              纳入评论上下文
            </label>
          </div>
          <label style={LABEL_STYLE}>
            <span>ETag 轮询间隔（秒，≥ 60）</span>
            <input type="number" min={60} max={3600} style={INPUT_STYLE} value={pollIntervalSec} onChange={e => setPollIntervalSec(e.target.value)} data-testid="flow-issue-poll-input" />
          </label>
          <label style={LABEL_STYLE}>
            <span>公开写回模式（Magpie Staging Draft）</span>
            <select style={INPUT_STYLE} value={publicWriteMode} onChange={e => setPublicWriteMode(e.target.value as FlowPublicWriteMode)} data-testid="flow-public-write-mode">
              <option value="draft_for_approval">Staging Draft · 人工勾选确认后写回</option>
              <option value="disabled">禁止生成公开写回草稿</option>
            </select>
          </label>
        </div>
      ) : null}

      <label style={LABEL_STYLE}>
        <span>来源信任级别（SourceTrust）</span>
        <select
          style={INPUT_STYLE}
          value={sourceTrust}
          disabled={disabled}
          onChange={e => setSourceTrust(e.target.value as SourceTrust)}
          data-testid="flow-source-trust-select"
        >
          <option value="trusted">可信来源 · 常规放行 (trusted)</option>
          <option value="untrusted">外部不可信 · 隔离只读分诊 (untrusted)</option>
        </select>
      </label>
      {sourceTrust === 'untrusted' ? (
        <div
          data-testid="flow-untrusted-hint"
          style={{ fontSize: 11, opacity: 0.78, lineHeight: 1.45, color: 'var(--warn, #e5a93c)' }}
        >
          外部隔离态：untrusted 来源强制只读分诊并人工审阅，禁止一键按推荐确认与自动公开写回。
        </div>
      ) : null}

      {triggerKind === 'github_workflow_run' ? (
        <FlowWorkflowRunTriggerFields
          managedProjects={managedProjects}
          sourceMode={wfSourceMode}
          onSourceModeChange={setWfSourceMode}
          projectPath={wfProjectPath}
          onProjectPathChange={setWfProjectPath}
          accountId={wfAccountId}
          onAccountIdChange={setWfAccountId}
          owner={wfOwner}
          onOwnerChange={setWfOwner}
          repo={wfRepo}
          onRepoChange={setWfRepo}
          branches={wfBranches}
          onBranchesChange={setWfBranches}
          workflows={wfWorkflows}
          onWorkflowsChange={setWfWorkflows}
          conclusions={wfConclusions}
          onToggleConclusion={toggleWfConclusion}
          events={wfEvents}
          onToggleEvent={toggleWfEvent}
          pollIntervalSec={wfPollIntervalSec}
          onPollIntervalSecChange={setWfPollIntervalSec}
          autoRerunEnabled={wfAutoRerunEnabled}
          onAutoRerunEnabledChange={setWfAutoRerunEnabled}
          maxRetriesPerRun={wfMaxRetriesPerRun}
          onMaxRetriesPerRunChange={setWfMaxRetriesPerRun}
          inputStyle={INPUT_STYLE}
          labelStyle={LABEL_STYLE}
        />
      ) : null}

      {triggerKind !== 'github_issue' && triggerKind !== 'github_workflow_run' ? (
        <label style={LABEL_STYLE}>
          <span>执行方式</span>
          <select style={INPUT_STYLE} value={stepKind} onChange={e => setStepKind(e.target.value as EditorStepKind)} data-testid="flow-step-kind-select">
            <option value="dispatch_task">AI 调研 / 执行任务 (dispatch_task)</option>
            <option value="remote_check">Shell 巡检 + Bot 汇总 (remote_check)</option>
          </select>
        </label>
      ) : null}

      {stepKind === 'remote_check' ? (
        <label style={LABEL_STYLE}>
          <span>巡检 Shell 命令</span>
          <input type="text" style={INPUT_STYLE} placeholder="如：df -h" value={command} onChange={e => setCommand(e.target.value)} data-testid="flow-cmd-input" />
        </label>
      ) : (
        <>
          {triggerKind !== 'github_issue' && triggerKind !== 'github_workflow_run' && managedProjects.length > 0 ? (
            <label style={LABEL_STYLE}>
              <span>目标项目（可选）</span>
              <select style={INPUT_STYLE} value={projectPath} onChange={e => setProjectPath(e.target.value)} data-testid="flow-project-select">
                <option value="">设备全局</option>
                {managedProjects.map(p => <option key={p} value={p}>{basename(p)}</option>)}
              </select>
            </label>
          ) : null}
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <label style={{ ...LABEL_STYLE, flex: 1, minWidth: 120 }}>
              <span>执行引擎</span>
              <select style={INPUT_STYLE} value={engine} onChange={e => setEngine(e.target.value as EngineName)} data-testid="flow-engine-select">
                {ENGINE_NAMES.map(eng => <option key={eng} value={eng}>{eng}</option>)}
              </select>
            </label>
            <label style={{ ...LABEL_STYLE, flex: 1, minWidth: 120 }}>
              <span>审批策略</span>
              <select style={INPUT_STYLE} value={approvalMode} onChange={e => setApprovalMode(e.target.value as FlowApprovalMode)} data-testid="flow-approval-mode-select">
                <option value="manual">人工审批 (Plan Task)</option>
                <option value="report_only">仅汇报</option>
                <option value="auto_if_trusted">可信来源自动派发 (trusted)</option>
              </select>
            </label>
          </div>
          {approvalMode === 'auto_if_trusted' ? (
            <FlowAutoRepairGuardrailFields
              maxAutoMergeFiles={guardrails.maxAutoMergeFiles}
              onMaxAutoMergeFilesChange={v => setGuardrails(prev => ({ ...prev, maxAutoMergeFiles: v }))}
              maxAutoMergeDiffLines={guardrails.maxAutoMergeDiffLines}
              onMaxAutoMergeDiffLinesChange={v => setGuardrails(prev => ({ ...prev, maxAutoMergeDiffLines: v }))}
              maxConsecutiveAutoRepairs={guardrails.maxConsecutiveAutoRepairs}
              onMaxConsecutiveAutoRepairsChange={v => setGuardrails(prev => ({ ...prev, maxConsecutiveAutoRepairs: v }))}
              signatureCooldownHours={guardrails.signatureCooldownHours}
              onSignatureCooldownHoursChange={v => setGuardrails(prev => ({ ...prev, signatureCooldownHours: v }))}
              maxAutoDispatchesPerDay={guardrails.maxAutoDispatchesPerDay}
              onMaxAutoDispatchesPerDayChange={v => setGuardrails(prev => ({ ...prev, maxAutoDispatchesPerDay: v }))}
              isWorkflowRun={triggerKind === 'github_workflow_run'}
              {...(disabled !== undefined ? { disabled } : {})}
              inputStyle={INPUT_STYLE}
              labelStyle={LABEL_STYLE}
            />
          ) : null}
          <label style={LABEL_STYLE}>
            <span>任务提示词模板</span>
            <textarea style={{ ...INPUT_STYLE, resize: 'vertical' }} rows={3} value={promptTemplate} onChange={e => setPromptTemplate(e.target.value)} data-testid="flow-prompt-input" />
          </label>
        </>
      )}

      <label style={LABEL_STYLE}>
        <span>备注说明（可选）</span>
        <input type="text" style={INPUT_STYLE} placeholder="简述该 Flow 的目标与边界…" value={description} onChange={e => setDescription(e.target.value)} />
      </label>

      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
        <Button disabled={saving} onClick={props.onCancel}>取消</Button>
        <Button variant="primary" disabled={disabled || saving || !canSubmit} onClick={() => void handleSubmit()} data-testid="flow-save-btn">
          {saving ? '保存中…' : initialFlow ? '保存修改' : '保存并启用'}
        </Button>
      </div>
    </div>
  )
}

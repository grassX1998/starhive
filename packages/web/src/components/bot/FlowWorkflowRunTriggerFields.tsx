import {
  GITHUB_WORKFLOW_RUN_CONCLUSIONS,
  GITHUB_WORKFLOW_RUN_EVENTS,
  type GitHubWorkflowRunConclusion,
  type GitHubWorkflowRunEvent,
} from '@starhive/protocol'
import type { CSSProperties, ReactNode } from 'react'

import { basename } from '../../copy'

export type RepoSourceMode = 'project' | 'explicit'

export interface FlowWorkflowRunTriggerFieldsProps {
  managedProjects: readonly string[]
  sourceMode: RepoSourceMode
  onSourceModeChange: (mode: RepoSourceMode) => void
  projectPath: string
  onProjectPathChange: (value: string) => void
  accountId: string
  onAccountIdChange: (value: string) => void
  owner: string
  onOwnerChange: (value: string) => void
  repo: string
  onRepoChange: (value: string) => void
  branches: string
  onBranchesChange: (value: string) => void
  workflows: string
  onWorkflowsChange: (value: string) => void
  conclusions: readonly GitHubWorkflowRunConclusion[]
  onToggleConclusion: (conclusion: GitHubWorkflowRunConclusion) => void
  events: readonly GitHubWorkflowRunEvent[]
  onToggleEvent: (event: GitHubWorkflowRunEvent) => void
  pollIntervalSec: string
  onPollIntervalSecChange: (value: string) => void
  autoRerunEnabled: boolean
  onAutoRerunEnabledChange: (enabled: boolean) => void
  maxRetriesPerRun: string
  onMaxRetriesPerRunChange: (value: string) => void
  inputStyle: CSSProperties
  labelStyle: CSSProperties
}

export function FlowWorkflowRunTriggerFields(
  props: FlowWorkflowRunTriggerFieldsProps,
): ReactNode {
  const { inputStyle, labelStyle, managedProjects } = props

  return (
    <div
      data-testid="flow-github-workflow-run-config"
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        padding: 8,
        borderRadius: 6,
        border: '1px solid var(--line, rgba(255,255,255,0.1))',
      }}
    >
      <div style={{ display: 'flex', gap: 8, fontSize: 11, flexWrap: 'wrap' }}>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          <input
            type="radio"
            name="workflow-run-source-mode"
            checked={props.sourceMode === 'project'}
            onChange={() => props.onSourceModeChange('project')}
            data-testid="flow-workflow-source-project"
          />
          已注册项目
        </label>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          <input
            type="radio"
            name="workflow-run-source-mode"
            checked={props.sourceMode === 'explicit'}
            onChange={() => props.onSourceModeChange('explicit')}
            data-testid="flow-workflow-source-explicit"
          />
          显式仓库 (owner/repo)
        </label>
      </div>

      {props.sourceMode === 'project' ? (
        <label style={labelStyle}>
          <span>绑定项目路径</span>
          {managedProjects.length > 0 ? (
            <select
              style={inputStyle}
              value={props.projectPath}
              onChange={e => props.onProjectPathChange(e.target.value)}
              data-testid="flow-workflow-project-select"
            >
              {managedProjects.map(p => (
                <option key={p} value={p}>
                  {basename(p)} ({p})
                </option>
              ))}
            </select>
          ) : (
            <input
              type="text"
              style={inputStyle}
              placeholder="/path/to/repo"
              value={props.projectPath}
              onChange={e => props.onProjectPathChange(e.target.value)}
              data-testid="flow-workflow-project-input"
            />
          )}
        </label>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <input
            type="text"
            style={inputStyle}
            placeholder="SCM Account ID（如：gh-main）"
            value={props.accountId}
            onChange={e => props.onAccountIdChange(e.target.value)}
            data-testid="flow-workflow-account-input"
          />
          <div style={{ display: 'flex', gap: 6 }}>
            <input
              type="text"
              style={inputStyle}
              placeholder="Owner"
              value={props.owner}
              onChange={e => props.onOwnerChange(e.target.value)}
              data-testid="flow-workflow-owner-input"
            />
            <input
              type="text"
              style={inputStyle}
              placeholder="Repo"
              value={props.repo}
              onChange={e => props.onRepoChange(e.target.value)}
              data-testid="flow-workflow-repo-input"
            />
          </div>
        </div>
      )}

      <label style={labelStyle}>
        <span>目标分支（逗号分隔，必填）</span>
        <input
          type="text"
          style={inputStyle}
          placeholder="如：master, main"
          value={props.branches}
          onChange={e => props.onBranchesChange(e.target.value)}
          data-testid="flow-workflow-branches-input"
        />
      </label>

      <label style={labelStyle}>
        <span>Workflow 过滤（可选，逗号分隔）</span>
        <input
          type="text"
          style={inputStyle}
          placeholder="如：CI, Release（留空监控全部 Workflow）"
          value={props.workflows}
          onChange={e => props.onWorkflowsChange(e.target.value)}
          data-testid="flow-workflow-workflows-input"
        />
      </label>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 11 }}>
        <span>触发结论</span>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
          {GITHUB_WORKFLOW_RUN_CONCLUSIONS.map(c => (
            <label key={c} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <input
                type="checkbox"
                checked={props.conclusions.includes(c)}
                data-testid={`flow-workflow-conclusion-${c}`}
                onChange={() => props.onToggleConclusion(c)}
              />
              {c}
            </label>
          ))}
        </div>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 11 }}>
        <span>触发事件（默认排除 pull_request）</span>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
          {GITHUB_WORKFLOW_RUN_EVENTS.map(ev => (
            <label key={ev} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <input
                type="checkbox"
                checked={props.events.includes(ev)}
                data-testid={`flow-workflow-event-${ev}`}
                onChange={() => props.onToggleEvent(ev)}
              />
              {ev}
            </label>
          ))}
        </div>
      </div>

      <label style={labelStyle}>
        <span>ETag 轮询间隔（秒，60~3600）</span>
        <input
          type="number"
          min={60}
          max={3600}
          style={inputStyle}
          value={props.pollIntervalSec}
          onChange={e => props.onPollIntervalSecChange(e.target.value)}
          data-testid="flow-workflow-poll-input"
        />
      </label>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 11 }}>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <input
            type="checkbox"
            checked={props.autoRerunEnabled}
            onChange={e => props.onAutoRerunEnabledChange(e.target.checked)}
            data-testid="flow-workflow-auto-rerun-toggle"
          />
          <span>瞬态基础设施故障自动重跑（需 PAT Actions: Read and write）</span>
        </label>
        {props.autoRerunEnabled ? (
          <label style={labelStyle}>
            <span>单次 Run 最大自动重跑次数（1~2）</span>
            <input
              type="number"
              min={1}
              max={2}
              style={inputStyle}
              value={props.maxRetriesPerRun}
              onChange={e => props.onMaxRetriesPerRunChange(e.target.value)}
              data-testid="flow-workflow-max-retries-input"
            />
          </label>
        ) : null}
      </div>

      <div style={{ fontSize: 11, opacity: 0.76, lineHeight: 1.45 }}>
        只读监控需 PAT 权限 Actions: Read-only；开启自动重跑需 Actions: Read and write（缺权限或超限时自动降级为只读诊断）。配合下方「T0 信任自动派发」可开启主分支 CI 0 确认自迭代，并受高危路径、Blast Radius 体量红线与连续修复熔断器保护。
      </div>
    </div>
  )
}

import type { FlowStepResult } from '@starhive/protocol'

import { fenceUntrustedContent } from '../shared/untrustedFence.js'
import type { FlowTrustContext } from './trustGuard.js'

const TRIGGER_VAR_RE =
  /\{\{\s*trigger\.(fencedText|issue|issueNumber|ownerRepo|issueUrl|eventKind|workflowRun|runId|runNumber|runAttempt|workflowName|workflowPath|branch|headSha|event|conclusion|failureClass|failedJobs|htmlUrl)\s*\}\}/g

/**
 * 渲染 Flow 步骤 Prompt 模板：
 * - 支持 `{{prev.<stepId>.summary}}`（自动用随机 Nonce 围栏包裹上游输出）；
 * - 支持 `github_issue` 与 `github_workflow_run` 触发器变量注入；
 * - 若模板未显式引用 `fencedText`（或其别名 `issue` / `workflowRun`），自动在末尾追加围栏文本。
 */
export function interpolateFlowTemplate(
  template: string,
  prevById: ReadonlyMap<string, FlowStepResult>,
  triggerContext?: FlowTrustContext,
): string {
  let out = template.replace(/\{\{\s*prev\.([a-zA-Z0-9_-]+)\.summary\s*\}\}/g, (_m, stepId: string) => {
    const found = prevById.get(stepId)
    if (found === undefined) return `(missing step ${stepId})`
    return fenceUntrustedContent(found.summary, {
      source: 'flow_output',
      label: stepId,
      maxChars: 4000,
    })
  })

  const payload = triggerContext?.triggerPayload
  if (payload === undefined) return out

  let embeddedFenced = false
  out = out.replace(TRIGGER_VAR_RE, (_m, key: string) => {
    if (key === 'fencedText') {
      embeddedFenced = true
      return payload.fencedText
    }
    if (key === 'ownerRepo') return payload.ownerRepo

    if (payload.kind === 'github_issue') {
      if (key === 'issue') {
        embeddedFenced = true
        return payload.fencedText
      }
      if (key === 'issueNumber') return `#${String(payload.issueNumber)}`
      if (key === 'issueUrl') return payload.issueUrl ?? ''
      if (key === 'eventKind') return payload.eventKind ?? ''
      return ''
    }

    if (key === 'workflowRun') {
      embeddedFenced = true
      return payload.fencedText
    }
    if (key === 'runId') return String(payload.runId)
    if (key === 'runNumber') return String(payload.runNumber)
    if (key === 'runAttempt') return String(payload.runAttempt)
    if (key === 'workflowName') return payload.workflowName
    if (key === 'workflowPath') return payload.workflowPath ?? ''
    if (key === 'branch') return payload.branch
    if (key === 'headSha') return payload.headSha
    if (key === 'event') return payload.event
    if (key === 'conclusion') return payload.conclusion
    if (key === 'failureClass') return payload.failureClass
    if (key === 'failedJobs') return payload.failedJobs
    if (key === 'htmlUrl') return payload.htmlUrl ?? ''
    return ''
  })

  if (!embeddedFenced && payload.fencedText.length > 0) {
    out = `${out}\n\n${payload.fencedText}`
  }
  return out
}

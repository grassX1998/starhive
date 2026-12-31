import type { FlowStepResult } from '@starhive/protocol'

import {
  detectPromptInjectionSignals,
  fenceUntrustedContent,
  sanitizeUntrustedText,
} from '../shared/untrustedFence.js'
import type { FlowTrustContext } from './trustGuard.js'

const TRIGGER_VAR_RE =
  /\{\{\s*trigger\.(fencedText|issue|issueNumber|ownerRepo|issueUrl|eventKind|workflowRun|runId|runNumber|runAttempt|workflowName|workflowPath|branch|headSha|event|conclusion|failureClass|failedJobs|htmlUrl)\s*\}\}/g

function formatTriggerMetadata(
  key: string,
  raw: string | undefined,
  options: { maxChars?: number; alwaysFence?: boolean; source?: string } = {},
): string {
  if (raw === undefined || raw.length === 0) return ''
  const maxChars = options.maxChars ?? 300
  const shouldFence =
    options.alwaysFence === true ||
    /[\r\n]/.test(raw) ||
    detectPromptInjectionSignals(raw).length > 0
  if (shouldFence) {
    return fenceUntrustedContent(raw, {
      source: options.source ?? 'trigger_meta',
      label: `trigger.${key}`,
      singleLine: true,
      maxChars,
      stripMarkdownInjectionVectors: true,
      includeNotice: false,
    })
  }
  return sanitizeUntrustedText(raw, {
    singleLine: true,
    maxChars,
    stripMarkdownInjectionVectors: true,
  })
}

/**
 * 渲染 Flow 步骤 Prompt 模板：
 * - 支持 `{{prev.<stepId>.summary}}`（自动用随机 Nonce 围栏包裹上游输出）；
 * - 支持 `github_issue` 与 `github_workflow_run` 触发器变量注入（外部可控元数据自动清洗，含注入向量/换行及 `failedJobs` 强制随机 Nonce 围栏化）；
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
    if (key === 'ownerRepo') return formatTriggerMetadata(key, payload.ownerRepo, { maxChars: 200 })

    if (payload.kind === 'github_issue') {
      if (key === 'issue') {
        embeddedFenced = true
        return payload.fencedText
      }
      if (key === 'issueNumber') return `#${String(payload.issueNumber)}`
      if (key === 'issueUrl') return formatTriggerMetadata(key, payload.issueUrl, { maxChars: 400 })
      if (key === 'eventKind') return formatTriggerMetadata(key, payload.eventKind, { maxChars: 64 })
      return ''
    }

    if (key === 'workflowRun') {
      embeddedFenced = true
      return payload.fencedText
    }
    if (key === 'runId') return String(payload.runId)
    if (key === 'runNumber') return String(payload.runNumber)
    if (key === 'runAttempt') return String(payload.runAttempt)
    if (key === 'workflowName') return formatTriggerMetadata(key, payload.workflowName, { maxChars: 200 })
    if (key === 'workflowPath') return formatTriggerMetadata(key, payload.workflowPath, { maxChars: 300 })
    if (key === 'branch') return formatTriggerMetadata(key, payload.branch, { maxChars: 200 })
    if (key === 'headSha') return formatTriggerMetadata(key, payload.headSha, { maxChars: 64 })
    if (key === 'event') return formatTriggerMetadata(key, payload.event, { maxChars: 64 })
    if (key === 'conclusion') return formatTriggerMetadata(key, payload.conclusion, { maxChars: 64 })
    if (key === 'failureClass') return formatTriggerMetadata(key, payload.failureClass, { maxChars: 64 })
    if (key === 'failedJobs') {
      return formatTriggerMetadata(key, payload.failedJobs, {
        maxChars: 1000,
        alwaysFence: true,
        source: 'ci_log',
      })
    }
    if (key === 'htmlUrl') return formatTriggerMetadata(key, payload.htmlUrl, { maxChars: 400 })
    return ''
  })

  if (!embeddedFenced && payload.fencedText.length > 0) {
    out = `${out}\n\n${payload.fencedText}`
  }
  return out
}

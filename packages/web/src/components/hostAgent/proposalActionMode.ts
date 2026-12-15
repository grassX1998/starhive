import type { HostProposal } from '@starhive/protocol'

export type ProposalActionMode = 'append_memory' | 'device_task' | 'project_task'

/** 判定提案主执行动作模式（供卡片、面板、详情视图与快捷键统一复用）。 */
export function proposalActionMode(
  prop: Pick<HostProposal, 'applyAction' | 'scope'>,
): ProposalActionMode {
  if (prop.applyAction === 'append_memory') return 'append_memory'
  return prop.scope.kind === 'device' ? 'device_task' : 'project_task'
}

/** 构造「转交 Host 诊断」预填提示词，供设备级提案交由 Host Agent 分析诊断。 */
export function buildProposalHostAdvicePrompt(
  prop: Pick<HostProposal, 'id' | 'title' | 'category' | 'summary' | 'proposedPlan' | 'affectedFiles'>,
): string {
  const parts = [
    `请帮我诊断这条设备级提案「${prop.title}」（${prop.category}，ID: ${prop.id}），评估影响范围与下一步建议：`,
    `摘要：${prop.summary}`,
  ]
  if (prop.affectedFiles.length > 0) {
    parts.push(`涉及文件：${prop.affectedFiles.join(', ')}`)
  }
  const plan = prop.proposedPlan.trim()
  if (plan.length > 0) {
    parts.push(`拟定方案：${plan.slice(0, 400)}${plan.length > 400 ? '…' : ''}`)
  }
  return parts.join('\n')
}

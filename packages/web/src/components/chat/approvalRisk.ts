export type ApprovalRiskLevel = 'high' | 'medium' | 'low'

export const RISK_LABEL: Record<ApprovalRiskLevel, string> = {
  high: '高风险',
  medium: '中风险',
  low: '低风险',
}

const HIGH_RISK_CMD_RE =
  /\b(rm\s+-[^\s]*[rf]|sudo\b|mkfs\b|dd\s+if=|chmod\s+777\b|chown\b|kill\s+-9\b|shutdown\b|reboot\b|git\s+push\s+[^\n]*(--force|-f)\b|git\s+reset\s+--hard\b|drop\s+(table|database)\b|delete\s+from\b)\b|(\bcurl\b|\bwget\b)[^\n]*\|\s*(ba|z)?sh\b/i

export interface ApprovalRiskInput {
  kind?: string
  command?: string | undefined
  target?: string | undefined
  summary: string
}

/** 根据审批类型与命令/目标评估风险等级，辅助用户快速决策并拦截高危盲批。 */
export function classifyApprovalRisk(request: ApprovalRiskInput): ApprovalRiskLevel {
  const haystack = `${request.command ?? ''}\n${request.target ?? ''}\n${request.summary}`
  if (HIGH_RISK_CMD_RE.test(haystack)) return 'high'
  if ((request.kind === 'other' || request.kind === undefined) && request.command === undefined) {
    return 'low'
  }
  return 'medium'
}

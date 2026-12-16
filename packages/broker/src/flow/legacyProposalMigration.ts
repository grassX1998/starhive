/**
 * 存量 Flow 启动幂等自动迁移（3B 拍板）：
 * - 将 `promptTemplate` 中的旧 Proposal / `json-proposals` 沉淀指令直接切为 `json-findings` / Plan Task 规范；
 * - 将旧 `attentionGate.notifyWhen: 'on_anomaly_or_proposal'` 平滑迁移为 `'on_anomaly_or_finding'`；
 * - 将旧 `createdBy: 'session_review'` 迁移为 `'bot_conversation'`；
 * - 将旧 `bot_synthesize.outputSchema: 'proposals'` 迁移为 `'findings'`。
 * 全程纯函数、严格幂等：重复执行第二次保证 `changed: false`。
 */

const PROMPT_REPLACEMENTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/```json-proposals\b/gi, '```json-findings'],
  [/`json-proposals`/gi, '`json-findings`'],
  [/\bjson-proposals\b/gi, 'json-findings'],
  [/沉淀\s*Proposal/gi, '产出待审发现并转 Plan Task'],
  [/输出\s*Proposal/gi, '输出 json-findings 待审发现'],
  [/生成\s*Proposal/gi, '生成 json-findings 待审发现'],
  [/产出\s*Proposal/gi, '产出 json-findings 待审发现'],
  [/结构化\s*Proposal/gi, '结构化 json-findings 发现'],
  [/提案\s*JSON/gi, '发现 json-findings'],
]

export function migrateLegacyProposalPrompt(promptTemplate: string): {
  text: string
  changed: boolean
} {
  let next = promptTemplate
  for (const [pattern, replacement] of PROMPT_REPLACEMENTS) {
    next = next.replace(pattern, replacement)
  }
  return { text: next, changed: next !== promptTemplate }
}

export function normalizeLegacyFlowRecord(raw: unknown): {
  data: unknown
  changed: boolean
  flowId?: string
} {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { data: raw, changed: false }
  }
  const obj = raw as Record<string, unknown>
  let changed = false
  const next: Record<string, unknown> = { ...obj }

  if (next.createdBy === 'session_review') {
    next.createdBy = 'bot_conversation'
    changed = true
  }

  if (
    next.attentionGate !== null &&
    typeof next.attentionGate === 'object' &&
    !Array.isArray(next.attentionGate)
  ) {
    const gate = next.attentionGate as Record<string, unknown>
    if (gate.notifyWhen === 'on_anomaly_or_proposal') {
      next.attentionGate = { ...gate, notifyWhen: 'on_anomaly_or_finding' }
      changed = true
    }
  }

  if (Array.isArray(next.steps)) {
    let stepsChanged = false
    const nextSteps = next.steps.map(step => {
      if (step === null || typeof step !== 'object' || Array.isArray(step)) return step
      const s = step as Record<string, unknown>
      let stepDirty = false
      const updatedStep: Record<string, unknown> = { ...s }

      if (typeof updatedStep.promptTemplate === 'string') {
        const migratedPrompt = migrateLegacyProposalPrompt(updatedStep.promptTemplate)
        if (migratedPrompt.changed) {
          updatedStep.promptTemplate = migratedPrompt.text
          stepDirty = true
        }
      }
      if (updatedStep.kind === 'bot_synthesize' && updatedStep.outputSchema === 'proposals') {
        updatedStep.outputSchema = 'findings'
        stepDirty = true
      }

      if (stepDirty) {
        stepsChanged = true
        return updatedStep
      }
      return step
    })
    if (stepsChanged) {
      next.steps = nextSteps
      changed = true
    }
  }

  const flowId = typeof next.id === 'string' ? next.id : undefined
  return {
    data: changed ? next : raw,
    changed,
    ...(flowId !== undefined ? { flowId } : {}),
  }
}

export function normalizeLegacyBotFlowsRecord(raw: unknown): {
  data: unknown
  changed: boolean
  migratedFlowIds: string[]
} {
  if (Array.isArray(raw)) {
    let changed = false
    const migratedFlowIds: string[] = []
    const nextArr = raw.map(item => {
      const res = normalizeLegacyFlowRecord(item)
      if (res.changed) {
        changed = true
        if (res.flowId !== undefined) migratedFlowIds.push(res.flowId)
      }
      return res.data
    })
    return { data: changed ? nextArr : raw, changed, migratedFlowIds }
  }
  if (raw !== null && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>
    if (Array.isArray(obj.flows)) {
      let changed = false
      const migratedFlowIds: string[] = []
      const nextFlows = obj.flows.map(item => {
        const res = normalizeLegacyFlowRecord(item)
        if (res.changed) {
          changed = true
          if (res.flowId !== undefined) migratedFlowIds.push(res.flowId)
        }
        return res.data
      })
      return {
        data: changed ? { ...obj, flows: nextFlows } : raw,
        changed,
        migratedFlowIds,
      }
    }
  }
  return { data: raw, changed: false, migratedFlowIds: [] }
}

export async function runLegacyProposalFlowsMigration(input: {
  botIds: readonly string[]
  readRawNs2: (botId: string) => unknown
  readRawLocal: (botId: string) => unknown
  readNormalizedFlows: (botId: string) => import('@starhive/protocol').ScenarioFlow[]
  persistDefinitions: (botId: string, flows: import('@starhive/protocol').ScenarioFlow[]) => Promise<void>
}): Promise<{ migratedBotIds: string[]; migratedFlowIds: string[] }> {
  const migratedBotIds: string[] = []
  const migratedFlowIds: string[] = []
  const uniqueBotIds = [...new Set(input.botIds.filter(id => id.trim().length > 0))]

  for (const botId of uniqueBotIds) {
    let dirty = false
    const touchedIds = new Set<string>()
    for (const raw of [input.readRawNs2(botId), input.readRawLocal(botId)]) {
      if (raw === undefined) continue
      const res = normalizeLegacyBotFlowsRecord(raw)
      if (res.changed) {
        dirty = true
        for (const fid of res.migratedFlowIds) touchedIds.add(fid)
      }
    }
    if (!dirty) continue
    await input.persistDefinitions(botId, input.readNormalizedFlows(botId))
    migratedBotIds.push(botId)
    for (const fid of touchedIds) migratedFlowIds.push(fid)
  }

  return { migratedBotIds, migratedFlowIds }
}

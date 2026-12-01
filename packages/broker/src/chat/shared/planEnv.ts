import { homedir } from 'node:os'
import { join } from 'node:path'

export interface PlanEnvVars {
  STARHIVE_CHAT_ID: string
  STARHIVE_PLAN_DIR: string
  STARHIVE_PLAN_FILE: string
  STARHIVE_TASKS_FILE: string
}

/** 构造注入给引擎子进程的会话级计划存储环境变量。 */
export function buildPlanEnv(chatId: string, planDir: string | undefined): Partial<PlanEnvVars> {
  if (planDir === undefined || planDir.length === 0) return {}
  return {
    STARHIVE_CHAT_ID: chatId,
    STARHIVE_PLAN_DIR: planDir,
    STARHIVE_PLAN_FILE: join(planDir, 'plan.md'),
    STARHIVE_TASKS_FILE: join(planDir, 'tasks.md'),
  }
}

/** 解析 Antigravity 会话原生 artifact 目录（支持测试用 STARHIVE_AGY_BRAIN_ROOT 覆写）。 */
export function resolveAgyBrainDir(resumeId: string | undefined): string | undefined {
  if (resumeId === undefined || resumeId.length === 0) return undefined
  if (resumeId.includes('/') || resumeId.includes('\\') || resumeId.includes('..')) {
    return undefined
  }
  const brainRoot =
    process.env.STARHIVE_AGY_BRAIN_ROOT !== undefined &&
    process.env.STARHIVE_AGY_BRAIN_ROOT.length > 0
      ? process.env.STARHIVE_AGY_BRAIN_ROOT
      : join(homedir(), '.gemini', 'antigravity-cli', 'brain')
  return join(brainRoot, resumeId)
}

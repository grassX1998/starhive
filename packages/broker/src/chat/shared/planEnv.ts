import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'

export interface PlanEnvVars {
  STARHIVE_CHAT_ID: string
  STARHIVE_PLAN_DIR: string
  STARHIVE_PLAN_FILE: string
  STARHIVE_TASKS_FILE: string
}

/** Antigravity 会话 ID / 子会话 ID 白名单格式（拒绝路径穿越、隐藏目录与控制字符）。 */
export const AGY_CONVERSATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/

export function isValidAgyConversationId(value: string | undefined): value is string {
  return typeof value === 'string' && AGY_CONVERSATION_ID_RE.test(value)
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

/** 解析 Antigravity 会话原生 artifact 目录（支持测试用 STARHIVE_AGY_BRAIN_ROOT 覆写，严格边界校验）。 */
export function resolveAgyBrainDir(resumeId: string | undefined): string | undefined {
  if (!isValidAgyConversationId(resumeId)) return undefined
  const brainRoot = resolve(
    process.env.STARHIVE_AGY_BRAIN_ROOT !== undefined &&
      process.env.STARHIVE_AGY_BRAIN_ROOT.length > 0
      ? process.env.STARHIVE_AGY_BRAIN_ROOT
      : join(homedir(), '.gemini', 'antigravity-cli', 'brain'),
  )
  const target = resolve(brainRoot, resumeId)
  const rel = relative(brainRoot, target)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    return undefined
  }
  return target
}

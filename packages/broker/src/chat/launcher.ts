import { join } from 'node:path'

import type { Logger } from '../log.js'
import {
  INTERNAL_SESSION_KIND,
  TmuxSessionNotFoundError,
  type TmuxManager,
} from '../tmux.js'
import { buildAgentHostGuardrailEnv } from './host/helpers.js'

/** broker 侧拉起 agent-host 的抽象；测试注入进程内实现。 */
export interface AgentHostLaunchInput {
  chatId: string
  root: string
  cwd: string
}

export interface AgentHostLauncher {
  ensure(input: AgentHostLaunchInput): Promise<void>
  stop(chatId: string): Promise<void>
  isAlive(chatId: string): Promise<boolean>
}

export function agentHostSessionName(chatId: string): string {
  return `chat-${chatId}`
}

export interface TmuxAgentHostLauncherOptions {
  tmux: TmuxManager
  /** 覆盖随包 node（默认当前进程的 node）。 */
  nodePath?: string
  /** 覆盖 main.mjs 路径（默认 `<root>/current/main.mjs`）。 */
  entryPath?: string
  /** 覆盖宿主环境变量（默认 `process.env`），用于默认资源护栏合并。 */
  env?: NodeJS.ProcessEnv
  logger?: Logger
}

/**
 * 默认实现：在受管 tmux（broker 当前 socket、managed 模式）里经
 * `$SHELL -lc 'exec <node> <main.mjs> agent-host <chatId> --root <root>'` 拉起。
 * 会话名 `chat-<chatId>`，`@starhive_kind=agent-host`；runtime 密钥不走 argv/环境。
 */
export function createTmuxAgentHostLauncher(
  options: TmuxAgentHostLauncherOptions,
): AgentHostLauncher {
  const nodePath = options.nodePath ?? process.execPath

  function entryFor(root: string): string {
    return options.entryPath ?? join(root, 'current', 'main.mjs')
  }

  async function ensure(input: AgentHostLaunchInput): Promise<void> {
    const name = agentHostSessionName(input.chatId)
    if (await options.tmux.has(name)) return
    await options.tmux.createInternal({
      name,
      cwd: input.cwd,
      kind: INTERNAL_SESSION_KIND,
      env: buildAgentHostGuardrailEnv(options.env),
      command: [nodePath, entryFor(input.root), 'agent-host', input.chatId, '--root', input.root],
    })
    options.logger?.info(`agent-host started in tmux session ${name}`)
  }

  async function stop(chatId: string): Promise<void> {
    try {
      await options.tmux.kill(agentHostSessionName(chatId))
    } catch (error) {
      if (!(error instanceof TmuxSessionNotFoundError)) throw error
    }
  }

  async function isAlive(chatId: string): Promise<boolean> {
    return options.tmux.has(agentHostSessionName(chatId))
  }

  return { ensure, stop, isAlive }
}

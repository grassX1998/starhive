import { execFile } from 'node:child_process'

import type { DeviceTools } from '@starhive/protocol'

export interface DetectToolsOptions {
  /** 检测用环境；默认 process.env。PATH/SHELL 取自这里。 */
  env?: NodeJS.ProcessEnv
  /** 单个 `command -v` 检测的超时，默认 3s。 */
  timeoutMs?: number
}

const TOOL_NAMES = ['codex', 'claude', 'opencode', 'agy'] as const

type ToolName = (typeof TOOL_NAMES)[number]

function commandExists(name: ToolName, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<boolean> {
  // 用登录 shell 的 PATH（~/.bash_profile 等可能补充用户级 bin），与用户手工执行一致。
  const shell = env.SHELL !== undefined && env.SHELL.length > 0 ? env.SHELL : '/bin/sh'
  return new Promise(resolve => {
    execFile(
      shell,
      ['-lc', `command -v ${name} >/dev/null 2>&1`],
      { env, timeout: timeoutMs, killSignal: 'SIGKILL' },
      error => resolve(error === null),
    )
  })
}

/**
 * 检测设备上可用的 agent 工具：`codex` / `claude` / `opencode` / `agy` 是否在登录 shell 的 PATH 中。
 * 超时、shell 不存在等一律视为不可用，不抛错（hello 不能被工具检测拖垮）。
 */
export async function detectTools(options: DetectToolsOptions = {}): Promise<DeviceTools> {
  const env = options.env ?? process.env
  const timeoutMs = options.timeoutMs ?? 3_000
  const [codex = false, claude = false, opencode = false, agy = false] = await Promise.all(
    TOOL_NAMES.map(name => commandExists(name, env, timeoutMs)),
  )
  return { codex, claude, opencode, agy }
}

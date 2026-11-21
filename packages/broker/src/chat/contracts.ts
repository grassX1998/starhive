import type {
  ChatApprovalDecision,
  ChatApprovalKind,
  ChatAttachment,
  ChatEngine,
  ChatMode,
  ChatToolStatus,
  ChatTurnReason,
} from '@starhive/protocol'

/**
 * Phase C broker 内部契约：车道之间的接口约定（W2/W3 共用，改动需主会话同意）。
 *
 * - `AgentRuntimeProvider`：由「引擎安装 + 配置下发」车道实现（engines/、agentConfig/），
 *   给 agent-host 提供某个引擎的可执行文件、隔离配置目录与运行环境（含密钥）。
 * - `EngineAdapter`：由「agent-host」车道定义消费方式，W3 三个引擎各实现一个；
 *   host 负责 seq、日志、审批单写者与回放，adapter 只做引擎原生协议 ↔ 归一化事件。
 */

// ---------------------------------------------------------------------------
// 运行时：引擎可执行文件 + 当前配置
// ---------------------------------------------------------------------------

export interface EngineRuntime {
  engine: ChatEngine
  /** 已校验安装的锁定版本。 */
  version: string
  /** 引擎主可执行文件的绝对路径（`<root>/engines/<engine>/<version>/...`）。 */
  binPath: string
  /** 该引擎本次对话使用的隔离配置目录（按配置 rev 固定，对话期间不变）。 */
  configDir: string
  /** 绑定的 Agent 配置 rev；新对话取当时的 current，进行中的对话不随配置变化。 */
  configRev: number
  /**
   * 需要注入引擎进程的环境变量（模型服务地址、密钥等）。只能经私有 IPC 交给 host，
   * 不得写入 argv、日志、jsonl、tmux 环境或任何落盘文件。
   */
  env: Record<string, string>
  /** 各引擎默认模型（magpie 别名，如 `group/main`）；未配置则交给引擎默认。 */
  model?: string
}

export type EngineRuntimeUnavailable =
  | { reason: 'not-installed' | 'installing' | 'install-failed'; message: string }
  | { reason: 'no-config' | 'missing-secret'; message: string }

export interface AgentRuntimeProvider {
  /** 取某引擎当前可用的运行时；不可用时返回原因（host 据此发 `error{kind}`）。 */
  resolve(engine: ChatEngine): Promise<EngineRuntime | { unavailable: EngineRuntimeUnavailable }>
}

// ---------------------------------------------------------------------------
// 引擎适配器：引擎原生协议 → 归一化事件
// ---------------------------------------------------------------------------

export interface EngineStartOptions {
  chatId: string
  cwd: string
  mode: ChatMode
  runtime: EngineRuntime
  /** 恢复已有引擎会话（Claude session_id / Codex threadId / OpenCode sessionID）。 */
  resumeId?: string
  signal: AbortSignal
}

/** adapter 发给 host 的归一化事件；host 分配 seq 并转成协议 `chat.event`。 */
export type AdapterEvent =
  | { type: 'engine_session'; resumeId: string }
  | { type: 'turn_started'; turnId: string }
  | { type: 'text_delta'; text: string }
  | { type: 'reasoning_delta'; text: string }
  | {
      type: 'tool_call'
      id: string
      name: string
      status: ChatToolStatus
      summary: string
      input?: string
      output?: string
    }
  | { type: 'file_diff'; path: string; added: number; removed: number; patch?: string }
  | {
      type: 'approval'
      /** adapter 内部用于回答原生请求的引用；host 另生成对外的 requestId。 */
      nativeRef: string
      kind: ChatApprovalKind
      tool: string
      summary: string
      target?: string
      command?: string
      choices: ChatApprovalDecision[]
    }
  /** 引擎侧取消/失效了某个原生审批（例如 Codex serverRequest/resolved、中断）。 */
  | { type: 'approval_cancelled'; nativeRef: string }
  | { type: 'assistant_message'; text: string }
  | {
      type: 'turn_finished'
      turnId: string
      state: 'completed' | 'interrupted' | 'failed'
      reason?: ChatTurnReason
    }
  | { type: 'error'; kind: 'auth' | 'network' | 'engine' | 'unsupported' | 'internal'; message: string }
  /** 引擎进程退出；host 把所有未决审批置 expired。 */
  | { type: 'exited'; code: number | null }

export interface EngineAdapter {
  readonly engine: ChatEngine
  /** 启动（或恢复）引擎会话；之后事件经 `events` 推送。 */
  start(options: EngineStartOptions): Promise<void>
  events(): AsyncIterable<AdapterEvent>
  send(text: string, attachments: ChatAttachment[]): Promise<void>
  interrupt(): Promise<void>
  /** 只在空闲时调用（host 保证）。 */
  setMode(mode: ChatMode): Promise<void>
  /** 回答原生审批；adapter 负责把 once/session/reject 映射为引擎原生决定。 */
  answer(nativeRef: string, decision: ChatApprovalDecision): Promise<void>
  close(): Promise<void>
}

export type EngineAdapterFactory = (engine: ChatEngine) => EngineAdapter

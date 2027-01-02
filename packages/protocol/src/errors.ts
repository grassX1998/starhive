import { z } from 'zod'

/** 协议错误码全集（architecture.md §2；res 帧 error.code 的取值域）。 */
export const ERROR_CODES = [
  'BROKER_DISCONNECTED',
  'BROKER_UPDATING',
  'PROTOCOL_UNSUPPORTED',
  'UNAUTHORIZED',
  'NOT_FOUND',
  'BAD_REQUEST',
  'TIMEOUT',
  'CONFLICT',
  'SERVICE_UNAVAILABLE',
  'INTERNAL',
  /** 设备（旧 broker）未上报对应能力（fs/git/chat）；gateway 在转发前拒绝。 */
  'UNSUPPORTED_BY_DEVICE',
  /** 对话正在生成（turnState 非 idle）时调用了只允许空闲期的操作，如 chat.setMode。 */
  'CHAT_BUSY',
  /** 审批请求已失效、已被其他决定消费，或 requestId 不属于当前对话。 */
  'APPROVAL_STALE',
  /** Agent 配置清单在 blob 化后仍超过单帧预算；调用方不得发送该帧。 */
  'AGENT_CONFIG_TOO_LARGE',
  /** OpenCode 存在暂存回退时，未带匹配 revertVersion 的发送（或 v2 发送）被拒绝（V1/V9）。 */
  'REVERT_STAGED',
  /** Task 归档时分支尚未合并进基准分支或存在未提交改动，且未传 force（tasks.v1）。 */
  'TASK_NOT_MERGED',
  /** 严格只读托管 Subtask 拒绝用户直接对话/分叉/回退（subtasks.v1）。 */
  'SUBTASK_READ_ONLY',
  /** 跨机账号租借：目标账号不存在或非本宿主机托管。 */
  'ACCOUNT_NOT_FOUND',
  /** 跨机账号租借：目标账号已停用。 */
  'ACCOUNT_DISABLED',
  /** 跨机账号租借：调用方设备不在账号 sharedTo 白名单内或已吊销。 */
  'NOT_ALLOWED',
  /** 跨机账号租借：宿主机 refresh_token 已永久失效，需要宿主机重新登录。 */
  'HOST_AUTH_EXPIRED',
  /** 跨机账号租借：宿主机正在刷新且超出同步等待预算。 */
  'RENEW_IN_PROGRESS',
  /** 跨机账号租借：宿主机刷新因瞬时网络/上游异常失败。 */
  'RENEW_TRANSIENT_FAILED',
] as const

export type ErrorCode = (typeof ERROR_CODES)[number]

export const errorCodeSchema = z.enum(ERROR_CODES)

export const protocolErrorSchema = z
  .object({
    code: errorCodeSchema,
    message: z.string(),
  })
  .strict()

export type ProtocolError = z.infer<typeof protocolErrorSchema>

/** 构造协议错误对象（纯数据，便于 res 帧与解析失败复用）。 */
export function protocolError(code: ErrorCode, message: string): ProtocolError {
  return { code, message }
}

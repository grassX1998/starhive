/**
 * 协议常量。
 *
 * 协议版本采用区间语义：gateway 接受 [PROTOCOL_MIN_SUPPORTED, PROTOCOL_VERSION]。
 * hello.protocol 超出区间时以 PROTOCOL_UNSUPPORTED 拒绝（architecture.md §2）。
 *
 * v2 新增 fs / git / chat 能力协商（hello.caps），但保留对 v1 broker 的支持：
 * 旧 broker 不带 caps 时按「不支持新能力」处理（Web 置灰入口）。
 */
export const PROTOCOL_VERSION = 2
export const PROTOCOL_MIN_SUPPORTED = 1

/** 二进制终端帧头：u32 大端 channelId。 */
export const BINARY_FRAME_HEADER_BYTES = 4

/** 单个二进制终端帧上限（含 4 字节帧头）。 */
export const MAX_BINARY_FRAME_BYTES = 1024 * 1024

/**
 * 协议内主动分页/分块（chat.v3 / agentConfig / event-log / ideaStore）的单帧软预算（JSON 编码后 1 MiB）。
 * fs/git/chat 的大块数据仍按此预算及下面的分块上限切分，不随传输层硬上限放大。
 */
export const MAX_TEXT_FRAME_BYTES = 1024 * 1024

/**
 * WebSocket 传输层单帧收发硬上限（UTF-8 字节，4 MiB）。
 * `/ws/peer`、`/ws/ui` 与 broker WS 通道的 `maxPayload` 及发送前帧长拦截统一使用此上限，
 * 相对 `MAX_TEXT_FRAME_BYTES` 留出 4x 余量，避免单份 1 MiB 含转义数据或页面 Bundle 触发 close 1009 断链。
 */
export const MAX_WS_PAYLOAD_BYTES = 4 * 1024 * 1024

/** fs / git 原始字节分块上限（编码前）。 */
export const FS_CHUNK_BYTES = 512 * 1024

/** base64 分块编码后的最大字符数（含 padding），与 FS_CHUNK_BYTES 对齐。 */
export const MAX_BASE64_CHUNK_CHARS = Math.ceil(FS_CHUNK_BYTES / 3) * 4

/** 可直接编辑的文件上限；超过或二进制文件只读。 */
export const MAX_EDITABLE_FILE_BYTES = 8 * 1024 * 1024

/** 单设备同时存在的 fs.watch 上限；断线或引用归零时 broker 自动 unwatch。 */
export const MAX_FS_WATCHES_PER_DEVICE = 64

/** 路径字符串上限（按字符计）。 */
export const MAX_PATH_CHARS = 4096

/** 自定义设备显示名称最大字符数（去首尾空白后）。 */
export const MAX_DEVICE_NAME_CHARS = 64

/** 单次 git 批量操作（stage/unstage/discard）的路径数上限。 */
export const MAX_GIT_PATHS = 1024

/** git 提交说明字符上限。 */
export const MAX_COMMIT_MESSAGE_CHARS = 64 * 1024

/** chat 单个增量（text_delta / reasoning_delta）字符上限。 */
export const MAX_CHAT_DELTA_CHARS = 64 * 1024

/**
 * chat 整段文本（消息、工具输出、patch、错误说明）字符上限。
 * 192K 字符按最坏 4 字节/字符约 768 KiB，给 JSON 编码与信封留出 1 MiB 预算内余量。
 */
export const MAX_CHAT_TEXT_CHARS = 192 * 1024

/**
 * 对话图片附件单张上限（原始字节）。取单图 base64 上限 5 MiB 的 3/4，
 * 保证 base64 编码后不超过引擎限制；Web 粘贴时超限会先缩放/重编码。
 */
export const MAX_CHAT_IMAGE_BYTES = (5 * 1024 * 1024 * 3) / 4

/** 单条消息最多携带的图片数。 */
export const MAX_CHAT_IMAGES_PER_MESSAGE = 8

/** 通用文件附件单个上限（25 MiB，原始字节）。 */
export const MAX_CHAT_ATTACHMENT_BYTES = 25 * 1024 * 1024

/** 单条消息所有上传型附件（image + attachment）总字节上限（50 MiB）。 */
export const MAX_CHAT_ATTACHMENTS_TOTAL_BYTES = 50 * 1024 * 1024

/** 单条消息最多携带的上传型附件数（image + attachment 合计）。 */
export const MAX_CHAT_ATTACHMENTS_PER_MESSAGE = 8

/** 通用文件附件在设备 home 下的相对缓存根目录。 */
export const CHAT_ATTACHMENT_DIR = '.cache/starhive/chat-attachments'

/** Agent 配置 Skill 单个附件上限（5 MiB，按解码后的原始字节计）。 */
export const MAX_AGENT_SKILL_FILE_BYTES = 5 * 1024 * 1024

/** 5 MiB 原始字节经标准 base64 编码后的最大字符数（含 padding）。 */
export const MAX_AGENT_SKILL_FILE_BASE64_CHARS = Math.ceil(MAX_AGENT_SKILL_FILE_BYTES / 3) * 4

/** 内容寻址 blob 的内联上限（UTF-8 字节）；超过则必须写 `{blob, size}`。 */
export const MAX_AGENT_INLINE_CONTENT_BYTES = 64 * 1024

/** agentConfig.blobGet / scanBlobGet 单块原始数据上限（与 fs 分块一致）。 */
export const MAX_AGENT_BLOB_CHUNK_BYTES = FS_CHUNK_BYTES

/** 合并后的单引擎指令总长上限（UTF-8 字节）。 */
export const MAX_EFFECTIVE_INSTRUCTIONS = 256 * 1024

/** 同一对话的待审批请求上限；snapshot.pending 不截断，靠此上限保证大小有界。 */
export const MAX_PENDING_APPROVALS = 32

/** 单个 approval_req 事件的编码后 HTTP/WS 载荷上限。 */
export const MAX_APPROVAL_REQUEST_BYTES = 8 * 1024

/** chat.v3：单帧信封为下游两跳（deviceId/subscriptionId/id）预留的字节数（V3）。 */
export const CHAT_ENVELOPE_RESERVE = 8 * 1024

/** chat.v3：approval_req / question_req 事件自身编码上限（V3）。 */
export const MAX_CHAT_INTERACTION_EVENT_BYTES = 8 * 1024

/** chat.v3：snapshot.draft 编码字节上限（V3）。 */
export const MAX_CHAT_SNAPSHOT_DRAFT_BYTES = 64 * 1024

/** chat.v3：snapshot 中 todo/queue/usage/model/revert 各自的编码字节上限（V3）。 */
export const MAX_CHAT_SNAPSHOT_PART_BYTES = 16 * 1024

/** chat.v3：chat.approve.edited.text 编码后上限；超出时该提案 editable=false（V3）。 */
export const MAX_CHAT_APPROVAL_EDITED_BYTES = 256 * 1024

/** chat.v3：单个 blob 原始字节上限（V3）。 */
export const MAX_CHAT_BLOB_BYTES = 32 * 1024 * 1024

/** chat.v3：单个对话的 blob 总字节上限（V3）。 */
export const MAX_CHAT_BLOBS_BYTES_PER_CHAT = 512 * 1024 * 1024

/** chat.v3：chat.blobGet 单块原始数据上限（与 fs 分块一致）。 */
export const MAX_CHAT_BLOB_CHUNK_BYTES = FS_CHUNK_BYTES

/** chat.v3：queue 事件的全量队列项上限。 */
export const MAX_CHAT_QUEUE_ITEMS = 64

/** chat.list 单页上限；超出用 nextCursor 分页。 */
export const MAX_CHAT_LIST_ITEMS = 200

/** u32 上限，channelId 与 connGen 的取值边界。 */
export const MAX_U32 = 0xffffffff

/** ws bufferedAmount 上限；超出时终端 channel 以 slow_consumer 关闭。 */
export const MAX_WS_BUFFERED_BYTES = 4 * 1024 * 1024

/**
 * chat.v3：broker 执行端拒绝的命令名（不含前导 `/`，比较时大小写不敏感）。
 * V5 要求登录、登出、账号与 provider 类命令不能只靠 Web 隐藏按钮。
 *
 * - `login` / `logout`：改变账号凭据与会话身份，必须走专门的账号流程。
 * - `upgrade`：会改变 CLI 安装或订阅状态，不属于普通对话操作。
 * - `usage`：订阅额度查询，会暴露账号与计费信息。
 * - `connect`：连接账号或 provider，等同于改变凭据配置。
 * - `status`：部分引擎的 /status 包含账号、订阅与 provider 状态。
 * - `account` / `provider` / `providers`：上述能力的常见别名。
 *
 * 是否放行由 broker 车道接线；第一批只提供不可变常量。
 */
export const CHAT_COMMAND_DENYLIST = [
  'login',
  'logout',
  'upgrade',
  'usage',
  'connect',
  'status',
  'account',
  'provider',
  'providers',
] as const

export type ChatCommandDenied = (typeof CHAT_COMMAND_DENYLIST)[number]

/** 该命令名是否在黑名单内（去前导 `/`、大小写不敏感）。 */
export function isChatCommandDenied(name: string): boolean {
  const normalized = name.startsWith('/') ? name.slice(1) : name
  return (CHAT_COMMAND_DENYLIST as readonly string[]).includes(normalized.toLowerCase())
}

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
 * 单个文本帧（JSON 编码后）的上限。/ws/ui 与 broker 通道的 ws maxPayload 都用它；
 * fs/git/chat 的大块数据必须按下面的分块上限切分。
 */
export const MAX_TEXT_FRAME_BYTES = 1024 * 1024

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

/** u32 上限，channelId 与 connGen 的取值边界。 */
export const MAX_U32 = 0xffffffff

/** ws bufferedAmount 上限；超出时终端 channel 以 slow_consumer 关闭。 */
export const MAX_WS_BUFFERED_BYTES = 4 * 1024 * 1024

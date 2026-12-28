# @starhive/protocol

starhive broker、PeerRouter / 本地 Web BFF（`@starhive/web-server`）与 Web UI 共用的协议定义：zod schema、帧编解码、特性协商、REST DTO、内置 System Skills、Agent 插件契约、Tailnet 策略编译器与常量。
纯函数包，不碰 IO，不 import 其他 `@starhive/*`（由 `eslint.config.mjs` 包边界强制）。

架构事实源：仓库根 [`docs/architecture.md`](../../docs/architecture.md)（§2 协议与鉴权、§3 升级与热加载、§6 工作区/对话/并行 Task/Agent 插件、§8 Zero-Hub Mesh 终态）。

## 常量

| 名称 | 值 | 说明 |
|---|---|---|
| `PROTOCOL_VERSION` | `2` | 当前协议版本 |
| `PROTOCOL_MIN_SUPPORTED` | `1` | 对端接受的版本区间下界：`[MIN, VERSION]` |
| `MAX_TEXT_FRAME_BYTES` | `1048576` | 协议内主动分页/分块（chat/agentConfig/event-log）的单帧软预算 |
| `MAX_WS_PAYLOAD_BYTES` | `4194304` | WebSocket 传输层单帧收发硬上限；`/ws/peer`、`/ws/ui`、broker 通道的 ws `maxPayload` 及发送前帧长拦截均用它 |
| `FS_CHUNK_BYTES` | `524288` | fs/git 原始字节分块上限 |
| `MAX_BASE64_CHUNK_CHARS` | `699052` | base64 分块编码后的字符上限（含 padding） |
| `MAX_EDITABLE_FILE_BYTES` | `8388608` | 可直接编辑的文件上限；超过或二进制只读 |
| `MAX_FS_WATCHES_PER_DEVICE` | `64` | 单设备 fs.watch 上限 |
| `BINARY_FRAME_HEADER_BYTES` | `4` | 终端二进制帧头：u32 BE channelId |
| `MAX_BINARY_FRAME_BYTES` | `1048576` | 单个二进制帧上限（含帧头） |
| `MAX_WS_BUFFERED_BYTES` | `4194304` | ws bufferedAmount 上限（超出按 `slow_consumer` 关 channel） |

## 文本帧信封与二进制帧

```jsonc
{ "t": "req", "id", "op", "body" }
{ "t": "res", "id", "ok": true, "body" } | { "t": "res", "id", "ok": false, "error": { "code", "message" } }
{ "t": "evt", "op", "body" }
```

- `id`：`string | number`（字符串非空 / 非负整数），响应原样回带。
- `res` 帧不带 `op`；调用方按 pending `id` 关联出请求 `op` 后，使用 `parseBrokerResponse(op, text)` / `parseUiResponse(op, text)` 校验 body。
- 终端二进制帧格式为 `[u32 BE channelId][payload]`，通过 `encodeTerminalFrame` / `decodeTerminalFrame` 编解码；`channelId` 由本地 Web BFF（`UiHub`）分配并登记归属。

## 核心模块索引

| 目录 / 文件 | 职责 |
|---|---|
| `src/broker.ts`、`src/ops/broker/*` | Zero-Hub PeerServer (`:8445` mTLS) / `LocalPeerSession` 请求与事件 op 契约 |
| `src/ui.ts`、`src/ops/ui/*` | 浏览器 ⇄ 本地 Web BFF（`/ws/ui`）实时通道 op 契约与旧版投影 |
| `src/rest/*`、`src/workspaceRest.ts` | REST DTO（登录、设备、项目、工作区治理、AgentConfig、升级、反代、SCM） |
| `src/chat.ts`、`src/chatSchemas/*` | 多引擎对话协议（`chat.v3`）、事件流、审批/问题/计划交互、帧预算与 blob 引用 |
| `src/tasks.ts`、`src/scm.ts`、`src/scmStatus.ts` | 并行 Task（Worktree 隔离、合并门禁、CI 监控）与 SCM 协议 |
| `src/agentConfig.ts`、`src/agentConfigSchemas/*` | 统一 Agent 配置（`agentConfig.v8`）、Provider/模型目录、Skill 订阅源、设备覆盖与帧分块 |
| `src/agentPlugins/*` | 5 大引擎插件注册表（`agy` / `codex` / `opencode` / `dsh` / `omo`）与能力矩阵 |
| `src/systemSkills/*` | 9 个托管内置 System Skills（工作流 5 + 运维 4）与按插件渲染契约 |
| `src/workspace.ts`、`src/mesh.ts` | Zero-Hub NS1/NS2/NS4 签名记录、HLC、CRDT 同步与二元成员角色模型 |
| `src/bot.ts`、`src/flow.ts`、`src/memory.ts`、`src/mission.ts`、`src/taskTrigger.ts` | Bot 控制面、Unified Flow、分层记忆、Mission 编排与持久化触发器 |
| `src/tailnetPolicy/*`、`src/tailnetPolicyCompiler.ts` | 声明式 Tailnet ACL 策略编译器、系统保护基线、漂移检测与连通性仿真 |
| `src/artifacts.ts` | 签名制品 manifest（`broker` / `runtime` / `launcher`）与协议版本区间校验 |
| `src/features.ts` | WS/REST 特性协商（`x-starhive-features` / `?features=`）与交集计算 |

## 常用错误码

`BROKER_DISCONNECTED`、`BROKER_UPDATING`、`PROTOCOL_UNSUPPORTED`、`UNAUTHORIZED`、
`NOT_FOUND`、`BAD_REQUEST`、`TIMEOUT`、`CONFLICT`、`SERVICE_UNAVAILABLE`、`INTERNAL`、
`UNSUPPORTED_BY_DEVICE`、`CHAT_BUSY`、`APPROVAL_STALE`、`AGENT_CONFIG_TOO_LARGE`、`TASK_NOT_MERGED`
（定义于 `ERROR_CODES` / `errorCodeSchema`）。

## 脚本

```bash
pnpm --filter @starhive/protocol typecheck
pnpm --filter @starhive/protocol test
pnpm --filter @starhive/protocol build   # tsup -> lib/（ESM + d.ts）
```

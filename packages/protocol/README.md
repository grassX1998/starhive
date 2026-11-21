# @starhive/protocol

starhive gateway、broker 与 Web UI 共用的协议定义：zod schema、帧编解码、REST DTO 与常量。
纯函数包，不碰 IO，不 import 其他 `@starhive/*`（eslint 包边界强制）。

架构事实源：仓库根 `docs/architecture.md` §2（协议、生命周期与鉴权）、§3（升级与热加载）。
Phase C W1.1 的权威规格是本文件的「Phase C W1.1（评审修订）」一节：`docs/design/agent-config/CONTRACT.md`
§8 的裁决已全部并入；两者冲突时以本文件为准，改协议先改本文件再改实现。

## 常量

| 名称 | 值 | 说明 |
|---|---|---|
| `PROTOCOL_VERSION` | `2` | 当前协议版本 |
| `PROTOCOL_MIN_SUPPORTED` | `1` | gateway 接受的版本区间下界：`[MIN, VERSION]` |
| `MAX_TEXT_FRAME_BYTES` | `1048576` | 单个文本帧（JSON 编码后）上限；ws `maxPayload` 用它 |
| `FS_CHUNK_BYTES` | `524288` | fs/git 原始字节分块上限 |
| `MAX_BASE64_CHUNK_CHARS` | `699052` | base64 分块编码后的字符上限（含 padding） |
| `MAX_EDITABLE_FILE_BYTES` | `8388608` | 可直接编辑的文件上限；超过或二进制只读 |
| `MAX_FS_WATCHES_PER_DEVICE` | `64` | 单设备 fs.watch 上限 |
| `BINARY_FRAME_HEADER_BYTES` | `4` | 终端二进制帧头：u32 BE channelId |
| `MAX_BINARY_FRAME_BYTES` | `1048576` | 单个二进制帧上限（含帧头） |
| `MAX_WS_BUFFERED_BYTES` | `4194304` | ws bufferedAmount 上限（超出按 `slow_consumer` 关 channel） |

## 文本帧信封

```jsonc
{ "t": "req", "id", "op", "body" }
{ "t": "res", "id", "ok": true, "body" } | { "t": "res", "id", "ok": false, "error": { "code", "message" } }
{ "t": "evt", "op", "body" }
```

- `id`：`string | number`（字符串非空 / 非负整数），响应原样回带。
- 所有 body 与信封都是 `strict`：多余字段一律拒绝。
- `res` 帧**不带 op**。`parseBrokerFrame` / `parseUiFrame` 对 `res` 只能校验信封；
  调用方按 pending id 关联出请求 op 后，用 `parseBrokerResponse(op, text)` /
  `parseUiResponse(op, text)` 校验 body。
- `parseBrokerFrame` / `parseUiFrame` 返回 `{ok:true,frame}` 或 `{ok:false,error}`；
  非 JSON、未知 op、kind 与 op 不匹配、字段类型错误、多余字段都以 `BAD_REQUEST` 拒绝。

## broker ⇄ gateway op 表

`brokerOps` 是运行期映射（含 `kind` / `direction` / `body` / `response` schema），
`BrokerReqOp` / `BrokerEvtOp` 与 `BrokerReqBody<T>` / `BrokerResBody<T>` / `BrokerEvtBody<T>`
提供按 op 的类型收窄；`BrokerRequestFrame<'exec.start'>` 可直接取得 body 类型。

| op | kind | 方向 | body | 响应 | 用途 |
|---|---|---|---|---|---|
| `hello` | req | broker→gateway | `{protocol,version,hostname,os,arch,home?,tools?,caps?,tailnet?,engines?,update?{updateId,phase,result}}` | `{connGen,config{rev,params}}` | 建连、版本判定、能力协商、升级对账 |
| `heartbeat` | req | broker→gateway | `{metrics{cpuLoad{load1,load5,load15},mem{totalBytes,usedBytes},disk{totalBytes,usedBytes},uptimeSec},engines?}` | `{}` | 5s 心跳与 metrics |
| `exec.start` | req | gateway→broker | `{execId,cmd,cwd?,timeoutMs?,env?}` | `{execId}` | 启动 exec |
| `exec.kill` | req | gateway→broker | `{execId}` | `{}` | 杀 exec 进程组 |
| `session.list` | req | gateway→broker | `{}` | `{sessions:SessionInfo[]}` | 会话对账 |
| `session.create` | req | gateway→broker | `{kind:'shell'\|'codex'\|'claude'\|'opencode',cwd,name?}` | `{session}` | 新建 tmux 会话（`cwd` 支持 `~` 展开） |
| `session.kill` | req | gateway→broker | `{name}` | `{}` | 删除 tmux 会话 |
| `term.open` | req | gateway→broker | `{channel,session,cols,rows}` | `{}` | 打开 pty attach |
| `term.resize` | req | gateway→broker | `{channel,cols,rows}` | `{}` | 调整 pty 尺寸 |
| `term.close` | req | gateway→broker | `{channel}` | `{}` | 关闭 pty attach（不杀 tmux） |
| `broker.update` | req | gateway→broker | `{updateId,version}` | `{}` | 触发 broker 升级 |
| `config.update` | req | gateway→broker | `{rev,params{heartbeatIntervalMs?,onlineTimeoutMs?,maxWsBufferedBytes?}}` | `{}` | 推送可调参数 |
| `exec.output` | evt | broker→gateway | `{execId,stream:'stdout'\|'stderr',data,truncated?}` | — | 流式输出 |
| `exec.exit` | evt | broker→gateway | `{execId,code:number|null,signal:string|null,reason}` | — | exec 结束 |
| `term.closed` | evt | broker→gateway | `{channel,reason}` | — | channel 关闭 |
| `update.progress` | evt | broker→gateway | `{updateId,phase,detail?}` | — | 升级进度 |
| `update.failed` | evt | broker→gateway | `{updateId,phase,detail?}` | — | 升级失败 |
| `config.applied` | evt | broker→gateway | `{rev}` | — | 配置生效确认 |

枚举：

- `exec.exit.reason`：`exited` | `killed` | `timeout` | `broker_offline` | `error`
- `term.closed.reason`：`client_closed` | `broker_offline` | `slow_consumer` | `session_gone` | `broker_updating` | `error`
- `update.phase`：`prepared` | `downloading` | `verifying` | `draining` | `switching` | `confirming` | `committed` | `rolling_back` | `rolled_back` | `halted`
- `hello.update.result`：`succeeded` | `rolled_back` | `halted` | `unknown`

`SessionInfo`：`{name,kind,cwd,createdAt(ISO 8601),pid:number|null,attachedClients}`。

## v2：能力协商（hello.caps）

- `DEVICE_CAPS = ['fs','git','chat']`，`deviceCapSchema` / `deviceCapsSchema`（去重、长度 ≤3）。
- `hello.caps?: DeviceCap[]`、`DeviceSummary.caps?: DeviceCap[]`；旧 broker 省略，视为不支持。
  `deviceHasCap(caps, cap)` 对 `undefined` 返回 false。
- `deviceToolsSchema` 新增可选 `opencode: boolean`；旧 `{codex,claude}` 仍可解析。
- `SESSION_KINDS` 新增 `opencode`（与 codex/claude 并列的 tmux TUI 会话）。
- `ERROR_CODES` 新增 `UNSUPPORTED_BY_DEVICE`（gateway 在转发前按 caps 拒绝；REST 映射 501）。

## v2：fs / git / chat op

均为 `strict`。fs/git/chat 的原始数据（`data`/`data` in writeChunk）用标准 base64，
编码后长度不得超过 `MAX_BASE64_CHUNK_CHARS`；大文件按 `offset`/`length` 分块（≤ `FS_CHUNK_BYTES`）。

| op | kind | 方向 | body | 响应 | 用途 |
|---|---|---|---|---|---|
| `fs.list` | req | gateway→broker | `{path}` | `{entries:[{name,type:file\|dir\|symlink,size,mtimeMs}]}` | 目录列表 |
| `fs.stat` | req | gateway→broker | `{path}` | `{type,size,mtimeMs,mode,isBinary,sha256?}` | 文件元信息；sha256 仅 ≤8 MiB |
| `fs.read` | req | gateway→broker | `{path,offset?,length?}` | `{data,eof,totalSize}` | 分块读取（base64） |
| `fs.writeBegin` | req | gateway→broker | `{path,baseSha256:string\|null,size}` | `{uploadId}` | baseSha256=null 表示新建 |
| `fs.writeChunk` | req | gateway→broker | `{uploadId,offset,data}` | `{}` | 分块上传（非空 base64） |
| `fs.writeCommit` | req | gateway→broker | `{uploadId}` | `{sha256,mtimeMs}` | 复核 base sha256 后原子替换；冲突回 `CONFLICT` |
| `fs.writeAbort` | req | gateway→broker | `{uploadId}` | `{}` | 丢弃临时块 |
| `fs.mkdir` | req | gateway→broker | `{path,recursive?}` | `{}` | 新建目录 |
| `fs.rename` | req | gateway→broker | `{from,to}` | `{}` | 重命名 |
| `fs.delete` | req | gateway→broker | `{path,recursive?}` | `{}` | 删除 |
| `fs.watch` | req | gateway→broker | `{path}` | `{watchId}` | 监听已打开文件；每设备 ≤64 |
| `fs.unwatch` | req | gateway→broker | `{watchId}` | `{}` | 取消监听 |
| `fs.changed` | evt | broker→gateway | `{watchId,path,kind:modified\|created\|deleted\|renamed}` | — | 文件变化（150ms 防抖） |
| `git.status` | req | gateway→broker | `{root}` | `{branch:string\|null,ahead,behind,upstream?,changes:[{path,origPath?,index,workingTree,kind}]}` | 工作区状态 |
| `git.diffBase` | req | gateway→broker | `{root,path,ref:HEAD\|INDEX,offset?,length?}` | `{data,eof,totalSize}` | 分块 diff（base64） |
| `git.stage` | req | gateway→broker | `{root,paths:string[]}` | `{}` | 暂存 |
| `git.unstage` | req | gateway→broker | 同上 | `{}` | 取消暂存 |
| `git.discard` | req | gateway→broker | 同上 | `{}` | 放弃修改 |
| `git.commit` | req | gateway→broker | `{root,message}` | `{}` | 提交 |
| `git.branches` | req | gateway→broker | `{root}` | `{current:string\|null,branches:[{name,current,remote?}]}` | 分支列表 |
| `git.checkout` | req | gateway→broker | `{root,branch}` | `{}` | 切换分支 |
| `chat.create` | req | gateway→broker | `{engine,cwd,mode?}`（mode 取该引擎原生模式；缺省用默认值） | `{chatId}` | 新建对话 |
| `chat.list` | req | gateway→broker | `{includeClosed?,cursor?}` | `{chats:ChatSummary[≤200],nextCursor?}` | 对话列表分页 |
| `chat.send` | req | gateway→broker | `{chatId,text,attachments?[{kind:file\|selection,path,startLine?,endLine?,text?}]}` | `{}` | 发消息 |
| `chat.interrupt` | req | gateway→broker | `{chatId}` | `{}` | 中断生成 |
| `chat.approve` | req | gateway→broker | `{chatId,requestId,decision:once\|session\|reject}` | `{}` | 审批（单写者，见下） |
| `chat.setMode` | req | gateway→broker | `{chatId,mode}` | `{}` | 仅 idle 可调用，否则 `CHAT_BUSY` |
| `chat.subscribe` | req | gateway→broker | `{chatId,fromSeq,subscriptionId?}` | `{subscriptionId,summary,replayTo}` | 回放屏障 |
| `chat.unsubscribe` | req | gateway→broker | `{chatId}` | `{}` | 只停止推送，不影响 host |
| `chat.close` | req | gateway→broker | `{chatId}` | `{}` | 中断本轮、pending 置 expired、停止 host；幂等 |
| `chat.event` | evt | broker→gateway | `{chatId,seq,event:ChatEvent,subscriptionId?}` | — | 对话事件流（回放帧带 id，实时帧不带） |

`ChatEvent` 为 `type` 判别联合，`approval_res` 的条件校验由联合级 `superRefine` 统一处理。
引擎模式见 `CHAT_ENGINE_MODES`（Claude `default/acceptEdits/plan/bypassPermissions`，
Codex `read-only/auto/full-access`，OpenCode `build/plan`；默认分别为
`bypassPermissions`/`full-access`/`build`）。

对话 id 固定 12 字符 `[0-9a-z]`（`chatIdSchema`）。broker↔agent-host 私有握手：
`hostHelloSchema = {hostProto,chatId,engine,lastSeq}`，`HOST_PROTO = 1`。

UI 侧对应 op 名相同，body 在 broker 侧 schema 上追加 `deviceId`；`fs.changed` 与
`chat.event` 的 UI 事件同样追加 `deviceId`。`uiOps.resume` 新增可选
`watches:[{deviceId,path}]` 与 `chats:[{deviceId,chatId,fromSeq}]`，响应新增
`watches/failedWatches/chats/failedChats`（仅当请求带对应字段时回传，旧 Web 不受影响）。
`chat.event` 的 UI body 同样可带 `subscriptionId`；带 id 的只投给发起该订阅的窗口。

## 二进制终端帧

`[u32 BE channelId][payload]`，`encodeTerminalFrame(channelId, payload)` /
`decodeTerminalFrame(frame)`。

- 解码：长度 `<4` 或 `> MAX_BINARY_FRAME_BYTES` 返回 `BAD_REQUEST`；payload 是输入数组上的
  `subarray` 视图（不拷贝）。
- 编码：channelId 必须为 u32，超上限抛 `RangeError`（程序错误，不做静默截断）。
- channelId 由 gateway 分配并登记归属，同一 ws 上的二进制帧按 channelId 分发。

## browser ⇄ gateway（`/ws/ui`）op 表

`uiOps` / `UiReqBody<T>` / `UiResBody<T>` / `UiEvtBody<T>` 与 broker 侧同构。

| op | kind | 方向 | body | 响应 | 用途 |
|---|---|---|---|---|---|
| `devices.subscribe` | req | browser→gateway | `{deviceIds?:string[]}` | `{devices:DeviceSummary[]}` | 订阅设备状态（省略/空 = 全部，整体替换订阅集） |
| `resume` | req | browser→gateway | `{deviceIds?,updateIds?,terminals?[{deviceId,session,cols,rows}],watches?[{deviceId,path}],chats?[{deviceId,chatId,fromSeq}]}` | `{devices,updates,terminals[{deviceId,session,channel}],failedTerminals?,watches?,failedWatches?,chats?,failedChats?}` | 重连后恢复订阅并重开终端/watch/对话订阅 |
| `term.open` | req | browser→gateway | `{deviceId,session,cols,rows}` | `{channel}` | 打开终端，返回 gateway 分配的 u32 channel |
| `term.resize` | req | browser→gateway | `{channel,cols,rows}` | `{}` | 终端 resize |
| `term.close` | req | browser→gateway | `{channel}` | `{}` | 主动关终端 |
| `device.status` | evt | gateway→browser | `{device:DeviceSummary}` | — | 在线状态/metrics/版本变化 |
| `device.removed` | evt | gateway→browser | `{deviceId:string}` | — | 设备已被移除（凭据吊销、列表删除） |
| `exec.output` | evt | gateway→browser | `{deviceId,execId,stream,data,truncated?}` | — | exec 输出转发 |
| `exec.exit` | evt | gateway→browser | `{deviceId,execId,code,signal,reason}` | — | exec 结束转发 |
| `term.closed` | evt | gateway→browser | `{channel,reason}` | — | 终端 channel 被关闭 |
| `update.status` | evt | gateway→browser | `{update:UpdateRecord}` | — | 升级状态变化 |

终端数据收发仍走同一 ws 的二进制帧（browser 侧也是 `[u32 channelId][bytes]`）。

## REST DTO

全部 `strict`，时间戳统一 ISO 8601（UTC，带 `Z`）。

| 场景 | 导出 |
|---|---|
| 登录 | `loginRequestSchema` / `loginResponseSchema` |
| 登出 | `logoutResponseSchema`（`{ok:true}`） |
| gateway 信息 | `gatewayInfoResponseSchema`（`GET /api/gateway`：`{version,protocol,startedAt,updateAvailable?}`） |
| 通用 REST 错误 | `apiErrorResponseSchema`（`{error:{code,message}}`） |
| 运行期配置 | `configResponseSchema` / `configReloadResponseSchema` / `configUpdateRequestSchema`（`{params}`） |
| 入域令牌 | `createJoinTokenRequestSchema` / `createJoinTokenResponseSchema` |
| enroll | `enrollRequestSchema` / `enrollResponseSchema` |
| 设备列表 | `deviceSummarySchema`（公共）/ `deviceListQuerySchema` / `deviceListResponseSchema` |
| exec 发起/终止 | `execRequestSchema` / `execResponseSchema` / `killExecResponseSchema` |
| 会话 CRUD | `createSessionRequestSchema` / `createSessionResponseSchema` / `listSessionsResponseSchema` / `killSessionResponseSchema` |
| updates 查询/发起 | `updatesQuerySchema` / `createUpdateRequestSchema` / `updateRecordSchema`（公共）/ `updateListResponseSchema` / `updateResponseSchema` |
| 制品仓库 | `artifactInfoSchema` / `artifactUploadRequestSchema`（tgz/manifest/sig 三个 base64 字段）/ `artifactUploadResponseSchema` / `artifactListResponseSchema` |

`ArtifactKind` 为 `gateway` | `broker` | `runtime` | `launcher`。四类制品都通过
`/api/artifacts` 上传与列出；`updateAvailable` 仍只对 gateway 与 broker 计算。

`POST /api/artifacts` 的三段内容都用 base64：签名对象是 manifest 的**原始字节**，不能由 JSON 重新编码。

制品 manifest：`artifactManifestSchema`，字段 `name`、`version`、
`protocol{min,max}`（`min<=max`）、`sha256`（64 位小写十六进制）、`node`、`platform`。
签名与 tgz 校验不在本包（无 IO），只提供结构校验。

## 错误码

`BROKER_DISCONNECTED`、`BROKER_UPDATING`、`PROTOCOL_UNSUPPORTED`、`UNAUTHORIZED`、
`NOT_FOUND`、`BAD_REQUEST`、`TIMEOUT`、`CONFLICT`、`SERVICE_UNAVAILABLE`、`INTERNAL`、
`UNSUPPORTED_BY_DEVICE`、`CHAT_BUSY`、`APPROVAL_STALE`、`AGENT_CONFIG_TOO_LARGE`
（`ERROR_CODES` / `errorCodeSchema`）。`SERVICE_UNAVAILABLE` 对应 REST 503（gateway 维护态），
`UNSUPPORTED_BY_DEVICE` 对应 REST 501（设备缺少 fs/git/chat 能力）；
`CHAT_BUSY` 表示对话非 idle，`APPROVAL_STALE` 表示审批已失效/被消费，
`AGENT_CONFIG_TOO_LARGE` 表示清单 blob 化后仍超单帧预算（调用方不得发送该帧）。

## 对 architecture.md 的语义补全

architecture.md 未逐字段写死的地方，本包按下列语义补全（实现方以此为准，如需调整请先改本包）：

1. `hello` 增加 `arch` 与可选 `update{updateId,phase,result}`；`hello` 响应的
   `connGen` 为 u32，`config` 为 `{rev,params}`。
2. 所有无返回值的 req（`heartbeat`、`exec.kill`、`session.kill`、`term.*`、
   `broker.update`、`config.update`）统一回 `{}` ack；失败走 `res{ok:false,error}`。
   `exec.start` 的响应补为 `{execId}`，作为受理确认。
3. `exec.exit` 的 `reason` 补为枚举（见上），`code`/`signal` 允许 `null`。
4. `update.phase` 取事务 phase（`prepared` 起）并补入执行细化阶段
   `downloading`/`verifying`/`draining`/`switching`/`confirming`；`update.failed`
   body 为 `{updateId,phase,detail?}`。
5. `broker.update` 只携带 `{updateId,version}`（architecture.md 另写有 `sha256`）；
   制品 sha256 由 broker 从制品库/接口获取并校验。
6. `config.update.params` 收敛为三个可调参数：`heartbeatIntervalMs`、
   `onlineTimeoutMs`、`maxWsBufferedBytes`，全部可选（支持部分更新），strict。
7. `SessionInfo.createdAt` 用 ISO 8601；`pid` 允许 `null`（会话存在但取不到 pid）。
8. UI 的 `term.open` 由 gateway 分配并返回 u32 `channel`；`resume` 允许浏览器带上
   之前打开的 `{deviceId,session}` 让 gateway 直接重开并回传 channel。
9. `UpdateRecord.status` 补为 `pending|running|succeeded|failed|rolled_back|halted|unknown`，
   `target` 为 `'gateway'` 或 deviceId。
10. updates 对账以**最后一次 hello 回执**为准：broker 新版本可能在 launcher 确认前先报
    `succeeded`，候选回滚后旧版本会用同一 updateId 再报 `rolled_back`/`halted`，允许覆盖。
11. `hello.home` 为设备用户 home 目录（可选，旧 broker 不传）。gateway 持久化后经
    `DeviceSummary.home` 下发；broker 收到 `session.create.cwd` 为 `~` 或 `~/...` 时展开为 home，
    `cwd` 不存在回 `BAD_REQUEST`，message 为面向人的「目录不存在：<path>」。
12. `DeviceSummary.updateAvailable` 由服务端判定：对 kind=broker 的每台设备（按 `device.version`）
    与 gateway 自身（按当前运行版本），在制品仓库中筛选协议区间包含当前 `PROTOCOL_VERSION`、
    版本号不同于当前版本、且上传时间严格晚于当前版本对应制品的制品（当前版本不在仓库中则视为
    最早，无上传时间下界）；满足条件的制品中取**最近上传**的一个，没有则省略该字段。
    判定按上传时间而非版本号大小；制品上传、设备 hello（版本变化）与升级完成后重算，
    变化经 `/ws/ui` `device.status` 下发。`GET /api/gateway` 的 `updateAvailable` 用于 gateway 自身。
13. `resume.failedTerminals` 只在有终端未能重开时出现，每项为
    `{deviceId,session,error:{code,message}}`（如设备离线 `BROKER_DISCONNECTED`、
    会话不存在 `NOT_FOUND`），不再静默丢弃。
14. `GET /api/gateway`（管理员）返回 `{version,protocol,startedAt,updateAvailable?}`；
    `version` 在 launcher 管理下读 `current/manifest.json`，裸进程优先构建注入、否则包版本。

## Phase C W1.1（评审修订，权威规格）

本节合并 `docs/design/agent-config/CONTRACT.md` §8 的全部裁决（B1–B6、M1–M8、N1）。
实现或联调遇到歧义时以本节为准。

### B1 broker 能力协商（WS 升级握手）

- broker 连接 `/ws/broker` 时在 HTTP 升级请求带 `x-starhive-features`（`FEATURE_HEADER`），
  值为 `chat.v2,agentConfig.v1,engines.v1`；新 gateway 在 101 响应头回双方交集。
- 旧端忽略未知头，因此协商不改变 hello 回执形状（回执里的 `features` 字段已作废）。
- broker 只有在响应头拿到协商结果后，才在首个 hello 声明 `caps:'chat'`、上报 `engines`，
  之后才允许发新 op / 新事件；gateway 只有请求头拿到协商结果才使用新形状。
- 协商结果绑定当前 `connGen`，重连重新协商。
- 工具：`FEATURE_HEADER`、`FEATURE_QUERY`、`BROKER_FEATURES`、`parseFeatureHeader`、
  `formatFeatureHeader`、`negotiateFeatures`、`isBrokerFeature`；发送端用
  `buildBrokerHelloBody(negotiated, data)` / `buildBrokerHeartbeatBody(negotiated, data)`，
  未协商时输出与旧 broker 完全一致。

### B2 UI 能力协商（查询参数 opt-in）

- 新 Web 连接 `/ws/ui?features=chat.v2,agentConfig.v1,engines.v1`（浏览器不能自定义头）。
- 未协商连接：gateway 一律投影成旧形状，包括设备列表、`resume`、`chat.subscribe` 回执与
  `device.status`；`chats.changed` / `engines.status` / `agentConfig.changed` 不发送；
  带 `subscriptionId` 的 v2 `chat.event` 直接丢弃，也**不建立 v2 聊天订阅**（回 `{}`，
  broker 收不到 subscribe）；`resume.chats` 的项返回 `PROTOCOL_UNSUPPORTED`。
- REST 新字段仅当请求头 `x-starhive-features` 含 `engines.v1` 时返回。
- 纯函数：`projectLegacyUiEventBody`、`projectLegacyDeviceSummary`、`projectLegacyResumeResponse`、
  `projectLegacyChatSubscribeResponse`；测试用旧解析器副本证明投影可被旧端接受。

### B3 回放屏障（按订阅路由）

- `chat.subscribe` 请求可带 `subscriptionId`（gateway 为本窗口分配），响应为
  `{subscriptionId, summary, replayTo}`；`resume.chats` 成功项同形。
- gateway → UI 的 `chat.event` 可带 `subscriptionId`：带 id 表示定向回放帧，只发给发起该订阅
  的窗口连接；不带表示实时帧，按 `(deviceId, chatId)` 广播给所有订阅者。
- broker 回放帧（seq ≤ replayTo）必须原样带回 gateway 下发的 `subscriptionId`；实时帧不带。
- 交付顺序（host 保证）：订阅回执 → snapshot（如有）→ 连续回放直到 `replayTo` →
  实时帧（seq > `replayTo`）。订阅窗口在回执前收到的实时帧按 seq 暂存，回放完成后合并。
- 同一窗口再次订阅时用新的 `fromSeq` 重新取屏障，不直接返回空。
- gateway 在 W1 只做最小适配（生成/路由 id）；暂停/合并等完整实现属 W2。

### B4 设备覆盖（按条目类型严格校验）

- `deviceOverrides.fields` 按 `itemKey` 类型分别建 schema，取值为该条目字段的 Partial；
  model 的 `keySecret` 只能是 `SecretRef`；env/header 只能是 literal 或 secret 联合；
  禁止 `null`、禁止未知键；`engines` 允许按引擎做局部 patch。
- `validateAgentConfig(config) → {ok} | {ok:false, errors[]}` 对全局配置和每台有覆盖的设备
  各跑一遍 resolve，再用最终 schema 校验；gateway 写库前调用。
- 负测用真实字段（`keySecret`、env、header）注入明文，必须被拒绝。

### B5 / B6 大内容与帧预算

- Skill 正文/附件、子代理 prompt、全局指令超过 64 KiB 一律存 `{blob:sha256,size}`；blob 以
  sha256 内容寻址，hub 存 `state/agent-blobs/<sha256>`。不带正文的配置帧只带引用。
- `agentConfig.blobGet{sha256,offset,length}`（broker 拉取）与
  `agentConfig.scanBlobGet{scanId,sha256,offset,length}`（gateway 拉扫描内容）单块原始数据
  ≤512 KiB，base64 传输。
- 有效配置去重：不按引擎复制内容，改为条目列表 + 每条目 `engines` 标志。
- 帧预算工具 `encodedFrameBytes(frame)` 按完整 JSON 信封的 UTF-8 字节数计算。
  构建器 `buildAgentConfigApplyFrame` / `buildImportScanResponse` 先量完整帧，超
  `MAX_TEXT_FRAME_BYTES` 时按内联文本 UTF-8 大小**降序**转 blob 引用并重测；仍超限返回
  `AGENT_CONFIG_TOO_LARGE`，**绝不产出超限帧**。调用方提供 `blobify(text)`（计算 sha256）。
  测试覆盖 16×64 KiB Skill 与 blob 化后仍超限两种边界。
- 长内容边界：`MAX_AGENT_INLINE_CONTENT_BYTES = 64 KiB`；Skill 单附件上限
  `MAX_AGENT_SKILL_FILE_BYTES = 5 MiB`（`skillFileSchema.size` 与 importScan 两个入口都拒绝
  5 MiB+1）；附件路径共用安全相对路径 schema。
- 待审批上限 `MAX_PENDING_APPROVALS = 32`；单个 `approval_req` 编码 ≤8 KiB；超限时 host 直接以
  `reject`（`by:'host'`，note「待确认请求过多」）拒绝，snapshot.pending 永不截断。
- 上传请求体预算在 W2 的 gateway 实现。

### M1 审批（单写者、原生映射）

- host 实例 ID 为 8 位 base36 随机数；`requestId = <hostInstance>-<自增>`。
  **requestId 只要求在同一对话日志内唯一**：host 启动时扫描该对话日志里已用过的实例前缀，
  冲突则重新生成。
- 非法 choice 返回 `BAD_REQUEST` 且不消费；第一个有效决定原子消费，之后返回
  `APPROVAL_STALE`；传输断线保持挂起；host/引擎死亡发 `approval_res{status:'expired'}`；
  决定已写日志但原生调用未确认时崩溃，恢复后记 `expired`，note「结果未知」。
- 原生 session 映射：Claude 有 session 作用域 suggestions 时回 `updatedPermissions`；
  Codex 回 `acceptForSession`；OpenCode 用 host 内存规则，之后匹配请求回 `once`，
  **绝不回 `always`**。

### M2 快照与草稿

- `snapshot` 新增可选 `draft:{turnId,text,truncated}`，表示进行中一轮已累积的草稿。
- host 只在已完成轮次边界推进压缩点，`draft` 用于兜底。

### M3 resolver 合并顺序

- 固定顺序：通用值 → 设备字段 patch → 引擎专属值（按引擎键合并，未设置的引擎继续继承）→
  再判断 enabled / confirmed（设备级 `engines` 生效）→ 兼容裁决。
- 设备覆盖的 `engines` 按引擎浅合并（`codex.enabled=false` 只改 codex）。
- 指令追加合并后若内联正文超过内联上限，保留 `deviceAppend` 不塞进 `text`；
  合成预算 `MAX_EFFECTIVE_INSTRUCTIONS = 256 KiB` 计入 `"\n\n"` 分隔符，由
  `validateAgentConfig` 检查。
- MCP 传输为判别联合 `stdio{command,args,cwd?,env?} | http|sse{url,headers?}`；
  设备覆盖改传输方式时整体替换，不保留另一种字段。

### M4 引擎锁定与安装

- `ENGINE_LOCK` 是 protocol 常量，编进已签名 broker；gateway 只下发
  `engines.ensure{engine,version}`，broker 只接受与自身锁表一致的版本，其余 `BAD_REQUEST`。
- `engines.ensure` 的 ACK 与 REST ensure 响应都只表示「已受理」：不代表安装完成或可用；
  同一目标的在途请求应合并；只有 `engines.status` 中该引擎为 `ready` 才代表可用。
- schema：URL 必须 `https://registry.npmjs.org/`；integrity 为 sha512 SRI 且解码 64 字节；
  bin 为不含 `..` 的相对 POSIX 路径。
- 状态 `{status:ready|installing|missing|failed, activeVersion?, targetVersion?, progress?, error?}`；
  失败保持 `activeVersion` 不变。安装策略 `auto|manual|off`，默认 `auto`。
- REST：`GET /api/devices/:id/engines`、`PUT /api/devices/:id/engines/policy`、
  `POST /api/devices/:id/engines/:engine/ensure`。本期不提供更改版本。

### M5 配置应用语义

- `apply{deliveryId,config,secrets}`：`rev` 只取 `config.rev`（不再重复字段）；
  `secrets` 必须是 `collectSecretRefs(effective)` 的子集，多余键拒绝，缺失引用允许
  （host 报 `auth`）。
- `applied` 为按 `ok` 判别的联合：成功 `{deliveryId,rev,ok:true}` 禁止带 error；
  失败 `{deliveryId,rev,ok:false,error:{kind,message}}` 必须有脱敏 error。
- 只有当前 `connGen` 收到对应 deliveryId 的成功响应，才推进该设备 `appliedRev`；
  只轮换密钥也生成新 deliveryId。
- `GET /api/agent-config` 增加 `devices: Record<deviceId,{appliedRev?,pendingRev?,error?}>`；
  新增 UI 事件 `agentConfig.changed{rev}` 与 `agentConfig.deviceStatus{deviceId,...}`。
- `PUT` 成功 `{rev,updatedAt}`；冲突 409 `{error:'CONFLICT',rev}`。
- 生效边界：新会话绑定启动那一刻的 rev；缺密钥该引擎不可用（`auth`），绝不回退本机凭据。

### M6 导入

- `ImportScan` 普通 env/header 返回 `{literal}`，敏感值返回 `{needsSecret:true}` 不带原值。
- `import/apply` 请求 `{scanId,selection,scope:'global'|{deviceId},expectedRev}`；scanId 绑定来源
  设备、10 分钟有效、只能 apply 一次；同名条目按 `selection.overwrite` 决定覆盖，默认不覆盖。
- 设备范围导入：model/instructions 写设备覆盖；skills/mcp/agents 写入并标 `onlyDevice`。

### M7 补齐操作

- `agentConfig.modelTest{}` 由 broker 用当前模型服务做连通测试，返回
  `{ok,kind?,message?,latencyMs?}`；结果脱敏，不借用 exec 通道。

### M8 会话边界

- `chat.list{includeClosed?,cursor?}`：默认不含已关闭，单次最多 200 条，超出用 cursor。
- `chat.unsubscribe` 只停止推送，不影响 host。
- `chat.close`：运行中轮次视为中断（`reason:'user_close'`），所有 pending 置 expired，
  停止 host；日志保留，`ChatSummary.closedAt` 记录时间；重复调用幂等；关闭后发 `chats.changed`。
- `session.create` / `term.open` 新建路径只用 `creatableSessionKindSchema`（当前 `['shell']`）；
  读取/列出/关闭存量会话仍接受完整类型枚举。

### N1 兼容测试与确定性

- 旧解析器副本固定在 `packages/protocol/src/__fixtures__/v113ce0c/`（从 git 113ce0c 原样复制）。
- 兼容测试用新端**实际构造的完整帧**（含上述 build 函数）覆盖未协商、已协商、UI 投影；
  门控测试证明未协商的 v2 chat.event 被丢弃。
- 根 `vitest.config.ts`（及 web）把 `@starhive/protocol` 别名到 `packages/protocol/src/index.ts`，
  避免测试跑过期 `lib`；改协议后同步修复 gateway 等现有测试（最小适配）。
- 事件联合恢复为 `discriminatedUnion`（基于基础对象构建）；`approval_res` 的条件校验放在
  联合之外用 `superRefine`，同时保留单独导出的 schema 与错误路径。
- 引擎集合、平台集合、按引擎模型 schema 各只保留一份定义，避免循环引用。

## 脚本

```bash
pnpm --filter @starhive/protocol typecheck
pnpm --filter @starhive/protocol test
pnpm --filter @starhive/protocol build   # tsup -> lib/（ESM + d.ts）
```

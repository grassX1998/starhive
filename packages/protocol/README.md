# @starhive/protocol

starhive broker、PeerRouter / 本地 Web BFF（`@starhive/web-server`）与 Web UI 共用的协议定义：zod schema、帧编解码、REST DTO 与常量（历史中心化 `packages/gateway` 已于 Zero-Hub 重构退役；个别 REST 路径与枚举仍保留兼容命名并注明）。
纯函数包，不碰 IO，不 import 其他 `@starhive/*`（eslint 包边界强制）。

架构事实源：仓库根 `docs/architecture.md` §2（协议、生命周期与鉴权）、§3（升级与热加载）。
Phase C W1.1 的权威规格是本文件的「Phase C W1.1（评审修订）」一节（原契约稿的裁决已全部并入，
契约稿已删除）；改协议先改本文件再改实现。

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

## broker ⇄ peer op 表

`brokerOps` 是运行期映射（含 `kind` / `direction` / `body` / `response` schema），
`BrokerReqOp` / `BrokerEvtOp` 与 `BrokerReqBody<T>` / `BrokerResBody<T>` / `BrokerEvtBody<T>`
提供按 op 的类型收窄；`BrokerRequestFrame<'exec.start'>` 可直接取得 body 类型。
在 Zero-Hub Mesh 架构下，下表 `peer` 指代经 `:8445` mTLS PeerServer 或本机零拷贝 `LocalPeerSession` 发起调用的对等节点 / 本地 Web BFF（`@starhive/web-server`）。

| op | kind | 方向 | body | 响应 | 用途 |
|---|---|---|---|---|---|
| `hello` | req | broker→peer | `{protocol,version,hostname,os,arch,home?,tools?,caps?,tailnet?,engines?,update?{updateId,phase,result}}` | `{connGen,config{rev,params}}` | 建连、版本判定、能力协商、升级对账 |
| `heartbeat` | req | broker→peer | `{metrics{cpuLoad{load1,load5,load15},mem{totalBytes,usedBytes},disk{totalBytes,usedBytes},uptimeSec},engines?}` | `{}` | 5s 心跳与 metrics |
| `exec.start` | req | peer→broker | `{execId,cmd,cwd?,timeoutMs?,env?}` | `{execId}` | 启动 exec |
| `exec.kill` | req | peer→broker | `{execId}` | `{}` | 杀 exec 进程组 |
| `session.list` | req | peer→broker | `{}` | `{sessions:SessionInfo[]}` | 会话对账 |
| `session.create` | req | peer→broker | `{kind:'shell'\|'codex'\|'claude'\|'opencode',cwd,name?}` | `{session}` | 新建 tmux 会话（`cwd` 支持 `~` 展开） |
| `session.kill` | req | peer→broker | `{name}` | `{}` | 删除 tmux 会话 |
| `term.open` | req | peer→broker | `{channel,session,cols,rows}` | `{}` | 打开 pty attach |
| `term.resize` | req | peer→broker | `{channel,cols,rows}` | `{}` | 调整 pty 尺寸 |
| `term.close` | req | peer→broker | `{channel}` | `{}` | 关闭 pty attach（不杀 tmux） |
| `broker.update` | req | peer→broker | `{updateId,version}` | `{}` | 触发 broker 升级 |
| `config.update` | req | peer→broker | `{rev,params{heartbeatIntervalMs?,onlineTimeoutMs?,maxWsBufferedBytes?}}` | `{}` | 推送可调参数 |
| `exec.output` | evt | broker→peer | `{execId,stream:'stdout'\|'stderr',data,truncated?}` | — | 流式输出 |
| `exec.exit` | evt | broker→peer | `{execId,code:number|null,signal:string|null,reason}` | — | exec 结束 |
| `term.closed` | evt | broker→peer | `{channel,reason}` | — | channel 关闭 |
| `update.progress` | evt | broker→peer | `{updateId,phase,detail?}` | — | 升级进度 |
| `update.failed` | evt | broker→peer | `{updateId,phase,detail?}` | — | 升级失败 |
| `config.applied` | evt | broker→peer | `{rev}` | — | 配置生效确认 |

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
- `ERROR_CODES` 新增 `UNSUPPORTED_BY_DEVICE`（`PeerRouter` / `web-server` 在转发前按 caps 拒绝；REST 映射 501）。

## v2：fs / git / chat op

均为 `strict`。fs/git/chat 的原始数据（`data`/`data` in writeChunk）用标准 base64，
编码后长度不得超过 `MAX_BASE64_CHUNK_CHARS`；大文件按 `offset`/`length` 分块（≤ `FS_CHUNK_BYTES`）。

| op | kind | 方向 | body | 响应 | 用途 |
|---|---|---|---|---|---|
| `fs.list` | req | peer→broker | `{path}` | `{entries:[{name,type:file\|dir\|symlink,size,mtimeMs}]}` | 目录列表 |
| `fs.stat` | req | peer→broker | `{path}` | `{type,size,mtimeMs,mode,isBinary,sha256?}` | 文件元信息；sha256 仅 ≤8 MiB |
| `fs.read` | req | peer→broker | `{path,offset?,length?}` | `{data,eof,totalSize}` | 分块读取（base64） |
| `fs.writeBegin` | req | peer→broker | `{path,baseSha256:string\|null,size}` | `{uploadId}` | baseSha256=null 表示新建 |
| `fs.writeChunk` | req | peer→broker | `{uploadId,offset,data}` | `{}` | 分块上传（非空 base64） |
| `fs.writeCommit` | req | peer→broker | `{uploadId}` | `{sha256,mtimeMs}` | 复核 base sha256 后原子替换；冲突回 `CONFLICT` |
| `fs.writeAbort` | req | peer→broker | `{uploadId}` | `{}` | 丢弃临时块 |
| `fs.mkdir` | req | peer→broker | `{path,recursive?}` | `{}` | 新建目录 |
| `fs.rename` | req | peer→broker | `{from,to}` | `{}` | 重命名 |
| `fs.delete` | req | peer→broker | `{path,recursive?}` | `{}` | 删除 |
| `fs.watch` | req | peer→broker | `{path}` | `{watchId}` | 监听已打开文件；每设备 ≤64 |
| `fs.unwatch` | req | peer→broker | `{watchId}` | `{}` | 取消监听 |
| `fs.changed` | evt | broker→peer | `{watchId,path,kind:modified\|created\|deleted\|renamed}` | — | 文件变化（150ms 防抖） |
| `git.status` | req | peer→broker | `{root}` | `{branch:string\|null,ahead,behind,upstream?,changes:[{path,origPath?,index,workingTree,kind}]}` | 工作区状态 |
| `git.diffBase` | req | peer→broker | `{root,path,ref:HEAD\|INDEX,offset?,length?}` | `{data,eof,totalSize}` | 分块 diff（base64） |
| `git.stage` | req | peer→broker | `{root,paths:string[]}` | `{}` | 暂存 |
| `git.unstage` | req | peer→broker | 同上 | `{}` | 取消暂存 |
| `git.discard` | req | peer→broker | 同上 | `{}` | 放弃修改 |
| `git.commit` | req | peer→broker | `{root,message}` | `{}` | 提交 |
| `git.branches` | req | peer→broker | `{root}` | `{current:string\|null,branches:[{name,current,remote?}]}` | 分支列表 |
| `git.checkout` | req | peer→broker | `{root,branch}` | `{}` | 切换分支 |
| `chat.create` | req | peer→broker | `{engine,cwd,mode?}`（mode 取该引擎原生模式；缺省用默认值） | `{chatId}` | 新建对话 |
| `chat.list` | req | peer→broker | `{includeClosed?,cursor?}` | `{chats:ChatSummary[≤200],nextCursor?}` | 对话列表分页 |
| `chat.send` | req | peer→broker | `{chatId,text,attachments?[{kind:file\|selection,path,startLine?,endLine?,text?}]}` | `{}` | 发消息 |
| `chat.interrupt` | req | peer→broker | `{chatId}` | `{}` | 中断生成 |
| `chat.approve` | req | peer→broker | `{chatId,requestId,decision:once\|session\|reject}` | `{}` | 审批（单写者，见下） |
| `chat.setMode` | req | peer→broker | `{chatId,mode}` | `{}` | 仅 idle 可调用，否则 `CHAT_BUSY` |
| `chat.subscribe` | req | peer→broker | `{chatId,fromSeq,subscriptionId?}` | `{subscriptionId,summary,replayTo}` | 回放屏障 |
| `chat.unsubscribe` | req | peer→broker | `{chatId}` | `{}` | 只停止推送，不影响 host |
| `chat.close` | req | peer→broker | `{chatId}` | `{}` | 中断本轮、pending 置 expired、停止 host；幂等 |
| `chat.event` | evt | broker→peer | `{chatId,seq,event:ChatEvent,subscriptionId?}` | — | 对话事件流（回放帧带 id，实时帧不带） |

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
- channelId 由本地 Web BFF（`UiHub`）分配并登记归属，同一 ws 上的二进制帧按 channelId 分发。

## browser ⇄ web-server（`/ws/ui`）op 表

`uiOps` / `UiReqBody<T>` / `UiResBody<T>` / `UiEvtBody<T>` 与 broker 侧同构。

| op | kind | 方向 | body | 响应 | 用途 |
|---|---|---|---|---|---|
| `devices.subscribe` | req | browser→web | `{deviceIds?:string[]}` | `{devices:DeviceSummary[]}` | 订阅设备状态（省略/空 = 全部，整体替换订阅集） |
| `resume` | req | browser→web | `{deviceIds?,updateIds?,terminals?[{deviceId,session,cols,rows}],watches?[{deviceId,path}],chats?[{deviceId,chatId,fromSeq}]}` | `{devices,updates,terminals[{deviceId,session,channel}],failedTerminals?,watches?,failedWatches?,chats?,failedChats?}` | 重连后恢复订阅并重开终端/watch/对话订阅 |
| `term.open` | req | browser→web | `{deviceId,session,cols,rows}` | `{channel}` | 打开终端，返回 `UiHub` 分配的 u32 channel |
| `term.resize` | req | browser→web | `{channel,cols,rows}` | `{}` | 终端 resize |
| `term.close` | req | browser→web | `{channel}` | `{}` | 主动关终端 |
| `device.status` | evt | web→browser | `{device:DeviceSummary}` | — | 在线状态/metrics/版本变化 |
| `device.removed` | evt | web→browser | `{deviceId:string}` | — | 设备已被移除（凭据吊销、列表删除） |
| `exec.output` | evt | web→browser | `{deviceId,execId,stream,data,truncated?}` | — | exec 输出转发 |
| `exec.exit` | evt | web→browser | `{deviceId,execId,code,signal,reason}` | — | exec 结束转发 |
| `term.closed` | evt | web→browser | `{channel,reason}` | — | 终端 channel 被关闭 |
| `update.status` | evt | web→browser | `{update:UpdateRecord}` | — | 升级状态变化 |

终端数据收发仍走同一 ws 的二进制帧（browser 侧也是 `[u32 channelId][bytes]`）。

## REST DTO

全部 `strict`，时间戳统一 ISO 8601（UTC，带 `Z`）。

| 场景 | 导出 |
|---|---|
| 登录 | `loginRequestSchema` / `loginResponseSchema` |
| 登出 | `logoutResponseSchema`（`{ok:true}`） |
| 节点与本地 Web 信息（兼容路径） | `gatewayInfoResponseSchema`（`GET /api/gateway`：`{version,protocol,startedAt,updateAvailable?,workspace?}`，沿用历史兼容路由名） |
| 通用 REST 错误 | `apiErrorResponseSchema`（`{error:{code,message}}`） |
| 运行期配置 | `configResponseSchema` / `configReloadResponseSchema` / `configUpdateRequestSchema`（`{params}`） |
| 入域令牌 | `createJoinTokenRequestSchema` / `createJoinTokenResponseSchema` |
| enroll | `enrollRequestSchema` / `enrollResponseSchema` |
| 设备列表 | `deviceSummarySchema`（公共）/ `deviceListQuerySchema` / `deviceListResponseSchema` |
| exec 发起/终止 | `execRequestSchema` / `execResponseSchema` / `killExecResponseSchema` |
| 会话 CRUD | `createSessionRequestSchema` / `createSessionResponseSchema` / `listSessionsResponseSchema` / `killSessionResponseSchema` |
| updates 查询/发起 | `updatesQuerySchema` / `createUpdateRequestSchema` / `updateRecordSchema`（公共）/ `updateListResponseSchema` / `updateResponseSchema` |
| 制品仓库 | `artifactInfoSchema` / `artifactUploadRequestSchema`（tgz/manifest/sig 三个 base64 字段）/ `artifactUploadResponseSchema` / `artifactListResponseSchema` |

`ArtifactKind` 为 `gateway`（历史兼容保留） | `broker` | `runtime` | `launcher`。四类制品均可通过
`/api/artifacts` 上传与列出；Zero-Hub 下 `updateAvailable` 按节点运行中的 `broker` 版本计算。

`POST /api/artifacts` 的三段内容都用 base64：签名对象是 manifest 的**原始字节**，不能由 JSON 重新编码。

制品 manifest：`artifactManifestSchema`，字段 `name`、`version`、
`protocol{min,max}`（`min<=max`）、`sha256`（64 位小写十六进制）、`node`、`platform`。
签名与 tgz 校验不在本包（无 IO），只提供结构校验。

## 错误码

`BROKER_DISCONNECTED`、`BROKER_UPDATING`、`PROTOCOL_UNSUPPORTED`、`UNAUTHORIZED`、
`NOT_FOUND`、`BAD_REQUEST`、`TIMEOUT`、`CONFLICT`、`SERVICE_UNAVAILABLE`、`INTERNAL`、
`UNSUPPORTED_BY_DEVICE`、`CHAT_BUSY`、`APPROVAL_STALE`、`AGENT_CONFIG_TOO_LARGE`
（`ERROR_CODES` / `errorCodeSchema`）。`SERVICE_UNAVAILABLE` 对应 REST 503（服务端维护或暂不可用），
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
8. UI 的 `term.open` 由本地 Web BFF（`UiHub`）分配并返回 u32 `channel`；`resume` 允许浏览器带上
   之前打开的 `{deviceId,session}` 让 BFF 直接重开并回传 channel。
9. `UpdateRecord.status` 补为 `pending|running|succeeded|failed|rolled_back|halted|unknown`，
   `target` 为 deviceId（或历史兼容值 `'gateway'`）。
10. updates 对账以**最后一次 hello 回执**为准：broker 新版本可能在 launcher 确认前先报
    `succeeded`，候选回滚后旧版本会用同一 updateId 再报 `rolled_back`/`halted`，允许覆盖。
11. `hello.home` 为设备用户 home 目录（可选，旧 broker 不传）。对端节点 / BFF 同步后经
    `DeviceSummary.home` 下发；broker 收到 `session.create.cwd` 为 `~` 或 `~/...` 时展开为 home，
    `cwd` 不存在回 `BAD_REQUEST`，message 为面向人的「目录不存在：<path>」。
12. `DeviceSummary.updateAvailable` 由服务端/节点判定：对 kind=broker 的每台设备（按 `device.version`），
    在发布源或制品仓库中筛选协议区间包含当前 `PROTOCOL_VERSION`、版本号不同于当前版本、
    且新于当前版本的制品（同核心版本按上传时间）；变化经 `/ws/ui` `device.status` 下发。
    兼容端点 `GET /api/gateway` 的 `updateAvailable` 用于当前承载本地 Web 的节点自身。
13. `resume.failedTerminals` 只在有终端未能重开时出现，每项为
    `{deviceId,session,error:{code,message}}`（如设备离线 `BROKER_DISCONNECTED`、
    会话不存在 `NOT_FOUND`），不再静默丢弃。
14. `GET /api/gateway`（管理员，历史兼容路由）返回 `{version,protocol,startedAt,updateAvailable?,workspace?}`；
    `version` 在 launcher 管理下读 `current/manifest.json`，裸进程优先构建注入、否则包版本。

## Phase C W1.1（评审修订，权威规格）

本节合并原 Phase C 契约稿 §8 的全部裁决（B1–B6、M1–M8、N1；契约稿已删除）。
实现或联调遇到歧义时以本节为准。

### B1 broker 能力协商（WS 升级握手）

- broker 连接对端时在 HTTP 升级请求带 `x-starhive-features`（`FEATURE_HEADER`），
  值为 `chat.v2,agentConfig.v1,engines.v1` 等；对端在 101 响应头回双方交集。
- 旧端忽略未知头，因此协商不改变 hello 回执形状（回执里的 `features` 字段已作废）。
- broker 只有在响应头拿到协商结果后，才在首个 hello 声明 `caps:'chat'`、上报 `engines`，
  之后才允许发新 op / 新事件；对端只有请求头拿到协商结果才使用新形状。
- 协商结果绑定当前 `connGen`，重连重新协商。
- 工具：`FEATURE_HEADER`、`FEATURE_QUERY`、`BROKER_FEATURES`、`parseFeatureHeader`、
  `formatFeatureHeader`、`negotiateFeatures`、`isBrokerFeature`；发送端用
  `buildBrokerHelloBody(negotiated, data)` / `buildBrokerHeartbeatBody(negotiated, data)`，
  未协商时输出与旧 broker 完全一致。

### B2 UI 能力协商（查询参数 opt-in）

- 新 Web 连接 `/ws/ui?features=chat.v2,agentConfig.v1,engines.v1`（浏览器不能自定义头）。
- 未协商连接：`@starhive/web-server` 一律投影成旧形状，包括设备列表、`resume`、`chat.subscribe` 回执与
  `device.status`；`chats.changed` / `engines.status` / `agentConfig.changed` 不发送；
  带 `subscriptionId` 的 v2 `chat.event` 直接丢弃，也**不建立 v2 聊天订阅**（回 `{}`，
  broker 收不到 subscribe）；`resume.chats` 的项返回 `PROTOCOL_UNSUPPORTED`。
- REST 新字段仅当请求头 `x-starhive-features` 含 `engines.v1` 时返回。
- 纯函数：`projectLegacyUiEventBody`、`projectLegacyDeviceSummary`、`projectLegacyResumeResponse`、
  `projectLegacyChatSubscribeResponse`；测试用旧解析器副本证明投影可被旧端接受。

### B3 回放屏障（按订阅路由）

- `chat.subscribe` 请求可带 `subscriptionId`（`UiHub` 为本窗口分配），响应为
  `{subscriptionId, summary, replayTo}`；`resume.chats` 成功项同形。
- `web-server` → UI 的 `chat.event` 可带 `subscriptionId`：带 id 表示定向回放帧，只发给发起该订阅
  的窗口连接；不带表示实时帧，按 `(deviceId, chatId)` 广播给所有订阅者。
- broker 回放帧（seq ≤ replayTo）必须原样带回 `UiHub` 下发的 `subscriptionId`；实时帧不带。
- 交付顺序（host 保证）：订阅回执 → snapshot（如有）→ 连续回放直到 `replayTo` →
  实时帧（seq > `replayTo`）。订阅窗口在回执前收到的实时帧按 seq 暂存，回放完成后合并。
- 同一窗口再次订阅时用新的 `fromSeq` 重新取屏障，不直接返回空。
- `UiHub` 负责生成/路由 `subscriptionId` 并按窗口投递。

### B4 设备覆盖（按条目类型严格校验）

- `deviceOverrides.fields` 按 `itemKey` 类型分别建 schema，取值为该条目字段的 Partial；
  model 的 `keySecret` 只能是 `SecretRef`；env/header 只能是 literal 或 secret 联合；
  禁止 `null`、禁止未知键；`engines` 允许按引擎做局部 patch。
- `validateAgentConfig(config) → {ok} | {ok:false, errors[]}` 对全局配置和每台有覆盖的设备
  各跑一遍 resolve，再用最终 schema 校验；写入 Workspace / 持久化前调用。
- 负测用真实字段（`keySecret`、env、header）注入明文，必须被拒绝。

### B5 / B6 大内容与帧预算

- Skill 正文/附件、子代理 prompt、全局指令超过 64 KiB 一律存 `{blob:sha256,size}`；blob 以
  sha256 内容寻址，hub 存 `state/agent-blobs/<sha256>`。不带正文的配置帧只带引用。
- `agentConfig.blobGet{sha256,offset,length}`（broker 拉取）与
  `agentConfig.scanBlobGet{scanId,sha256,offset,length}`（对端拉取扫描内容）单块原始数据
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
- 上传请求体预算由 `@starhive/web-server` 路由层校验。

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

- `ENGINE_LOCK` 是 protocol 常量，编进已签名 broker；控制端只下发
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
- `session.create` / `term.open` 新建路径使用 `creatableSessionKindSchema`（当前覆盖全部已知会话类型，含 `shell` 与各引擎终端会话）；
  读取/列出/关闭存量会话接受完整类型枚举。

### N1 兼容测试与确定性

- 旧解析器副本固定在 `packages/protocol/src/__fixtures__/v113ce0c/`（从 git 113ce0c 原样复制）。
- 兼容测试用新端**实际构造的完整帧**（含上述 build 函数）覆盖未协商、已协商、UI 投影；
  门控测试证明未协商的 v2 chat.event 被丢弃。
- 根 `vitest.config.ts`（及 web）把 `@starhive/protocol` 别名到 `packages/protocol/src/index.ts`，
  避免测试跑过期 `lib`；改协议后同步修复 `broker` / `web-server` 等现有测试（最小适配）。
- 事件联合恢复为 `discriminatedUnion`（基于基础对象构建）；`approval_res` 的条件校验放在
  联合之外用 `superRefine`，同时保留单独导出的 schema 与错误路径。
- 引擎集合、平台集合、按引擎模型 schema 各只保留一份定义，避免循环引用。

## chat.v3（修订稿 r2，已过两轮 oracle；对齐 OpenCode v2.2.1 Web 与 VS Code Claude Code 2.1.330 面板）

目标与证据见计划 `~/.claude/plans/opencode-opencode-claude-vscode-cryptic-crane.md`（含锁定版本探针结论）。
交互以 `docs/design/chat-parity/`（2026-11-22 批准）为准。本节定协议形状与不变量；实现前先改本节。
**不是一个开关整包放行**：按 V11 分批，每批各自通过失败路径验收后才对外公布对应能力。

### V0 前提与分层
- **回滚下限**：P1a 上线后才允许写入任何 v3 事件。P1a 读到未知事件时保留原行，并投影为同 seq 的 `gap{reason:'unsupported_event'}`。`AgentConfig` 同样使用兼容读者：未知字段保留，绝不退化成空配置；这一条随 P1a 一起发布，之后才允许写 `models`。
- v3 只追加新事件类型和新的可选字段，不改既有字段的语义。
- **三层能力**：
  1. 连接层：feature `chat.v3`，只表示「能解析 v3 形状」。
  2. 会话层：`chat.catalog` 表示本对话（绑定的引擎和配置）允许什么。
  3. 对象层：消息 `actions`、请求 `choices`、队列项 `actions`，表示此刻能做什么。没有可证实的锚点或前置条件，就不给破坏性动作。Web 不得按引擎名推断能力。
- `agentConfig.v2` 单独协商（见 V7）。

### V1 混版：下行投影 + 上行约束
- **下行投影**用纯函数 `projectChatFrameToV2({seq, event, subscriptionId?})`，输入是完整信封。规则：
  - **每个**不受支持的事件恰好产出一个 `gap{fromSeq:seq, toSeq:seq, reason:'unsupported_event'}`；`subscriptionId`、`replayTo`、`baseSeq` 原样保留。
  - `message` / `tool_call` / 普通 `approval_req` 去掉 v3 字段后照常下发。
  - `approval_req{kind:'edit'|'plan'}`、`question_req` 一律投影为 gap。
  - 结果事件**自带持久分类**：`approval_res.requestKind?`、`question_res`。投影不依赖「这个连接见过 req」。edit/plan/question 的结果投影为 gap，普通审批结果照常下发，这样能清掉旧窗口的 pending。
  - `snapshot` 递归投影：messages 去字段；pending 只保留普通审批；新字段删掉。只从快照进入的旧窗口不保证能看到升级提示。
- **职责**：
  - broker 按本次 peer 连接投影；
  - `web-server`（`UiHub`）在 B3 路由**之后**按每个 Web 连接分别投影；
  - 两处都不改日志、不改共享广播对象，也不按最老窗口取全局交集。
  - 无 `chat.v2` 时仍按 B2 处理；图片仍按 `chat.images.v1`。
- **上行约束**（隐藏按钮不算授权检查）：
  - `web-server` 转发 op 时附 `clientProto: 2|3`（由本 Web 连接的协商结果决定），host 据此校验：
  - `clientProto:2` 的 `chat.approve` 命中 edit/plan 请求 → `UNSUPPORTED`，不消费；问题请求只能经 `chat.answer` 处理。
  - OpenCode 有暂存回退时，`clientProto:2` 的 `chat.send` 被拒（`REVERT_STAGED`）。v3 的 send 必须带 `revertVersion` 等于当前暂存版本，否则同样被拒，防止拿过期横幅提交别人暂存的回退。
  - 目标 broker 或活 host 不支持的 v3 字段（queue、mentions、command、shell）一律拒绝，不静默降级成普通 prompt。v2 形状的 `chat.send{chatId,text,attachments}` 继续接受。

### V2 消息关联与锚点
- `ChatMessage` 增加可选字段：
  - `id`：host 分配，对话内唯一，跨压缩稳定；
  - `clientMessageId`：Web 生成的 UUID，用户消息会回显；
  - `actions?: ('fork'|'rewindFiles'|'forkAndRewind'|'revert')[]`。
- 幂等：同一 `(chatId, clientMessageId)` 重试同样内容不重复发送；内容不同则返回 `CONFLICT`。
- **原生锚点不上线**。host 在对话目录维护 `anchors.jsonl`，只追加，记录：
  - `{id, nativeSession, generation, claude?:{userUuid, prevUuid?}, opencode?:{messageId}}`；
  - `generation` 在原生压缩、上下文重建、revert commit 时递增。
- 执行破坏性操作前要**重新校验**锚点仍属于当前原生 session 和当前 generation，校验不过就不给这个 action：
  - 首条输入没有 `prevUuid`，所以不给 fork；
  - 绝不省略参数，避免意外从最新位置分叉。
- 子 chat 用子 session 的真实消息重建映射，不按文本或 `_seq` 后缀推导。子 chat 不继承活着的 pending、队列和本对话授权。

### V3 帧预算与 blob
- **预算算法**（构建函数统一实现，产不出合法帧就在发布 seq 或产生副作用**之前**拒绝）：
  - 单帧上限：1 MiB 减去每跳信封预留 `CHAT_ENVELOPE_RESERVE = 8 KiB`（覆盖 deviceId、subscriptionId、id 两跳的差异）。
  - `approval_req`、`question_req` 事件自身编码 ≤8 KiB（只约束这两类事件，不约束所有 RPC）。
  - **snapshot 按序分配**：
    1. pending（审批 + 问题，上限 32 × 8 KiB）先预留，绝不截断；
    2. draft 按**编码字节**限 64 KiB，超出带 `truncated`；
    3. todo / queue / usage / model / revert 各 16 KiB 上限，超出带 `truncated` 和分页；
    4. 剩余空间给 messages（从旧到新丢弃，带 `truncated`）。
  - 测试覆盖：32 个满额 pending、高转义 draft、多字节字符。
  - 发出的 op 同样计量。`chat.approve.edited.text` 编码后 ≤256 KiB；超出时该提案 `editable:false`。
- **超限的原生请求**（问题或表单编码后超过 8 KiB）：host 取消或拒绝原生请求，并写一条有界的 `notice`。不丢事件、不截选项、不留无解的 pending。
- **blob**：
  - 引用形状：`ChatBlobRef{blobId, bytes, sha256, mime}`。
  - **按对话授权**：对话目录有 `blobs/index.jsonl`，登记 blobId 到 sha256 和来源 seq/requestId 的映射。`chat.blobGet{chatId, blobId, offset, length}` 只接受本对话 index 里的 blobId，知道哈希不等于能读。`offset`、`length` 要校验，单块原始数据 ≤512 KiB。
  - 配额：单个 blob ≤32 MiB，单个对话 ≤512 MiB。
  - **fork**：子 chat 对外可见**之前**，把继承的 blob 硬链接（跨文件系统时复制）进自己的目录并登记。每个 chat 持有独立引用，所以删除父 chat 或压缩父日志都不影响子 chat。创建失败时清理孤儿。

### V4 交互请求
- **确认语义按适配器定义**（扩展 M1）：
  1. 非法输入不消费；
  2. 第一个有效决定占用该请求，占用期间第二个窗口返回 `APPROVAL_STALE`；
  3. **确定未发出**（写入或连接在发送前失败）→ 恢复 pending，可以重试；
  4. **可能已送达**（发送后才出错）→ 记 `expired`，note「结果未知」，不自动重发；
  5. 确定送达后才写终态并 ACK。

  传输断线不取消请求；原生侧撤销、host 或引擎死亡时结束 pending。各引擎的「送达」口径：
  - Claude：`control_response` 写入 stdin 的回调成功即算送达；回调报错算未发出。适配器要在写入成功**之后**才删除自己的原生 pending（修 `claude.ts` 先删后写的问题）。
  - OpenCode：HTTP 2xx 算送达；连接在发送前就被拒算未发出；其余网络错误算结果未知。
- **提案审阅**（`approval_req{kind:'edit'}`，Claude default/acceptEdits/plan 模式下的 Edit 和 Write）：
  - 字段：`proposal{proposalId, path, added, removed, preview, patchRef, baseState:'absent'|'present', editable}`。host 保存原请求、提案版本和底稿哈希；**客户端只回 `proposalId`**，不回哈希。
  - 普通接受：host 先重新比对底稿；底稿变了就把旧请求记为 `expired`（note「文件已变化」），并发起一个新 requestId 的新提案，所有窗口同步更新。
  - 编辑后接受：`edited{proposalId, text}`。Edit 只允许改 `new_string`，`file_path`、`old_string`、`replace_all` 锁住不动；Write 只允许改 `content`，路径锁住；新建文件的前置状态是「原先不存在」。**不允许**把 Edit 改成 Write。
  - 从 host 校验底稿到 CLI 真正落盘之间有个窗口。只有锁定版本的「最终文件字节」契约测试证明原生的陈旧写保护覆盖这个窗口后，才把该工具的 `editable` 置 true；在那之前只提供接受和拒绝。
- **计划审阅**（`approval_req{kind:'plan'}`，只在 plan 模式下触发，`input:{}`）：
  - 正文只取**能归属到本 session、本轮**的来源：本轮由本 session 的 Write/Edit 工具写入隔离配置目录 `plans/` 的文件内容（host 在工具调用时冻结成 blob）。
  - 没有文件、有多个候选或归属不明时，不出「已审阅该计划」的批准，退回普通权限卡。
  - 批准时带 `nextMode`（`default` 或 `acceptEdits`），host 在串行段内把回传和切换模式一起原子完成。
  - 「要求修改」的批注走拒绝 `message` 发出；批准时的批注不承诺送达模型。
- **问题**：
  - 事件：`question_req{requestId, ownerRef, questions:[{key, header?, question, multiSelect, allowOther, required, options:[{value, label, description?}]≤8}]≤4}`。
  - 回答：`chat.answer` 是严格互斥联合，`{chatId, requestId, answers: Record<key, string[]>}` 或 `{chatId, requestId, cancel:true}`。host 逐题校验必答、单选/多选、未知或重复的 key、`allowOther`。
  - 结果：`question_res{requestId, status, by, summary?}`，`summary` 是有界答案摘要，供重连后恢复「已回答」状态。
  - Claude 以问题文本作原生 key，多选用 `", "` 拼接。问题文本重复、或选项值里含 `", "` 的情况不能无歧义编码，这类请求退回为不支持：host 拒绝工具并写 `notice`。
  - OpenCode 用选项的 `value` 往返，回复发到 `ownerRef` 对应的 session 和 form。不支持的表单类型明确取消。

### V5 发送、排队、命令
- v3 `chat.send{chatId, clientMessageId, input, delivery?, revertVersion?}`。`input` 是互斥联合：`prompt{text, attachments?, mentions?}`、`command{name, args?}`、`shell{command}`。
- **delivery**：
  - Claude：`queue` 映射 `priority:'later'`，`interrupt` 映射 `'now'`。第一批只公布这两种，原型里没有 Claude 插话；`next` 是注入当前轮而不是新的一轮，不对外公布。
  - OpenCode：`queue`、`steer` 走 inbox；`interrupt` 是先中断、等 idle 再发。
- **送达口径**：
  - Claude 以 `command_lifecycle{command_uuid}` 为准：`started` 算 delivered，`completed` 收尾，`cancelled` 归到实际被取消的那个 uuid。不能从写入 ACK、用户回显或第一条 `result` 推断。
  - 队列事件：`queue{items:[{clientMessageId, preview, delivery, state, version, actions}]}`，每次全量替换。
  - 手动停止后，队列项保留，等用户处理。
- **queueEdit**：`chat.queueEdit{chatId, clientMessageId, version, op:'cancel'|'steer'|'replace', text?}`。
  - `replace`（OpenCode 的「重投后段 + 取消原项」）在证明不会出现「原项已送达、替代项又送达」之前不公布。
  - Claude 的 `cancel` 只有在锁定版本有可证实的取消通道时才公布。
- **执行端校验**：v2 文本和 v3 联合走同一套规范化和白名单。
  - 会改变模型、权限、会话状态的命令（如 `/model`、`/permissions`、`/clear`）不能绕过对应的类型化 op，要么映射过去，要么拒绝。
  - 普通 prompt 首字符是 `/` 或 `!` 时按纯文本处理，不当作命令。
  - 黑名单常量 `CHAT_COMMAND_DENYLIST`（login/logout/账号/provider 类）在 broker 端生效。
  - 模型只能从本对话的 magpie 目录里选。

### V6 目录与模型
- `chat.catalog{chatId}` 返回 `chatCatalogResponseSchema`：
  - `configRev`、`features[]`；
  - `commands[{name, description?, source?:'builtin'|'project'|'skill'|'server'|'client', args?}]`，已排除 `CHAT_COMMAND_DENYLIST` 和终端专属命令；
  - `models[{id, label?, note?, thinking?, efforts?, variants?, contextWindow?, default?}]`，其中 `default` 由 `defaultModels` 推导，仅供展示；
  - `current{model, variant?, effort?, thinking?, agent?, mode?}`；
  - `agents[{name, description?, mode?}]`：OpenCode 的自定义 primary agent 不带 `mode`；
  - `skills[{name, description?, source?}]`；
  - `mcp[{name, state:'connected'|'pending'|'failed'|'disabled', tools?, error?}]`：`needs-auth` 不对外公布（不做 OAuth），映射为 `failed` 并在 `error` 说明。
  - 只公布锁定版本验证过的组合（effort/thinking/variant、MCP 动作等）；
  - 事件 `catalog_changed{}` 提示 Web 重新拉取。
- `chat.mcp{chatId, op:'status'|'toggle'|'reconnect', name?, enabled?}`：Claude 对应 `mcp_status` / `mcp_toggle` / `mcp_reconnect`；OpenCode 的 toggle 对应 connect/disconnect，reconnect 是 disconnect 后再 connect。
- `chat.setModel`：失败时不改 current；运行中提交的，下一轮起生效。
- `chat.setMode`：v3 下放开运行中切换，按引擎能力公布：
  - Claude `set_permission_mode` 即时生效；
  - OpenCode 切 agent，下一条消息起生效；
  - v2 端仍只能在空闲时切换。
- **配置 rev 钉住**：catalog 和执行端使用的，必须是该对话 `meta.configRev` 对应的那一份有效配置。broker 保留仍被活着的对话引用的 rev 渲染目录。旧 rev 已不可恢复时，对话进入「配置已变化」状态，用户明确点「按当前配置继续」才更新 `configRev`。不回落到最新配置，也不回落到本机凭据。

### V7 模型目录（`agentConfig.v2`）
- `ModelService.models?: {claude?, codex?, opencode?: ModelEntry[]}`，`ModelEntry{id, label?, variants?, efforts?, thinking?}`。**默认模型仍只由 `defaultModels` 决定**，只保留这一个真值。
- 未协商 `agentConfig.v2` 的 broker：收到的配置投影掉 `models`，catalog 只列默认模型。
- 未协商的 Web：GET 时投影掉 `models`；PUT 时服务端**保留**持久化存储中已有的 `models`，旧页面保存不会删掉目录。
- 服务端读 `AgentConfig` 使用兼容读者（见 V0）。
- 设备覆盖只能改默认模型。

### V8 状态事件
- `tool_call` 新增可选字段：`kind`、`parentId`、`childRef`、`detail`（按 kind 的有界结构）、`durationMs`、`outputRef`。
- `reasoning_delta` 新增可选 `blockId`；`reasoning_end{blockId, durationMs}`。
- `tool_output{id, cursor, text}`：
  - OpenCode 按 shell 字节 cursor 读取；
  - Claude 只有后台任务 `get_task_output` 的尾部，标记为受限；
  - 补不回来的瞬时输出给出受限提示，不伪造完整输出。
- 其余事件（形状以 `chat.ts` 为准）：
  - `todo{items:[{id?, text, status:'pending'|'in_progress'|'completed'|'cancelled'}]}`；
  - `usage{turn?, context?, costUsd?, model?}`；
  - `compaction{phase:'started'|'completed'|'failed', trigger:'auto'|'manual', preTokens?}`；
  - `revert_state{staged, version, messageId?, files?}`；
  - `notice{level, code, message}`；
  - `model_changed{model, variant?, effort?, thinking?}`；
  - 队列项状态：`queued|sending|delivered|cancelled|failed`。
- **类型分层**（实现约定）：
  - `ChatEvent`（`chatEventSchemaV2`）保持 v2 类型面，旧组件的穷尽 switch 不受影响；
  - `ChatStreamEvent`（`chatStreamEventSchema`）是 v2+v3 的完整联合；
  - `chatEventSchema` 在运行时接受 v3，但类型面仍是 v2；
  - 新代码改用 `ChatStreamEvent`；
  - snapshot 分为 `chatSnapshotEventSchema`（v2）和 `chatSnapshotEventV3Schema`。
- usage 口径：
  - Claude：单轮用 `result.usage`，累计费用用 `total_cost_usd`，上下文用轮末一次 `get_context_usage{detail:'summary'}`；
  - OpenCode：取有效边界内最近一个 assistant 步骤的用量，除以该步模型的上限，上限未知时不给百分比。
- **子会话下钻**：`chat.childHistory{chatId, childRef, cursor?}` 分页读取子会话历史，只读。子会话里的交互请求以父对话的 `question_req` / `approval_req` 发出，用 `ownerRef` 路由回所属 session。
- **OpenCode 断线恢复**：先重新订阅并缓存事件，再按所属 session 补拉权威状态（消息、permission、form、inbox），然后按 ID 加状态/修订号合并。列表里消失的 pending 记为 `expired`。

### V9 会话操作（破坏性操作统一规则）
- **统一规则**：
  - 默认要求空闲，忙时返回 `BUSY`（UI 先提供「停止」）。
  - 在排他段内依次执行：确认 idle → 冻结队列 → 重新校验锚点和前置条件 → 执行。dry-run 的结果不等于稍后写入的许可。
  - 同一工作目录的兄弟对话做文件类破坏性操作时，manager 按 cwd 加锁。
  - 所有操作带 `opId` 实现幂等，断线重试不会多建一个子 chat。
- **`chat.fork{chatId, opId, messageId, files?: boolean}`** 返回分阶段结果：
  `{child?:{chatId}, files?:{status:'skipped'|'ok'|'partial'|'unknown', failed?: string[]}, restoredInput?: string, error?}`
  - Claude：`--resume <sid> --fork-session --resume-session-at <prevUuid>`。`files:true` 时先在原会话执行 `rewind_files(userUuid)`，结果如实写入 `files`；Bash 造成的改动不在回退范围内。
  - OpenCode：`fork{before}`，在同一个 fork 家族里进行，`restoredInput` 带回原消息给输入框。
  - 分批上线：纯对话分叉先于文件回退，单独回退先于 `forkAndRewind`。
- `chat.rewindFiles{chatId, opId, messageId}` 返回 `{status, filesChanged?, failed?, error?}`（Claude；需要设 `CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING=1`）。
- `chat.revert{chatId, opId, op:'stage'|'clear'|'commit', messageId?, version?}`（OpenCode）：
  - stage 会改文件，并递增 `revert_state.version`；
  - 下一次发送就会提交，见 V1 的 `revertVersion` 前置条件；
  - 非 git 目录、commit 失败、下次发送失败、队列自动发送这几种情况，要单独探针后才放行。
- 其余：`chat.compact`、`chat.rename`、`chat.archive`（须先结束对话；列表和恢复要支持已归档）、`chat.mcp`、`chat.export`（OpenCode）、`chat.diff{chatId, scope:'turn'|'chat', messageId?}`。
  - btw 能用已验证的命令表达，就不单设 op；skills 并入 catalog。

### V10 OpenCode 存储
- 每个 fork 家族共用一份数据：`<chatDir(familyRoot)>/opencode/`，包含 DB、WAL 和 `XDG_DATA_HOME`；子 chat 的 meta 记 `familyRoot`。家族成员表的增删由 manager 级的家族锁保护，防止「最后一个成员删除」和「新建 fork」并发。
- 关闭、归档时保留数据；家族最后一个成员删除时才清理。开放 fork 之前必须先验证「父对话先删，子对话仍能恢复」。

### V11 分批放行（已全部完成）
- **前置底座（P1a/P1b/P1c）**：
  - P1a/P1b 加上配置兼容读者，用真实制品验证发布和回滚；
  - 不需要新协议的展示改进；
  - 混版和预算测试夹具；
  - 锁定版本真实二进制探针（见 V12）。
- **第一批 v3（已上线）**：V0、V1、V3 加只读 catalog、blob 读取、状态展示（V8 除下钻外）。
- **第二批（已上线）**：问题卡；单次提案的接受、拒绝与编辑后接受；模型目录（`agentConfig.v2`）和 `chat.setModel`；Claude 排队加立即发送、OpenCode 排队和插话；命令发现与执行端校验。
- **第三批（已完成）**：OpenCode 家族存储（`<chatDir(familyRoot)>/opencode/`），消息锚点与代际失效，`chat.fork`、`chat.rewindFiles`、`chat.revert`（stage/clear/commit + `revertVersion` 门控）、`chat.queueEdit` `replace`、ExitPlanMode 计划审阅与批准切模式、`chat.compact`、`chat.rename`、`chat.archive`、`chat.mcp`、`chat.export`、`chat.diff`、`chat.childHistory` 及 OpenCode SSE 断线重连对账。

### V12 探针定稿（238de95，`.tmp/engine-probes/*.json`，覆盖上文对应「待探针」条款）
- **计划正文**（V4）：plan 模式下，CLI 在注入消息里指定计划文件 `<CLAUDE_CONFIG_DIR>/plans/<name>.md`；写这个文件不经过 `can_use_tool`。之后 ExitPlanMode 的 `can_use_tool.input` 带 `{plan, planFilePath}`，没有计划文件时为 `{}`。
  - 正文直接用 `input.plan` 冻结成 blob，以 `planFilePath` 和本轮 Write 记录做归属校验，不读「最近写入的文件」。
  - `input:{}` 时退回普通权限卡。
  - 批准时带 `updatedInput.plan` 会改写计划文件，并记 `planWasEdited`。这是「编辑计划后批准」的原生通道，可以公布。
- **Edit 陈旧写**（V4）：审批期间文件被外部改动，导致 `old_string` 不再匹配时，CLI 拒绝执行（`String not found in file`），文件保持外部内容。所以 Edit 的 `editable`（改 `new_string`）可以开放。
  - **Write 没有陈旧写保护**：目标文件在审批期间被外部创建或修改，照样会被覆盖。因此 Write 提案在 host 回传 allow 前必须再比对一次底稿（`baseState`、哈希），变了就作废并重新提案。这一步只缩小窗口、不能完全消除，`editable` 依然开放，在卡片上说明这一点。
- **运行中切模式**（V6）：Claude `set_permission_mode` 在等待审批和流式输出期间都即时生效，后续工具按新模式处理 → v3 允许运行中切换。
- **`@path` 展开**（V5）：Claude CLI 会把 `@file` 和 `@file#Lx-y` 展开成 Read 结果注入给模型 → Claude 的 `mentions` 就以 `@path[#Lx-y]` 文本形式发出，不设 `client_composed`。
- **排队取消**（V5）：`init.capabilities` 含 `interrupt_cancel_queued_v1`。`cancel_async_message{message_uuid}` 可以取消单个排队项，`interrupt{cancel_queued:true}` 停止当前轮并取消全部排队，两者的生命周期都是 `queued → cancelled` → Claude 的 `queueEdit.cancel` 可以公布。
- **OpenCode revert**（V9）：
  - 非 git 目录 stage 返回 `files:[]`，文件不变 → host 以「cwd 不是 git 仓库」判定，发 `notice{code:'revert_files_unsupported'}`，只回退对话。
  - stage 之后发的下一条 prompt（包括被并入当前轮的插话）会让回退定稿，被回退的消息永久消失，不产生 git 提交 → 印证了 V1 `revertVersion` 前置条件的必要性；stage 期间 queue 和 steer 也受同一约束。
- **OpenCode 表单**（V4）：表单输出强制 `value := label`，模型给的 value 会被丢弃 → `question_req.options[].value` 取表单的 value（即 label），回复用它。

## agy 系统引擎（`engines.v2`，2026-11-22 定稿，oracle 一审 BLOCK 后修订）

Google Antigravity CLI（`agy`，实测 1.5.14）作为第四个图形对话引擎接入。与另外三个引擎不同，它是**系统引擎**：
二进制由设备自己安装并自我更新，凭据是设备本机的 agy 登录。以下条款覆盖 M4/M5/V5/V6/V7 中与之冲突的部分，**仅对 agy 生效**。

### A1 引擎集合与系统引擎
- `ENGINE_NAMES = ['agy','claude','codex','opencode']`（`CHAT_ENGINES` 同源），系统默认执行引擎常量 `DEFAULT_ENGINE = 'agy'`。新增
  `MANAGED_ENGINES = ['claude','codex','opencode']`（锁表、安装器、Agent 配置按引擎 map 的键集合）与
  `SYSTEM_ENGINES = ['agy']`，以及 `managedEngineNameSchema`。
- `ENGINE_LOCK` 改为 `satisfies Record<ManagedEngine, …>`；`enginesEnsureBodySchema.engine` 用
  `managedEngineNameSchema`；安装器、引擎自动安装与 REST ensure 只遍历
  `MANAGED_ENGINES`。
- broker 用登录 shell 解析 `agy` 路径（同 `tools.ts` 的 `commandExists`），`agy --version` 取版本：
  找到即 `{status:'ready', activeVersion}`，否则 `{status:'missing'}`；探测失败写 `error`。启动时探测，
  之后在 `resolveRuntime('agy')` 时与每 10 分钟各重探一次，变化经 `engines.status` 上报。
- 界面把系统引擎显示为「系统安装 · v<版本>」，不给安装/更新按钮；缺失时提示「在设备上安装 agy 并登录」。
- 节点回滚到旧版时，带 `agy` 的 `engines` 被旧 `asEngines` 严格解析判为 null，直到下次 hello
  （旧 broker 协商不到 `engines.v2` 不会再带 agy）——无害，记录在此。

### A2 凭据与网络（覆盖 M5「绝不回退本机凭据」与 V6 末句「也不回落到本机凭据」）
- agy 只用设备本机登录（`~/.gemini/antigravity-cli/`），broker **不注入、不读取、不记录**其凭据；
  模型服务（`config.model`）与密钥对 agy 不是必需项。
- 未登录或配额耗尽：ACP 不报 JSON-RPC 错误，而是以 `agent_message_chunk` 文本（`⚠` 开头）+ `end_turn`
  结束。适配器识别后：未登录/凭据失效 → `error{kind:'auth'}`；配额 → `error{kind:'engine'}` +
  `notice{level:'warn', code:'agy_quota'}`。**不新增** `CHAT_ERROR_KINDS` 取值。文本照常保留为助手消息。
- 网络：broker 以 systemd 运行时没有用户的代理变量。broker 用交互登录 shell（`$SHELL -lic`，无 TTY、
  stdin 为 /dev/null、5 s 超时、进程级缓存），在前后哨兵行之间用 `env -0` 输出，只抽取
  `http_proxy/https_proxy/all_proxy/no_proxy`（大小写两种）注入 agy 子进程；失败视为无代理，不阻断启动。

### A3 Agent 配置（不改按引擎 map）
- **agy 的开关不进入 `engines` / 条目 `engines` / `deviceOverrides`**：这些 map 的键集合固定为
  `MANAGED_ENGINES`（`engineUseMapSchema` 不变；所有「遍历 `CHAT_ENGINES` 生成按引擎 map」的代码改为遍历
  `MANAGED_ENGINES`）。原因：旧版配置兼容读者对设备覆盖里的未知键报 `custom` 错误会整体退化为空配置，
  `mergePreservedFields` 也只保留顶层与 `model` 下的未知键。
- 新增**顶层**可选键 `systemEngines?: { agy?: { enabled: boolean, devices?: Record<deviceId, {enabled: boolean}> } }`
  （旧版读时剥离、存时保留）。缺省 = 启用。effective config 增加可选
  `systemEngines?: { agy?: { enabled: boolean } }`（已按设备解析）。
- agy 的 MCP 集合**派生**而非单独存储：条目对任一托管引擎启用，且 `engineCompat` 对 agy 不为 off
  （SSE → 新理由 `agy.mcp.sse-unsupported`）。Skills / Subagents 本期不下发（理由 `agy.unsupported`，仅展示）。
  指令只用全局正文（不进 `instructions.byEngine`）。agy 不进 `defaultModels` / `models`。
- 未协商 `engines.v2` 的 broker：`agentConfig.apply` 投影掉 effective 的 `systemEngines`。
  未协商的 Web：`GET /api/agent-config` 投影掉 `systemEngines`；`PUT` 时服务端从持久化存储**保留**
  `systemEngines`，并删掉已不存在的设备键。

### A4 协商与混版（feature `engines.v2`）
- `engines.v2` 表示「引擎集合可能含系统引擎 agy」，只在同时协商了 `engines.v1` 时生效。broker
  （`BROKER_FEATURES`）与 Web（`UI_FEATURES`；REST 经 `x-starhive-features` 自动带上）各自协商。
  这是一条**独立于** `chat.v2`/`engines.v1` 旧形状投影的新投影轴：当前线上的 Web（chat.v3 + engines.v1）
  就是「未协商 `engines.v2`」的旧端。
- `engineStatusMapSchema.agy` 可选；缺失 = `missing`。`agy` 在 `engines.v2` 协商端可进入 `deviceToolsSchema` 与 `SESSION_KINDS`；未协商端通过 A4 投影剔除。
- **broker → 未协商对端**：hello/heartbeat/`engines.status` 不带 `agy` 键；`chat.list` 过滤 agy 对话；
  agy 对话的 `chat.subscribe` 在登记订阅前回 `PROTOCOL_UNSUPPORTED`；agy `chat.create` 回 `PROTOCOL_UNSUPPORTED`。
- **peer → 未协商 broker**：A3 的 apply 投影；agy `chat.create` 回 `UNSUPPORTED_BY_DEVICE`（同图片附件门控）。
- **`web-server` → 未协商 Web**（WS 与 REST，REST 以请求头含 `engines.v2` 为准）：
  - 设备摘要（`GET /api/devices`、`/ws/ui` 设备事件、`resume`）与 `engines.status` 去掉 `agy`；
  - `GET /api/devices/:id/engines` 去掉 `agy`；
  - `chat.list` 过滤 agy 对话；`chat.subscribe` 命中 agy 对话回 `PROTOCOL_UNSUPPORTED` 并向 broker 退订；
    `resume.chats` 中的 agy 对话列入 `failedChats{code:'PROTOCOL_UNSUPPORTED'}`，不静默丢弃；
  - `GET/PUT /api/agent-config` 见 A3。（`chats.changed` 只有 `{deviceId}`，无需处理。）
- 新 Web 不依赖显式能力探测，agy 入口一律以 `device.engines?.agy` 存在为门控（两跳都协商才会出现）。
- **broker 回滚**：agy 对话 meta 经 `serializeChatMeta` 落盘：系统引擎**不写** `engine` 键，改写
  `engineExt:'agy'`，并显式删除磁盘上已有的 `engine` 键（`writeChatMeta` 的 `{...existing, ...meta}` 合并
  不得把它带回）。旧 broker 的 `normalizeMeta` 因缺 `engine` 跳过该对话，不会在 `isChatModeFor` 上崩溃；
  新 broker 读 `engine ?? engineExt` 并校验属于 `CHAT_ENGINES`。三个托管引擎的 meta 形状不变。
  测试断言：agy 对话在 create、bind、engine_session、setMode、rename、close 之后 meta.json 都不含 `engine`。
- 回滚后仍在 tmux 里运行的 agy agent-host 连不上 broker 时，10 分钟后自行退出（同时结束 `agy acp`）。
- **兼容测试**：新增 `__fixtures__/v271c0c5/`（历史基准协议原样复制）与旧版
  `lenientParseAgentConfig`/`mergePreservedFields` 副本；用新端实际构造的 UI/REST/broker 帧验证投影后可被旧解析器接受，
  并验证「新版写的配置 → 旧版读、存 → 新版读」往返不丢 `systemEngines`、不退化为空配置。

### A5 运行时与传输（ACP）
- `resolveRuntime('agy')` 顺序：系统探测（非 ready → `not-installed`）→ 配置可选（无配置时 `configRev=0`、
  MCP 与指令为空）→ `systemEngines.agy.enabled`（false → `no-config`「已被 Agent 配置停用」）→ 不检查模型服务与密钥。
  返回值无渲染目录（`configDir` 不使用）；MCP 与指令取自 `meta.configRev` 对应的已保留 rev（`retainRev`），
  不取最新配置（V6）。
- 适配器 `chat/adapters/agy.ts` 启动 `agy acp`（stdio JSON-RPC 2.0，按行分帧），cwd = `meta.cwd`（用户项目目录），
  env = `process.env` + A2 代理变量 + MCP 引用的密钥变量。不用 stream-json 打印模式（不能审批、不能中断）。
- 启动：`initialize{protocolVersion:1, clientCapabilities:{fs:{readTextFile:false,writeTextFile:false},terminal:false}}`
  → 新对话 `session/new{cwd, mcpServers}`；恢复 `session/resume{sessionId, cwd, mcpServers}`（不回放，历史以 broker
  日志为准），失败则新建会话并发 `notice{code:'agy_resume_failed'}`。`sessionId` 经 `engine_session{resumeId}`
  持久化。全局指令经 `session/new._meta.antigravity.systemPrompt.append`（字符串）注入：仅当 `initialize` 公布
  `agentCapabilities._meta.antigravity.systemPrompt.append: true` 时注入，否则不注入（1.5.14 实测生效，且随会话保存，
  `session/resume` 后仍生效、无需重传；resume 不带 `_meta`）。指令正文由 apply 写入 rev 目录根 `agy-instructions.md`。
- 对话绑定的 rev（`meta.configRev > 0`）经 `resolve(engine, {configRev})` 取用；GC 按磁盘未关闭对话的
  `meta.configRev`（`pinnedRevs`）与运行期 `retainRev` 保活（跨 broker 重启不误删）；若旧 rev 目录已丢失，
  记录告警并平滑回落到当前配置（无当前配置则为空配置）并重绑 `meta.configRev`。
- MCP 用 ACP 形状：stdio `{name,command,args,env:[{name,value}]}`、http `{type:'http',name,url,headers:[{name,value}]}`。
- 事件映射：`agent_message_chunk`→`text_delta`；`agent_thought_chunk`→`reasoning_delta`（段落级，可能早于
  对应工具调用）；`tool_call`/`tool_call_update`→`tool_call`（`kind` edit/execute/read/search/fetch 映射到既有
  工具类型，`content[].diff`→`file_diff`，`rawOutput.output`→输出）；`usage_update` 与 `stopReason.usage`→`usage`；
  `session_info_update.title`→标题；`current_mode_update`、`config_option_update`→同步模式/模型并发 `catalog_changed`。
  `stopReason` `end_turn|cancelled` → `turn_finished`。
- 发送：`session/prompt{prompt:[{type:'text'},{type:'image'}…]}`；送达口径 = 该 JSON-RPC 请求写入 stdin 的回调成功。
  中断：`session/cancel` 通知，进程保留。
- **命令**：本期**不公布** `commands`。agy 的 `/plan`、`/compact`、`/schedule`、`/swarm` 等会绕过类型化 op（V5），
  因此首个非空白字符为 `/` 的普通 prompt 必须按纯文本送达。1.5.14 探针：agy 会忽略前导空格/换行后仍展开命令
  （` /plan …` 与 `\n/plan …` 的输入 token 与 `/plan …` 相同），而在 `/` 前插入 U+200B（零宽空格）后按纯文本送达
  （`/compact …` 不再触发、模型原样看到文本）。适配器据此在首个非空白 `/` 前插入 U+200B；若后续版本失效，
  改为 broker 拒绝该 prompt（`BAD_REQUEST`，界面提示）。

### A6 模式、模型与审批
- `CHAT_ENGINE_MODES.agy = {modes:['default','accept-edits','plan','bypassPermissions'], default:'bypassPermissions'}`
  （原生三项同名 + 适配层 `bypassPermissions`，用户 11-22 指定默认）；
  `auto` 需要 OS 终端沙箱，不公布。`session/set_mode` 即时生效（运行中允许）。
  `bypassPermissions` 引擎无原生对应：适配器不发 `set_mode`，对 `session/request_permission`
  直接回 allow_once（等价 CLI `--dangerously-skip-permissions`）；切回原生模式恢复逐项审批。
- 模型目录取 `session/new.models.availableModels`（agy 原生、走设备订阅，覆盖 V5「只能从 magpie 目录选」）；
  `chat.setModel` → `session/set_model{modelId}`，下一轮生效；对话 meta 记最后选中的模型，恢复后重设。
- 审批：`session/request_permission` → `approval`；agy 只给 `allow_once`/`reject_once`，因此
  `choices` 为 `once|reject`，**不公布 `session`**；host 回 `{outcome:{outcome:'selected',optionId}}`，
  中断/过期回 `{outcome:{outcome:'cancelled'}}`。请求 id 可能是字符串，原样回传。M1 其余语义不变。
- catalog features（本期）：`usage`、`toolOutput`、`interrupt`、`setModel`；其余不公布。

### chat.lazy.v1（全链路按需加载扩展）
- feature `chat.lazy.v1`（需同时协商 `chat.v3`，可用 `hasChatLazyV1` 判断）：
  - 新增 `reasoning_start{blockId}`：思考块开始占位信号；正文在结束时落盘为 blob，由 `reasoning_end.textRef?: ChatBlobRef` 引用，前端展开折叠时经 `chat.blobGet` 按需拉取。
  - `file_diff` 新增可选 `patchRef?: ChatBlobRef`：patch 正文存为 blob，展开文件修改卡时按需拉取，避免内联截断与回放放大。
  - `tool_call` 新增可选 `inputRef?: ChatBlobRef`（与既有 `outputRef` 配对）：edit/写文件类及大体积入参存为 blob，展开工具卡片时按需拉取。
  - 未协商 `chat.lazy.v1` 的对端由 `projectChatEventWithoutLazy` / `projectChatFrameWithoutLazy` 投影：剥离 `textRef` / `patchRef` / `inputRef`，将 `reasoning_start` 转为同 seq `gap{reason:'unsupported_event'}`；v2 投影 `projectChatFrameToV2` 同步剥离并保留 1:1 seq。

## tasks.v1 与 scm.v1（Task Worktree 隔离、Broker 侧远端凭据与分支 CI 监控）

本节定义 Session 与 Task 的协议区分、Git Worktree 严格隔离原语、Broker 侧 GitHub/GitLab 凭据与分支 CI 监控、以及 Task 合并门禁与自动回收契约。产品源码（`packages/protocol/src` 等）按阶段实现，但契约以此为准。

### T1 特性协商与混版投影

- 新增两个特性标志（进入 `BROKER_FEATURES` 与 Web `UI_FEATURES`）：
  - `tasks.v1`（依赖 `chat.v3`，提供纯函数 `hasTasksV1(features)` 判断）：表示支持 Task 建模、Draft 延迟创建、`git.worktree*` / `git.diffBranch` / `git.mergeCheck`、`task.*` op 与 `task.setupProgress` 事件。
  - `scm.v1`（独立协商，提供 `hasScmV1(features)` 判断）：表示支持 Broker 侧远端凭据配置（`scm.*`）、`git.remoteInfo` / `git.fetch` / `git.push` 与分支 CI 监控（`task.remoteStatus`、`task.refreshRemote`、`task.failedCheckLog`）。
- **下行混版投影**：
  - 未协商 `tasks.v1` 的 broker / Web：`web-server` / `PeerRouter` 按连接投影，从 `ChatSummary` 剥离 `kind`、`projectPath`、`worktree`、`archiveReason`、`remoteStatus`；屏蔽 `task.setupProgress` 与 `task.remoteStatus` 事件；拒绝 `task.*` 与新增 `git.worktree*`/`git.branch*`/`git.diffBranch`/`git.mergeCheck` op（`PROTOCOL_UNSUPPORTED`）。
  - 仅协商 `tasks.v1`、未协商 `scm.v1` 的对端：从 `ChatSummary` 剥离 `remoteStatus`；屏蔽 `task.remoteStatus`；拒绝 `scm.*`、`git.remoteInfo`、`git.fetch`、`git.push`、`task.refreshRemote`、`task.failedCheckLog`。
- **Broker 回滚兼容**：
  - `ChatMeta` 新增的 `kind`、`projectPath`、`worktree`、`archiveReason` 均为可选字段；旧 broker 忽略未知字段且仍以 `meta.cwd` 启动引擎，不会崩溃。
  - `task.remoteStatus` 快照另存 `<chatDir>/remote-status.json`，不污染 `events.jsonl` 与 `snapshot.json`。

### T2 Session vs Task 元数据（`ChatMeta` 与 `ChatSummary`）

- `ChatMeta` / `ChatSummary` 新增可选字段（`strict` schema，未协商 `tasks.v1` 时剥离）：
  - `kind?: 'session' | 'task'`：缺省视为 `'session'`，兼容存量对话。
  - `projectPath?: string`：主项目根绝对路径。Web 侧项目归属逻辑优先匹配 `projectPath`，缺省时再回落 `projectForCwd(chat.cwd)`，避免工作目录位于独立 worktree 的 Task 从原项目丢失。
  - `worktree?: { path: string, branch: string, baseBranch: string, managed: boolean, cleanedAt?: string }`：仅 `kind === 'task'` 存在；创建成功后 `meta.cwd === worktree.path`（若 `worktree.cleanedAt` 存在，表示已回收，前端不可再将其当作活工作目录写文件）。
  - `archiveReason?: 'merged' | 'abandoned'`：归档原因（正常合并归档 vs 强制废弃销毁）。
  - `remoteStatus?: TaskRemoteStatus`（仅 `scm.v1`）：最近一次同步的 PR/MR 与分支 CI 快照摘要。
- **Fork 与共享 Worktree**：
  - 在 Task 内执行 `chat.fork` 时，子对话默认继承父对话的 `projectPath` 与 `worktree`（仍记录 `kind: 'task'`）。
  - 物理回收 worktree 前必须扫描 `listChatMetas()` 中所有未归档对话：只要仍有其他未归档对话指向同一个 `worktree.path`，本次只归档当前对话而不销毁 worktree 与分支；最后一个引用者归档时才执行物理清理。

### T3 新增错误码与 `task.archive` 门禁契约

- `ERROR_CODES` 新增 `TASK_NOT_MERGED`（归档门禁未通过时的协议语义标识）。
- **保持旧 `chat.archive` 严格向后兼容**：
  - `chat.archive` 仍只用于普通 `Session`（响应保持 `{}`），若对 `kind === 'task'` 调用 `chat.archive`，broker 返回 `BAD_REQUEST`（提示改用 `task.archive`）。
- **新增 `task.archive`**（`tasks.v1`）：
  - 请求：`{ chatId, force?: boolean, clientProto?: 2|3 }`。
  - 门禁校验顺序（未传 `force: true` 时执行）：
    1. 远端判定（若已配置/识别远端）：最新关联 PR/MR 为 `merged`（覆盖 Squash Merge / Rebase Merge）；或
    2. 本地判定：`git merge-base --is-ancestor <worktree.branch> <worktree.baseBranch>` 为真 **且** worktree 工作区无未提交/未跟踪改动。
  - 若门禁不通过且 `force !== true`：不修改任何状态，返回：
    `{ archived: false, blocked: { reason: 'not_merged', branch, baseBranch, dirtyFiles, unpushedCommits, prState?, prUrl?, ciState? } }`
    （Web 据此弹出二次确认弹窗，明确列出未提交文件数、未推送提交数、PR 状态与 CI 状态，用户二次确认后带 `force: true` 重发）。
  - 若门禁通过（`archiveReason: 'merged'`）或 `force === true`（`archiveReason: 'abandoned'`），执行幂等自动回收流水线并返回：
    `{ archived: true, reason: 'merged' | 'abandoned', cleanup: { worktreeRemoved: boolean, branchDeleted: boolean, terminalsKilled: number, sharedByOthers: boolean } }`。
  - 回收动作顺序：检查共享引用计数 → 若无其他活跃引用：停止 `agent-host` → 结束所有 `cwd` 位于 `worktree.path`（含子目录）的 tmux 终端会话 → `git -C <projectPath> -c status.showUntrackedFiles=normal worktree remove [--force] -- <worktree.path>` + `git worktree prune` → 删除本地任务分支（普通合并用 `-d`；远端 Squash/Rebase 合并或 `force: true` 用 `-D`）→ 写入 `archived: true`、`closedAt`、`archiveReason`、`worktree.cleanedAt`（保留 `events.jsonl`、PR 链接与最终 `remoteStatus` 供只读回看）。

### T4 新增 `git.*` op（broker ⇄ peer，UI 侧追加 `deviceId`）

| op | kind | 方向 | body | 响应 | 说明 |
|---|---|---|---|---|---|
| `git.remoteInfo` | req | peer→broker | `{root}` | `{remotes:[{name,url,transport:'ssh'\|'https'\|'other',host?,ownerRepo?,provider?:'github'\|'gitlab'}],defaultBranch?}` | 探测仓库 remote 与默认分支（`scm.v1`） |
| `git.worktreeList` | req | peer→broker | `{root}` | `{worktrees:[{path,branch:string\|null,headSha?,isMain,locked,prunable}]}` | 解析 `git worktree list --porcelain -z`（`tasks.v1`） |
| `git.worktreeCreate` | req | peer→broker | `{root,baseRef,branch?,fetchRemote?,copyPatterns?}` | `{path,branch,baseBranch,copiedFiles:string[]}` | 在托管目录新建 worktree（`tasks.v1`） |
| `git.worktreeRemove` | req | peer→broker | `{root,path,force?}` | `{}` | 安全移除 worktree 并 prune（`tasks.v1`） |
| `git.branchRename` | req | peer→broker | `{root,oldBranch,newBranch}` | `{branch}` | 重命名本地分支（`tasks.v1`） |
| `git.branchDelete` | req | peer→broker | `{root,branch,force?}` | `{}` | 删除本地分支（`tasks.v1`） |
| `git.fetch` | req | peer→broker | `{root,remote?,ref?}` | `{}` | 拉取远端引用（含认证与代理注入，`scm.v1`） |
| `git.push` | req | peer→broker | `{root,remote?,branch?,setUpstream?,forceWithLease?}` | `{remote,branch,headSha}` | 推送分支，禁止强推默认主分支（`scm.v1`） |
| `git.diffBranch` | req | peer→broker | `{root,baseRef}` | `{baseRef,aheadCommits:[{sha,subject,at}],files:[{path,origPath?,status,additions,deletions}]}` | 对比 `merge-base(HEAD, baseRef)..HEAD` 整分支改动（`tasks.v1`） |
| `git.mergeCheck` | req | peer→broker | `{root,branch,baseRef}` | `{isAncestor:boolean,hasCommits?:boolean,dirtyFiles:number,unpushedCommits:number,headSha:string\|null}` | 本地合并与脏状态校验（`tasks.v1`） |

- `git.diffBase.ref` 在 `tasks.v1` 下扩展为 `'HEAD' | 'INDEX' | 'MERGE_BASE'`（当 `ref === 'MERGE_BASE'` 时可传可选 `baseRef`），用于查看分支总改动单文件对比。
- **共享 Checkout 切分支保护**：`git.checkout` 执行前由 broker 查询 `ChatManager`，若目标 checkout（同一 `root` 或主目录）下存在 `turnState === 'running'` 的对话，拒绝切换并返回 `CONFLICT`。
- **外部切分支对账**：worktree 内因用户或 Agent 执行 `git checkout -b` 导致当前分支变化时，broker 在 `git.status` / 对账时同步更新 `ChatMeta.worktree.branch` 并广播 `chats.changed`。

### T5 新增 `task.*` op 与事件（`tasks.v1` / `scm.v1`）

| op / evt | kind | 方向 | body | 响应 | 说明 |
|---|---|---|---|---|---|
| `task.create` | req | peer→broker | `{opId,projectPath,engine,mode?,baseRef,branch?,fetchRemote?,initialInput?:{clientMessageId,text,attachments?,mentions?},clientProto?}` | `{chatId,worktree:{path,branch,baseBranch}}` | Draft 延迟创建流水线，按 `opId` 幂等（`tasks.v1`） |
| `task.cancelSetup` | req | peer→broker | `{opId}` | `{cancelled:boolean}` | 取消准备中的 Task，关闭 setup 终端并回滚 worktree 与临时分支（`tasks.v1`） |
| `task.archive` | req | peer→broker | `{chatId,force?,clientProto?}` | `{archived:true,reason,cleanup} \| {archived:false,blocked}` | 带合并门禁校验与自动回收（`tasks.v1`） |
| `task.refreshRemote` | req | peer→broker | `{chatId}` | `{remoteStatus:TaskRemoteStatus}` | 立即刷新 PR/MR 与 CI 状态（`scm.v1`） |
| `task.failedCheckLog` | req | peer→broker | `{chatId,checkId}` | `{name,excerpt,truncated,url?}` | 获取失败 CI Job 尾部日志（≤8 KiB，供「让 Agent 修复 CI」，`scm.v1`） |
| `task.setupProgress` | evt | broker→peer | `{opId,chatId?,phase:'running'\|'done'\|'failed'\|'cancelled',stages:[{id:'fetch'\|'checkout'\|'files'\|'setup-script'\|'agent',status:'pending'\|'running'\|'done'\|'skipped'\|'warning'\|'failed',detail?,tail?:string[]}],branch?,worktreePath?,error?}` | — | 创建流水线实时进度（`tasks.v1`） |
| `task.remoteStatus` | evt | broker→peer | `{chatId,status:TaskRemoteStatus}` | — | PR/MR 与分支 CI 状态变化推送（`scm.v1`） |

- `task.create` 5 阶段流水线顺序：`fetch`（勾选从远端拉起时 fetch 并从远端 commit SHA 创建分支，避免误设 upstream）→ `checkout`（托管路径 `<brokerRoot>/worktrees/<repo>/<slug>-<sha256[:12]>`，加 `--lock --reason starhive-create-<opId>` 防中断残留，完成后解锁）→ `files`（读取主项目 `.worktreeinclude` 与项目设置复制 `.env*` 等未跟踪文件，拒绝路径穿越与符号链接逃逸）→ `setup-script`（可选项目初始化命令，流式回传最后 4 行日志）→ `agent`（写入 `ChatMeta`、拉起 `agent-host` 并投递 `initialInput`）。
- `TaskRemoteStatus` 结构：
  - `provider: 'github' | 'gitlab'`、`host`、`ownerRepo`、`branch`、`baseBranch`、`headSha?: string`
  - `pr?: { number, title, url, state: 'open'|'merged'|'closed', draft: boolean, mergeable?: boolean, mergedAt?: string, updatedAt?: string }`
  - `ci: { state: 'none'|'pending'|'running'|'passed'|'failed'|'cancelled', total: number, passed: number, failed: number, pending: number, url?: string, checks: [{ id, name, status: 'queued'|'in_progress'|'completed', conclusion?: 'success'|'failure'|'cancelled'|'skipped'|'neutral'|'timed_out', url?, durationSec?: number }] }`
  - `mergedIntoBase: boolean`、`syncedAt`、`error?`、`rateLimitedUntil?`

### T6 Broker 侧远端凭据、认证注入与 CI 监控（`scm.v1`）

- **存储位置与密钥隔离**：
  - 账号元数据：`<brokerRoot>/state/scm-accounts.json`（含 `accountId`、`provider`、`name`、`host`、`apiBaseUrl`、`username?`、`proxyMode: 'auto'|'direct'|'proxy'`、`updatedAt`）。
  - 凭据明文：`<brokerRoot>/state/scm-secrets.json`（`0600`，`accountId -> { token, updatedAt }`），**仅本机 Broker 读写，绝不跨节点上传或暴露给 Web，绝不写入 `.git/config`，API 响应只带 `tokenSet: boolean` 与脱敏尾号/无明文，Web BFF / 日志层强制过滤 `token` 字段**。
  - 项目绑定与初始化规则：`<brokerRoot>/state/scm-projects.json`（按规范化 `projectPath` 索引：`{ remoteName, accountId?, preferHttpsWithToken?, defaultBranch?, worktreeInclude?, setupCommand?, ciMonitorEnabled }`）。
- **新增 `scm.*` op**（broker ⇄ peer，UI 追加 `deviceId`）：
  - `scm.accountList{}` → `{ accounts: ScmAccountSummary[] }`
  - `scm.accountPut{ accountId?, provider: 'github'|'gitlab', name, host, apiBaseUrl?, token?, proxyMode? }` → `{ account: ScmAccountSummary }`（新建必传 `token`，编辑不传 `token` 时保留原密钥）
  - `scm.accountDelete{ accountId }` → `{}`
  - `scm.accountTest{ accountId }` → `{ ok: boolean, username?, scopes?: string[], latencyMs?: number, error?: string }`
  - `scm.projectGet{ projectPath }` → `{ detected: RemoteInfo, config: ProjectScmConfig }`
  - `scm.projectPut{ projectPath, config: ProjectScmConfig }` → `{ config: ProjectScmConfig }`
  - `scm.prCreate{ chatId, title, body?, baseBranch?, draft? }` → `{ pr, remoteStatus }`
- **`git fetch` / `git push` 认证与代理**：
  - SSH remote 默认直接复用设备本机 SSH（附 `GIT_SSH_COMMAND='ssh -o BatchMode=yes'`）；若用户配置了该 host 的 PAT 且在项目设置开启 `preferHttpsWithToken`，执行命令时通过 `-c url."https://<host>/".insteadOf="git@<host>:"` 临时切换。
  - HTTPS remote 且本机 Broker 配有该 host PAT 时，由 Broker 通过内置只读 `git-askpass` 辅助程序经环境一次性提供用户名密码（GitHub：`x-access-token` / `<token>`；GitLab：`oauth2` / `<token>`），同时追加 `-c credential.helper=` 屏蔽旧缓存；子进程 stderr 与错误消息在离开 Broker 前必须替换清理任何 token 子串。
  - 代理：HTTP API 与 `git fetch/push` 复用 `systemEngines.proxyEnv()` 并遵循 `account.proxyMode`（`auto` / `direct` / `proxy`）。
- **自适应分支 CI 监控（`TaskMonitor`）**：
  - 轮询间隔：存在运行中 CI checks 时 `20s`；CI 已终态且 PR/MR 仍 `open` 时 `60s`；无活跃 UI 或断线时退避至 `5min`；`git.push` / `scm.prCreate` / `task.refreshRemote` 触发立即刷新。
  - GitHub `check-runs` 请求带 `If-None-Match` ETag（304 不扣配额）；遇 403/429 rate-limit 自动解析 `Retry-After` / `X-RateLimit-Reset` 暂停轮询并设置 `rateLimitedUntil`。

## agentConfig.v4：Agent 插件化、内置 Skill 启停与版本自动热更新

- **特性位**：`BROKER_FEATURES` / `REST_FEATURES` 新增 `'agentConfig.v4'`（`hasAgentConfigV4`）。对未声明 `agentConfig.v4` 的旧客户端或旧 broker，`@starhive/web-server` 通过 `projectAgentConfigWithoutV4` / `projectEffectiveAgentConfigWithoutV4` 剥离 v4 字段，并在旧 Web `PUT /api/agent-config` 时经 `preserveAgentConfigV4OnLegacyPut` 保留既有 v4 配置不误覆盖。
- **插件注册表（`src/agentPlugins/`）**：导出 `AgentPluginDescriptor`、`AGENT_PLUGINS`、`MANAGED_AGENT_PLUGINS`、`SYSTEM_AGENT_PLUGINS`、`getAgentPlugin`、`pluginCompat` 等，声明各引擎的运行形态（`managed` / `system`）、npm 包/二进制、指令与 Skill 投递模式、Subagents 能力模型与内置 Skill 适配策略。
- **`AgentConfig` 新增可选字段**：
  - `instructions.byEngine.agy?: { append?: AgentText }`：扩展至全部已注册插件。
  - `builtinSkills?: Record<string, { enabled?: boolean; engines?: Partial<Record<EngineName, { enabled: boolean }>> }>`：控制 `starhive-plan` / `starhive-cross-task` / `starhive-task-delivery` / `starhive-prompt-slimming` 的全局与按插件启停；设备覆盖使用 `deviceOverrides[deviceId]['builtinSkill:<id>']`（`inherit` / `custom` / `off`）。
  - `engineAutoUpdate?: { enabled: boolean; checkIntervalMin?: number; byEngine?: Partial<Record<EngineName, { enabled: boolean }>> }`：Agent 版本自动热更新策略（支持全局开关 + 周期 + 按插件覆盖）。
- **新增 REST 接口**：
  - `GET /api/agent-config/engines/auto-update` → `EngineAutoUpdateStatusResponse`（返回运行状态、上次/下次检查时间与各插件最近热更结果）。
  - `POST /api/agent-config/engines/auto-update/run`（请求体 `{ engine?: EngineName }`）→ `EngineAutoUpdateRunResponse`（手动触发立即检查并热更新下发）。
- **内置 Skill 渲染**：`SystemSkillSpec` 移除硬编码 `agyInstructionBrief`，统一提供 `renderBrief(plugin)` 与 `renderSystemSkillBrief(skill, pluginOrEngine)` 及 `systemSkillsFingerprintData()`。

## 脚本

```bash
pnpm --filter @starhive/protocol typecheck
pnpm --filter @starhive/protocol test
pnpm --filter @starhive/protocol build   # tsup -> lib/（ESM + d.ts）
```

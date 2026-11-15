# @starhive/protocol

starhive gateway、broker 与 Web UI 共用的协议定义：zod schema、帧编解码、REST DTO 与常量。
纯函数包，不碰 IO，不 import 其他 `@starhive/*`（eslint 包边界强制）。

架构事实源：仓库根 `docs/architecture.md` §2（协议、生命周期与鉴权）、§3（升级与热加载）。

## 常量

| 名称 | 值 | 说明 |
|---|---|---|
| `PROTOCOL_VERSION` | `1` | 当前协议版本 |
| `PROTOCOL_MIN_SUPPORTED` | `1` | gateway 接受的版本区间下界：`[MIN, VERSION]` |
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
| `hello` | req | broker→gateway | `{protocol,version,hostname,os,arch,home?,update?{updateId,phase,result}}` | `{connGen,config{rev,params}}` | 建连、版本判定、升级对账 |
| `heartbeat` | req | broker→gateway | `{metrics{cpuLoad{load1,load5,load15},mem{totalBytes,usedBytes},disk{totalBytes,usedBytes},uptimeSec}}` | `{}` | 5s 心跳与 metrics |
| `exec.start` | req | gateway→broker | `{execId,cmd,cwd?,timeoutMs?,env?}` | `{execId}` | 启动 exec |
| `exec.kill` | req | gateway→broker | `{execId}` | `{}` | 杀 exec 进程组 |
| `session.list` | req | gateway→broker | `{}` | `{sessions:SessionInfo[]}` | 会话对账 |
| `session.create` | req | gateway→broker | `{kind:'shell'\|'codex'\|'claude',cwd,name?}` | `{session}` | 新建 tmux 会话（`cwd` 支持 `~` 展开） |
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
| `resume` | req | browser→gateway | `{deviceIds?,updateIds?,terminals?[{deviceId,session,cols,rows}]}` | `{devices,updates,terminals[{deviceId,session,channel}],failedTerminals?[{deviceId,session,error}]}` | 重连后恢复订阅并重开终端；未能重开的终端带原因返回 |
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
`NOT_FOUND`、`BAD_REQUEST`、`TIMEOUT`、`CONFLICT`、`SERVICE_UNAVAILABLE`、`INTERNAL`
（`ERROR_CODES` / `errorCodeSchema`）。`SERVICE_UNAVAILABLE` 对应 REST 503（gateway 维护态）。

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

## 脚本

```bash
pnpm --filter @starhive/protocol typecheck
pnpm --filter @starhive/protocol test
pnpm --filter @starhive/protocol build   # tsup -> lib/（ESM + d.ts）
```

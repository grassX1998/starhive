# starhive 06 · MVP 实施计划（阶段1）

> ⚠️ **v1 冻结档案**（2026-10-29）：本篇设计决策已被 [20-总纲v2](20-总纲v2.md) 与 [21-插件与模块机制](21-插件与模块机制.md) 取代；文中【事实】类结论仍有效，设计以 v2 为准。


> 上游唯一来源：`14-roadmap.md` §2（12 项交付物 + A1–A12 验收）、`12-插件拆分.md` §1（包与域）、`11-领域模型.md`（17 实体 + INV-1..5）、`13-页面信息架构.md` §2（12 条路由）、`16-记忆与Vault设计.md`（MEM/L1–L4）。
> 本文只回答一件事：**阶段1 怎么拆成可并行、可验收的工作包，按什么顺序做，每一步的证据是什么。**
> 不写时间承诺；工作包给相对规模（S/M/L）而非工时。
>
> 门禁：本计划可在 RV-4/RV-5/RV-6 通过后开工；RV-7/8/9 允许与 M2/M3 并行（见 §7）。RV-4/5/6 任务书见 `05-任务书-技术验证RV4-6.md`。

## 1. 实施原则（承 `10-总纲.md` §4）

| # | 原则 | 在实施中的具体含义 |
|---|---|---|
| I1 | 先竖直切片，后铺开 | 每个里程碑交付一条**能点通**的链路（页面→接口→库→执行），不按"先写完全部后端再写 UI"推进 |
| I2 | 一层写者 | 业务状态只由 `control` 写；`node` 与 `vault` 只写自己的本地记录；UI 只读投影 + 调客户端服务（P9） |
| I3 | 状态显式 | Task 的 `deliveryState` 与 `status` 分列两栏，任何"200/已投递"不得被当作 done（P3，11 §5 红线） |
| I4 | 副作用走幂等键 | 一切跨进程消息与一切外部写操作都带 `messageId`/`idempotencyKey`，先落盘再执行（P4） |
| I5 | 域边界靠规则守 | 每包一个 Cordis 插件入口 + 独立 `storageDomain`；跨域只走 12 §2 白名单边 + outbox |
| I6 | 验收脚本化 | A1–A12 每项对应一个 `scripts/mvp-aN.mjs`，输出 `.artifacts/mvp-aN.json`，可重复运行 |
| I7 | 未知即标记 | DSH 预览版未证实的行为写【待验证】并挂到对应工作包的 DoD，不凭猜测写代码 |

## 2. 工作包总表

规模：S ≈ 半天级、M ≈ 1–2 天级、L ≈ 3 天级以上（单人 + AI 协作口径）。依赖列只写**硬依赖**。

| WP | 名称 | 落点 | 依赖 | 规模 | 交付物 |
|---|---|---|---|---|---|
| WP0 | 工程基线 | 根配置、`packages/*` | — | S | 边界 lint、vitest、契约测试骨架、`pnpm build/typecheck/test` 全绿 |
| WP1 | contracts：实体与协议 | `contracts/src` | WP0 | M | 17 实体 zod schema、ID 生成器、事件信封、跨进程消息信封、版本规范；**插件 Config 一律枚举字段**（空 Schemastery 对象会放行未知键，见 12 §5） |
| WP2 | kernel/store | `kernel/src/store` | WP1 | L | SQLite 适配层、迁移器、仓储基类、outbox、追加式审计表、备份/恢复命令 |
| WP3 | kernel/policy | `kernel/src/policy` | WP1、WP2 | M | 身份、资源授权判定、Grant 生命周期接口（不含密钥） |
| WP4 | control/devices + node 注册 | `control/src/devices`、`node/src`、`scripts/provision-node.sh` | WP1–3 | M | ed25519 设备身份、注册/心跳/能力上报、在线状态；**免 root 的 node 引导脚本**（ivo-wsl 已装 Node 可直接跑；glu-research 需引导，见 05 §0.5） |
| WP5 | control/agents 与会话映射 | `control/src/agents` | WP2、WP3、RV-4 | L | AgentDefinition 版本化、AgentInstance、Conversation、SessionRef（sessionId + eventCursor） |
| WP6 | control/tasks + node 派单 | `control/src/tasks`、`node/src` | WP4、WP5、RV-5 | L | 消息箱、至少一次投递、`messageId` 去重、回执、租约/围栏、blocked/failed 语义；**主 agent 工具面按 `09-主agent指挥接口.md` 实现（8 个 `starhive_*` 工具 + 循环防护）** |
| WP7 | control/todo | `control/src/todo` | WP6 | M | 决策态、promptDraft、派发、取消 ≠ 终止（INV-2）、主体区分 |
| WP8 | control/scenarios + projects | `control/src/scenarios` | WP2 | S | 四个初始 Scenario、Project、Resource 组织、场景级 roadmap 目标 |
| WP9 | control/flow | `control/src/flow` | WP6、WP7 | L | 定义版本化、Run/StepAttempt 状态机、6 类步骤执行器、重启恢复、重试/超时/预算 |
| WP10 | control/review | `control/src/review` | WP9 | M | ReviewDefinition/Run、证据充分性、findings → Todo、dedupRefs |
| WP11 | control/memory | `control/src/memory` | WP2、WP9 | L | scope、单事实文件、MEMORY 索引、候选区、修订链、水位 |
| WP12 | vault broker + 审计 | `vault/src`、`kernel/src/policy` | WP2、RV-6 | L | 独立进程、AEAD 保管、Grant 校验、交付形态、审计、读探测；**并把业务凭证从 `$DSH_HOME/.credentials.yaml`（本机实测为明文 0600）迁入 Vault**，该文件只保留 DSH 自身 cookie secret |
| WP13 | web：路由与接线 | `web/src/shell`、`architecture` | WP4–7、RV-10 | L | 自建路由层 + `main` keyed `starhive` 面板 + `shell.overlay` 顶栏 + 面板内上下分区；13 §2 全 12 路由；TodoPanel 动作 |
| WP14 | web/icons 扩展 | `web/src/icons` | — | S | 覆盖 13 §3 全部组件所需图标 ID；A11 扫描脚本 |
| WP15 | 验收编排 | `scripts/mvp-*` | 全部 | M | A1–A12 可重复脚本 + 一份总报告 |

## 3. 里程碑与切片

```mermaid
graph LR
    M0[M0 基础层<br/>WP0-3] --> M1[M1 会话闭环<br/>WP4-6]
    M1 --> M2[M2 决策闭环<br/>WP7-8 + WP13a]
    M2 --> M3[M3 自动化闭环<br/>WP9-11]
    M3 --> M4[M4 安全与收口<br/>WP12-15]
    M1 -.会话页只读.-> M2
```

| 里程碑 | 完成标志（可点通的链路） | 覆盖验收 |
|---|---|---|
| M0 | 能从空库迁移出 schema；一个 Todo 能用仓储层读写；outbox 能记录并重放一条消息 | 无（地基） |
| M1 | 浏览器里看到真实设备与会话；发一条消息给本机 node 上的 agent，事件回写到会话 | A5 部分 |
| M2 | Todo 从创建→派发→执行→回执→跳转日志全程可走；取消待办不影响运行中任务 | A4、A5、A6、A12 |
| M3 | 一个含非 LLM 步骤的 Flow 跑通；Review 产出 Todo；归档会话产出记忆候选 | A7、A8、A9 |
| M4 | 重启不丢态；重放不重跑；凭证不进 transcript；Vault 拒绝可审计 | A1、A2、A3、A10、A11 |

### 3.1 切片规则

- 每个里程碑结束时必须能 `pnpm build && pnpm test`，且新增一条 `scripts/mvp-*.mjs` 证据。
- 每个 WP 完成后：`README.md` 状态从"骨架占位"改为"已实现（WPx）"，并写该域**不做什么**（12 §3.1 的边界要求）。
- 前端接线（WP13）分三次插入（M1/M2/M3 的 a/b/c 段），避免 12 条路由一次性铺开而无数据。

## 4. 数据层设计约束（WP2 展开）

| 项 | 决策 | 理由 / 待验证 |
|---|---|---|
| 引擎 | **自建 SQLite（`node:sqlite`）**，外面包一层 `SqlDriver` 接口；**不使用 DSH `ctx.storageDomain`** | 零原生编译依赖；需要跨表事务/显式迁移/追加式审计/唯一键，而 `storageDomain` 是 JSON 文档域、无多操作事务、迁移是兼容版本制（`07` §2） |
| 库文件 | `$STARHIVE_HOME/control.db`（业务）、`$STARHIVE_HOME/vault.db`（保管）、审计独立文件 `audit.db` | P9：保管与审计不共享写者；备份可分开 |
| 域隔离 | 每域独立表前缀 `dev_/cnv_/tsk_/...` 同库不跨表事务 | 【事实】DSH 存储域无跨表事务（种子02 §1.2）；starhive 用 outbox + 补偿而不是分布式事务 |
| 迁移 | 单向 forward-only，`schema_migrations(version, appliedAt, checksum)`；迁移前自动 `VACUUM INTO` 备份 | 回滚靠备份恢复演练（B7） |
| 事件 | `event(domain, seq, entityId, kind, payload, at)`，`unique(domain, seq)`；seq 由单写者单调递增 | SessionRef.eventCursor 依赖单调 seq |
| 审计 | 独立 append-only 表 + 每日 `audit-YYYYMMDD.db` 冷备；禁止 UPDATE/DELETE（触发器拒绝） | 16 §2.6 |
| 投影 | 架构视图只读投影可从 event 重建（`pnpm starhive rebuild-projections`） | P9 |
| 时间 | 一律 UTC ISO8601 字符串存储 | 跨机一致性 |

**已验证（2026-10-29，Node v22.22.0 / SQLite 3.50.4）**：`node:sqlite` 的 `PRAGMA journal_mode=WAL`、`INSERT OR IGNORE` 去重（重复行 `changes:0`）、`VACUUM INTO '<path>'` 备份与备份库可读均实测通过（`/tmp/opencode/sq2*.db`）。仍待观察：并发写下的 `SQLITE_BUSY` 处理（WP2 用单写者 + `busy_timeout` + 重试兜底）；实验 API 标记（`--no-warnings` 可静音，生产代码不静音、只在启动日志记一次）。

## 5. 跨进程协议（WP1 展开，`contracts`）

```ts
// 信封：所有 control↔node、control↔vault 消息共用
interface Envelope<T> {
  v: 1
  type: string              // 'task.dispatch' | 'task.ack' | 'task.receipt' | 'event.batch' | ...
  messageId: string         // 幂等键（P4）
  correlationId: string     // 一次 Task 的生命周期
  sequence: number          // 同一 correlation 内单调
  sentAt: string
  deadline?: string
  payload: T
}
```

强制规则：

1. **接收即落盘**：node 收到 `task.dispatch` 先写本地 `inbox(messageId PRIMARY KEY, payload, receivedAt)`，再回 `ack`；重复 `messageId` 直接回 ack 不重入队（A2）。
2. **执行前领租约**：`lease(correlationId, fencingToken, expiresAt)`；租约过期才能被其他执行者接手，旧 token 的写入被拒。
3. **回执才算完成**：`task.receipt` 必带 `result` 与产物引用；control 只在此刻把 `deliveryState` 推到 `done`。
4. **不确定即阻塞**：断线时正在执行且无法确认副作用 → `blocked`（不是 `failed`、更不是 `done`），进入人工核对（P5）。
5. **schema 运行时校验**：信封与 payload 全部 zod `.parse()`；版本不匹配直接拒绝并记审计（不猜兼容）。

## 6. 前端接线策略（WP13）

RV-2 用 `priority:-1` 阴影了 root；**后续源码复核证明这条路线不能承载 stock 内容**（详见 `07-MVP技术预研.md` §1）：渲染子槽要求"自己的注册项声明了该 child"，而槽声明是全局的，重复声明会抛错。因此 MVP 改为 **R1：保留 stock root，向既有槽注入**。

| 决策 | 内容 | 依据 |
|---|---|---|
| 保留 stock root | 不再阴影；`ui-layout` 继续提供 `ctx.layout`/`panelInfo` 及 24 个依赖 | `07` §1.1–§1.3 |
| 页面承载 | 在 `main`（keyed）注册 `starhive` 项，用 `ctx.layout.selectPanel('starhive')` 进入；面板内部自建 `MainUpper + MainLower`（下区含 Terminal/Log/Artifact 三面板），**这就是需求#12 的"中央上下分区"** | `07` §1.2–§1.3 |
| 顶 tab | 占 `shell.overlay`（list 槽，可叠加），只渲染顶部条带、不遮挡交互 | `07` §1.2、RV-10-b |
| 左右栏 | 首选**面板内左右栏**（不碰 stock 的 single 槽）；RV-10-c 证明可安全 shadow 后再改成真 `sidebar`/`rightbar` | `07` §1.3、RV-10-c |
| 对话页 | 沿用 stock `main` 的 `conversation` key，**不重写聊天/流式渲染** | P1 复用而非重建 |
| URL 路由 | starhive 自建（`history.pushState` + `route ↔ panelKey` 映射）；DSH 无客户端路由服务 | `07` §1.5 |
| 数据 | 服务端 `ctx.connection.rpc.handle(channel, handler)`；客户端 `ctx.connection.rpc.call(...)` + `ctx.remote.$on(...)`；不直连 SQLite/文件 | `07` §1.4 |
| 图标 | 全部经 `Icon`；新增 ID 只进 `icons` 注册表 | 13 §3.4、A11 |

**准入实验**：RV-10（`07` §5）必须在 WP13 开工前跑完；a/b 必须 pass，c/d 允许 fail 并降级（降级方案已写定）。

## 7. 验收映射（A1–A12 → WP）

| # | 验收 | 主责 WP | 证据脚本 |
|---|---|---|---|
| A1 | 重启不丢状态 | WP2、WP9、WP15 | `mvp-a1.mjs`：建 Todo + 运行中 Flow → 杀进程 → 重启 → 逐字段 diff |
| A2 | 重复投递不重复执行 | WP6 | `mvp-a2.mjs`：同 `messageId` 重放 3 次，command/http 执行计数 = 1 |
| A3 | 凭证不进 transcript | WP12、WP15 | `mvp-a3.mjs`：全库 + session 日志 + Artifact 元数据 grep 命中 0。**范围口径**：`~/.dsh/.credentials.yaml` 内 DSH 自身的 `client-connection/browser-session` HMAC secret 与 starhive 业务凭证分开判定——业务凭证必须 0 命中，且该文件在迁移后不得含任何 starhive CredentialRef 明文 |
| A4 | Todo 追到日志与产物 | WP7、WP13 | `mvp-a4.mjs`：两次点击的 DOM 路径断言 |
| A5 | 两入口共用执行链 | WP5、WP6、WP13 | `mvp-a5.mjs`：比对两条 Task 记录结构 + UI 来源标识 |
| A6 | 四 Scenario 可用 | WP8、WP13 | `mvp-a6.mjs`：每场景挂资源 + 产 roadmap Todo |
| A7 | Flow 含非 LLM 步 | WP9 | `mvp-a7.mjs`：不调模型即可完成并产 Artifact |
| A8 | Review 闭环 | WP10 | `mvp-a8.mjs`：≥1 条 Todo 且 `evidenceSufficient`；证据不足不产健康结论 |
| A9 | Memory 闭环 | WP11 | `mvp-a9.mjs`：候选 → 确认 → 索引 + 来源可回溯 |
| A10 | Vault 最小边界 | WP12 | `mvp-a10.mjs`：Grant 过期后取用被拒 + 审计 |
| A11 | 图标单一入口 | WP14 | `mvp-a11.mjs`：扫描除 `web/src/icons` 外的图标 import → 0 |
| A12 | 取消 vs 终止分离 | WP7、WP9 | `mvp-a12.mjs`：取消 Todo 后运行中 Task 仍 running；终止 Task 后 Todo 可再派 |

### 7.1 transcript 扫描配方（A3 / A9 / 离线排查共用）

`session.v4.jsonl.zstd` 是**串联的 zstd 帧**（每批一帧，magic `28 B5 2F FD`）。实测：Node `zlib.zstdDecompressSync(buf)` **只解第一帧**（仅 header 行），必须按 magic 切帧后逐帧解码——实测该会话 9 帧 / 24 事件，事件 `type` 覆盖 `turn/start`、`user/message`、`request/context`、`llm/retry`、`turn/end` 等。

```js
const offs = []; for (let i = 0; i + 4 <= buf.length; i++)
  if (buf[i] === 0x28 && buf[i+1] === 0xb5 && buf[i+2] === 0x2f && buf[i+3] === 0xfd) offs.push(i)
for (let k = 0; k < offs.length; k++)
  zlib.zstdDecompressSync(buf.subarray(offs[k], offs[k+1] ?? buf.length))
```

或直接用系统 `zstd -dc <file>`（本机已装）。**不要**把"解出第一帧"当成读完——A3 的 grep 与 A9 的提取都必须覆盖全部帧。

## 8. 与阶段0 的接口

| RV | 被谁依赖 | 若失败的影响 |
|---|---|---|
| RV-4 会话创建/恢复/补读/归档 | WP5、WP11 | 会话映射改为"平台侧自建事件日志 + 原生仅执行"，A9 的来源指针退化 |
| RV-5 两 node 派单/断线/去重 | WP6 | 退化为单机进程内队列；A2 仍可验，A5 的跨设备语义推迟 |
| RV-6 Vault 隔离 | WP12 | 见 §9：本机无 root/keyring，隔离形态需按 05 文档的"密码学隔离"路线实现 |
| RV-7 归档时仍有活动任务 | WP5、WP9 | 归档前置检查改为"拒绝并提示" |
| RV-8 preset 升级后跑旧 Flow | WP9 | Flow 步骤必须存版本快照（本来就要做，RV-8 只验证不新增设计） |
| RV-9 插件卸载释放监听器 | WP13、WP3 | 第三方插件延期到 P1；自研插件用 `ctx.on('dispose')` 兜底 |

## 9. 风险与回退

| 风险 | 触发信号 | 回退动作 |
|---|---|---|
| `node:sqlite` 实验 API 变动 | Node 升级后告警/行为变化 | 换 `better-sqlite3`（只改 `SqlDriver` 实现，schema 不动） |
| DSH 预览版 API 漂移 | 契约测试红 | 锁版本（已在 RV-1 落实）；漂移适配进 `packages/*/src/dsh-adapter.ts` 单点 |
| stock 子槽无法嵌入自建树 | **已发生**（RV-2 阴影 root 无 children） | 已改 R1：保留 stock root，向 `main`/`shell.overlay` 注入（§6、`07` §1） |
| 本机无独立服务身份（无 root、无 user namespace、无 keyring） | RV-6 已确认 | Vault 采用**密码学隔离**：KEK 只存在于 broker 内存 + 启动时口令派生（scrypt），密文与 KEK 不同介质；非 broker 进程读到密文也解不开；broker 用 `inotify IN_ACCESS` 监视保管目录，非自身 PID 的读取即记 `credential.read_attempt` 审计。OS 级 UID 隔离列为 P1/OQ-11 |
| 单机瓶颈 / 主机休眠 | 出现调度延迟 | OQ-5 已拍板主机常驻；备份 + A1 覆盖重启 |
| 第二台设备不可用 | `ssh 10.156.217.237` 无授权 | RV-5 退化为本机双进程通过；跨机列入 RV-5 后续（需一次 `ssh-copy-id`） |
| 自动记忆污染 | 候选被误确认 | 候选区默认不进索引（16 §1.5）；OQ-7 分级 |

## 10. 开工顺序（建议）

1. **WP0 + WP1** 并行（contracts 是所有人的依赖，先定 schema 再写业务）。
2. **WP2** 单独一条线（store 不依赖业务），同时 **WP4** 用假仓储起步。
3. WP2 落地后开 **WP3 → WP5 → WP6** 竖直链；WP7/WP8 在 WP6 的接口冻结后并行。
4. WP9 只在 WP6/WP7 完成后开（Flow 依赖 Task 与 Todo）；WP10/WP11 与 WP9 的第二阶段并行。
5. **WP12** 与 WP9 并行（独立进程、独立库，互不阻塞）。
6. **WP13** 在每个里程碑末尾插一段；**WP15** 随每个 A 项落地即时补脚本，不做最后集中补。

## 11. 来源与依据

- 交付物清单与验收：`14-roadmap.md` §2.1、§2.2。
- 包/域/依赖方向/合包边界：`12-插件拆分.md` §1、§2、§3.1、§4。
- 实体、字段、不变式、投递状态机：`11-领域模型.md` §3、§4、§5。
- 路由与组件清单：`13-页面信息架构.md` §2、§3。
- 记忆与 Vault 的链路、数据结构和审计动作：`16-记忆与Vault设计.md` §1.5、§2.4–§2.6。
- 存储域无跨表事务、消息状态机、凭证同 UID 可读：种子02 §1.2、§13、§7（`02-种子-调研-DSH基座与架构设计.md`）。
- 本机环境事实（无 sudo/无 user namespace/无 secret-tool/`node:sqlite` 可用/`glu-research` 不可解析）：阶段0 环境复核，见 `05-任务书-技术验证RV4-6.md` §0。

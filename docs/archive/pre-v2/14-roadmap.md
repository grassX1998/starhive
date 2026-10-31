# starhive 14 · Roadmap

> ⚠️ **v1 冻结档案**（2026-10-29）：本篇设计决策已被 [20-总纲v2](20-总纲v2.md) 与 [21-插件与模块机制](21-插件与模块机制.md) 取代；文中【事实】类结论仍有效，设计以 v2 为准。


> 阶段划分基线为种子02 §20。每期给出**交付物**与**可验收标准**（可判定 pass/fail，不写"基本可用"这类无法验收的措辞）。需求编号见 `00-种子-需求原文.md`。

## 0. 阶段总览

```mermaid
graph LR
    V[阶段0 技术验证<br/>通过才算准入] --> M[阶段1 MVP<br/>一条可用管理闭环]
    M --> P1[阶段2 P1<br/>可靠自动化]
    P1 --> P2[阶段3 P2<br/>规模化与体验]
```

| 阶段 | 目标 | 门禁 |
|---|---|---|
| 0 技术验证 | 证明 DSH/opencode/magpie/Vault 的关键假设成立 | RV-1…RV-6 全部通过；任一失败则该能力降级或改方案后才进 MVP |
| 1 MVP | 单用户、单机 + 一台测试设备的完整管理闭环 | §2 验收清单全绿 |
| 2 P1 | 可靠自动化与完整管理 | §3 验收清单全绿 |
| 3 P2 | 跨网络、规模化、生态 | 按需，无硬门禁 |

## 1. 阶段 0：技术验证（MVP 准入条件）

> 来源：种子02 §20「开工前：小型技术验证」6 项，逐项补验收标准。环境事实见种子00 第三章（本机未装 DSH、未装 tailscale）。

| ID | 验证项 | 交付物 | 可验收标准（pass 条件） |
|---|---|---|---|
| RV-1 | 固定 DSH 版本 + 加载最小 starhive 插件 | `profiles/default`（锁 DSH 版本）+ 一个空 `starhive-contracts` 插件 | `dsh web` 起得来；插件在 profile 中激活（日志可见 apply 调用）；版本号写入 `package.json` 与本文；升级需走契约测试 |
| RV-2 | root 布局替换 + 客户端服务依赖 + 图标入口 | `web/shell` 最小骨架（五区空壳）+ `web/icons` 单图标渲染 | 五区可见且中央列上下分区成立（非全宽底栏）；`Icon` 能同时渲染 1 个 DSH 原生 sprite 图标与 1 个 starhive 注册图标；客户端服务注入失败时页面有可见错误而非白屏。**已闭环**：DSH 客户端产物为预构建 lazy-CJS 工厂，宿主不编译（`packages/web/README.md`） |
| RV-3 | magpie 三路模型 + 工具流 + 错误 + 取消 | 一次端到端调用脚本/最小 Flow 步骤 | `group/main`、`group/flash`、`group/debugger` 各跑通一次带工具调用的请求；模拟一次上游 5xx 能拿到明确错误并重试；取消能在 30s 内终止且不留孤儿进程（需求#5 的模型路由覆盖前提）。**已闭环**：provider/model 分离字段，`group/main` 等斜杠 ID 直接透传，无需别名（`.artifacts/rv3-report.json`） |
| RV-4 | Session 创建、恢复、事件补读、归档读取 | `control/agents` 的 SessionRef 最小实现 | 创建会话→写入 3 条事件→停止宿主→重启→恢复到同会话且事件数一致；按 eventCursor 补读到最新（`read(cursor+1)`，inclusive）；对已归档会话能**只读冷读**由 starhive 定义的稳定前缀（`archivedEventSeq` + 内容哈希）并证明读取不写日志。**口径修订（2026-10-29 源码复核）**：DSH `archiveSession` 只在 `workspace.json` 记 ID，不冻结日志/无持久 revision，故"快照"由 starhive 水位定义；详见 `05-任务书-技术验证RV4-6.md` §0.1、§6 D-RV4 |
| RV-5 | 两个 node 派单 + 断线 + 重连 + 去重 | `node` 最小 runner + `control/tasks` 最小消息箱 | 同一条消息发 2 次，确定性步骤只执行 1 次；投递前断网→消息进本地收件记录→重连后补齐；执行中断网→恢复后状态为 `blocked` 或 `failed` 而非假 `done`；`messageId` 重复不产生第二次副作用。**口径修订（2026-10-29）**：DSH 无远程执行器/节点注册协议（`dsh-api-remotes` 只是宿主事件转发，job 注册表是进程内 Map），投递层整体属 starhive 自建；跨机已验证可用：**ivo-wsl（`10.156.217.191:2222`，`grass`）已装 Node v22.22.0、免密 SSH 可用**，作为首选第二 node（无 systemd，用 nohup 起停）；glu-research 为备选（需 bootstrap 便携 Node）。详见 `05-任务书-技术验证RV4-6.md` §0.5、§2.4 |
| RV-6 | Vault 隔离 | `vault` broker 骨架 + 一次取用 | 执行器进程**无法**直接读取保管存储的**明文**：本机无 root/无 user namespace/无容器、且无 Secret Service（见 05 文档 §0.3），因此验收形态修订为——(a) 非 broker 进程读到的是密文且无 KEK 时解密失败；(b) 非 broker 访问保管目录产生 `credential.read_attempt` 审计；(c) 一次 Grant 过期后再次取用被拒；(d) 拒绝与使用均审计且日志无密钥明文。**OS 级 UID 隔离在本机做不到**（无 sudo/user namespace）；但 **ivo-wsl 有免密 sudo + `useradd`**，可用可选子实验 R6-8 真实验证（代价：Vault 跨机托管），决定 OQ-11 是否升级。详见 `05-任务书-技术验证RV4-6.md` §0.5、§3.4 |

### 1.1 阶段0 状态（截至 2026-10-29）

| ID | 状态 | 证据 | 备注 |
|---|---|---|---|
| RV-1 | **pass** | `.artifacts/rv1-boot.log`（`[starhive-contracts] apply() called`） | DSH `0.2.2-alpha.2` 三处锁版本；契约测试 `packages/contracts/src/index.test.ts` |
| RV-2 | **pass** | `.artifacts/rv2-zones.png`、`.artifacts/rv2-error.png`、`scripts/rv2-dom-assert.mjs` | 客户端产物形态已闭环（`packages/web/README.md`）；stock 子槽未接入（MVP WP13） |
| RV-3 | **pass** | `.artifacts/rv3-report.json`、`rv3-error-events.json`、`rv3-cancel-events.json` | 斜杠模型 ID 直通，无需别名 |
| RV-4 | 待执行 | 任务书 `05-任务书-技术验证RV4-6.md` §1 | 依赖 DSH sessionPersistence/agents/workspaceRegistry |
| RV-5 | 待执行 | 同上 §2 | 投递层自建；第二 node 用 ivo-wsl（Node 已装，§2.4） |
| RV-6 | 待执行 | 同上 §3 | 本机无 root/keyring → 密码学隔离；OS 级隔离可在 ivo-wsl 用 R6-8 验证 |
| RV-7 | 待执行 | 同上 §4 | 预期风险：DSH `stopActivity` 归档先落盘不等停止 |
| RV-8 | 待执行 | 同上 §4 | 设计上已要求 FlowRun 存版本快照 |
| RV-9 | 待执行 | 同上 §4 | 自研插件用 `ctx.on('dispose')` 兜底 |
| RV-10 | 待执行 | `07-MVP技术预研.md` §5 | WP13 准入门禁；a/b 必过，c/d 可降级 |

进入阶段1 的条件不变：**RV-1…RV-6 全部 pass**；RV-7/8/9 可与 MVP 的 M2/M3 并行。

补充验证（种子02 §22 关键场景，可与 RV-5/RV-6 合并执行）：

| ID | 验证项 | 标准 |
|---|---|---|
| RV-7 | 归档时仍有活动任务 | 归档请求被正确拒绝或延迟，不产生半归档状态 |
| RV-8 | preset 升级后恢复旧 Flow | 旧 FlowRun 仍按保存的版本快照运行，不静默变化（INV-3、P6） |
| RV-9 | 第三方插件卸载后监听器释放 | 卸载后无残留 listener/定时器（用宿主诊断或日志确认） |
| RV-10 | 客户端五区接入方式（WP13 准入，2026-10-29 新增） | `main` keyed 注入与 `shell.overlay` 顶栏可用（必须 pass）；`sidebar`/`rightbar` 阴影不破坏 stock 依赖、深链直达 index（可 fail 并降级为面板内左右栏 / hash 路由）。详见 `07-MVP技术预研.md` §5 |

## 2. 阶段 1：MVP — 一条可用的管理闭环

### 2.1 交付物（对应种子02 §20 MVP 清单）

| # | 交付物 | 落点（12-插件拆分） | 需求 |
|---|---|---|---|
| 1 | 单用户 Web 工作台，指定五区布局 | `web/shell` | #12、#6 |
| 2 | 主 agent 与原生 DSH 子 agent 对话（直接 + 中转两条入口） | `control/agents`、`control/tasks`、`web/shell` | #1 |
| 3 | 当前机 + 一台测试设备接入（**ivo-wsl 首选**：Node v22.22.0 已装、免密 SSH；glu-research 备选需先装 Node） | `control/devices`、`node` | #2 |
| 4 | 主 agent 派单、任务与事件可见（工具面见 `09-主agent指挥接口.md`） | `control/tasks`、`web/architecture` 部分 | #1 |
| 5 | 四个初始 Scenario | `control/scenarios` | #3 |
| 6 | Todo：手动创建、附 prompt、派发、取消、验收 | `control/todo` | #8、#6 |
| 7 | 一个简单 Flow（含至少一个非 LLM 步骤） | `control/flow` | #4 |
| 8 | 一个项目 Review → 待评估 Todo 闭环 | `control/review` | #7、#11 |
| 9 | 已归档数据 → 记忆候选 → 确认/写入索引闭环 | `control/memory` | #10 |
| 10 | 最小安全 Vault 与授权审计 | `vault`、`kernel/policy` | #2 |
| 11 | 全部自研 UI 用统一图标入口 | `web/icons` | #13 |
| 12 | 设备管理页 / Scenario 页 / Flow 页 / Review 页 / 记忆页 / 凭证页入口齐备 | `web/shell` 路由表（13 文档 §2） | #6 |

### 2.2 可验收标准

| # | 验收标准 | 判定方法 |
|---|---|---|
| A1 | **重启不丢状态**：控制端重启后 Todo/Flow 状态、FlowRun 进度、Task 投递态全部保持 | 建 1 Todo + 1 运行中 Flow → 杀进程 → 重启 → 逐字段核对 |
| A2 | **重复投递不重复执行确定性步骤** | 同一 messageId 重放 3 次，非 LLM 步骤（command/http）执行计数 = 1 |
| A3 | **凭证不进 transcript** | 全库 grep 已知测试密钥明文，命中数 = 0（含 session 日志、Event 表、Artifact 元数据） |
| A4 | **一个 Todo 能追到执行日志和产物** | 从 Todo 卡片两次点击内到达 TerminalPanel/ArtifactPanel 对应记录 |
| A5 | 两条入口共用执行链 | 直达会话与主 agent 中转产生的 Task 记录结构一致（同 `source` 判别字段不同，其余同构）；消息来源在 UI 可见 |
| A6 | 四个 Scenario 可用 | 每个场景可挂资源、可出场景级 roadmap Todo（需求#3、#6） |
| A7 | Flow 含非 LLM 步骤 | 该步骤不调用任何模型即可完成并产出 Artifact（需求#4） |
| A8 | Review 闭环 | 一次 ReviewRun 产出 ≥1 条 Todo，且标记 `evidenceSufficient`；证据不足时不给健康结论 |
| A9 | Memory 闭环 | 从归档会话提取 ≥1 候选事实 → 人工确认 → 出现在索引；来源可回溯到会话 revision |
| A10 | Vault 最小边界 | 同 A3，另加：Grant 过期后取用被拒且留审计 |
| A11 | 图标单一入口 | 代码扫描：除 `web/icons` 外无直接 import 图标库/svg 文件 |
| A12 | 取消 vs 终止分离 | 取消待办后其运行中 Task 不受影响；终止任务后 Todo 仍可再派 |

## 3. 阶段 2：P1 — 可靠自动化与完整管理

### 3.1 交付物

| # | 交付物 | 需求 |
|---|---|---|
| 1 | 版本化 Agent/Skill/MCP 管理（catalog 完整） | #5、#9 |
| 2 | Flow DAG、条件、重试、超时、批准、预算 | #4 |
| 3 | 完整 Review 类目 + Todo 去重建议 | #7、#11 |
| 4 | Memory 冲突/替代/过期治理 | #10 |
| 5 | 外部 agent 持久适配器（Claude Code 等）+ 能力差异展示 | #1 |
| 6 | 量化实验 Flow、NAS 订阅 Flow（见 §4、§5） | #4 |
| 7 | 资源限额、并发、工作目录冲突控制 | #2 |
| 8 | 凭证轮换、撤销、备份恢复演练 | #2 |

### 3.2 可验收标准

| # | 标准 |
|---|---|
| B1 | Flow 支持条件分支与 `waiting_approval` 挂起 ≥24h 后恢复执行不丢上下文 |
| B2 | 同一 Flow 并发 3 个 Run 不串数据；同一工作目录并发写入被租约拒绝并给出可读原因 |
| B3 | Review 对同一问题重复运行 3 次，产生的 Todo 去重率 100%（dedupRefs 生效） |
| B4 | Memory 冲突走修订链：旧事实 status 变 `superseded`，新事实 `supersedes` 指向旧 id，索引同步 |
| B5 | 外部 agent 能力差异在 UI 明示（不支持 followup 的 agent，发送后续消息按钮禁用并说明原因） |
| B6 | 量化 Flow 端到端跑通一次并产出报告 Artifact（§4 序列）；NAS Flow 端到端跑通一次（§5 序列） |
| B7 | 从备份实际恢复演练成功：恢复后 A1 的核对通过，且审计记录连续 |

## 4. 量化 Flow 首版步骤序列

> 基线：种子02 §14「量化 Flow 示例」。硬纪律：生成可用 LLM；数据切分、回测、指标计算、准入条件由**确定性程序**执行；实盘下单**不在范围内**（`10-总纲.md` §2.2；种子02 §22.6 建议排除，待 OQ-6 确认）。

| 步 | 步骤 ID | 类型 | 执行内容 | 密钥/授权 | 失败策略 |
|---|---|---|---|---|---|
| 1 | `data.version_check` | `command` | 检查数据版本与完整性（as-of 时间、覆盖区间、缺失率阈值） | 无需凭证 | 重试 1 次 → `failed` 并建 Todo |
| 2 | `data.split` | `command` | 确定性切分 train/valid/out-of-sample，记录区间与代码版本 | 无需凭证 | 不重试（确定性错误） |
| 3 | `factor.generate` | `agent` | 指定版本 AgentDefinition（量化专用，最小工具集）生成因子/策略代码 | `group/main` 模型路由；仓库写权限 Grant（限定 branch/sandbox 目录） | 重试 2 次，超预算即停 |
| 4 | `artifact.validate` | `artifact` | 产物校验：可运行、无禁止 import、无网络外呼、代码规范 | 无需凭证 | 校验失败 → 回步 3 或终止（受 `max_iterations`） |
| 5 | `backtest.run` | `http` | 调用已登记的回测接口（Resource: `backtest_endpoint`） | Grant：短期 token，仅该端点 | 网络错误重试 2 次 |
| 6 | `metrics.evaluate` | `command` | 计算指标并对照**预登记**的准入阈值（防事后调参） | 无需凭证 | 不重试 |
| 7 | `gate.decide` | `condition` | 是否入库 / 是否继续迭代 / 是否停 | — | — |
| 8 | `registry.write` | `command` | 入库：实验 ID、数据版本、切分区间、代码版本、指标、结论 | DB 写 Grant（限定 schema） | 幂等 upsert（P4） |
| 9 | `report.publish` | `artifact` | 生成报告 Artifact + 建 Todo（人评估是否进入下一轮） | 无需凭证 | — |

停止条件（必须全部显式，种子02 §14）：
- `max_iterations`（例如 10 轮）、`max_walltime`（例如 4h）、`max_cost`（模型预算）；
- 连续 N 轮无改进即停；
- **任何实盘交易动作需独立人工批准，且 MVP/P1 不实现该动作**。

## 5. NAS Flow 首版步骤序列

> 基线：种子02 §14「NAS Flow 示例」。大多数步骤无需 LLM。

| 步 | 步骤 ID | 类型 | 执行内容 | 说明 |
|---|---|---|---|---|
| 1 | `source.check` | `http` | 检查订阅源（RSS/API）更新 | 已登记端点 Resource |
| 2 | `dedupe.match` | `command` | 按标题/哈希/集数去重 + 规则匹配（想看/已看/忽略） | 确定性；维护已下载索引 |
| 3 | `download.create` | `http` | 生成下载任务（qBittorrent/Transmission 类接口，具体选型【待验证】） | 幂等：同一资源 hash 只建一次任务 |
| 4 | `download.verify` | `command` | 结果验证：文件存在、大小、可解码探测 | 失败 → 重试 1 次 → Todo |
| 5 | `library.organize` | `command` | 归档到媒体库目录、命名规范、硬链接而非复制 | 目录写 Grant 限定 |
| 6 | `notify.send` | `http` | 通知（IM/邮件，端点已登记） | 只发摘要，不发明文凭证 |
| 7 | `summary.todo` | `artifact` | 每批生成摘要 Todo（可选，低频） | 需求#6 的"待办主体区分"用 subject=scenario(NAS) |

可选 LLM 步：`source.check` 之后的"片源匹配歧义消解"可用 `group/flash` 做标题归一化建议，但**最终写入必须由确定性规则确认**（防错配）。

## 6. 13 条需求 × 交付阶段对照表

> 任务书 §2.2 要求的收尾对照表。阶段含义：0=技术验证、1=MVP、2=P1、3=P2。
>
> 读法：第 1 列即需求编号，表内简写 `#N` 等同于 `需求#N`。下文行内的「阶段」列为该需求**首次可验收**的阶段；括号内为后续深化阶段。

| # | 需求摘要 | 落点（文档/插件） | 阶段 | 说明 |
|---|---|---|---|---|
| 1 | 主 agent 指挥并看到各设备子 agent 的任务与对话；支持直接对话与主 agent 中转 | `control/agents`、`control/tasks`、`node`；11 文档 Conversation/Task | 1（原生 DSH）；2（外部 agent） | MVP 覆盖原生 DSH 全部能力；外部 CLI 依能力声明分期（种子02 §13） |
| 2 | 以当前机器为基准保存管理鉴权信息；拥有所有资源权限 | `vault`、`kernel/policy`、`control/devices` | 1（最小 Vault+审计）；2（轮换/撤销/恢复） | 落实为"控制面管理权 + agent 最小授权"（INV-5，OQ-2） |
| 3 | 场景划分，模块命名 Scenario，四个主流场景 | `control/scenarios` | 1 | 四个初始实例；非安全边界替代品 |
| 4 | Flow 与场景并行；LLM/非 LLM 自动化流程 | `control/flow` | 1（简单 Flow + 1 个非 LLM 步）；2（DAG/条件/预算） | 量化与 NAS Flow 在阶段 2 落地（§4、§5） |
| 5 | 通用 agent 与定制 agent 管理，可覆盖模型配置 | `control/agents`、`control/catalog` | 1（定义/实例 + 模型路由覆盖）；2（版本化 catalog） | 覆盖仅作用于该次运行，不改全局配置（种子02 §14） |
| 6 | 主页面布局、各管理入口、与主 agent 直接通信、待办主体区分、roadmap 入待办 | `web/shell`、`control/todo` | 1 | 13 文档 §2 路由表；OQ-9 影响 tab 形态 |
| 7 | 技术专家 agent 周期性 review 项目并发待办 | `control/review` | 1（单项目闭环）；2（完整类目+去重） | INV-4：统一 Review 类目，复用 Flow 调度 |
| 8 | 待办可加 prompt 派给指定 agent；可取消/标记不需要 | `control/todo`、`control/tasks` | 1 | 决策取消 ≠ 终止任务（INV-2） |
| 9 | 全部功能基于 DSH 插件架构拆分解耦 | `contracts/kernel/control/vault/node/web` | 1 | 12 文档；MVP 6 包但 17 域边界保留 |
| 10 | 记忆：MEMORY 索引 + 单事实文件 + 周期整理 | `control/memory` | 1（归档→候选→索引）；2（冲突/替代/过期治理） | 16 文档 §1.5 治理链路 |
| 11 | 所有周期性 review 归入 review 类目 | `control/review` | 1 | 不另建调度引擎（INV-4） |
| 12 | 顶 tab / 左列表 / 右待办 / 中央上下分区 | `web/shell` | 1 | 13 文档；中央下区在中央列内 |
| 13 | 图标统一渲染插件 | `web/icons` | 1 | P11；A11 验收 |

覆盖度自检：13 条全部有落点、全部在阶段 1 或更早启动；需求#1、#2、#4、#5、#7、#10 在阶段 2 有深化项，无需求被延到阶段 3 才首次落地。

## 7. 阶段 3：P2 — 规模化与增强体验

| 交付物 | 验收口径 |
|---|---|
| tailscale 等跨网络接入 | 跨网络 node 与内网 node 行为一致（RV-5 标准复跑通过），权限模型零改动（仅传输路径变化） |
| 更细权限 / 多用户（如确有需求） | 权限矩阵测试：任意两用户互不可见对方授权 |
| 多控制节点 / 高可用（单机成瓶颈后） | 控制节点故障切换后 A1（重启不丢态）通过 |
| 设备资源调度与更丰富架构视图 | 调度决策可在架构视图解释来源 |
| 量化实验治理与趋势分析 | 实验可跨轮对比，指标口径一致 |
| 插件市场接入、签名/来源审计、升级回滚 | 未签名插件不可安装；回滚到前版本成功 |
| 灾难恢复与长期审计归档 | 从归档审计恢复可查（B7 扩展） |

## 8. 风险与门禁

| 风险（种子02 §22） | 门禁动作 |
|---|---|
| DSH 预览版 API 漂移 | 锁版本 + 契约测试（RV-1 后固化为 CI） |
| 把 RPC 成功当任务成功 | Task 双轨状态（INV-2 附注）+ A2 |
| 断线盲目重试 | 幂等键 + 回执 + P5 人工核对 |
| 公共 profile 热改 | 版本化快照 + RV-8 |
| 同 UID 保管密钥 | 独立服务身份 + RV-6 |
| 插件供应链 | 白名单 + 锁版本 + RV-9 |
| 自动记忆污染 | 候选制 + 人工批准（16 文档 §1.5） |
| 多 agent 同改代码 | worktree + 写入租约（B2） |
| 主开发机休眠 | 持久队列 + 恢复对账（A1） |
| 量化自动迭代失控 | 数据纪律 + 预算 + 停止条件（§4） |

## 9. 来源与依据

- 阶段划分、各期交付物清单：种子02 §20（开工前技术验证 / MVP / P1 / P2）。
- MVP 验收重点（重启不丢、重复不重跑、凭证不进 transcript、Todo 可追）：种子02 §20 末段。
- 量化 Flow 与 NAS Flow 步骤基线：种子02 §14。
- 风险清单与关键验证场景：种子02 §22。
- 环境事实（DSH/tailscale 未装、glu-research 未装 opencode、NAS 待确认）：种子00 第三章。
- 需求编号与原文：种子00 第二章；需求逐项覆盖基线：种子02 §21。
- 插件落点：`12-插件拆分.md` §1；实体与不变式：`11-领域模型.md` §1、§3。

# starhive 规划文档索引

> 一句话：**DSH 做执行基座，starhive 做控制面**——把设备、agent、场景、Flow、待办、Review、记忆、凭证收进一个单人可用的 Web 工作台（需求真源 `00-种子-需求原文.md`）。
>
> **现行基线 = v2**（2026-10-29 批准，经 oracle 两轮评审）：`20-总纲v2.md` + `21-插件与模块机制.md`。v1 设计文档（06/07/09–16）已冻结为参考档案，顶部有取代注记。当前阶段：**M0 基座**（前置实验 + contracts 第一批进行中）。

## 1. 按角色阅读

| 你想… | 读这些 |
|---|---|
| 判断这件事值不值得做、边界在哪 | `00`（需求）、`20-总纲v2.md`（定位/边界/拓扑/原则/节奏） |
| 改数据模型、接口、机制 | `21-插件与模块机制.md`（27 插件/15 实体/状态机/投递/通信/tty/vault）——**实现唯一依据** |
| 知道接下来做什么 | `20` §5（M0–M4 五门禁 + 交付/验收要点）、`PROGRESS.md` |
| 动手做验证 | `evidence/`（已有证据与实验报告）、`08-机器与SSH连接.md` |
| 做 UI | `21` §1.3（系列 web 插件）+ 布局准入实验结论（`evidence/m0-exp-r1-layout/`） |
| 考古 v1 决策 / 看它为何被取代 | `21` §7（差异决策表）→ 冻结档案 06/07/09–16 |

## 2. 文档清单

| 文件 | 作用 | 状态 |
|---|---|---|
| `00-种子-需求原文.md` | 13 条需求 + 环境事实（唯一需求真源，只读） | 基线 |
| `01-种子-调研-omo-slim-opencode.md` / `02-种子-调研-DSH基座与架构设计.md` | opencode/magpie/DSH 基座事实 | 基线（事实仍有效） |
| `03-任务书-opencode.md` / `04-任务书-技术验证.md` / `05-任务书-技术验证RV4-6.md` | v1 时期的任务书（历史记录） | 已完成/历史 |
| `06/07/09–16` | v1 设计文档 | **冻结档案**（事实有效，设计已被 v2 取代） |
| `08-机器与SSH连接.md` | 四台机器地址/用户/免密方式（运维事实，不含口令） | 维护中 |
| `20-总纲v2.md` | 定位/边界/部署拓扑/P1–P12 原则/M0–M4 节奏 | **现行基线** |
| `21-插件与模块机制.md` | 插件清单/依赖规则/实体/核心机制/跨 agent 通信/解耦规则/差异决策表 | **现行基线** |
| `PROGRESS.md` | 逐项回执（时间/文件/状态/遗留） | 持续更新 |
| `evidence/` |（m1-web 套件已退役，覆盖面由 v3-web 接管） | RV-1/2/3 证据 + M0 前置实验报告（随仓库版本控制） | 持续更新 |

## 3. v2 关键决策快照

| 主题 | 结论 | 出处 |
|---|---|---|
| 模块 | 5 包（contracts/control/node/vault/web）4 运行时 27 插件；基层通信 = `transport`（control 侧）+ `node-core`（node 侧），其他插件通信一律经它 | `21` §1 |
| 实体 | 15 项（Project 恢复薄实体；AgentInstance/SessionRef/ReviewDef* 不再独立） | `21` §3 |
| 存储 | 单 SQLite，业务+outbox+audit 同事务；SQL 句柄只在 core-store | `21` §4.1 |
| 投递 | 至少一次 + requestKey 幂等 + 租约/fencing；uncertain 仅人工 resolution；MVP 禁自动接管 | `21` §4.2/4.3 |
| agent 形态 | `dsh`（结构化）+ `tty`（tmux/TUI，web-term 嵌入下区） | `21` §4.4 |
| 跨 agent 通信 | mailbox over Task 管线（受控 turn + 可信因果链 + peerPolicy 四段） | `21` §5 |
| vault | 接口先行；MVP 同进程 B′；同 UID 威胁模型如实声明 | `21` §4.5 |
| 节奏 | M0–M4 五个用户 review 门禁；设计变更先改 21 再动代码 | `20` §5 |

## 4. 当前状态

| 项 | 状态 |
|---|---|
| **M0 基座** | **完成并通过门禁** |
| **M1 单机指挥闭环** | **完成（门禁自动通过）**：九域+api+web 接线；验收 17 探针（重启不丢/requestKey 三态/取消三场景/崩溃→uncertain→resolution/agent 消息全链/回链/离线排队）+ rv3 回归 + RV-4 12/12 + tty 实验 + web 40 断言；全仓 527 测试 |
| demo | `pnpm build && dsh --profile default --port 3081 --host 127.0.0.1 --no-open`（主对话 `#/` / 子对话 `#/conv` / 管理 `#/admin`）；验收复跑 `node scripts/m1-acceptance.mjs`；web 断言 `bash docs/evidence/m1-web/run.sh` |
| **M2 待办与场景** | **完成（门禁自动通过）**：Todo 状态机（INV-2 双向验收）/七类主体分组/Scenario 四场景+Project/追溯（任务详情+审计）；604 测试 |
| **M3 跨机与 Flow** | **完成（门禁自动通过）**：flow 快照+触发器；tty 全链（node+control+web-term）；ivo-wsl 真实部署+A2 幂等+reconcile；760 测试 |
| **M4 Review/Memory/Vault** | **完成（门禁自动通过）= MVP 完成**：review 周期+去重 / memory 管线+水位 / vault B′+锁定+代理；69+20 断言 |

### MVP 状态（2026-10-30 晨）

13 条需求全部落地；五门禁（M0–M4）全录于 PROGRESS。验收复跑：`node scripts/m1-acceptance.mjs` … `m4-acceptance.mjs`；demo：`pnpm build && dsh --profile default --port 3081 --host 127.0.0.1 --no-open`。

**P1 遗留清单**：review LLM 输出源接线 / memory LLM 提取 / node env 注入（vault low 模式收口）/ vault-broker 独立进程（OQ-11 升级）/ tty sessions 节点绑定上报 / 浏览器 WS 推送（现为轮询）/ transport 游标持久化 / flowRun principal+Grant 收紧 / 完整 cron 库 / 冲突键跨 supersede 治理 / 终端视图恢复设计（`packages/web/src/views/TerminalRegion.tsx` dormant；xterm 独立 `build:term`，恢复步骤见 `packages/web/README.md`）。

## 5. 自检

```sh
pnpm docs:check   # 文档一致性检查（v2 文档集）
pnpm test         # contracts 契约测试
pnpm build && pnpm typecheck
```

## 6. 临时文件纪律

- `.tmp/`（gitignore）是开发期临时产物的唯一去处：探针脚本、一次性截图、调试输出；各验证脚本自建自清（跑前清自己 scope）。
- `pnpm tmp:clean` 一键清 .tmp/ 与 .artifacts/ 的运行日志（rv3-magpie 仍写 .artifacts/）。
- **只有证据类产物进 `docs/evidence/`**（随仓库版本控制）；一次性实验代码随其证据目录存放并注明。
- 验收/断言脚本默认写 `.tmp/evidence/<scope>/`（回归复跑不弄脏仓库）；确需发布证据时设 `PUBLISH_EVIDENCE=1`，脚本会先清空本次会重写的子目录（`logs/`、`dom/`、`shots/` 等）再写入 `docs/evidence/<scope>/`，并打印发布清单。
- 会话隔离类运行时 home 一律系统 mktemp（OS 自清理），不落仓库目录。

## 7. 事实纪律

- 【事实】= DSH 实装源码 `path:line` 或本机命令输出；【设计】= 文档决策；【待验证】= 尚无证据。
- 证据一律入 `docs/evidence/`（随仓库）；已证伪的结论（如 zstd magic 切帧）不得再被引用为可行方案。
- v1 冻结文档中的设计决策不再作为实现依据；引用其【事实】需保持出处。

### 待设计视图讨论提纲（Scenario / Flow / Device，源自 v3 设计过程，实现前与用户讨论）

- **Scenario**：starhive 开发如何成为持久实体？主体是场景/项目/资源？ToDo 场景关联从何而来？跨设备？第一版只读还是可编辑？当前对话影响筛选吗？
- **Flow**：优先呈现定义/运行/人工审批？三种 kind 如何展示？与 ToDo 关联字段？失败与 uncertain 的人工动作如何不另建状态机？
- **Device**：只管设备还是含 agent/tmux？原 Vault/Grant/Review 配置/Memory 确认队列放哪？终端暂缓期哪些管理能力必须保留入口？与设置职责如何划分？

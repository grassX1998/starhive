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
| `evidence/` | RV-1/2/3 证据 + M0 前置实验报告（随仓库版本控制） | 持续更新 |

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
| **M0 基座** | **完成（待用户过门禁）**：前置实验双 pass / contracts 第一批（187 测试）/ core-store（20）/ node-core（18）/ transport 网关（11，端到端闭环）/ web R1（58 断言）/ lint 边界（selftest 20/20） |
| M0 门禁验证 | lint 0 · typecheck 0 · 236 测试 · docs:check 10 组 · build 0 |
| demo | `pnpm build && dsh --profile default --port 3081 --host 127.0.0.1 --no-open`（五 tab + 上下分区壳；断言复跑 `bash docs/evidence/m0-web-r1/run.sh 3081`） |
| M1 单机指挥闭环 | 未开始（M0 过门禁后启动） |

## 5. 自检

```sh
pnpm docs:check   # 文档一致性检查（v2 文档集）
pnpm test         # contracts 契约测试
pnpm build && pnpm typecheck
```

## 6. 事实纪律

- 【事实】= DSH 实装源码 `path:line` 或本机命令输出；【设计】= 文档决策；【待验证】= 尚无证据。
- 证据一律入 `docs/evidence/`（随仓库）；已证伪的结论（如 zstd magic 切帧）不得再被引用为可行方案。
- v1 冻结文档中的设计决策不再作为实现依据；引用其【事实】需保持出处。

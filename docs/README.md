# starhive 规划文档索引

> 一句话：**DSH 做执行基座，starhive 做控制面**——把设备、agent、场景、Flow、待办、Review、记忆、凭证收进一个单人可用的 Web 工作台（需求真源 `00-种子-需求原文.md`）。
>
> **现行基线 = v2**（2026-10-29 批准，经 oracle 两轮评审）：`20-总纲v2.md` + `21-插件与模块机制.md`。v1 设计文档（03–07/09–16）已移至 `archive/pre-v2/` 冻结保存。当前阶段：**M5+ / gateway v1 阶段 1 收口（WP15 脚本/测试/文档精简完成；WP14b 本机 control/gateway 已迁移；WP14c 补齐 supervisor 生产入口并完成真实 release 本机全链 19/19）**。

## 1. 按角色阅读

| 你想… | 读这些 |
|---|---|
| 判断这件事值不值得做、边界在哪 | `00`（需求）、`20-总纲v2.md`（定位/边界/拓扑/原则/节奏） |
| 改数据模型、接口、机制 | `21-插件与模块机制.md`（插件/实体/状态机/投递/通信/tty/vault/gateway/OTA）——**实现唯一依据** |
| 知道接下来做什么 | `20` §5（M0–M5 节奏）、`PROGRESS.md`（逐项回执与遗留） |
| 动手做验证 | `evidence/`（已有证据）、`08-机器与SSH连接.md`（运维事实与 SSH 边界） |
| 做 UI | `21` §1.3（web 插件与 web-device 交互基线） |
| 考古 v1 决策 / 看它为何被取代 | `archive/pre-v2/README.md` → 冻结档案 03–16 |

## 2. 文档清单

| 文件 | 作用 | 状态 |
|---|---|---|
| `00-种子-需求原文.md` | 13 条需求 + 环境事实（唯一需求真源，只读） | 基线 |
| `01-种子-调研-omo-slim-opencode.md` / `02-种子-调研-DSH基座与架构设计.md` | opencode/magpie/DSH 基座事实（从现行导航移出，事实仍有效） | 研究档案 |
| `08-机器与SSH连接.md` | 四台机器地址/用户/免密方式；手工 SSH 与产品 key 档边界 | 维护中 |
| `20-总纲v2.md` | 定位/边界/部署拓扑/P1–P12 原则/M0–M5 节奏 | **现行基线** |
| `21-插件与模块机制.md` | 插件清单/依赖规则/实体/核心机制/跨 agent 通信/设备身份/gateway/OTA/差异决策表 | **现行基线** |
| `PROGRESS.md` | 逐项回执（时间/文件/状态/遗留） | 持续更新 |
| `archive/pre-v2/` | v1 任务书/计划/预研/旧总纲（原文保留 + 索引） | 冻结档案 |
| `evidence/` | RV-1/2/3 证据、M0–M5 验收报告（随仓库版本控制） | 持续更新（见证 PROGRESS） |

## 3. 关键决策快照

| 主题 | 结论 | 出处 |
|---|---|---|
| 包边界 | `contracts`/`control`/`node`/`gateway`/`vault`/`web` 六包 + 装配包 `dsh`；`kernel` 占位已删除；控制面 13 域 + 网关域 | `21` §1 |
| DSH 交付形态 | 单插件 `@starhive/dsh`：一个 bundle、一个 Loader 行（host + 浏览器同行），18 个内部子模块整组重启；单一 Config，密钥只经 env | `21` §1.4 |
| 基层通信 | control 侧 `transport`（TLS1.3 mTLS + admission）+ gateway `/node` 透明中继；node 侧 `NodeSecureClient`；v1 token/明文传输已退役 | `21` §4.8 |
| 设备入域 | gateway `join ticket`（Web 一次 reveal）→ 可信装载 → 设备本地生成密钥 claim → pending → 人工核对 revision+SPKI 批准 → active；设备 SSH 注册/凭据/host key 全部退役 | `21` §4.8；WP14a |
| 部署 | 本机 local-managed 与远端 ssh-managed（key-only，复用 gateway SSH 原语）；device 生命周期不再走 SSH | `21` §4.8；WP11 |
| 实体 | 15 项（Project 恢复薄实体；AgentInstance/SessionRef/ReviewDef* 不再独立） | `21` §3 |
| 存储 | 单 SQLite，业务+outbox+audit 同事务；SQL 句柄只在 core-store | `21` §4.1 |
| 投递 | 至少一次 + requestKey 幂等 + 租约/fencing；uncertain 仅人工 resolution；MVP 禁自动接管 | `21` §4.2/4.3 |
| OTA | per-device lock/quiesce/activation journal/最多一次自动回滚；`succeeded` = 目标 digest 的 broker active | `21` §4.8；WP08 |
| agent 形态 | `dsh`（结构化）+ `tty`（tmux/TUI，web-term 嵌入下区） | `21` §4.4 |
| tty 身份 | streamId 三段 `tty:<socketId>:<sessionId>:<paneId>`（v2）；权限四段 `view/input/createShell/terminate` | `21` §4.4 |
| 跨 agent 通信 | mailbox over Task 管线（受控 turn + 可信因果链 + peerPolicy 四段） | `21` §5 |
| vault | 接口先行；MVP 同进程 B′；同 UID 威胁模型如实声明 | `21` §4.5 |
| 节奏 | M0–M5 用户 review 门禁；设计变更先改 21 再动代码 | `20` §5 |

## 4. 当前状态

| 项 | 状态 |
|---|---|
| **M0 基座** | 完成并通过门禁 |
| **M1 单机指挥闭环** | 完成（门禁自动通过）：九域+api+web 接线；重启不丢 / requestKey / 取消 / uncertain 人工 resolution / agent 消息全链 |
| **M2 待办与场景** | 完成（门禁自动通过）：Todo 状态机（INV-2）、七类主体分组、Scenario/Project、追溯 |
| **M3 跨机与 Flow** | 完成（门禁自动通过）：flow 快照+触发器；tty 全链；ivo-wsl 部署+A2 幂等+reconcile |
| **M4 Review/Memory/Vault** | 完成（门禁自动通过）= MVP 完成 |
| **M5 device/broker** | 完成：设备身份/审批/部署→TLS1.3 mTLS broker、metrics、workspace/agentd、Device 页面 |
| **GW v1 阶段 1** | WP00–WP14a + WP15 完成（gateway 中继、入域令牌、bootstrap、supervisor、artifacts、OTA、身份续期/轮换、key-only gateway 部署、UI；脚本/文档精简收口）；WP14b 本机 control/gateway 已迁移；WP14c 补齐 `runtime/supervisor/supervisor.mjs` 并完成真实 release 本机全链 19/19，远机 glu 重入域待执行 |
| 当前测试 | 全仓 vitest（contracts/control/node/gateway/vault/web）+ `scripts/lint-selftest.mjs` + `scripts/docs-check.mjs`；具体数字以 `pnpm test` 当次输出为准 |

**M5+ 验证入口**（详见 `PROGRESS.md`）：

| 场景 | 命令 |
|---|---|
| 本机 gateway 全链（合成 release→bootstrap→隔离 HOME control→gateway ready→ticket→pending→approve→active→metrics→OTA→卸载） | `node scripts/gw-local-up.mjs` |
| broker release 打包（版本锁/树摘要/compatibleUpTo） | `node scripts/toolchain-pack.mjs --out .tmp/release-broker` |
| bootstrap 制品打包 | `node scripts/bootstrap-pack.mjs` |
| gateway 制品打包 / 本地或 SSH 部署 | `node scripts/gateway-pack.mjs` / `node scripts/gateway-deploy.mjs` |
| M1–M4 领域门禁 | `node scripts/m1-acceptance.mjs` … `m4-acceptance.mjs`（旧结果只作 historical-reference） |
| 安全传输 / 恢复 / tty / workspace / metrics | `scripts/m5-transport-assert.mjs`、`m5-recovery-assert.mjs`、`m5-tty-assert.mjs`、`m5-workspace-assert.mjs`、`m5-metrics-assert.mjs` |
| web CDP 断言 | `scripts/m2-web-assert.mjs`、`m4-web-assert.mjs`、`v3-web-assert.mjs`、`m5-web-assert.mjs`（共享 `scripts/lib/cdp.mjs`） |

> `pnpm test` 是仓库根的一次 vitest 全跑（各包 `vitest run` 由根配置收集）；它**不执行**上面的 acceptance/CDP 脚本。验收脚本默认把输出写到 `.tmp/evidence/<scope>/`，仅 `PUBLISH_EVIDENCE=1` 时发布到 `docs/evidence/`。

**P1 遗留清单**：review LLM 输出源接线 / memory LLM 提取 / node env 注入 / vault-broker 独立进程（OQ-11 升级）/ tty sessions 节点绑定上报 / 浏览器 WS 推送（现为轮询）/ flowRun principal+Grant 收紧 / 完整 cron 库 / 冲突键跨 supersede 治理 / 终端面板恢复设计（`TerminalWorkspace` 现用 xterm 视图在 `build:term` 构建后由 loader 懒加载，`TerminalRegion` dormant 旧视图已删除）。

## 5. 自检

```sh
pnpm typecheck && pnpm test && pnpm lint && pnpm lint:selftest && pnpm docs:check
node scripts/check-package-deps.mjs
pnpm build
```

`docs:check` 分两层：现行文档（00/01/02/08/20/21/PROGRESS/README）检查引用与导航；`docs/archive/pre-v2/` 由 archive gate 单独检查历史一致性（06/09/14/15 的旧机械要求不再约束现行文档）。

## 6. 临时文件纪律

- `.tmp/`（gitignore）是开发期临时产物的唯一去处：探针脚本、一次性截图、调试输出；各验证脚本自建自清（跑前清自己 scope）。
- `pnpm tmp:clean` 现在是**显式 scope/age 的 dry-run**：默认只列出候选，`--apply` 才删除；永不清 `gateway-plan/`、`device-plan/`、`m5-glu-<run>/`、`m5pw-<run>/`、`evidence/`。
- **只有证据类产物进 `docs/evidence/`**（随仓库版本控制）；一次性实验代码随其证据目录存放并注明。
- 验收/断言脚本默认写 `.tmp/evidence/<scope>/`（回归复跑不弄脏仓库）；确需发布证据时设 `PUBLISH_EVIDENCE=1`，脚本会先清空本次会重写的子目录（`logs/`、`dom/`、`shots/` 等）再写入 `docs/evidence/<scope>/`，并打印发布清单。
- 会话隔离类运行时 home 一律系统 mktemp（OS 自清理），不落仓库目录。

## 7. 事实纪律

- 【事实】= DSH 实装源码 `path:line` 或本机命令输出；【设计】= 文档决策；【待验证】= 尚无证据。
- 证据一律入 `docs/evidence/`（随仓库）；已证伪的结论不得再被引用为可行方案。
- 旧 M3/M4/M5 结果可作背景链接（`historical-reference`），不能填补本轮 required PASS。
- `archive/pre-v2/` 中的设计决策不再作为实现依据；引用其【事实】需保持出处与 commit。

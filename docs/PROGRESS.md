# starhive 进度回执（PROGRESS）

任务书：`docs/03-任务书-opencode.md`。每完成一篇交付物追加一行。格式：时间 / 文件 / 状态 / 遗留。

| 时间 | 文件 | 状态 | 遗留 |
|---|---|---|---|
| 2026-10-29 | 仓库初始化（git init，首次提交 00-03） | 完成 | 无 |
| 2026-10-29 | docs/10-总纲.md | 完成 | 偏离 D3（tab 拆分）、D4（前端构建）需用户确认；见 15-开放问题 OQ-9 |
| 2026-10-29 | docs/11-领域模型.md | 完成 | 字段表为架构级契约，实现期如改字段须回改；AuditEvent 计数口径见 §4.18 |
| 2026-10-29 | docs/12-插件拆分.md | 完成 | MVP 6 包方案+退出条件；DSH 客户端产物形态【待验证】→ roadmap RV-2 |
| 2026-10-29 | docs/13-页面信息架构.md | 完成 | 5 枚 tab 收敛（OQ-9 待确认）；视觉细节移交 designer 清单 §5 |
| 2026-10-29 | docs/14-roadmap.md | 完成 | RV-1..RV-9 + MVP A1..A12 + P1 B1..B7；量化/NAS Flow 首版序列；13 需求×阶段对照表 |
| 2026-10-29 | docs/15-开放问题.md | 完成 | OQ-1..OQ-10 均含选项与默认建议；等待用户按模板回复 |
| 2026-10-29 | docs/16-记忆与Vault设计.md | 完成 | Vault 后端选型见 OQ-10；OS 密钥设施形态【待验证】 |
| 2026-10-29 | 全量交叉核对 | 完成 | 实体/插件/页面/路由命名一致；需求#1–#13 全部可追溯；7 篇均有「来源与依据」；无阻塞 |
| 2026-10-29 | 用户拍板：OQ-4=A（所有 magpie 路由开放）、OQ-5=A（主机常驻） | 已记录 | 其余 OQ 按默认建议推进；OQ-4 影响：取消数据类别→路由白名单（14 §4 步骤3、12 policy 判定同步简化） |
| 2026-10-29 | RV-1 DSH 锁版本 + `@starhive/contracts` 最小插件 | **pass** | 证据：`.artifacts/rv1-boot.log` 含 `[starhive-contracts] apply() called`；`dsh --profile default --port 3081` 正常监听；DSH `0.2.2-alpha.2` 同时锁在根 `package.json`、`profiles/default/package.json`、两包 `engines.dsh`。实现偏差：任务书的 `dsh --profile default web ...` 中 `web` 会被当作 app 参数（自定义 profile 的 app 由 bundles 决定），实际命令为 `dsh --profile default --port 3081 --host 127.0.0.1 --no-open`。 |
| 2026-10-29 | RV-2 五区 shell + 图标入口 | **pass** | 证据：`.artifacts/rv2-zones.png`/`.artifacts/rv2-zones.html`（6 个 `data-zone` 全在、顶栏 5 tab、`main-lower` 位于 `center` 内且宽度 <90vw、原生 sprite 与 starhive 图标同时渲染）；`.artifacts/rv2-error.png`（`data-starhive-error="render"` 可见错误、无 `data-slot-error="root"` 白屏）。产物形态结论：`packages/web/README.md`（预构建 lazy-CJS 工厂 + `exports["./client"]`，宿主不编译）。实现偏差：禁用 `ui-layout` 会使 24 个依赖 pending、整页变 "Failed to load plugins"，故改用 `priority:-1` 阴影替换；遗留：空壳不渲染 stock 子槽、无 13 文档 §2 路由、上下区不可拖拽。 |
| 2026-10-29 | RV-3 magpie 三路 + 工具流 + 5xx 重试 + 取消 | **pass** | 证据：`.artifacts/rv3-report.json`、`.artifacts/rv3-error-events.json`、`.artifacts/rv3-cancel-events.json`。`group/main`/`group/flash`/`group/debugger` 各执行一次带工具请求且 `starhive_ping.execute` 计数=1（session 事件含工具名）；斜杠模型 ID 直接透传（provider/model 分离字段，无需别名）。5xx：mock 上游 → `turn/end.reason.kind=error`、`code=SERVER` 结构化失败，DSH 重试 2 次（`llm/retry`×2，maxRetries=2；mock 观测 4 次含 Anthropic SDK 内部重试）。取消：agent.cancel 后 turn/end=aborted/user，2.0s < 30s，无新增子进程。实现说明：`scripts/rv3-magpie.mjs`（.mjs 等价于任务书 .ts）+ `scripts/mock-llm.mjs`；重试只在 agent 的失败步扩展点生效，裸 `ctx.llm.stream` 不重试。 |
| 2026-10-29 | 阶段0 复核：DSH 会话/派单能力 + 本机权限/密钥设施 | 完成 | 结论：DSH archive 只存 ID 不冻结日志；DSH 无节点注册协议、job 表为进程内 Map；本机无 sudo/user namespace/Secret Service；`glu-research` DNS 不可解析；`node:sqlite` 可用。证据见 `05-任务书-技术验证RV4-6.md` §0 |
| 2026-10-29 | docs/05-任务书-技术验证RV4-6.md | 完成 | RV-4/5/6 步骤与 pass 条件 + RV-7/8/9 附录；含 5 处口径修订（D-RV4/D-RV5/D-RV6/D-16a/D-16b） |
| 2026-10-29 | docs/06-MVP实施计划.md | 完成 | 16 个工作包（WP0–WP15）、4 个里程碑、A1–A12 证据脚本映射；无时间承诺 |
| 2026-10-29 | 文档一致性修订 | 完成 | 12 §5 的 RV-2/RV-3 遗留【待验证】回填；10 D4 改 esbuild；14 RV-4/5/6 口径修订；15 OQ-10 改 B′ 并新增 OQ-11；16 §1.8/§1.9/§2.2/§2.4 回填；11 §4.7 增归档水位；修正 16 文档 §3/§5 的过时交叉引用 |
| 2026-10-29 | 阶段0 状态表 + 跨机可行性修正 | 完成 | `14` §1.1 增 RV-1..RV-9 状态与证据；`glu-research` 主机名不可解析但 `10.156.217.237:22` 可达（publickey 被拒），RV-5 跨机改为"需一次 SSH 授权"，退化路径为本机双进程；`05` §2.6 补 node→DSH 执行接口（N1 `/api/session/prompt` / N2 SDK stdio） |
| 2026-10-29 | glu-research 接入与能力实测 | 完成 | 改用专用免密密钥 `~/.ssh/starhive-rv5` 访问 `10.156.217.237`（口令不入库）；远端 Ubuntu 24.04/x86_64/32c/124G/1.1T，但**无 Node/pnpm/DSH** → RV-5 跨机前需 bootstrap 便携 Node；已同步 `05` §0.5、§2.4、`14` RV-5、`06` WP4 |
| 2026-10-29 | 存储方案实测（`node:sqlite`） | 完成 | Node v22.22.0 / SQLite 3.50.4：WAL、`INSERT OR IGNORE`（重复 `changes:0`）、`VACUUM INTO` 备份与备份可读均通过 → `06` §4 的【待验证】回填为已验证 |
| 2026-10-29 | docs/07-MVP技术预研.md | 完成 | 三个实测结论：① RV-2 的阴影 root **不能**渲染 stock 子槽（需在自身注册项声明 children，且声明全局唯一）→ MVP 改 R1「保留 stock root + 向 main/overlay 注入」；② `ctx.storageDomain` 是 JSON 文档域、无多操作事务 → 控制面改自建 SQLite；③ 审批 `ctx.approval.request` 与取消 `agent.cancel` 语义分离。新增 RV-10 准入门禁 |
| 2026-10-29 | 机器矩阵复核 + 文档编号去重 | 完成 | 新增 `docs/08-机器与SSH连接.md` 由用户提供（原误编 16，与 16-记忆冲突 → 已重编号并修 00 引用；docs-check 增"重复编号"硬失败）。实测：ivo-wsl（10.156.217.191:2222, grass）**Node v22.22.0 已装 + 免密 sudo** → RV-5 第二 node 首选、RV-6 的 OS 级隔离可用 R6-8 真实验证（跨机 broker）；glu-research 无 Node 列备选；gomami SSH reset 仅 magpie HTTP 可达 |
| 2026-10-29 | docs/09-主agent指挥接口.md | 完成 | 补需求#1 缺失的工具面：8 个 `starhive_*` 工具（nodes_list/agents_list/conversation_open/task_dispatch/task_status/task_cancel/todo_propose/transcript_read）+ 权限/幂等/审计/循环防护/三类错误语义；核实 DSH `defineTool` + `ctx.tools.register`；同步 14 §2.1（测试设备改 ivo-wsl）、10 文档地图、06 WP6；docs-check 增至 10 组（OQ 完整性、工具表一致性） |
| 2026-10-29 | docs/README.md（规划索引） | 完成 | 按角色阅读路径、19 篇文档状态表、关键决策快照、阶段0 状态、需用户决定项、自检命令、事实纪律；修 contracts 测试的 `.ts` 导入（tsc TS5097） |
| 2026-10-29 | transcript 解码配方实测 | 完成 | `session.v4.jsonl.zstd` 为串联 zstd 帧；`zlib.zstdDecompressSync` 只解首帧，按 magic 切帧逐帧解码可得全部事件（实测 9 帧/24 事件）；系统 `zstd` CLI 亦可 → 写入 `06` §7.1，供 A3/A9 与离线排查 |
| 2026-10-29 | 收尾一致性修订 | 完成 | 14 的 RV-2/RV-3「待验证」改为已闭环（产物形态、斜杠模型 ID）；04 顶部加执行结果注记（保留原文） |
| 2026-10-29 | **v2 重梳**：三路 explorer 取证（实现近零/文档 16 处矛盾/代码设计脱节）→ 重新推导架构 → oracle 两轮评审（核心 2B+10M、新增机制 2B+6M+2N 全部修复）→ 用户四轮 review 定稿 | 完成 | 设计基线 = plan 文件；用户拍板：大胆重推、对话两入口、五门禁、OQ-3/7/8/9 默认、Project 恢复、tmux/tty+跨 agent 通信纳入 |
| 2026-10-29 | docs/20-总纲v2.md + docs/21-插件与模块机制.md 落盘；v1 设计文档（06/07/09–16）冻结加注；.artifacts 证据迁入 docs/evidence/（4.2M）；索引重写指向 v2 | 完成 | M0 门禁起点；docs:check 需按 v2 文档集适配 |
| 2026-10-29 | M0 开工：前置实验（R1 注入+布局准入）与 contracts 第一批（信封/ID/状态机类型+契约测试）并行派发 | 完成 | 实验双 pass（`3e997c6`）；contracts 187 测试（`42ad0ee`，后补 att_/flr_ 前缀至 16 类） |
| 2026-10-29 | M0：core-store（三方原子事务/repository 受限句柄/文件发布协议，20 测试）与 node-core（inbox 先存后 ack/去重/重连，17→18 测试 + 构建 smoke） | 完成 | `b65ffcd`、`f32b850` |
| 2026-10-29 | M0：control 侧 transport 网关（与 node-core 真实 WS 端到端闭环 11 测试；P3「投递≠完成」实证）+ node 入站控制帧观测修复 | 完成 | `f8548cb`、`a629616` |
| 2026-10-29 | M0：web R1 迁移 + 客户端双插件（shell/icons 子插件形态）+ rv2 断言改造（58 项全过，证据 m0-web-r1/） | 完成 | `2463757`；平台约束：同包多 Loader source 抛错→单文件双注册 |
| 2026-10-29 | M0：lint 边界 D-1..D-5 机械强制（depcruise 权威 + eslint 快速层 + selftest 20/20 证明规则生效） | 完成 | 实测否决 eslint-plugin-boundaries（symlink 解析失效）；D-5 域登记元规则为遗留项 |
| 2026-10-29 | **M0 门禁全绿**：lint 0 / selftest 20/20 / typecheck 0 / 236 测试 / docs:check 10 组 / build 0 | 完成 | 遗留项见 M0 报告；待用户过门禁后开 M1 |
| 2026-10-29 | **M0 门禁：用户批准**（含指示：夜间后续门禁自动通过，真分叉挂起晨报） | 通过 | — |
| 2026-10-29 | M1：contracts 增量（回执证据联合/事件游标/五 DTO，270 测试）；core-policy（35）；transport 三增强（+9）；devices（8）；dshkit+RV-4 12/12（26）；tasks 核心（54）；node-exec（24）；agents/mainagent/todo（34）；dispatch input 落 wire 三包连锁 | 完成 | 各项独立提交；RV-4 发现 resume 追加 end-seed 边界、归档不冻结日志（README 留证） |
| 2026-10-29 | M1：有界 tty 实验三目标全 pass（control mode 10 门禁/xterm 15 断言/同屏截图）；21 §4.4 按实测修正（无 %pane-add、不补发→重置+快照、xterm 6 形态） | 完成 | M3 tty 完整交付的依据 |
| 2026-10-29 | M1：验收装配 5/6+D3/D4 缺陷留证 → 修复（started 带 nativeSessionId + conversationId 冻结 + SessionLinker 回链；离线可排队）→ 复跑 **17 探针全 PASS + rv3 5/5** | 完成 | 验收脚本 scripts/m1-acceptance.mjs 可复跑 |
| 2026-10-29 | M1：web 接真数据（DSH 连接 RPC 取证：rpc.handle 锚点缺陷→HostConnectionFetch；api 薄桥 13 端点；双对话入口 #/ 与 #/conv；AdminView；profile 十插件）+ 双入口恢复修复 | 完成 | web 断言 40 项；WS 推送投影与 transcript 自动续读留 M2 |
| 2026-10-29 | **M1 门禁全绿**：typecheck 0 / 527 测试 / lint 0 / docs:check / 验收 17 探针 | 完成 | 按用户夜间指示自动通过；需求 #1 单机指挥闭环达成 |
| 2026-10-29 | M2：投递观测闭环（onDelivered 两阶段事件 + delivery 三态 + stalled 语义修正） | 完成 | 21 §4.2 回填；M1 观测缺口闭合 |
| 2026-10-29 | M2-A：contracts（Scenario/Project DTO + Todo 状态机守卫，294 测试）；scenarios 域（四场景幂等种子/CRUD/Resource 薄表）；todo decide/dispatchTodo（INV-2 spy 钉死）；api 13 端点；profile 挂载 | 完成 | accepted→dismissed 承载需求#8；链接单向存 Todo 侧 |
| 2026-10-29 | M2-B：web-todo（七类主体分组/行内派发/任务详情+审计追溯）/web-scn 视图；api 补 5 端点（audit/list 收口 core-store）；M2 验收 61 断言 + web 断言 45 项 | 完成 | 需求 #3/#6/#8 达成 |
| 2026-10-29 | **M2 门禁全绿**：604 测试 / m1 验收回归 0 / m2 验收 0 / lint / docs:check | 完成 | 自动通过；开 M3（跨机与 Flow） |
| 2026-10-30 | M3：flow 域（快照冻结/编排/触发器）；tty node 侧（agentd 对账+白名单桥）；跨机线（ivo-wsl 部署在线+A2 幂等+reconcile 闭环 18 断言）；tty control 侧+web-term（relay 优先级/权限四段/真 xterm 117KB gzip，21 断言） | 完成 | 需求 #4 达成；限制：tty/sessions 为投影（node 绑定上报 P1）、control 游标进程内 |
| 2026-10-30 | **M3 门禁全绿**：760 测试 / m1+m2+m3 验收全 0 / lint / docs:check | 完成 | 自动通过；开 M4（Review/Memory/Vault） |
| 2026-10-30 | M4：review+memory 域（周期去重/水位语义/冲突不覆盖）+ vault B′ 全量（+56 测试） | 完成 | review 真实 LLM 输出读取与 memory LLM 提取为 P1（规则版+接缝已交付） |
| 2026-10-30 | M4 收官：69 验收断言（A3 解码硬失败/凭证不进 transcript/A10 Grant 边界/恢复演练不盲重放/review+memory e2e/vault 锁定）+ web 管理三块 20 断言，零产品缺陷 | 完成 | 需求 #2/#7/#10/#11 达成 |
| 2026-10-30 | **M4 门禁全绿 = MVP 完成**：830 测试 / m1..m4 验收全 0 / lint / docs:check | 完成 | 13 条需求全部落地（映射见 21 §8 来源）；P1 清单见 README |
| 2026-10-30 | **v3 页面重设计交付**：designer 四轮原型迭代（v3.1 布局→v3.2 中性灰→v3.3 composer/roadmap 筛选→v3.4 定稿 25%）→ 用户批准 → 21 §1.3 重写 → 实现落地（icon 列/常驻对话列/四视图/roadmap 20 条真数据/终端入口移除进 P1） | 完成 | v3-web 74 断言真机全过；m1..m4 回归全 0；全仓 837 测试；偏离均取证（shell.leading 仅 darwin、delivered 布尔） |
| 2026-10-30 | **会话原生直达交付**（用户拍板：会话只需本机主 agent）：oracle 重设计评审（3 BLOCKER 全修）→ native 主体鉴权分支（863 测试）→ web 原生接线+清废（主 bundle 452→89KB，断言 116/116 含网络层零调用证明）→ 本机 node 常驻（真实 DSH 宿主）→ **真机 magpie 对话 6s 完成、流式渲染、零 console error** | 完成 | 期间顺修：released-reference 重订阅崩溃、空白会话改名被覆盖、xterm 移出主 bundle |
| 2026-10-30 | **会话管理 demo v6 用户批准**（迭代 6 轮：紧凑行/黄五角星/展开式/小icon/DS风格重皮/frontend-design 方法论版；修 6 个 demo bug 含 unstarredAt 时钟重置与 age 公式根本纠正）；按 page-design-flow 进实现 | 批准 | 定稿=prototype-v6 + DESIGN-v6；已定项：单项目归属/恢复与取消星标均重置7天时钟(max(lastPromptAt,restoredAt,unstarredAt))/运行中禁手动归档/星标=原生pin/归档只读=UI强制 |
| 2026-10-30 | **会话管理实现交付**（demo v6 批准后）：control（dshkit 会话/pin/unarchive + sessions-mgmt 域 + 7 天扫描器，+21 测试）+ web（三区 rail/星标/一步归档/归档只读恢复/项目 accordion/copy-id/本机时区，v6 视觉）；断言 194/194 真实端点零 mock；m1–m4 回归全过；全仓 881 测试 | 完成 | 已知限制：retainedBy 豁免生产不触发（P1 活跃心跳）；按 page-design-flow 第 6 步清理 demo 目录 |

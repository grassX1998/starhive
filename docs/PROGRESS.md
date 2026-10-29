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

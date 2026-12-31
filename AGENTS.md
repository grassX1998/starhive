# starhive 项目指引

本文件保留高频开发约束与不可删核心红线。架构设计见 [`docs/architecture.md`](./docs/architecture.md)，拓扑、组网、打包与运维细则见 [`docs/ops.md`](./docs/ops.md)。

## 仓库约定

- **严格 6 包 DAG**：`protocol` / `launcher` / `release` / `web-server` / `broker` / `web`。分层边界与单文件 650 行上限由 `eslint.config.mjs` 强制，0 循环依赖由 `pnpm check:cycles` 强制。
- **状态隔离与本地开发**：长期状态仅放 `<root>/state/`（禁入 `releases/<ver>/`）。`pnpm dev` 启动纯 Zero-Hub 本地 Web（`http://127.0.0.1:18080` + `:18081`，tmux `starhive2-dev`，状态 `.tmp/dev`）。
- **提交前验证**：运行 `pnpm verify`（`check:privacy` / `check:cycles` / `check:workflows` / `check:skills-budget` / `eval:skills` / `typecheck` / `lint` / `test`）；大改动前可跑 `pnpm check:diff`。
- **UI 变更强制 Playwright E2E**：凡涉及 UI（`packages/web`、`apps/desktop`、`apps/android` 及影响页面交互/展示的 `broker`/`web-server` 改动），除单测外必须在隔离本地 `broker` + `web` 上通过 Playwright 真实浏览器校验交互与截图，严禁仅凭单测判定完成。
- **内置 Skill 同步与瘦身**：新增/变更控制面接口、CLI、安全门禁或运维配置时，须同步更新 `packages/protocol/src/systemSkills/` 与 `docs/ops.md`；低频运维 Skill 默认零常驻 Brief（`renderBrief: () => ''`）、正文 `≤ 120 行`，高危变更先用原生问题卡确认。

## 变更体量与反过度工程

- **软预算**：普通 bugfix / UI 微调 `≤ 200 行`，常规 feature `≤ 800 行`、`≤ 15 文件`；超预算前先说明原因或拆分小 PR，禁打包多主题 Batch PR。
- **先复用再新增**：扩展现有模块（如 `components/editor`、`chatCore`）并清理死代码；禁在 `fix(...)` 中顺手造新通用引擎/解析器。
- **3 天版本兼容窗口**：Starhive 高频滚动更新，引入超过 3 天的自身历史版本兼容逻辑（旧协议/RPC/事件投影、旧配置/Schema 迁移垫片、legacy fallback 与 `@deprecated` 导出）无保留价值，日常开发与 Code Review 应直接删除，仅允许保留 ≤3 天的短期滚动过渡；须严格保留跨平台/OS 适配及外部引擎/第三方 CLI（`codex`/`opencode`/`agy`/`dsh`/`omo`/`git`/`gh` 等）兼容逻辑。
- **聚焦核心契约测试**：优先 `it.each` 与共享 fixture，禁建 `*Batch*.test.ts` / `*Fixes*.test.ts` 或大段复制 mock；常规测试行数 `≤ 1.2x` 源码净增。

## 运维与安全红线

- **严禁按模式杀进程**：禁 `pkill -f` 等模糊匹配；仅按确认 PID 或 systemd / launchctl 托管服务控制。
- **tmux 隔离**：生产 `-L starhive2`（`starhive-tmux.service`）、开发 `starhive2-dev`、测试用唯一 socket，绝不触碰用户默认 server；重启 broker 不影响会话，停 tmux 结束全部会话。
- **Zero-Hub 极简三层权限与 `<root>/state` 隔离**：设备层全员平权（`root`/`member`，`root` 仅独占 `WorkspaceRootKey` 根治理，`revoked` 一律 403）；Bot 层无领地限制（全集群纳管项目可见）；Flow/来源层采用二元 `SourceTrust`（`trusted`/`untrusted`，`untrusted` 强制围栏隔离与人工确认）。`<root>/state/` 为文件 API 禁区，任何接口或工具不得透出凭据与密钥。
- **零秘密泄露**：密钥（管理员令牌、deviceSecret、CA/release 私钥、Headscale API key、恢复短语、个人主机名/内网 IP）严禁入库、严禁回显。
- **Tailnet / DERP / ACL 运维细则**：访问内网/Tailnet 须 `curl --noproxy '*'`，改 `derp.yaml` 走 `scripts/install-net.mjs`，改 ACL 须 `policy.mode=database` 经 `validate`/`simulate` 且不破系统基线；详见 [`docs/ops.md`](./docs/ops.md) 与内置 Skill `starhive-tailnet-ops`。

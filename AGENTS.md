# starhive 项目指引

本文件保留高频开发约束与安全红线。完整架构设计见 [`docs/architecture.md`](./docs/architecture.md)，组件拓扑、组网接入、多端打包与日常运维细则见 [`docs/ops.md`](./docs/ops.md)。

## 仓库约定

- **严格 6 包 DAG**：`protocol`（纯 schema / compat / domain）/ `launcher`（零依赖常驻启动器）/ `release`（制品打包与签名）/ `web-server`（可复用本地 Mesh Web BFF）/ `broker`（设备代理、Zero-Hub Workspace、Chat 引擎与 `net-front`）/ `web`（浏览器 SPA）。跨包与包内分层边界、单文件行数上限（650 行）由 `eslint.config.mjs` 强制，0 循环依赖由 `pnpm check:cycles` 强制。
- **状态目录隔离**：长期状态只放 `<root>/state/`，永远不放进 `releases/<ver>/` 版本目录。
- **本地开发**：`pnpm dev` 启动纯 Zero-Hub 本地 Web（`http://127.0.0.1:18080` + 内嵌 `:18081`，tmux socket `starhive2-dev`，状态目录 `.tmp/dev`）。
- **提交前验证**：运行 `pnpm verify`（依次执行 `check:privacy`、`check:cycles`、`check:workflows`、`typecheck`、`lint` 与 `test`）；大改动前可运行 `pnpm check:diff` 自检体量与测试占比。
- **UI 变更强制 Playwright 端到端验证**：凡涉及 UI 的 feature 开发或 bugfix（`packages/web`、`apps/desktop`、`apps/android` 及直接影响页面交互/展示的 `broker`/`web-server` 改动），提交前除单元/集成测试外，必须在隔离的本地 `broker` + `web` 实例上通过 Playwright 在真实浏览器中完成交互路径与视觉/状态校验（含截图核查），严禁仅凭单测通过就判定修复完成。
- **用户侧能力与内置 Skill 同步契约**：新增或变更开放给用户/Agent 的控制面接口、CLI 子命令、安全门禁或运维配置（Tailnet/ACL、Zero-Hub Role、AgentConfig/SkillSources、Cron/只读白名单、Task/Subtask 编排），必须同步更新对应内置 Skill（`packages/protocol/src/systemSkills/`）与 `docs/ops.md` 索引。
- **内置 Skill 编写与瘦身规范**：遵循 `starhive-prompt-slimming`——低频/领域运维类 Skill 默认零常驻 Brief（`renderBrief: () => ''`），单 Skill 正文 `≤ 120 行`、仅保留接口契约与安全红线（细则下沉 `docs/`），且涉及高危变更必须先通过原生问题卡（如 `ask_question`）让用户确认。

## 变更体量与反过度工程约束

- **变更体量软预算**：单次改动默认目标——普通 bugfix / UI 微调 `≤ 200 行`（源码+测试）、常规 feature `≤ 800 行`、`≤ 15 个文件`。预计超出预算（或需新增独立子系统）时，动手前必须先说明原因或拆分为多个可独立验证的小 PR，禁止把多主题打包进单个 Batch PR。
- **先复用/删减，再新增**：新增组件、Hook、弹窗、状态机或工具模块前，必须先检索现有实现（如 `components/editor`、`chatCore`、公共 helpers）；能在原模块扩展或重构收敛的，不得另起一套并行实现。改动结束后顺手清理已失效的旧路径与死代码。
- **禁止在 bugfix 中顺手造通用引擎**：修复单点缺陷时只解决根因与必要边界，不在 `fix(...)` 中顺带引入几百行新解析器、新召回/编排框架或大面积防御性规则；确需新能力时单独立项。
- **测试聚焦核心契约与复用**：优先使用表驱动（`it.each`）与共享 test fixture 覆盖核心行为契约，不按“修复批次”新建 `*Batch*.test.ts` / `*Fixes*.test.ts` 补丁测试文件，不在单测中复制粘贴大段 mock 模板；常规改动测试行数原则上不超过对应源码净增的 `1.2x`。

## 运维与安全红线

- **严禁按模式杀进程**：禁止 `pkill -f` 等模糊匹配杀进程；只按确认过的 PID 操作，或通过 systemd / launchctl 托管服务控制。
- **tmux 隔离**：生产使用 `-L starhive2`（`starhive-tmux.service` 托管），开发使用 `starhive2-dev`，测试使用唯一 socket 名，绝不触碰用户默认 tmux server。重启 `starhive-broker.service` 不影响会话；停止 `starhive-tmux.service` 会结束该设备全部会话。
- **Tailnet 直连**：访问内网或 Tailnet（`100.64.0.0/10`）地址时，若宿主机配置了代理环境变量，`curl` 必须加 `--noproxy '*'`。
- **DERP 配置**：修改 Headscale 的 `derp.yaml` 一律通过 `scripts/install-net.mjs`（键名全小写，IP 自签证书带 `certname: sha256-raw:<DER sha256>`）。
- **Zero-Hub Role 与 `<root>/state` 隔离**：`untrusted` 节点严禁写 NS2 配置或调用管理面 RPC；`<root>/state/` 为文件 API 禁区，任何接口或工具不得透出凭据与密钥文件。
- **Headscale ACL 与 Cron 只读护栏**：ACL 变更须在 `policy.mode=database` 下经 `validate`/`simulate` 校验且不得破坏系统基线（`tag:starhive-admin` 防自锁、`tag:starhive-relay` 仅 `icmp`）；Cron `agy` 只读巡检严格遵循 `deny > ask > allow` 与不可绕过的 `readonlyCommandGuard` 写命令拦截，严禁放宽宽泛通配符。
- **零秘密泄露**：密钥（管理员令牌、deviceSecret、CA 与 release 私钥、Headscale API key、恢复短语、个人主机名/内网 IP）严禁入库、严禁回显。

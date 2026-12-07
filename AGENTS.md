# starhive 项目指引

本文件保留高频开发约束与安全红线。完整架构设计见 [`docs/architecture.md`](./docs/architecture.md)，组件拓扑、组网接入、多端打包与日常运维细则见 [`docs/ops.md`](./docs/ops.md)。

## 仓库约定

- **严格 6 包 DAG**：`protocol`（纯 schema / compat / domain）/ `launcher`（零依赖常驻启动器）/ `release`（制品打包与签名）/ `web-server`（可复用本地 Mesh Web BFF）/ `broker`（设备代理、Zero-Hub Workspace、Chat 引擎与 `net-front`）/ `web`（浏览器 SPA）。跨包与包内分层边界、单文件行数上限（650 行）由 `eslint.config.mjs` 强制，0 循环依赖由 `pnpm check:cycles` 强制。
- **状态目录隔离**：长期状态只放 `<root>/state/`，永远不放进 `releases/<ver>/` 版本目录。
- **本地开发**：`pnpm dev` 启动纯 Zero-Hub 本地 Web（`http://127.0.0.1:18080` + 内嵌 `:18081`，tmux socket `starhive2-dev`，状态目录 `.tmp/dev`）。
- **提交前验证**：运行 `pnpm verify`（依次执行 `check:privacy`、`check:cycles`、`check:workflows`、`typecheck`、`lint` 与 `test`）。
- **UI 变更强制 Playwright 端到端验证**：凡涉及 UI 的 feature 开发或 bugfix（`packages/web`、`apps/desktop`、`apps/android` 及直接影响页面交互/展示的 `broker`/`web-server` 改动），提交前除单元/集成测试外，必须在隔离的本地 `broker` + `web` 实例上通过 Playwright 在真实浏览器中完成交互路径与视觉/状态校验（含截图核查），严禁仅凭单测通过就判定修复完成。

## 运维与安全红线

- **严禁按模式杀进程**：禁止 `pkill -f` 等模糊匹配杀进程；只按确认过的 PID 操作，或通过 systemd / launchctl 托管服务控制。
- **tmux 隔离**：生产使用 `-L starhive2`（`starhive-tmux.service` 托管），开发使用 `starhive2-dev`，测试使用唯一 socket 名，绝不触碰用户默认 tmux server。重启 `starhive-broker.service` 不影响会话；停止 `starhive-tmux.service` 会结束该设备全部会话。
- **Tailnet 直连**：访问内网或 Tailnet（`100.64.0.0/10`）地址时，若宿主机配置了代理环境变量，`curl` 必须加 `--noproxy '*'`。
- **DERP 配置**：修改 Headscale 的 `derp.yaml` 一律通过 `scripts/install-net.mjs`（键名全小写，IP 自签证书带 `certname: sha256-raw:<DER sha256>`）。
- **零秘密泄露**：密钥（管理员令牌、deviceSecret、CA 与 release 私钥、Headscale API key、恢复短语、个人主机名/内网 IP）严禁入库、严禁回显。

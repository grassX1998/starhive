# starhive 项目指引

本文件是本仓库的开发与安全红线事实源。架构设计见 `docs/architecture.md`（§7 部署、§8 Zero-Hub Mesh）；组件拓扑、组网、多端打包与发布运维见 `docs/ops-and-release.md`。

## 开发环境

- 本机 `pnpm dev` → 纯 Zero-Hub 本地 Web `http://127.0.0.1:18080`（Vite 代理）+ `broker` 内嵌 `:18081`，tmux socket `starhive2-dev`，数据根目录 `.tmp/dev`。
- 生产节点服务由 `starhive-tmux.service` + `starhive-broker.service` 托管（默认根 `~/.local/share/starhive-broker2`）；重启 broker 不影响会话，停止 tmux 会结束全部会话。

## 运维与安全红线

- 禁止 `pkill -f` 等按模式杀进程；只按确认过的 PID 操作，或走 systemd / launchctl。
- tmux：生产使用 `-L starhive2`，开发使用 `starhive2-dev`，测试使用唯一 socket 名，不碰用户默认 tmux server。
- 访问内网或 Tailnet（`100.64.0.0/10`）地址时，若宿主机配置了代理环境变量，curl 应加 `--noproxy '*'`。
- 修改 Headscale 的 `derp.yaml` 一律走 `install-net.mjs`：键名全小写，IP 自签 DERP 证书必须带 `certname: sha256-raw:<证书 DER 的 sha256>`。
- 密钥与敏感信息（管理员令牌、deviceSecret、CA 与 release 私钥、Headscale API key、恢复短语、个人主机名/内网 IP）**严禁入库、严禁回显**。

## 仓库约定

- 包（严格 6 包 DAG）：`protocol`（schema/compat/domain）/ `launcher`（零依赖启动器）/ `release`（打包签名）/ `web-server`（本地 Mesh Web BFF）/ `broker`（设备代理、Zero-Hub Workspace、Chat 引擎与 `net-front`）/ `web`（浏览器 SPA）。跨包/包内分层边界与单文件 650 行上限由 `eslint.config.mjs` 强制，0 循环依赖由 `pnpm check:cycles` 强制。
- 长期状态只放 `<root>/state/`，永远不放进 `releases/<ver>/` 版本目录。
- 提交前验证：`pnpm check:privacy && pnpm check:cycles && pnpm typecheck && pnpm test && pnpm lint`。
- **UI 变更强制 Playwright 端到端验证**：凡涉及 UI 的 feature 开发或 bugfix（`packages/web`、`apps/desktop`、`apps/android` 及直接影响页面交互/展示的 `broker`/`web-server` 改动），提交前除单元/集成测试外，必须在隔离的本地 `broker` + `web` 实例上通过 Playwright 在真实浏览器中完成交互路径与视觉/状态校验（含截图核查），严禁仅凭单测通过就判定修复完成。

# starhive 项目指引

本文件是会话在本仓库工作时的项目事实源。架构事实源是 `docs/architecture.md`。
2026-11-15 起仓库已重做：不再依赖 DSH/cordis，没有主对话；只有 gateway（hub + Web）与 broker（设备代理）。

## 服务与端口

| 服务 | 地址 | 说明 |
|---|---|---|
| gateway（新，开发） | `127.0.0.1:18080` | Web + `/api` + `/ws/ui` + `/ws/broker`；本期只监听 loopback |
| 旧 starhive-control / starhive-gateway | 已 stop + disable | 2026-11-15 退役，unit 与 `~/.local/share/starhive*` 数据保留；回滚见 architecture.md 开头 |

## 运维纪律

- 禁止 `pkill -f` 等按模式杀进程（2026-11-14 事故：pkill 误杀宿主导致生产离线）。只按确认过的 PID 操作，或走 systemd。
- tmux：新 broker 只用私有 socket `-L starhive2`，测试用隔离 socket 名。不碰用户默认 tmux server。
- 端口避让：3081/8791/8792/8843/8844 是旧生产端口，新服务不复用。
- 密钥（管理员令牌、deviceSecret、release 签名私钥）只放 `state/` 或 `~/.config/starhive-hub/`（0600），不入库、不回显。

## 仓库约定

- 包：`protocol`（纯 schema）/ `launcher`（常驻启动器）/ `gateway` / `broker` / `web`。包边界由 eslint 强制。
- 长期状态只放 `<root>/state/`，永远不放进 `releases/<ver>/` 版本目录。
- 提交前验证：`pnpm typecheck && pnpm test && pnpm lint`。

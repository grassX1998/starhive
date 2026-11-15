# starhive 项目指引

本文件是会话在本仓库工作时的项目事实源。架构事实源是 `docs/architecture.md`（§7 是部署）。
2026-11-15 起仓库已重做：不再依赖 DSH/cordis，没有主对话；只有 gateway（hub + Web）与 broker（设备代理）。旧系统及其数据已全部删除。

## 生产拓扑

| 组件 | 位置 | systemd user unit | 根目录 |
|---|---|---|---|
| hub（gateway + Web） | glu-server，`https://10.156.217.13:8443`（ZT 内网，私有 CA TLS） | `starhive-hub.service` | `~/.local/share/starhive-hub` |
| 设备 broker | glu-server、glu-research（`ssh glu-research`） | `starhive-tmux.service` + `starhive-broker.service` | `~/.local/share/starhive-broker2` |
| 开发环境 | 本机 `pnpm dev` → `http://127.0.0.1:18080`，tmux socket `starhive2-dev` | 无（前台） | `.tmp/dev` |

- 私有 CA 私钥：`~/.config/starhive-hub/ca/`；release 签名私钥：`~/.config/starhive-hub/release-signing.key`。**勿删、勿回显。**
- 管理员令牌：`~/.local/share/starhive-hub/state/admin-token`（只引用路径，不打印内容）。
- 两台机器都已开启 linger，开机后无需登录即自启。

## 常用运维

- hub 安装/升级安装：`node scripts/install-hub.mjs --root ~/.local/share/starhive-hub --host 10.156.217.13 --port 8443 --public-url https://10.156.217.13:8443`（幂等；`--dry-run` 先看步骤）。
- 新设备接入：Web「添加设备」复制一行命令到目标机运行（需要 curl、openssl、tmux；令牌一次性、1 小时有效）。设备上重跑同一类命令就是修复安装。
- 日常升级：`node scripts/build-release.mjs --out <dir> --only broker`（或 gateway）→ Web 设置「版本与更新」上传 → 点「↑」一键更新。会话不断，坏版本会自动回滚。
- 重启 broker unit 不影响会话（会话属于 `starhive-tmux.service`）；停止 `starhive-tmux.service` 会结束该设备的全部会话。
- 健康检查：`systemctl --user is-active starhive-hub`；`ss -ltn | grep 8443`；`journalctl --user -u starhive-hub`。

## 运维纪律

- 禁止 `pkill -f` 等按模式杀进程（2026-11-14 事故：pkill 误杀宿主导致生产离线）。只按确认过的 PID 操作，或走 systemd。
- tmux：生产只用 `-L starhive2`（由 `starhive-tmux.service` 托管），开发用 `starhive2-dev`，测试用唯一 socket 名。不碰用户默认 tmux server。
- 两台机器都设置了 `https_proxy`。访问 ZT 地址时 curl 加 `--noproxy '*'`（`no_proxy` 已覆盖 10.156.217.0/24，但不要依赖它）。
- 密钥（管理员令牌、deviceSecret、CA 与 release 私钥）不入库、不回显。

## 仓库约定

- 包：`protocol`（纯 schema）/ `launcher`（常驻启动器）/ `release`（制品打包与签名）/ `gateway` / `broker` / `web`。包边界由 eslint 强制。
- 长期状态只放 `<root>/state/`，永远不放进 `releases/<ver>/` 版本目录。
- 布局级 UI 改动走 page-design-flow（designer 出 demo → 用户批准 → 实现 → Playwright 真机截图验收）。
- 提交前验证：`pnpm typecheck && pnpm test && pnpm lint`。

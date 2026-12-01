# starhive 项目指引

本文件是本仓库的开发与通用运维事实源，架构设计详见 `docs/architecture.md`（§7 为部署方案，§8 为分布式 Mesh 与 Zero-Hub 架构）。

## 组件拓扑（通用参考）

| 组件 | 默认监听 / 角色 | 服务托管（Linux） | 默认根目录 |
|---|---|---|---|
| hub（gateway + Web，过渡期中心节点） | `https://<hub-ip>:8443`（私有 CA TLS） | 用户级 `starhive-hub.service` | `~/.local/share/starhive-hub` |
| tailnet 控制面（Headscale） | API 仅监听回环（如 `127.0.0.1:18080`） | 用户级 `starhive-headscale.service` | `~/.local/share/starhive-net` |
| 控制面入口（net-front） | `127.0.0.1:18443`，TLS 名 `control.hive.internal`，仅放行控制路径与 `/bootstrap/*` | 用户级 `starhive-net-front.service` | 同上 |
| 反向隧道 | 控制面宿主机 → 中继公网 `:8444`（用户 `starhive-tunnel`） | 用户级 `starhive-net-tunnel@<relay>.service` | `~/.local/share/starhive-net/tunnels` |
| 中继节点（DERP / STUN） | DERP（如 `10443/tcp` 或 `443/tcp`）+ STUN `3478/udp`，控制面入口 `8444/tcp` | 系统级 `starhive-derper.service`、`tailscaled.service` | `/etc/starhive-derper` |
| 设备 broker | Tailnet 内网直连（`:8445` mTLS PeerServer，可选本地 Web `:8443`） | `starhive-tmux.service` + `starhive-broker.service`；系统级 `tailscaled.service` | `~/.local/share/starhive-broker2` |
| 开发环境 | 本机 `pnpm dev` → `http://127.0.0.1:18080`，tmux socket `starhive2-dev` | 无（前台） | `.tmp/dev` |

- 私有 CA 私钥默认位于 `~/.config/starhive-hub/ca/`；release 签名私钥默认位于 `~/.config/starhive-hub/release-signing.key`。**严禁入库、严禁回显。**
- 管理员令牌位于 `<hub-root>/state/admin-token`；headscale API key 位于 `<hub-root>/state/headscale-api-key`（只引用路径，不打印内容）。

## 常用运维

- hub 安装/升级：`node scripts/install-hub.mjs --root ~/.local/share/starhive-hub --host <tailnet-ip> --port 8443 --public-url https://<tailnet-ip>:8443`（幂等；可先加 `--dry-run` 预览）。脚本会自动重启 hub，并在核对运行版本后再上传制品。
- 组网安装：`node scripts/install-net.mjs init …` 与 `relay add <alias> --public-ip <ip> --derp-port <port> --region-id <id> --label <label>`（幂等，支持 `--dry-run`）。
- 新设备接入：在 Web「添加设备」复制入网命令到目标机运行，按提示粘贴一次性接入码（1 小时有效；需 sudo、curl、tmux）。仅浏览器入网可勾选「只加入网络」。
- macOS 接入（Apple Silicon / Intel）：支持「只加入网络」与完整设备接入（需 `brew install tmux`，版本 ≥ 3.2）。设备服务由系统级 LaunchDaemon 托管（`/Library/LaunchDaemons/com.starhive.{tmux,broker}.plist`，日志位于 `~/Library/Logs/starhive/`，修复安装只重载 broker 不动 tmux）。运行 `node scripts/install-net.mjs macos` 交叉编译 `tailscaled` 并写入 bootstrap 目录；升级 `TAILSCALE_VERSION` 后需重跑。
- 修改 net-front 代码（`controlFront.ts`）后，除升级 hub 外还需重启 `starhive-net-front.service`。
- 日常发布与升级：
  - **GitHub Release 自动推送（推荐）**：合入 `master` 后自动触发 `.github/workflows/release.yml`（需配置仓库 Secret `STARHIVE_RELEASE_SIGNING_KEY`）：由 `scripts/resolve-next-version.mjs` 按 Conventional Commits 自动计算下一个 SemVer 版本（`feat` 升 minor，`fix`/`perf`/`refactor`/`revert` 升 patch；仅 `docs`/`chore`/`ci`/`test`/`style`/`build` 或提交含 `[skip release]` 时自动跳过），经校验后在 `ubuntu-22.04` 构建签名全平台制品并发布 GitHub Release；支持配置出口代理与可选 GitHub Token，并可按节点独立开启自动更新。
  - **本地手工构建**：`node scripts/build-release.mjs --out <dir> --only broker`（默认产出 `linux-x64` / `darwin-arm64` / `darwin-x64` 三平台并内嵌 `web/` 静态产物；可用 `--platform` 限定）→ 在 Web 设置「版本与更新」上传升级，坏版本会自动回滚。
- 分布式 Mesh 与节点本地 Web（`mesh.v1`）：每个节点默认开启 `:8445` mTLS PeerServer 直连。本机可通过 `node ~/.local/share/starhive-broker2/current/main.mjs web enable [--bind loopback|tailnet] [--port 8443]` / `web disable` / `web status` / `web open` 热启停本地 Web，不中断任何 tmux 会话。
- Zero-Hub 迁移与下线旧 Hub（Phase 3，所有子命令均支持 `--dry-run`，绝不动 `starhive-tmux.service`）：
  1. 确保全部节点已升级至含 Zero-Hub 能力的新版 Broker；
  2. 在旧 Hub 宿主机导出状态并初始化 Root Workspace：`node scripts/migrate-to-zero-hub.mjs migrate --hub-root ~/.local/share/starhive-hub --broker-root ~/.local/share/starhive-broker2 [--trusted <deviceId>]`（离线备份生成的 `state/workspace/recovery-phrase.txt`）；
  3. 将成员迁移包分发到其他节点导入：`node ~/.local/share/starhive-broker2/current/main.mjs workspace apply-bundle <member-bundle.json> [--enable-web]`；
  4. 滚动切换各节点为 Zero-Hub：`node scripts/migrate-to-zero-hub.mjs switch-broker --broker-root ~/.local/share/starhive-broker2 --enable-web --web-bind tailnet --web-port 8443`；
  5. 验证所有节点互连与本地 Web 正常后执行退役：`node scripts/migrate-to-zero-hub.mjs retire-hub`（应急回退执行 `rollback-hub`）。
- 重启 `starhive-broker.service` 不影响会话（会话由 `starhive-tmux.service` 托管）；停止 `starhive-tmux.service` 会结束该设备的全部会话。

## 运维与安全纪律

- 禁止 `pkill -f` 等按模式杀进程；只按确认过的 PID 操作，或走 systemd / launchctl。
- tmux：生产使用 `-L starhive2`（由 `starhive-tmux.service` 托管），开发使用 `starhive2-dev`，测试使用唯一 socket 名，不碰用户默认 tmux server。
- 访问内网或 Tailnet（`100.64.0.0/10`）地址时，若宿主机配置了代理环境变量，curl 应加 `--noproxy '*'`。
- 修改 Headscale 的 `derp.yaml` 一律走 `install-net.mjs`：键名全小写，IP 自签 DERP 证书必须带 `certname: sha256-raw:<证书 DER 的 sha256>`。
- 密钥（管理员令牌、deviceSecret、CA 与 release 私钥、个人主机名/内网 IP）严禁入库、严禁回显。

## 仓库约定

- 包：`protocol`（纯 schema）/ `launcher`（常驻启动器）/ `release`（制品打包与签名）/ `web-server`（可复用本地 Mesh Web BFF）/ `gateway` / `broker` / `web`。包边界由 `eslint.config.mjs` 强制。
- 长期状态只放 `<root>/state/`，永远不放进 `releases/<ver>/` 版本目录。
- 提交前验证：`pnpm check:privacy && pnpm typecheck && pnpm test && pnpm lint`。

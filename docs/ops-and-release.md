# starhive 运维、组网与发布手册

本文件承接日常开发以外的运维、组件拓扑、多端打包与发布指引；仓库核心开发约定与安全红线见根目录 `AGENTS.md`，架构设计见 `docs/architecture.md`。

## 组件拓扑（Zero-Hub 终态参考）

| 组件 | 默认监听 / 角色 | 服务托管（Linux） | 默认根目录 |
|---|---|---|---|
| 设备 broker（含内嵌本地 Web） | Tailnet 内网 mTLS PeerServer（`:8445`）直连，按需开启本地 Web（`:8443`，由 `@starhive/web-server` 承载） | `starhive-tmux.service` + `starhive-broker.service`；系统级 `tailscaled.service` | `~/.local/share/starhive-broker2` |
| tailnet 控制面（Headscale） | API 仅监听回环（如 `127.0.0.1:18080`） | 用户级 `starhive-headscale.service` | `~/.local/share/starhive-net` |
| 控制面入口（net-front） | `127.0.0.1:18443`，TLS 名 `control.hive.internal`，仅放行控制路径与 `/bootstrap/*`（由 `broker` 的 `net-front` 子命令运行） | 用户级 `starhive-net-front.service` | 同上 |
| 反向隧道 | 控制面宿主机 → 中继公网 `:8444`（用户 `starhive-tunnel`） | 用户级 `starhive-net-tunnel@<relay>.service` | `~/.local/share/starhive-net/tunnels` |
| 中继节点（DERP / STUN） | DERP（如 `10443/tcp` 或 `443/tcp`）+ STUN `3478/udp`，控制面入口 `8444/tcp` | 系统级 `starhive-derper.service`、`tailscaled.service` | `/etc/starhive-derper` |

- release 签名私钥默认位于 `~/.config/starhive-hub/release-signing.key`；Headscale API key 位于 `~/.local/share/starhive-net/headscale-api-key`；Zero-Hub 恢复短语位于 `<broker-root>/state/workspace/recovery-phrase.txt`。**严禁入库、严禁回显。**

## 常用运维

- **组网安装**：`node scripts/install-net.mjs init …` 与 `relay add <alias> --public-ip <ip> --derp-port <port> --region-id <id> --label <label>`（幂等，支持 `--dry-run`）。
- **新设备接入**：在 Web「设置 → 工作区与角色」生成一次性入域邀请码或配对令牌/二维码（`starhive-pair-v1`），或导出成员包（`workspace apply-bundle <member-bundle.json> [--enable-web]`），或使用「添加设备」复制入网命令。仅浏览器入网可勾选「只加入网络」。
- **macOS 接入（Apple Silicon / Intel）**：支持「只加入网络」与完整设备接入（需 `brew install tmux`，版本 ≥ 3.2）。设备服务由系统级 LaunchDaemon 托管（`/Library/LaunchDaemons/com.starhive.{tmux,broker}.plist`，日志位于 `~/Library/Logs/starhive/`，修复安装只重载 broker 不动 tmux）。运行 `node scripts/install-net.mjs macos` 交叉编译 `tailscaled` 并写入 bootstrap 目录；升级 `TAILSCALE_VERSION` 后需重跑。
- **修改 net-front**：修改 `packages/broker/src/tailnet/controlFront.ts` 后，升级 broker 并重启 `starhive-net-front.service`。
- **分布式 Mesh 与节点本地 Web（`mesh.v1` / Zero-Hub）**：每个节点默认开启 `:8445` mTLS PeerServer 直连。本机可通过 `node ~/.local/share/starhive-broker2/current/main.mjs web enable [--bind loopback|tailnet] [--port 8443]` / `web disable` / `web status` / `web open` 热启停本地 Web，不中断任何 tmux 会话。
- **服务重启影响**：重启 `starhive-broker.service` 不影响会话（会话由 `starhive-tmux.service` 托管）；停止 `starhive-tmux.service` 会结束该设备的全部会话。

## 多端产品形态与打包

- **Linux（`linux-x64`）**：仅运行 Hub / 计算节点（`broker` + `tmux` + systemd），不构建桌面 App。
- **Windows（`win32-x64`）**：原生 Hub / 计算节点（ConPTY + 独立保活 `starhive-pty-host` + Named Pipe + NTFS Junction，安装脚本 `scripts/install-win.ps1`，免 WSL / 免管理员）+ Electron 桌面 App（`apps/desktop`，`node scripts/build-desktop.mjs --target win-x64`）。
- **macOS（`darwin-arm64` / `darwin-x64`）**：Electron 桌面 App（`apps/desktop`，`node scripts/build-desktop.mjs --target mac-arm64|mac-x64`）+ 可选本地 `broker` 节点（LaunchDaemon）。
- **Android（`arm64-v8a`）**：纯客户端 App（`apps/android`，原生 Kotlin WebView + Keystore + SPKI 钉扎回环代理，移动专版 UI 位于 `packages/web/src/mobile/`，`node scripts/build-android.mjs`）。

## 日常发布与升级

- **GitHub Release 自动推送（推荐）**：合入 `master` 后自动触发 `.github/workflows/release.yml`（需配置仓库 Secret `STARHIVE_RELEASE_SIGNING_KEY`，桌面端与 Android 可选配置代码签名 Secret）：由 `scripts/resolve-next-version.mjs` 按 Conventional Commits 自动计算下一个 SemVer 版本（`feat` 升 minor，`fix`/`perf`/`refactor`/`revert` 升 patch；仅 `docs`/`chore`/`ci`/`test`/`style`/`build` 或提交含 `[skip release]` 时自动跳过），经全量门禁校验后并行在 `ubuntu-22.04` / `windows-latest` / `macos-15` / `ubuntu-latest` 构建签名四端制品（Linux/macOS/Windows 节点三件套 + macOS/Windows 桌面安装包 + Android APK），经 `scripts/assemble-release-bundle.mjs` 合并校验零文件名碰撞后统一发布到同一 GitHub Release；节点直连 GitHub Releases 验签自更新，支持配置出口代理与可选 GitHub Token，并可按节点独立开启自动更新。
- **本地手工构建**：`node scripts/build-release.mjs --out <dir> --only broker`（默认产出 `linux-x64` / `darwin-arm64` / `darwin-x64` 三平台并内嵌 `web/` 静态产物；可用 `--platform` 限定），坏版本会自动回滚。

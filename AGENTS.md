# starhive 项目指引

本文件是本仓库的开发与通用运维事实源，架构设计详见 `docs/architecture.md`（§7 为部署方案，§8 为分布式 Mesh 与 Zero-Hub 终态架构）。

## 组件拓扑（Zero-Hub 终态参考）

| 组件 | 默认监听 / 角色 | 服务托管（Linux） | 默认根目录 |
|---|---|---|---|
| 设备 broker（含内嵌本地 Web） | Tailnet 内网 mTLS PeerServer（`:8445`）直连，按需开启本地 Web（`:8443`，由 `@starhive/web-server` 承载） | `starhive-tmux.service` + `starhive-broker.service`；系统级 `tailscaled.service` | `~/.local/share/starhive-broker2` |
| tailnet 控制面（Headscale） | API 仅监听回环（如 `127.0.0.1:18080`） | 用户级 `starhive-headscale.service` | `~/.local/share/starhive-net` |
| 控制面入口（net-front） | `127.0.0.1:18443`，TLS 名 `control.hive.internal`，仅放行控制路径与 `/bootstrap/*`（由 `broker` 的 `net-front` 子命令运行） | 用户级 `starhive-net-front.service` | 同上 |
| 反向隧道 | 控制面宿主机 → 中继公网 `:8444`（用户 `starhive-tunnel`） | 用户级 `starhive-net-tunnel@<relay>.service` | `~/.local/share/starhive-net/tunnels` |
| 中继节点（DERP / STUN） | DERP（如 `10443/tcp` 或 `443/tcp`）+ STUN `3478/udp`，控制面入口 `8444/tcp` | 系统级 `starhive-derper.service`、`tailscaled.service` | `/etc/starhive-derper` |
| 开发环境 | 本机 `pnpm dev` → 纯 Zero-Hub 本地 Web `http://127.0.0.1:18080`（Vite 代理）+ `broker` 内嵌 `:18081`，tmux socket `starhive2-dev` | 无（前台） | `.tmp/dev` |

- release 签名私钥默认位于 `~/.config/starhive-hub/release-signing.key`；Headscale API key 位于 `~/.local/share/starhive-net/headscale-api-key`；Zero-Hub 恢复短语位于 `<broker-root>/state/workspace/recovery-phrase.txt`。**严禁入库、严禁回显。**

## 常用运维

- 组网安装：`node scripts/install-net.mjs init …` 与 `relay add <alias> --public-ip <ip> --derp-port <port> --region-id <id> --label <label>`（幂等，支持 `--dry-run`）。
- 新设备接入：在 Web「设置 → 工作区与角色」生成一次性入域邀请码或配对令牌/二维码（`starhive-pair-v1`），或导出成员包（`workspace apply-bundle <member-bundle.json> [--enable-web]`），或使用「添加设备」复制入网命令。仅浏览器入网可勾选「只加入网络」。
- 多端产品形态与打包：
  - **Linux（`linux-x64`）**：仅运行 Hub / 计算节点（`broker` + `tmux` + systemd），不构建桌面 App。
  - **Windows（`win32-x64`）**：原生 Hub / 计算节点（ConPTY + 独立保活 `starhive-pty-host` + Named Pipe + NTFS Junction，安装脚本 `scripts/install-win.ps1`，免 WSL / 免管理员）+ Electron 桌面 App（`apps/desktop`，`node scripts/build-desktop.mjs --target win-x64`）。
  - **macOS（`darwin-arm64` / `darwin-x64`）**：Electron 桌面 App（`apps/desktop`，`node scripts/build-desktop.mjs --target mac-arm64|mac-x64`）+ 可选本地 `broker` 节点（LaunchDaemon）。
  - **Android（`arm64-v8a`）**：纯客户端 App（`apps/android`，原生 Kotlin WebView + Keystore + SPKI 钉扎回环代理，移动专版 UI 位于 `packages/web/src/mobile/`，`node scripts/build-android.mjs`）。
- macOS 接入（Apple Silicon / Intel）：支持「只加入网络」与完整设备接入（需 `brew install tmux`，版本 ≥ 3.2）。设备服务由系统级 LaunchDaemon 托管（`/Library/LaunchDaemons/com.starhive.{tmux,broker}.plist`，日志位于 `~/Library/Logs/starhive/`，修复安装只重载 broker 不动 tmux）。运行 `node scripts/install-net.mjs macos` 交叉编译 `tailscaled` 并写入 bootstrap 目录；升级 `TAILSCALE_VERSION` 后需重跑。
- 修改 net-front 代码（`packages/broker/src/tailnet/controlFront.ts`）后，升级 broker 并重启 `starhive-net-front.service`。
- 日常发布与升级：
  - **GitHub Release 自动推送（推荐）**：合入 `master` 后自动触发 `.github/workflows/release.yml`（需配置仓库 Secret `STARHIVE_RELEASE_SIGNING_KEY`，桌面端与 Android 可选配置代码签名 Secret）：由 `scripts/resolve-next-version.mjs` 按 Conventional Commits 自动计算下一个 SemVer 版本（`feat` 升 minor，`fix`/`perf`/`refactor`/`revert` 升 patch；仅 `docs`/`chore`/`ci`/`test`/`style`/`build` 或提交含 `[skip release]` 时自动跳过），经全量门禁校验后并行在 `ubuntu-22.04` / `windows-latest` / `macos-15` / `ubuntu-latest` 构建签名四端制品（Linux/macOS/Windows 节点三件套 + macOS/Windows 桌面安装包 + Android APK），经 `scripts/assemble-release-bundle.mjs` 合并校验零文件名碰撞后统一发布到同一 GitHub Release；节点直连 GitHub Releases 验签自更新，支持配置出口代理与可选 GitHub Token，并可按节点独立开启自动更新。
  - **本地手工构建**：`node scripts/build-release.mjs --out <dir> --only broker`（默认产出 `linux-x64` / `darwin-arm64` / `darwin-x64` 三平台并内嵌 `web/` 静态产物；可用 `--platform` 限定），坏版本会自动回滚。
- 分布式 Mesh 与节点本地 Web（`mesh.v1` / Zero-Hub）：每个节点默认开启 `:8445` mTLS PeerServer 直连。本机可通过 `node ~/.local/share/starhive-broker2/current/main.mjs web enable [--bind loopback|tailnet] [--port 8443]` / `web disable` / `web status` / `web open` 热启停本地 Web，不中断任何 tmux 会话。
- 重启 `starhive-broker.service` 不影响会话（会话由 `starhive-tmux.service` 托管）；停止 `starhive-tmux.service` 会结束该设备的全部会话。

## 运维与安全纪律

- 禁止 `pkill -f` 等按模式杀进程；只按确认过的 PID 操作，或走 systemd / launchctl。
- tmux：生产使用 `-L starhive2`（由 `starhive-tmux.service` 托管），开发使用 `starhive2-dev`，测试使用唯一 socket 名，不碰用户默认 tmux server。
- 访问内网或 Tailnet（`100.64.0.0/10`）地址时，若宿主机配置了代理环境变量，curl 应加 `--noproxy '*'`。
- 修改 Headscale 的 `derp.yaml` 一律走 `install-net.mjs`：键名全小写，IP 自签 DERP 证书必须带 `certname: sha256-raw:<证书 DER 的 sha256>`。
- 密钥（管理员令牌、deviceSecret、CA 与 release 私钥、恢复短语、个人主机名/内网 IP）严禁入库、严禁回显。

## 仓库约定

- 包（严格 6 包 DAG）：`protocol`（纯 schema / compat / domain）/ `launcher`（零依赖常驻启动器）/ `release`（制品打包与签名）/ `web-server`（可复用本地 Mesh Web BFF）/ `broker`（设备代理、Zero-Hub Workspace、Chat 引擎与 `net-front`）/ `web`（浏览器 SPA）。跨包与包内分层边界、单文件行数上限（650 行）由 `eslint.config.mjs` 强制，0 循环依赖由 `pnpm check:cycles` 强制。
- 长期状态只放 `<root>/state/`，永远不放进 `releases/<ver>/` 版本目录。
- 提交前验证：`pnpm check:privacy && pnpm check:cycles && pnpm typecheck && pnpm test && pnpm lint`。
- **UI 变更强制 Playwright 端到端验证**：凡涉及 UI 的 feature 开发或 bugfix（`packages/web`、`apps/desktop`、`apps/android` 及直接影响页面交互/展示的 `broker`/`web-server` 改动），提交前除单元/集成测试外，必须在隔离的本地 `broker` + `web` 实例上通过 Playwright 在真实浏览器中完成交互路径与视觉/状态校验（含截图核查），严禁仅凭单测通过就判定修复完成。

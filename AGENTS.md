# starhive 项目指引

本文件是会话在本仓库工作时的项目事实源。架构事实源是 `docs/architecture.md`（§7 是部署）。
2026-11-15 起仓库已重做：不再依赖 DSH/cordis，没有主对话；只有 gateway（hub + Web）与 broker（设备代理）。旧系统及其数据已全部删除。

## 生产拓扑

| 组件 | 位置 | systemd unit | 根目录 |
|---|---|---|---|
| hub（gateway + Web） | glu-server，默认 `https://100.64.0.3:8443`（tailnet）；`https://10.156.217.13:8443`（ZT）过渡期保留；私有 CA TLS | 用户级 `starhive-hub.service` | `~/.local/share/starhive-hub` |
| tailnet 控制面 headscale 0.29.7 | glu-server，API 只听 `127.0.0.1:18080` | 用户级 `starhive-headscale.service` | `~/.local/share/starhive-net` |
| 控制面入口（net-front） | glu-server `127.0.0.1:18443`，TLS 名 `control.hive.internal`，只放行 tailscale 控制路径与 `/bootstrap/*` | 用户级 `starhive-net-front.service` | 同上 |
| 反向隧道 | glu-server → 各中继公网 `:8444`（用户 `starhive-tunnel`） | 用户级 `starhive-net-tunnel@<中继>.service` | `~/.local/share/starhive-net/tunnels` |
| 中继 magpie（腾讯云上海，`ssh magpie`） | DERP `10443/tcp` + STUN `3478/udp`，入口 `8444/tcp`；tailnet `100.64.0.1` | 系统级 `starhive-derper.service`、`tailscaled.service` | `/etc/starhive-derper` |
| 中继 gomami（新加坡，`ssh gomami`） | DERP `443/tcp` + STUN `3478/udp`，入口 `8444/tcp`；tailnet `100.64.0.2` | 同上 | 同上 |
| 出口代理（gomami） | tailnet `100.64.0.2:10808`（mihomo mixed-port，新加坡直连出网，只放行 glu-server `100.64.0.3`；headscale ACL 放行 hub → relay:10808）。glu-server `~/.bashrc` 的 `*_proxy` 指向它 | 系统级 `starhive-egress.service` | `/etc/starhive-egress` |
| 设备 broker | glu-server（tailnet `100.64.0.3`）、glu-research（`100.64.0.4`，已经 tailnet 连 hub） | `starhive-tmux.service` + `starhive-broker.service`；系统级 `tailscaled.service` | `~/.local/share/starhive-broker2` |
| GitHub Actions CI Runner | glu-server（2 并发实例 `glu-server-1` / `glu-server-2`，标签 `starhive,glu-server`，单实例 Vitest `--maxWorkers=8`） | 用户级 `starhive-gh-runner@{1,2}.service` | `~/.local/share/starhive-gh-runner` |
| 开发环境 | 本机 `pnpm dev` → `http://127.0.0.1:18080`，tmux socket `starhive2-dev` | 无（前台） | `.tmp/dev` |

- 私有 CA 私钥：`~/.config/starhive-hub/ca/`；release 签名私钥：`~/.config/starhive-hub/release-signing.key`。**勿删、勿回显。**
- 管理员令牌：`~/.local/share/starhive-hub/state/admin-token`；headscale API key：`~/.local/share/starhive-hub/state/headscale-api-key`（只引用路径，不打印内容）。
- 两台机器都已开启 linger，开机后无需登录即自启；glu-server、glu-research 账户均已配免密 sudo。
- **ZeroTier 本期保留**：magpie 的模型网关只监听 ZT IP（`10.156.217.223:3425`），本机 `ANTHROPIC_BASE_URL` 依赖它。下线 ZT 前必须先迁走 magpie。

## 常用运维

- hub 安装/升级安装：`node scripts/install-hub.mjs --root ~/.local/share/starhive-hub --host 10.156.217.13 --host 100.64.0.3 --port 8443 --public-url https://100.64.0.3:8443`（幂等；`--dry-run` 先看步骤）。**两个 `--host` 都要带**，否则 unit 会退回只听 ZT。脚本会自己 restart hub，并在确认运行中的 gateway 就是刚装的版本后才上传制品（防止制品落进不懂平台隔离的旧进程）。
- 组网安装：`node scripts/install-net.mjs init …` 与 `relay add <ssh别名> --public-ip … --derp-port … --region-id … --label …`（幂等，`--dry-run`）。新增中继就是再跑一次 `relay add`。
- 新设备接入：Web「添加设备」复制入网命令到目标机运行，提示时粘贴接入码（需要 sudo、curl、tmux；一次性、1 小时有效）。只给浏览器机器入网就勾选「只加入网络」。
- macOS 接入（Apple Silicon / Intel）：支持「只加入网络」与完整设备接入（需 `brew install tmux`，版本 ≥ 3.2）。设备服务由系统级 LaunchDaemon 托管（`/Library/LaunchDaemons/com.starhive.{tmux,broker}.plist`，`UserName` 为安装用户，日志在 `~/Library/Logs/starhive/`，修复安装只重载 broker 不动 tmux）。macOS 没有官方 tailscaled 静态包，`node scripts/install-net.mjs macos` 用固定版本 Go（装在 `~/.local/share/starhive-net/toolchain`）交叉编译放进 bootstrap 目录并重写 join.sh；升级 `TAILSCALE_VERSION` 后要重跑。Mac 上不能同时装 Tailscale App / Homebrew 版；CA 进系统钥匙串会弹窗，必须在 Mac 本机终端运行。
- 改了 net-front 代码（`controlFront.ts`）后，除升级 hub 外还要 `systemctl --user restart starhive-net-front`（它不随 hub 重启）。
- 日常升级：
  - **GitHub Release 自动推送（推荐）**：合入 `master` 后自动触发 `.github/workflows/release.yml`（需在仓库 Secrets 配 `STARHIVE_RELEASE_SIGNING_KEY`）：由 `scripts/resolve-next-version.mjs` 按 Conventional Commits 自动计算下一个 SemVer 版本（`feat` 升 minor，`fix`/`perf`/`refactor`/`revert` 升 patch；仅 `docs`/`chore`/`ci`/`test`/`style`/`build` 或提交含 `[skip release]` 时自动跳过；并发串行排队防竞态），经校验后在 `ubuntu-22.04` 构建签名全平台制品并发布 GitHub Release（也保留手工 `git tag v<ver> && git push origin v<ver>` 或 `workflow_dispatch` 触发方式）；Hub 通过定时检查或设置「版本与更新 → 检查更新」同步并验签入库（可在发布源配置中填写出口代理如 `http://100.64.0.2:10808` 与可选 GitHub Token），Hub 与每台设备可各自独立打开「自动更新」（默认关闭，开启后遵循先 Hub 后 Broker 平滑热更，失败/回滚版本自动跳过防循环）。
  - **本地手工兜底**：`node scripts/build-release.mjs --out <dir> --only broker`（默认产出 linux-x64 / darwin-arm64 / darwin-x64 三平台，并内嵌 `web/` 静态产物；可用 `--platform` 限定；构建 darwin 包需能访问 npm 与 nodejs.org，缓存于 `~/.cache/starhive-release/`）→ Web 设置「版本与更新」上传 → 点「↑」一键更新。会话不断，坏版本会自动回滚。
- 分布式 Mesh 与节点本地 Web（`mesh.v1`）：每个节点默认开启 `:8445` mTLS PeerServer 直连（首次升级需更新 Headscale ACL 放行 `:8445`）。在设备本机（如 `ivo-wsl`）可通过 `node ~/.local/share/starhive-broker2/current/main.mjs web enable [--bind loopback|tailnet] [--port 8443]` / `web disable` / `web status` / `web open`（签发 60s 一次性免密链接）热启停本地 Web，或在 Web 设备信息弹窗一键开关，不中断任何 tmux 会话。
- Zero-Hub 迁移与下线旧 Hub（Phase 3，所有子命令均支持 `--dry-run`，绝不动 `starhive-tmux.service`）：
  1. 确保全部节点已升级至含 Zero-Hub（Phase 2A/2B/3）的新版 Broker；
  2. 在旧 Hub 宿主机导出状态并初始化 Root Workspace：`node scripts/migrate-to-zero-hub.mjs migrate --hub-root ~/.local/share/starhive-hub --broker-root ~/.local/share/starhive-broker2 [--trusted <deviceId>]`（离线备份生成的 `state/workspace/recovery-phrase.txt`）；
  3. 将生成的成员迁移包分发到其他节点并导入：`node ~/.local/share/starhive-broker2/current/main.mjs workspace apply-bundle <member-bundle.json> [--enable-web]`；
  4. 滚动切换各节点为 Zero-Hub：`node scripts/migrate-to-zero-hub.mjs switch-broker --broker-root ~/.local/share/starhive-broker2 --enable-web --web-bind tailnet --web-port 8443`；
  5. 验证所有节点互连与本地 Web 正常后，在旧 Hub 宿主机执行退役：`node scripts/migrate-to-zero-hub.mjs retire-hub`（保留 `starhive-headscale` / `starhive-net-front` / `starhive-net-tunnel@*` / `starhive-tmux`；应急回退执行 `node scripts/migrate-to-zero-hub.mjs rollback-hub`）。
- 重启 broker unit 不影响会话（会话属于 `starhive-tmux.service`）；停止 `starhive-tmux.service` 会结束该设备的全部会话。
- 健康检查：`systemctl --user is-active starhive-hub starhive-headscale starhive-net-front 'starhive-net-tunnel@*' 'starhive-gh-runner@*'`；`ss -ltn | grep -E '8443|18443|18080'`；`tailscale status`、`tailscale netcheck`。
- 回退设备到 ZT：备份并改写设备 `state/credentials.json` 的 `gatewayUrl` 为 `https://10.156.217.13:8443`（新版 broker 用 `current/main.mjs set-gateway <url>`），然后只重启 `starhive-broker.service`。

## 运维纪律

- 禁止 `pkill -f` 等按模式杀进程（2026-11-14 事故：pkill 误杀宿主导致生产离线）。只按确认过的 PID 操作，或走 systemd。
- tmux：生产只用 `-L starhive2`（由 `starhive-tmux.service` 托管），开发用 `starhive2-dev`，测试用唯一 socket 名。不碰用户默认 tmux server。
- 两台机器都设置了 `https_proxy`。访问 ZT 或 tailnet（100.64.0.0/10）地址时 curl 加 `--noproxy '*'`（不要依赖 `no_proxy`）。tailscaled 是系统级 unit，不继承用户代理，直连中继公网 IP。
- 改 headscale 的 `derp.yaml` 一律走 `install-net.mjs`：键名必须全小写，IP 自签的 DERP 必须带 `certname: sha256-raw:<证书 DER 的 sha256>`，否则节点连不上中继。
- 密钥（管理员令牌、deviceSecret、CA 与 release 私钥）不入库、不回显。

## 仓库约定

- 包：`protocol`（纯 schema）/ `launcher`（常驻启动器）/ `release`（制品打包与签名）/ `web-server`（可复用本地 Mesh Web BFF）/ `gateway` / `broker` / `web`。包边界由 eslint 强制。
- 长期状态只放 `<root>/state/`，永远不放进 `releases/<ver>/` 版本目录。
- 布局级 UI 改动走 page-design-flow（designer 出 demo → 用户批准 → 实现 → Playwright 真机截图验收）。
- 提交前验证：`pnpm typecheck && pnpm test && pnpm lint`。

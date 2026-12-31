# starhive 运维与部署手册

本文件承接根目录 `AGENTS.md` 拆出的组件拓扑、组网接入、多端构建发布与日常运维细则；架构与协议基线详见 [`docs/architecture.md`](./architecture.md)。

## 组件拓扑（Zero-Hub 终态参考）

| 组件 | 默认监听 / 角色 | 服务托管（Linux） | 默认根目录 |
|---|---|---|---|
| 设备 broker（含内嵌本地 Web） | Tailnet 内网 mTLS PeerServer（`:8445`）直连，按需开启本地 Web（`:8443`，由 `@starhive/web-server` 承载） | `starhive-tmux.service` + `starhive-broker.service`；系统级 `tailscaled.service` | `~/.local/share/starhive-broker2` |
| tailnet 控制面（Headscale） | API 仅监听回环（如 `127.0.0.1:18080`） | 用户级 `starhive-headscale.service` | `~/.local/share/starhive-net` |
| 控制面入口（net-front） | `127.0.0.1:18443`，TLS 名 `control.hive.internal`，仅放行控制路径与 `/bootstrap/*`（由 `broker` 的 `net-front` 子命令运行） | 用户级 `starhive-net-front.service` | 同上 |
| 反向隧道 | 控制面宿主机 → 中继公网 `:8444`（用户 `starhive-tunnel`） | 用户级 `starhive-net-tunnel@<relay>.service` | `~/.local/share/starhive-net/tunnels` |
| 中继节点（DERP / STUN） | DERP（如 `10443/tcp` 或 `443/tcp`）+ STUN `3478/udp`，控制面入口 `8444/tcp` | 系统级 `starhive-derper.service`、`tailscaled.service` | `/etc/starhive-derper` |
| 开发环境 | 本机 `pnpm dev` → 纯 Zero-Hub 本地 Web `http://127.0.0.1:18080`（Vite 代理）+ `broker` 内嵌 `:18081`，tmux socket `starhive2-dev` | 无（前台） | `.tmp/dev` |

### 敏感凭据默认路径（严禁入库、严禁回显）

- release 签名私钥：`~/.config/starhive-hub/release-signing.key`
- Headscale API key：`~/.local/share/starhive-net/headscale-api-key`
- Zero-Hub 恢复短语：`<broker-root>/state/workspace/recovery-phrase.txt`

## 组网与新设备接入

- **组网安装**：`node scripts/install-net.mjs init …` 与 `relay add <alias> --public-ip <ip> --derp-port <port> --region-id <id> --label <label>`（幂等，支持 `--dry-run`）。
- **Headscale 策略数据库迁移**：`node scripts/install-net.mjs policy migrate-db [--dry-run]`（将 `policy.mode` 从 `file` 迁至 `database` 并自动收敛旧中继规则为 `icmp`）；迁移后经 `/api/tailnet/policy/{validate,simulate,publish,rollback}` 维护 ACL，系统强制保护 6 条基线（`mesh-p2p` `:8445`、`client-minimal` `tag:starhive-client -> tag:starhive-device:8443,8445, tag:starhive-hub:8443,8445`、`admin-guard` `tag:starhive-admin -> *:*`、`relay-minimal` 仅 `icmp`、`device-hub` / `hub-manage` 兼容基线）。`revision=0` 首次纳管时自动对现网策略执行结构化漂移比对，检出未纳管规则即阻断静默覆盖（仅当提交模型完整覆盖现网规则时允许无损升至 `v1`），显式覆盖可传 `expectedLivePolicySha256` 防 TOCTOU。
- **修改 `derp.yaml`**：一律走 `scripts/install-net.mjs`；键名全小写，IP 自签 DERP 证书必须带 `certname: sha256-raw:<证书 DER 的 sha256>`。
- **新设备接入与跨节点 `tailnet.issueClientPreAuthKey`**：在 Web「设置 → 工作区与角色」生成一次性入域邀请码或配对令牌/二维码（`starhive-pair-v2`，兼容 `v1`，携带 `lanEndpoints` 局域网候选地址与可选紧凑私有 Tailnet 引导载荷 `tn`），或导出成员包（`workspace apply-bundle <member-bundle.json> [--enable-web]`），或使用「添加设备」复制入网命令。任意活跃入域节点（`root`/`member`）生成配对码时，若本机非 `tailnet-admin`，会自动通过 mTLS Peer RPC `tailnet.issueClientPreAuthKey` 路由至域内 `tailnet-admin` 节点签发一次性、不可复用、TTL ≤ 15 分钟且强制绑定 `tag:starhive-client` 的 `preAuthKey` 及控制面引导元数据（`controlHost` / `controlIp` / `controlPort` / `controlPin` / `caSha256`，Headscale API key 永不离机）；未部署私有 Tailnet 或签发失败时安全降级为无 `tn` 的 `starhive-pair-v2`，不阻断局域网接入。仅浏览器入网可勾选「只加入网络」。
- **Android 一键扫码入网（内嵌纯用户态 `tsnet` + 局域网直连优先）与排障**：
  - **架构**：Android App 内嵌基于 `tailscale.com` 的纯用户态 Go `tsnet` AAR（`apps/android/tsnet-go/`，锁定与集群一致的 `TAILSCALE_VERSION`，**零 `VpnService` 冲突**，不抢占系统 VPN 槽位，可与第三方 VPN/代理共存）。扫码解析 `starhive-pair-v2` 后按**局域网直连（`lanEndpoints`）优先**探测；局域网不可达或跨网漫游时自动启动内嵌 `tsnet`——先通过 SPKI 钉扎拉取控制面 `/bootstrap/ca.crt` 并恒定时间校验 `SHA-256 == tn.ca`，再启动仅监听 `127.0.0.1` 的随机鉴权 HTTP CONNECT / SOCKS5 本地代理隧道回连域内节点的 `:8443` / `:8445`（受 ACL `client-minimal` 严格约束，禁止横向访问其他端口）。冷启动基于 Keystore 加密存储的引导元数据静默重连，网络切换自动去抖 `rebind`，成员被吊销时自动清理本地 `tsnet` 状态。
  - **排障指引**：① 扫码配对码不含 `tn` 载荷时，确认域内存在在线 `tailnet-admin` 节点、`<root>/state/tailnet-provider.json` 或 `~/.local/share/starhive-net/` 证书/配置齐全，且发起配对的节点为活跃 `root`/`member`；② 内嵌 `tsnet` 握手或建连失败时，核对 `apps/android/tsnet-go/go.mod` 与 `scripts/net/constants.mjs` 的 `TAILSCALE_VERSION` 是否一致、Headscale ACL 已发布 `client-minimal` 基线规则、`net-front` 正常放行 `/bootstrap/ca.crt` 且控制面证书 SPKI Pin 未发生漂移。
- **macOS 接入（Apple Silicon / Intel）**：支持「只加入网络」与完整设备接入（需 `brew install tmux`，版本 ≥ 3.2）。设备服务由系统级 LaunchDaemon 托管（`/Library/LaunchDaemons/com.starhive.{tmux,broker}.plist`，日志位于 `~/Library/Logs/starhive/`，修复安装只重载 broker 不动 tmux）。运行 `node scripts/install-net.mjs macos` 交叉编译 `tailscaled` 并写入 bootstrap 目录；升级 `TAILSCALE_VERSION` 后需重跑。
- **Tailscale 版本强对齐**：每个 Starhive 发行版在 `scripts/net/constants.mjs`（`TAILSCALE_VERSION`，当前钉扎 `1.104.4`）、`scripts/install-win.ps1`（`$ExpectedTailscaleVersion`）与 `apps/android/tsnet-go/go.mod` 统一钉扎同一 Tailscale 版本。切勿在集群中混用 `1.106.x`（默认发起后量子 `hybrid` WireGuard 握手）与 `1.104.4`，否则数据面会因 `Received invalid initiation message` 全量丢包。Linux 由 `join.sh` 自动安装并重启到钉扎版 `/usr/local/bin/tailscaled`；Windows 请安装对应版本的官方 MSI（`https://pkgs.tailscale.com/stable/tailscale-setup-1.104.4-amd64.msi`）；Android 升级 `TAILSCALE_VERSION` 后需同步更新 `apps/android/tsnet-go/go.mod` 并重跑 `node apps/android/scripts/build-tsnet-aar.mjs`。
- **修改 `net-front` 代码**（`packages/broker/src/tailnet/controlFront.ts`）：需升级 broker 并重启 `starhive-net-front.service`。

## 多端产品形态与打包

- **Linux（`linux-x64`）**：仅运行计算节点（`broker` + `tmux` + systemd），不构建桌面 App。
- **Windows（`win32-x64`）**：原生计算节点（ConPTY + 独立保活 `starhive-pty-host` + Named Pipe + NTFS Junction，安装脚本 `scripts/install-win.ps1`，免 WSL / 免管理员）+ Electron 桌面 App（`apps/desktop`，`node scripts/build-desktop.mjs --target win-x64`）。
- **macOS（`darwin-arm64` / `darwin-x64`）**：Electron 桌面 App（`apps/desktop`，`node scripts/build-desktop.mjs --target mac-arm64|mac-x64`）+ 可选本地 `broker` 节点（LaunchDaemon）。
- **Android（`arm64-v8a`）**：纯客户端 App（`apps/android`，内嵌纯用户态 `tsnet` Go AAR `apps/android/tsnet-go` + 原生 Kotlin WebView + Keystore + SPKI 钉扎回环代理 + 局域网直连优先一键扫码入网，移动专版 UI 位于 `packages/web/src/mobile/`；先经 `node apps/android/scripts/build-tsnet-aar.mjs` 编译 AAR，再运行 `node scripts/build-android.mjs` 打包 APK）。
  - **可选 GMS/FCM 零明文唤醒配置**：
    - **服务端凭据隔离与专属代理**：将 Firebase Service Account JSON 放置于入口主节点 `<root>/state/push/fcm-service-account.json`（权限 `0600`，严格隔离于 `<root>/state/` 禁区，绝不入库、绝不经文件 API 暴露；缺失时静默禁用并仅打一次性 info 日志）。Broker 仅在设备无活跃 `/ws/ui` 连接且出现高优待办（`state_board` 待决策/待确认、入域申请）或 Bot 回复完成（非中止且带非空 `replyPreview` 的 `turn_end`）时按每设备 15s 冷却发送 `priority: "high"` 纯数据唤醒指针 `{ t: "wake", ws: sha256(workspaceId)[:16], seq, ts }`，严禁任何业务明文经过 Google。若节点无法直连 `oauth2.googleapis.com` / `fcm.googleapis.com`，优先配置专属环境变量 `STARHIVE_FCM_PROXY`（支持 `http://` / `https://` / `socks5://` / `socks5h://`，仅作用于 FCM 出站请求，不污染内网/Tailnet/LLM 流量；未设置时按需回退标准 `HTTPS_PROXY`/`HTTP_PROXY`，非法值安全降级直连且日志严格脱敏）。
    - **构建注入与优雅降级**：GitHub Actions Android 构建流支持可选 Secret `ANDROID_GOOGLE_SERVICES_JSON_B64`（Base64 编码的 `google-services.json`，仅构建期临时解码至 `apps/android/android/app/google-services.json` 并在结束时清理）；未配置该 Secret 或运行于无 GMS 机型时零崩溃自动降级为 `WorkManager` 15 分钟周期短连对账（FCM 健康注册时自动放宽至 60 分钟）。

## 日常发布与升级

- **GitHub Release 自动推送（推荐）**：合入 `master` 后自动触发 `.github/workflows/release.yml`（需配置仓库 Secret `STARHIVE_RELEASE_SIGNING_KEY`，桌面端与 Android 可选配置代码签名 Secret）：
  - 由 `scripts/resolve-next-version.mjs` 按 Conventional Commits 自动计算下一个 SemVer 版本（`feat` 升 minor，`fix`/`perf`/`refactor`/`revert` 升 patch；仅 `docs`/`chore`/`ci`/`test`/`style`/`build` 或提交含 `[skip release]` 时自动跳过）；
  - 经全量门禁校验后并行在 `ubuntu-22.04` / `windows-latest` / `macos-15` / `ubuntu-latest` 构建签名四端制品（Linux/macOS/Windows 节点三件套 + macOS/Windows 桌面安装包 + Android APK）；
  - 经 `scripts/assemble-release-bundle.mjs` 合并校验零文件名碰撞后统一发布到同一 GitHub Release；节点直连 GitHub Releases 验签自更新，支持配置主出口代理 `proxyUrl`、备用代理候选链 `fallbackProxyUrls`（最多 4 个，单代理建连失败/流空闲超时/断流/502-504 自动顺序回退至下一代理或直连）与可选 GitHub Token，并可按节点独立开启自动更新（下载/超时等瞬态失败按 `2m → 10m → 30m → 2h → 6h` 指数退避重试，仅验签/排空/切链/回滚等确定性失败永久跳过；陈旧 `prepared` 事务超过 15 分钟或跨 `STARHIVE_LAUNCH_GEN` 自动自愈回收）。
- **`releases/` 自动保留清理**：Broker 就绪 60s 后异步清理 `<root>/releases/` 历史版本与超过 1h 的陈旧临时目录（并每 24h 周期兜底），默认保留最新 5 版且强制保护 `current` / `state/current-release.txt` / 运行进程目录与终态 `update-txn.json` 的 `from`/`to`（更新中、在途/熔断/损坏事务整轮跳过）；可通过环境变量 `STARHIVE_RELEASES_KEEP` 覆盖（`0` 禁用，非法值告警回退 `5`）。
- **本地手工构建**：`node scripts/build-release.mjs --out <dir> --only broker`（默认产出 `linux-x64` / `darwin-arm64` / `darwin-x64` 三平台并内嵌 `web/` 静态产物；可用 `--platform` 限定），坏版本会自动回滚。

## 分布式 Mesh 与服务控制

- **节点本地 Web（`mesh.v1` / Zero-Hub）**：每个节点默认开启 `:8445` mTLS PeerServer 直连。本机可通过以下子命令热启停本地 Web，不中断任何 tmux 会话：
  ```bash
  node ~/.local/share/starhive-broker2/current/main.mjs web enable [--bind loopback|tailnet] [--port 8443]
  node ~/.local/share/starhive-broker2/current/main.mjs web disable
  node ~/.local/share/starhive-broker2/current/main.mjs web status
  node ~/.local/share/starhive-broker2/current/main.mjs web open
  ```
- **本机 `control.sock` 只读节点汇总查询（`peer.devices`）**：常驻 Broker 监听 `<root>/state/control.sock`（POSIX `0o600`）或带 Token 校验的随机 Named Pipe（Windows `<root>/state/control.endpoint.json`），支持 NDJSON 只读动作 `{"id":"1","action":"peer.devices","params":{"includeOffline":true}}`（`includeOffline` 默认 `true`，传 `false` 仅返回在线节点）。该动作仅读取本机内存态设备摘要（零网络 I/O、不发起跨机 RPC），返回 `{ generatedAt, selfDeviceId, devices }`，每项按白名单仅暴露 `deviceId`/`hostname`/`isSelf`/`os`/`arch`/`version`/`status`/`linkMode?`/`lastSeenAt`/`tailnet?{ip,name}`（仅 `100.64.0.0/10` 等 Tailnet 内网标识）/`peerPort?`/`webEnabled?`/`metrics?`，显式剔除 `home`、`engines`（含 `auth.account`/`error`）、`tools`、`configRev`、公钥/证书/局域网端点与公网 IP，供本机运维巡检脚本零 Token 复用。
- **服务重启影响**：重启 `starhive-broker.service` 不影响会话（会话由 `starhive-tmux.service` 托管）；停止 `starhive-tmux.service` 会结束该设备的全部会话。
- **排障访问**：访问内网或 Tailnet（`100.64.0.0/10`）地址时，若宿主机配置了代理环境变量，`curl` 必须加 `--noproxy '*'`。
- **Zero-Hub 极简三层权限架构**：
  - **设备层全员平权（`root` / `member`）**：所有通过 mTLS 入域且未吊销的节点均拥有完整集群管理与 NS2 配置写权限（AgentConfig、SkillSource、Tailnet 策略、Vibe Onboarding、跨节点 RPC 与本地 Web）；仅 `root` 持有 `WorkspaceRootKey`（`root.key`），独占轮换既有成员公钥（`export-member --force`）、推进 `ConfigEpoch`、恢复短语重建与吊销 `root` 权限；`revoked` 或未入域节点一律 403。`<root>/state/` 为 `fs.*` `deniedRoots` 且 `fs.rename`/`fs.delete` 阻断祖先目录逃逸。常用 CLI：`workspace {status,members,invite,revoke,export-member [--force],apply-bundle}`。
  - **Bot 层无领地限制**：彻底移除 Bot 领地（`scope`）与动态标签（`botTags`）；创世 `bot:starhive` 与全部 Scenario Bot 默认覆盖全集群纳管项目与在线设备。
  - **Flow / 来源层二元 `SourceTrust`**：收敛为 `trusted`（常规放行）与 `untrusted`（外部隔离，如公开 GitHub Issue），无 `T0/T1/T2` 分级；`untrusted` 来源强制围栏隔离、仅只读分诊并禁止一键按推荐确认与自动公开写回。
- **受控免密 Sudo（本地与跨节点，对应内置 Skill `starhive-sudo-ops`）**：
  - 节点管理员一次性初始化（推荐默认 `starhive-sudod` 系统级 Helper Daemon，绕开 Linux `starhive-broker.service` 的 `NoNewPrivileges=true`；未安装时自动回退原生 `sudo -n`）：
    ```bash
    sudo node ~/.local/share/starhive-broker2/current/main.mjs sudo setup [--local-only] [--backend auto|sudod|sudoers]
    sudo node ~/.local/share/starhive-broker2/current/main.mjs sudo uninstall
    ```
  - 策略、认证与审计：`starhive-sudod` 将策略（`/etc/starhive-sudod/sudo-policy.json`，默认 `enabled: false`、`allowRemote: true`，支持可选 `allowedCommands`/`deniedPatterns`）、Broker 专属共享认证凭据（`/etc/starhive-sudod/auth.token`，由 Broker 主进程启动时消费并从 `process.env` 清除、不透传给子进程）与审计日志（`/var/log/starhive-sudod/sudo-audit.jsonl`）置于仅 `root:root` 可写的系统目录，在 root 侧强制完成认证、策略评估（同时拦截敏感凭据与策略目录及其祖先目录，远程禁止 `--shell` 模式，且未配置 `allowedCommands` 时默认拒绝 Shell/脚本解释器及 `timeout`/`nice`/`nohup`/`env`/`awk`/`find`/`xargs`/`busybox` 等命令包装器与子进程执行器）与不可跳过审计，并在 systemd unit 中通过 `InaccessiblePaths=` 隔离 `<brokerRoot>/state`、`starhive-net`、`starhive-hub`；未安装 `sudod` 回退 `sudo -n` 时沿用 `<root>/state/sudo-{policy.json,audit.jsonl}`。
  - 权限边界与调用：远程 `sudo.exec` / `sudo.audit` 对活跃入域节点（`root`/`member`）放行（已吊销节点与跨项目 Subtask 拒绝）；Agent 会话自动注入受限桥接命令 `starhive-sudo {status|nodes|exec|audit}`，本机运维亦可运行 `node ~/.local/share/starhive-broker2/current/main.mjs sudo ...`。
- **Unified Flow（Cron × Flow 统一架构）与旧 Cron 退场**：Broker 启动时执行一次性幂等迁移，将 `<root>/state/cron/jobs.json` 按 `botId`（无归属或历史 `bot:host:*` 兜底 `bot:starhive`）无损迁移至对应 Bot 的 Unified Flow（`trigger.kind: 'schedule' | 'event'`）并落盘 `<root>/state/cron/migrated-to-flow.json` 标记；全部 Bot（`bot:starhive` 与 Scenario Bot）控制面统一暴露 8 个 Flow 工具（只读/预览 `list_flows`/`get_flow`/`list_flow_runs`/`draft_flow`，受 Origin Gate 硬拦截的写工具 `upsert_flow`/`toggle_flow`/`delete_flow`/`run_flow_now`；其中仅创世总控 `bot:starhive` 允许传 `targetBotId`（`list_flows` 支持 `"*"`）跨 Bot 核查与管理 Flow，且委托轮次禁止跨 Bot 写操作）。`UnifiedFlowEngine` 支持二元 `sourceTrust`（`trusted`/`untrusted`）、跨机 `remote_check`（`flow.remoteCheck` 须协商 `bot.v1`）/ `dispatch_task`（支持等待完成、Finding 提取转 Plan Task 与 `readonly_scout` 完成后交由 `TaskAutoRecycler` 0-Token 自动安全回收 Worktree）/ `bot_synthesize` 与 `AttentionGate`（默认 `on_anomaly_or_finding`，正常巡检零未读打扰、异常/待审发现防刷屏冷却）。
  - **主分支 CI/CD 失败监控（`github_workflow_run`）与 Fine-grained PAT 权限**：在 Bot Flow 面板可通过「主分支 CI/CD 监控」预设或 `github_workflow_run` 触发源监控目标仓库（支持已注册项目或显式 `accountId + owner + repo`），按分支（默认 `master, main`）、Workflow（可选如 `CI, Release`）、结论（默认 `failure, timed_out`，可按需显式勾选 `cancelled`）与事件（默认排除 `pull_request`）执行 ETag 轮询（60~3600s，默认 180s）及 `(runId, runAttempt)` 幂等水位保护，将失败日志经随机 Nonce 围栏注入 `{{trigger.fencedText}}` 转交只读诊断；可选开启 `autoRerunTransient`（`maxRetriesPerRun` 1~2）自动重跑瞬态基础设施故障。开启 `approvalPolicy.mode='auto_if_trusted'` 自动修复时，内置自迭代护栏 `autoRepairGuardrails` 默认生效：连续 `maxConsecutiveAutoRepairs=2` 次含 `Starhive-Auto-Repair:` Trailer 的自动修复合入后仍触发主分支红灯即熔断降级为只读 Plan Task（主分支出现绿灯 Run 或手动恢复后自动清零）、同失败签名 `signatureCooldownHours=24` 冷却窗口、单仓活跃修复并发锁 `maxActivePerRepo=1` 及每日自动派发上限（默认 `3`）。GitHub Fine-grained PAT 权限要求：只读监控需 **`Actions: Read-only`**；开启瞬态故障自动重跑需 **`Actions: Read and write`**（若缺写权限返回 403 或超过单 Run 重跑上限，Broker 自动降级转入只读诊断闭环，不中断监控）。
- **Scenario Bot 权限模型、Bot 间协作与 Vibe Onboarding**：Root 初始化自动创世 `bot:starhive`（`✦ Starhive`），彻底移除独立单机 Device Host Agent 聊天角色，设备级基础设施收口为轻量无状态 `DeviceRuntimeServices`；所有 Scenario Bot 默认无领地限制，拥有全集群托管项目、在线节点与设备级运维工具权限；`bot:starhive` 与 Scenario Bot 均暴露 `list_bots` / `delegate_to_bot` 控制面工具（支持同机与跨机 `bot.rpc` `delegate`/`delegationCallback` 异步/同步转发、发起方持久化追踪记录与完成回调通知）。活跃入域节点均开放 Web UI 与 `/api/onboarding/{discover,incubate}`，其中涉及 SSH 纳管与签发 Member Bundle 的 `/api/onboarding/{ssh-credential,probe,deploy}`（及带 `sshTarget` 的 `discover`）严格校验调用方会话 `workspaceInfo.role === 'root'`；临时 SSH 凭据仅通过内存态一次性 `SSH_ASKPASS` 传递（绝不落盘、绝不进 `transcript.jsonl` 或日志），自动签发一次性 `Member Bundle` 入域并立即清理临时文件。
- **遥测 Finding 路由、Bot 订阅配置与跨节点 Pull 排障**：
  - **确定性路由矩阵（0-Token，`TelemetryBotRouter`）**：
    - `platform_engine`（`engine_adapter` / `dcp_memory`，集群级指纹 `<category>:<signalKind>:<engine>`）：优先路由至 `telemetrySubscriptions` 含 `platform_engine` 的活跃 Scenario Bot → 兜底 `bot:starhive`；
    - `infra_ops`（`host_restart` 与基础设施异常，节点级指纹 `<category>:<signalKind>:<sourceDeviceId>`）：优先路由至订阅 `infra_ops` 的活跃 Scenario Bot → 兜底 `bot:starhive`；
    - `project_domain`（`prompt_skill` / `ux_attention` / 业务项目异常，项目级指纹 `<category>:<signalKind>:<projectSlug>`）：优先原会话活跃 Scenario Bot → 订阅 `project_domain` 的活跃 Scenario Bot → 兜底 `bot:starhive`；
    - **离线/归档兜底**：目标 Bot 已归档自动重算路由；目标宿主离线则落盘本地 `<root>/state/telemetry/outbox.jsonl`（TTL 72h 同指纹合并）。
  - **Bot 订阅配置（`telemetrySubscriptions`）**：在 Web「新建/编辑 Scenario Bot」弹窗勾选可选领域（`platform_engine` / `infra_ops` / `project_domain`），随 `POST /api/bots` 持久化至 NS2 `bots.registry`。
  - **跨节点安全 Pull 与分层触达**：活跃入域节点挂载 `TelemetryClusterAggregator`，在 `PeerPool.onPeerConnected` 立即增量拉取并辅以 20min 低频周期轮询只读 RPC `telemetry.pullClusters`（单包 ≤ 8KB）。标记为 `sourceTrust: 'untrusted'` 的聚类强制经 `fenceUntrustedContent(..., { source: 'telemetry_report' })` 围栏隔离，仅进入归属 Bot 的 Tier 1 聚合观测（`<root>/state/bots/<botDir>/telemetry-inbox.json`），禁止 L0 自动派发、禁止写 Dreaming 长期记忆、禁止自动建 Plan Task；人工可在 Bot 概览「遥测聚合观测」卡片经 `bot.rpc`（`telemetry.list` / `telemetry.promoteToPlan` / `telemetry.dismiss`）一键升级为只读 Plan Task，或写入归属 Bot 宿主 `FindingDedupeStore` 永久忽略指纹（一处忽略、全网静默）。
  - **排障路径**：检查本机 `<root>/state/telemetry/{digests.jsonl,outbox.jsonl}`、归属 Bot 宿主的 `<root>/state/bots/<botDir>/telemetry-inbox.json` 与 `FindingDedupeStore` 忽略记录；若远端节点观测未汇聚，确认 Peer mTLS 在线且目标节点未被吊销。
- **跨项目 Subtask 自动闭环与受控自唤醒（对应内置 Skill `starhive-cross-task`）**：`DeliveryAutopilot` 通过进程内受信任通道（`sendSystemPrompt`）直驱托管 Subtask 自愈 PR 冲突/CI 失败，同时保持公共 `chat.send` 严格 `SUBTASK_READ_ONLY`；`create_subtask` 默认自动挂载终态（`pr_merged`/`archived`）与异常态（`delivery_paused`/`ci_failed`/`error`/`decision_needed`）双槽位 `TaskTrigger` 唤醒父任务（`send_to_subtask` 纠偏后自动重武装异常监听器，上限 5 次）；普通非 Subtask 会话开放 `schedule_self_wakeup`（`timer` 30s~24h 与 `node_version` 节点版本更新监听，超时兜底 60s~24h）、`list_self_wakeups`、`cancel_self_wakeup`（锁定唤醒自身，单会话并发 ≤ 2、累计 ≤ 6 次，用户插话/中断/关闭自动清理）。
- **PR 交付默认策略与高危路径确定性降级（对应内置 Skill `starhive-task-delivery`）**：
  - 四层交付策略继承：`Task.deliveryOverride > Project.deliveryDefaults > Node.deliveryDefaults > Global(autopilot)`。节点级默认持久化在 `<root>/state/scm-node-delivery.json`（经 `scm.nodeDeliveryGet` / `scm.nodeDeliveryPut` RPC 读写，支持设置页按节点配置如切为 `prompt`）；项目级配置 `ProjectScmConfig.deliveryDefaults`（经 `scm.projectGet` / `scm.projectPut` 读写）支持配置 `mode`（`'autopilot' | 'prompt' | 'manual'`，未显式指定时逐层继承节点级与全局默认 `'autopilot'`）、`autoMerge` / `autoFixCi` / `autoFixConflict`（`autopilot` 下均缺省 `true`，其余模式缺省 `false`）、自定义高危路径 glob `highRiskPaths`（默认留空，与节点级合并去重）及 Blast Radius 体量红线 `maxAutoMergeFiles`（`0~500`）/ `maxAutoMergeDiffLines`（`0~50000`）；单任务可在 `task.create` / `create_task` 或 Flow `approvalPolicy.deliveryOverride` 传入 `deliveryOverride`（含 `maxAutoMergeFiles` / `maxAutoMergeDiffLines`），有效策略及继承来源通过 `STARHIVE_TASK_DELIVERY_POLICY_MODE` 与 `starhive-task status` 的 `deliveryPolicy` 透出给运行时。
  - `autopilot` 模式下 Agent 完成验证后跳过 2 题弹窗，直接执行 commit、`starhive-task push` 与 `starhive-task pr create`，Broker 自动继承托管策略；高危路径降级仅对**外部触发来源**（`triggerOrigin === 'external'`，如 GitHub Issue / Workflow Run 及其派发的任务）生效，Blast Radius 体量硬门禁对外部触发默认生效 `20` 文件 / `1000` Diff 行（显式设为 `0` 关闭对应限制，任意来源显式配置非零阈值同样生效）：创建 PR 前 Broker 确定性扫描当前分支相对基准分支的变更文件与增删行数，若命中内置高危路径（`.github/workflows/**`、`.gitlab-ci.yml`、sudo/鉴权/Origin Gate/敏感路径策略等，不含 `package.json`/`pnpm-lock.yaml`/`tsconfig*.json`）、节点/项目自定义 `highRiskPaths` 或超出体量红线，强制降级为 Draft PR、禁用 `autoMerge`、将交付状态置为 `paused` 并在返回结果与 `delivery.downgradeReason` / `highRiskMatchedPaths` 中记录降级原因（绝不静默自动合并，且不放宽 Origin Gate 与外部不可信来源的 Staging Draft 门禁）；本地触发任务未显式配置体量红线时跳过高危路径与体量降级。
  - **非 Git Task 交付闭环与 24h 自动回收备份**：`execute + copy` 推导为 `deliveryMode='apply-copy'`、`execute + inplace` 推导为 `deliveryMode='inplace-direct'`。项目与任务工作区支持 `autoApplyCopy?: boolean`（默认 `false`，人工确认）；外部触发或受控自动回写命中高危路径或三方冲突时禁止自动覆盖并返回结构化阻断原因（`blockedReason: 'high_risk_paths' | 'conflicts'`）。HostAgent / Bot 控制面补齐 `get_task_diff` / `apply_task_copy` / `rollback_task_changes` 工具（遵循同级权限与 `event` 来源门禁）。`inplace` 写任务手动归档立即清理快照；经 `TaskAutoRecycler` 自动回收（`origin='event'` / `archiveReason='auto_recycled'`）时，快照原子转存至 `<root>/state/archived-backups/<chatId>/` 保留 24h（支持 24h 内 `task.rollback` 回滚读取，Broker 每 30 分钟定期清理过期备份）。
- **Mission 自动测试验收、豁免门禁与 60s 0-Token 自动归档**：
  - **终态只读隔离验收（默认开启 `verificationPolicy.mode: 'auto'`）**：`MissionService` 建账本时自动追加 `id: '__verify__'`、`kind: 'verify'` 终态汇合节点（Git 仓库自动 `fetchRemote: true` 拉起只读 detached Worktree，非 Git 项目以只读 `inplace` 验收回写后终态）。`verifyStageBuilder.ts` 基于上游变更路径与 `depth`（`auto` / `standard` / `e2e`）推导 L1（构建/单测）/ L2（契约与方案 Review）/ L3（命中 UI/交互路径强制隔离端口 Playwright E2E），并由 `verifyVerdict.ts` 执行 0-Token Fail-Closed 裁决（须同时满足合法 `starhive-verify-verdict` JSON、`verdict === 'pass'`、`P0/P1 === 0` 且至少 1 项 `pass` 无 `fail` check）。
  - **FAIL 闭环策略**：默认策略 A（`onFail: 'pause'`）标 `failed` 并暂停 Mission，通过 `ownerPlanNotify.ts` 呈报 P0/P1 缺陷清单交人工/Plan 拍板；显式 opt-in 策略 B（`onFail: 'auto_fix'`，硬上限 `maxFixRounds ≤ 2`）在存在 P0/P1 且未超预算时自动插入 `verify-fix-<round>` 修复阶段，合入后重置 `__verify__` 重跑验收，超限或触发高危路径/预算熔断强制回落策略 A。
  - **豁免门禁与短宽限期自动归档**：允许纯文档等场景显式声明 `verificationPolicy: { mode: 'skip', skipReason }` 跳过验收，但**豁免验收的 Mission 禁止走 60s 短宽限期自动归档**（须人工验收归档）；通过验收且无 `skipped` 阶段的 Mission 在 60s 宽限期满且全部守卫通过后 0-Token 自动归档并联动安全归档绑定的监护 Plan Task（纯交互未孵化或未完结的 Plan Task 严格保持 `manual`），归档摘要（PR 清单 + 验收结论）写入 `archiveDigest` 与 `task.auto_archived`。
- **Bot 顶部 Tab 自举展示区工作区（对应内置按需 Skill `starhive-bot-ui`）**：
  - 物理路径：`<brokerRoot>/bot-workspaces/<safeBotId>/`（与 `<brokerRoot>/state/` 平级隔离，`<safeBotId>` 由 `botId` 清洗并附 8 位 SHA-256 哈希，统一覆盖 `starhive` 与 `scenario` Bot）。目录内含独立本地 Git 仓库、`ui/pages.json`、`ui/<pageId>/`（单页 `≤ 32` 文件 / 单文件 `≤ 2 MiB` / 总计 `≤ 8 MiB`）、`data/*.{json,md,csv,txt}`（单文件 `≤ 1 MiB`）与 `.bot-ui-meta.json`（记录 `lastKnownGoodCommit`）。
  - 权限与安全门禁：Bot 控制面统一挂载 3 个只读工具（`bot_ui_list` / `bot_ui_read` / `bot_ui_history`）与 6 个写工具（`bot_ui_write_page` / `bot_ui_manage_tabs` / `bot_ui_delete_page` / `bot_ui_write_data` / `bot_ui_rollback` / `create_bot_ui_task`）；全部写工具严格 `allowInEventTurn: false` 且在执行入口二次拦截非 `user` 轮次或含外部污点轮次，严禁修改或删除保留页 `'overview'`。
  - 排障与回滚：每次写操作自动生成 Git 快照 commit 并推送 `ui_pages_changed` / `ui_data_changed`；页面白屏或脚本报错时，可在前端「版本历史」一键回滚、让 Bot 调用 `bot_ui_rollback({ toLastKnownGood: true })`，或在本机直接进入 `<brokerRoot>/bot-workspaces/<safeBotId>/` 使用 `git log` / `git checkout` 排障。
  - **服务端白名单反代与受控嵌入（`proxyTargets` / `kind: 'proxy-embed'`）**：节点 `<root>/state/node-config.json` 的 `web.proxyTargets` 可由管理员登记受信任私网反代目标（`{ id, label, kind: 'dsh' | 'generic', targetUrl, healthPath?, auth?: { type: 'none' } | { type: 'dsh-broker', deviceId?, dshHome? } }`，强校验仅放行 loopback / RFC1918 / Tailscale `100.64.0.0/10` / IPv6 ULA，拒绝公网与 `169.254.169.254`）；当 `kind === 'dsh'` 且省略 `auth` 时默认启用 `{ type: 'dsh-broker' }` 零配置免密（可按 `targetUrl` 的本机回环/网卡 IP 走 0 跳本机或按在线 Peer Tailnet IP 走 1 跳 mTLS RPC `proxy.issueUpstreamAuth` 在目标节点原地读取 `~/.dsh/.credentials.yaml` 的 `client-connection/browser-session` 密钥签发 15 分钟短效 `dsh-auth-*` Cookie，原始密钥永不离机，POSIX 校验 `0600` 权限、Windows 节点跳过 POSIX mode 校验，严禁读取 `<root>/state/`；`web-server` 内存缓存并提前 60s 静默刷新，在 HTTP / WS Upgrade / health 探活自动注入且不通过 `Set-Cookie` 发给浏览器，幂等请求遇 401 自动失效重签 1 次，签发失败或目标离线时静默降级回手工 Token 授权；显式 `auth: { type: 'none' }` 可关闭）。`web-server` 复用登录鉴权暴露 `GET /api/proxy/targets`（仅返回 `id/label/kind/mountPath/autoAuth?`，绝不泄露 `targetUrl`/`deviceId`/`dshHome`）、`GET /api/proxy/targets/:id/health`（2s 探活）、`ANY /proxy/:id/*`（HTTP/SSE 流式透传，无尾斜杠 `308` 补斜杠）与 `WS /proxy/:id/*`（同源 + 登录态校验后双向管道），强制剥离 `starhive_session` / `starhive_desktop_session` / `Authorization`，重写上游 `Host`/`Origin`/`Sec-Fetch-Site`、按 `/proxy/<id>/` 隔离 `Set-Cookie` 并仅对 `/proxy/<id>/*` 放宽 `X-Frame-Options` 与 `CSP frame-ancestors 'none' -> 'self'`。Bot `ui/pages.json` 声明 `kind: 'proxy-embed'` 后由宿主 `BotProxyEmbedView` 渲染实例切换与自动免密/一次性 Token 兜底授权（绝不落明文），通用 `BotPageSandbox` 沙箱零放宽。
- **Bot 控制面工具步数上限（`STARHIVE_HOST_AGENT_MAX_STEPS`）**：单轮工具执行步数上限按来源分级默认：`user` 轮默认 `20`、`event` 后台唤醒轮默认 `12`（用满上限后允许 1 步正常消费末步 `tool_result`，仅模型仍试图调工具时才拦截超额工具并强制无工具收尾为 `max_steps`）。可通过 Broker 环境变量 `STARHIVE_HOST_AGENT_MAX_STEPS` 覆盖（解析为整数后 clamp 至 `[4, 40]`，未设置或无效值回退分级默认值）。

## Agent 引擎支持清单与接入说明

- **已接入引擎（3 个）**：
  - `agy`（Antigravity，默认）：官方多平台 JSON manifest 分发，本机 Google 订阅登录态，经共享 ACP stdio 底座对话（带环境净化、`--log-file` 诊断与动态模型/思考强度探活）。
  - `codex`（Codex）：Broker 统一托管版本，支持 Provider（`openai-responses`）或本机订阅登录态。
  - `dsh`（DeepSeek Harness）：通过 `dsh --profile acp` 共享 ACP stdio 底座接入，支持隔离前缀 `npm-package` 托管安装（`<root>/engines/dsh/<version>/`，支持 `latest` / `next` / `alpha` `distTag` 通道与 `retain`/`release` 零中断热切换）、多协议 Provider（`openai-chat` / `anthropic-messages`）、扁平模型目录、Skills 与运行时 MCP（`stdio` / `http`，不支持旧式 `sse`）。
- **Agent CLI 自动热更新策略**：
  - 开启全局「自动保持最新」（`engineUpdate.autoUpdate = true`，`dshChannel` 收于高级折叠项）后自动检查并平滑热下发至在线节点；失败版本执行指数退避冷却（`15m → 60m → 360m`）防循环，升级过程复用 `<root>/engines/bin/` 原子软链与 `retain`/`release`，绝不中断活跃 Task。
- **DeepSeek Harness (`dsh`) 接入与配置**：
  - **二进制探活**：Broker 优先检测已安装的 `dsh` 可执行文件（`PATH` 或用户本机安装目录）并通过 `dsh --version` 上报状态（`ready` / `missing` / `failed`）与版本号，支持通过 `dsh update` 执行原地升级。
  - **Provider 与模型绑定**：在 Web「Agent 配置 → 模型服务」中维护网关地址、协议、密钥（`SecretRef`）、扁平模型目录及 Bot/Dreaming 路由，再在「Agent 配置 → 引擎」中为 `Codex` / `DeepSeek Harness` 选择目标 Provider 与默认模型；渲染产物落盘在 `<root>/state/agent-config/<rev>/dsh/`（`instructions.md`、`starhive.patch.yml`、`skills/`），密钥不以明文入库。
  - **Windows 节点配置与代理注意事项**：
    - 在 Windows 节点上需确保 `dsh.exe` 位于系统或用户 `PATH` 中，Broker 服务重启或心跳刷新后即可上报 `ready` 状态。
    - 可在任意活跃节点 Web 设置页切换到对应设备的单设备覆盖（`deviceOverrides`）启用 `dsh` 并绑定 Provider。
    - 若 Windows 宿主机配置了系统代理或环境变量（`HTTP_PROXY` / `HTTPS_PROXY`），访问内网模型网关时须正确配置 `NO_PROXY`（避免网关流量被误送往外部代理导致建连超时或 TLS 失败），且排查本地/Tailnet 连通性时务必使用 `curl --noproxy '*'`。

# starhive 架构设计

本文件是架构事实源。自 Zero-Hub 架构重构完成后，starhive 采用**纯 Zero-Hub 分布式 Mesh 架构**（§8）：所有设备均运行对等的 `broker` 进程（`:8445` mTLS PeerServer 直连 + 按需启停的内嵌本地 `@starhive/web-server` Web BFF），中心化 `packages/gateway` 已彻底退役。§1–§7 保留核心协议、热更新、终端/AI 会话与 Tailnet 组网设计基线，§8 汇总 Zero-Hub 终态架构。

设计裁定：
- Zero-Hub 对等节点：每台设备运行 `broker`，按需开启本地 Web UI/API（`@starhive/web-server`），无中心单点 hub。
- 核心能力：对等入域与成员同步、远程 exec、tmux 终端、文件/Git 工作区、AI Agent 多引擎会话、网络策略管理与签名自更新。
- 热更新 = 保状态快速重启（允许 1–2s 闪断，tmux 不受影响，自动重连，失败自动回滚），Web 一键触发。
- Node 22 + TypeScript，pnpm monorepo（严格 6 包无环 DAG），零闭源框架依赖。
- 本地开发默认运行在 loopback 纯 Zero-Hub 模式（`pnpm dev`）；生产部署启用 Zero-Hub mTLS 与 Tailnet 接入。

## 1. 拓扑（Zero-Hub 6 包架构）

```
browser ──HTTP/WS──▶ 任意节点的本地 Web BFF（@starhive/web-server，内嵌于 broker）
                       ├─ /            Web 静态资源（来自 current/web/，换版本即生效）
                       ├─ /api/*       登录 / 工作区成员与角色 / 设备 / 项目 / 网络策略 / 升级
                       ├─ /ws/ui       浏览器实时通道（UiHub）
                       └─ PeerRouter   本机零拷贝 LocalPeerSession + 远端 :8445 mTLS PeerPool
broker（每台设备）◀──mTLS :8445──▶ broker（域内其他设备）
  ├─ Workspace（NS1 成员与权限 / NS2 共享配置与加密 Secrets / NS4 节点自声明）
  ├─ 心跳 + metrics（5s）
  ├─ exec（spawn `bash -lc`，进程组，流式输出）
  ├─ sessions（私有 tmux socket `-L starhive2`：shell / codex / claude / opencode / agy）
  ├─ chat（统一多引擎对话主机与 4 大引擎适配器）
  └─ terminal（node-pty 跑 `tmux attach`，二进制帧）
```

### 包结构（严格 6 包 DAG）
- `packages/protocol`：纯函数包（扁平协议模块 + `agentConfigSchemas/`、`chatSchemas/`、`ops/`、`rest/`、`agentPlugins/`、`systemSkills/` 子域目录；涵盖 zod schema、帧编解码、特性协商、内置 Skills、Agent 插件契约、Tailnet 策略编译器与用量计费），提供 subpath exports，不碰 IO。
- `packages/launcher`：零依赖常驻启动器（事务切换与坏版本自动回滚），见 §3。尽量少改，**不随业务版本更新**。
- `packages/release`：制品打包、Ed25519 签名、SHA-256 校验与防路径穿越解压。仅依赖 `@starhive/protocol`。
- `packages/web-server`：可复用本地 Mesh Web BFF（模块化 `http/`、`auth/`、`ui/`、`routes/`），仅依赖 `@starhive/protocol`。
- `packages/broker`：设备代理主进程，按 `shared/` → `git/`、`engines/`、`workspace/` → `agentConfig/`、`scm/`、`releases/`、`tailnet/`（含 `net-front`）、`chat/` → `mesh/`、`rpc/` → `bootstrap/`、`main.ts` 严格分层。
- `packages/web`：Vite + React + @xterm/xterm SPA，按 `theme/` → `ui/` → `layout/` → `lib/`、`conn/`、`api/` → `state/` → `components/`、`hooks/` → `App.tsx` 分层。

### 包边界与质量门禁（eslint + check-cycles 强制）
- `protocol` 与 `launcher` 不 import 任何其他 `@starhive/*`。
- `release`、`web-server`、`web` 仅允许依赖 `@starhive/protocol`。
- `broker` 禁止 import `@starhive/web`（仅在构建期打包其静态产物 `web/`）。
- 全仓禁止循环依赖（`pnpm check:cycles`），所有生产源码文件强制不超过 650 行（`eslint.config.mjs` `max-lines`）。

## 2. 协议、生命周期与鉴权

### 帧与 op
- 文本帧为 JSON，三种形态：
  - `{t:'req',id,op,body}`
  - `{t:'res',id,ok,body|error}`
  - `{t:'evt',op,body}`
- 终端数据走二进制帧 `[u32 channelId][bytes]`。
- op 集合：
  - 连接与心跳：`hello{protocol,version,hostname,os}`、`heartbeat{metrics}`
  - 执行：`exec.start`/`exec.kill`，事件 `exec.output`/`exec.exit`
  - 会话：`session.list`/`session.create{kind,cwd,name}`/`session.kill`
  - 终端：`term.open{session,cols,rows}`/`term.resize`/`term.close`，事件 `term.closed{channel,reason}`
  - 升级：`broker.directUpdate`（Zero-Hub 直连自更新 P2P RPC；`broker.update` 仅保留历史兼容），事件 `update.progress`/`update.failed`
- 协议版本：对端接受区间 `[PROTOCOL_MIN_SUPPORTED, PROTOCOL_VERSION]`，`hello.protocol` 超出区间时以 `PROTOCOL_UNSUPPORTED` 拒绝，broker 的 launcher 据此判定新版本不可用并回滚；滚动升级期间同时兼容 N 和 N-1。

### 连接与 channel 生命周期
- **连接代际**：每次 Peer 连接建立时分配新的 `connGen`，req、exec、channel 都绑定在当前 gen 上，旧 gen 来的帧直接丢弃。同一 deviceId 新连接到来时替换旧连接。
- **channel**：由本地 Web BFF（`@starhive/web-server` 的 `UiHub`）分配 u32 并登记归属（浏览器连接 + 设备 + 会话），每帧都校验归属，不匹配就丢弃并关闭该 channel。
- **浏览器断开**：通知目标 broker `term.close`，杀掉 pty 里的 attach 客户端，**不杀 tmux session**。
- **broker / Peer 断线**：
  - 本地 Web BFF / PeerRouter 侧：该 gen 下挂起的 req 以 `BROKER_DISCONNECTED` 失败；exec 标记为 `lost`；channel 以 `term.closed{reason:'broker_offline'}` 关闭。**不做自动重放**。
  - broker 侧：Peer 会话断开后按 pgid 清理孤儿 exec，并关闭对应的 pty attach（不杀 tmux）。
- **Web 自动恢复**：`/ws/ui` 断开后用退避重连。之前打开的终端记住 `{deviceId, session}`，在设备重新 online 或本地 Web BFF 恢复后自动 `term.open`，并显示「重连中」。
  tmux 自身保留历史，重新 attach 后屏幕可恢复。
- **背压**：
  - ws 的 `bufferedAmount` 上限暂定 4MiB。终端超限时以 `slow_consumer` 关闭；exec 输出超限时截断并标记 truncated。
  - broker 侧 pty 在输出积压时 `pause()`，回落后 `resume()`。
- **在线判定**：超过 15s 没心跳即 offline；重连后用 `session.list` 对账。

### 鉴权
- **设备间 mTLS（Zero-Hub）**：节点使用永久 Ed25519 `identity.sign` 私钥签发自签名 X.509 证书，`:8445` mTLS PeerServer 与 `MtlsPeerPool` 依据工作区 NS1 成员公钥目录双向校验身份与角色（`root` / `trusted` / `untrusted`），并实时校验吊销列表。
- **新设备入域**：通过一次性入域邀请码、配对令牌/二维码（`starhive-pair-v1` + 6 位 SAS 验证码审批）或自包含成员包（`workspace apply-bundle`）完成授权接入；角色写权限由 `root` / `trusted` 管理节点门控。
- **管理员 Web 会话**：
  - 域管理员口令以单向 `scrypt-v1` 校验器存于工作区 NS1 `webAuth`（绝不广播明文口令），也支持本机 CLI `web open` 签发 60s 一次性登录票据。
  - 登录后换取 `HttpOnly` + `SameSite=Strict` 的签名 Cookie（启用 TLS 时附带 `Secure`）。
  - `/ws/ui` 与所有浏览器写类 API 均严格校验 Origin 与 Host 一致；`untrusted` 角色节点的管理写接口统一返回 `403`。
- **监听**：本地开发默认 `127.0.0.1:18080`（Vite 代理）+ `127.0.0.1:18081`；生产非 loopback 地址未配置 TLS 时拒绝启动。

## 3. 热加载与热更新（保状态快速重启）

### 目录布局（Zero-Hub 统一 broker 目录）
```
<root>/launcher.mjs            常驻启动器（不随业务版本更新）
<root>/releases/<ver>/         解压后的版本目录（<ver> 本身已含 git 短 sha，如 0.1.0-9952a8a）：main.mjs + node_modules/node-pty + web/（内嵌前端静态产物）+ manifest.json（解包后由外置 manifest 原样写入）
<root>/current  -> releases/…  唯一的符号链接（上一版本记在 state/update-txn.json）
<root>/state/                  workspace / trust.json / scm-secrets / 事务文件 / 升级日志 / 对话日志 —— 永远不放进版本目录
```
- 生产环境 broker 默认 root 为 `~/.local/share/starhive-broker2`；开发（`.tmp/dev`）和测试使用隔离的 root。

### 切换事务（oracle 二审 BLOCKER 修订）
- 只保留**一条** `current` 符号链接。上一版本记在事务文件里，不再维护 `previous` 链接，避免两条链接无法整体原子切换。
- 事务文件 `state/update-txn.json` 记录 `{txnId, from, to, phase, gen, startedAt}`，phase 依次为：
  `prepared → switched → confirming → committed | rolling_back → rolled_back | halted`
- 落盘方式：一律写临时文件 → fsync → rename → fsync 目录。
  切链同样是在同目录建临时 symlink 后 rename 覆盖 `current`，再 fsync 目录。
- launcher 每次启动先读事务文件，按 phase 续做：
  - `switched`/`confirming`：视为候选版本未确认，重新进入待确认期。
  - `rolling_back`：把回滚做完。

### launcher（`packages/launcher`）
- 以子进程方式运行 `current/main.mjs`，并通过环境变量传入 `STARHIVE_LAUNCH_GEN`。子进程经 IPC 发 `ready{gen}`，**gen 不一致的 ready 一律忽略**。
  - broker 的 ready 条件：核心运行态初始化完成、PeerServer / 本地服务启动就绪。
- 子进程以 **75** 退出表示「事务已写到 switched，请立即拉起新的 current」。
- **待确认期 30s**：
  - 超时：先终止候选进程（SIGTERM，5s 后 SIGKILL，按进程组），再回滚。
  - ready 之前崩溃：直接回滚。
  - 收到 ready：phase 写为 `committed`。
- **回滚**：phase 写为 `rolling_back` →（可选执行 `rollback-hook.mjs`）→ 切回 `from` → `rolled_back` → 拉起旧版本。旧版本启动后读到事务结果并上报。
- **halt**：`from` 缺失、回滚后的版本同样在 ready 前失败、或事务文件损坏时，写 `halted`，同时记 `state/update-log.jsonl` 和 stderr 告警，launcher 以专用退出码 **78** 退出（systemd 配 `RestartPreventExitStatus=78`）。**禁止循环回滚**。
- 其他非预期退出（已 committed 的版本运行中崩溃）：指数退避重启，不触发回滚。
- launcher 自身崩溃：由 systemd / LaunchDaemon 拉起，重启后靠事务文件续做。

### 制品与信任链（oracle 二审 BLOCKER 修订）
- **可信发布者 = 构建机 / CI Release 流水线**。release 签名私钥 ed25519 默认放在 `~/.config/starhive-hub/release-signing.key`（0600，不入库；CI 使用 Secret `STARHIVE_RELEASE_SIGNING_KEY`）。
  公钥在安装时写入各节点 broker 的 `state/trust.json`。
- `pnpm build:release` / GitHub Release 流水线产出签名三件套：
  - `dist/starhive-broker-<ver>-<platform>.tgz`（内嵌 `web/` 静态产物）与 `runtime` / `launcher` 制品
  - 外置的 `<…>.manifest.json`：字段为 name、version、protocol 区间、tgz 的 sha256、node 范围、platform。
  - `<…>.manifest.sig`：对 manifest 原始字节的 Ed25519 签名。
- broker 下载制品后强制执行三道校验：
  1. 先验 Ed25519 签名，再验 tgz 的 sha256。
  2. 解压时逐条过滤：拒绝绝对路径、`..`、symlink/hardlink、设备文件和 FIFO，只允许普通文件和目录。
  3. 先解压到 `releases/.staging-<txnId>`，校验完再 rename 成正式目录。
- manifest 不放进 tgz（避免 sha256 自引用），始终外置。
- **平台隔离**：平台标识覆盖 `linux-x64 | darwin-arm64 | darwin-x64 | win32-x64 | any`，按设备 `os/arch` 精确匹配 `broker` / `runtime` 制品；`launcher` 匹配 `any`。同一版本不同平台可共存，互不覆盖。

### 节点直连自更新（Zero-Hub）
- **互斥与幂等**：每个设备节点同一时刻最多一个进行中的升级事务；重复触发返回既有 `updateId`，连续升级须等待前一次结束。
- **执行流程（`broker.directUpdate` P2P RPC / `Updater.startDirect`）**：
  1. 具备 `root` / `trusted` 管理角色的节点经 Web UI 或 `POST /api/updates` 触发目标节点升级；目标侧 `PeerSession` 强制校验发起方管理角色，并在本地落盘事务文件（phase `prepared`）。
  2. broker 直连 GitHub Releases（支持出口代理与可选加密 Token）下载匹配自身平台的签名三件套，完成 Ed25519 验签、SHA-256 校验与安全解压。
  3. drain：新的 exec 以 `BROKER_UPDATING` 拒绝；进行中的 exec 最多等待 60s，期间推送 `update.progress`。
  4. 关闭 pty attach（tmux session 完整保留），原子切链 `current`，phase 写为 `switched`，以退出码 **75** 退出交由 launcher 拉起新版本。
  5. 新版本启动 ready 后事务记为 `committed`；若 ready 前崩溃或超时，launcher 自动回滚至 `from` 并上报 `rolled_back` / `halted`。
- **GitHub Release 自动化流水线与独立自动更新**：
  - `.github/workflows/release.yml` 监听 `master` 推送、手动 `v*` tag 与 `workflow_dispatch`，通过 `scripts/resolve-next-version.mjs` 按 Conventional Commits 自动计算 SemVer 版本，经全量门禁校验后并行构建签名四端制品并经 `scripts/assemble-release-bundle.mjs` 汇总发布到 GitHub Release。
  - `BrokerDirectReleaseService` 从 Workspace NS2 `release.source` 读取同步源与加密 Token（`secret:release.github_token`），支持 HTTP CONNECT 代理、`If-None-Match` 304 与跨源重定向剥离 `Authorization`；`compareArtifactVersions` 按 SemVer 核心数值优先比较防误降级。
  - 每台节点独立开关自动更新（默认关闭），自动跳过已知失败/回滚/halted 版本防循环。

### 热加载（不重启即生效）
- 本地 Web BFF（`@starhive/web-server`）的静态资源始终从 `current/web` 读取，Vite 构建的文件名带 hash，节点升级后刷新页面即为新 UI。
- broker 收到 SIGHUP 或热控制命令时可原地重载运行期配置与 TLS 证书；`config.update{rev,params}` 应用后回 `config.applied{rev}`。监听地址和端口变更需要重启本地 Web 或进程。

## 4. node-pty
- `node-pty` 版本锁定，由 CI Release 流水线按目标平台（`linux-x64` / `darwin-arm64` / `darwin-x64` / `win32-x64`）预编译并随对应平台 broker 制品置于 `node_modules/`。
- 运行环境异常导致 `node-pty` 不可用时，可回退至 tmux control-mode。


## 5. 验收矩阵
- `pnpm verify`（含 `check:privacy`、`check:cycles`、`check:workflows`、`check:skills-budget`、`eval:skills`、`typecheck`、`lint`、`test`）全绿。
- e2e vitest（真实进程，使用隔离 HOME、root 和 tmux socket）：
  1. Zero-Hub 初始化与对等入域 → online，metrics 在刷新。
  2. `exec echo hi`：stdout 为 `hi`，exit 为 0；超时可杀。
  3. 新建 shell 会话 → attach → 写入 `echo $((40+2))`，输出中出现 `42`；resize 到 100 列后 `tput cols` 输出 100。
  4. 新建 codex/claude 会话：只断言 tmux session 和进程已存在。
  5. 停 broker：15s 内 offline；重启后自动重连，会话对账一致。
  6. 断线竞态：`sleep 30` 进行中断开 broker，请求以 BROKER_DISCONNECTED 结束，进程组已被杀。
  7. 浏览器断开：tmux session 仍在，重新 attach 能看到旧输出。
  8. 慢消费者：`yes` 刷屏而浏览器不读，channel 以 slow_consumer 关闭，内存不增长。
  9. 安全：错误凭据/未授权节点被拒；Origin 不匹配被拒；非 loopback 且无 TLS 时拒绝启动；`untrusted` 节点写操作返回 403。
  10. **broker 热更新**：以 v1→v2 两个制品（版本号盖章不同）测试。
      - 活跃 shell 会话里预先写入标记，升级后会话还在，PID 不变。
      - 终端自动重新 attach，设备上报 v2，升级记录为 succeeded。
      - 升级期间进行中的 exec 被 drain，完成后才切换。
  11. **broker 回滚**：坏制品（启动即退出，或协议号越界）会自动回到 v1，记录为 rolled_back，设备重新 online。
  12. **热加载**：Web「重载配置」修改心跳周期后，5s 内收到 `config.applied{rev}`，心跳间隔随之变化，期间 connGen 不变（无连接重建）。
  13. **故障注入（launcher）**：分别在 prepared / switched / confirming / rolling_back 各阶段 SIGKILL launcher 并重新拉起。
      - 最终状态只能是 committed 或 rolled_back，`current` 链接有效。
      - 回滚版本同样坏时进入 halted 并以退出码 78 退出，不出现循环。
  14. **重复与并发**：同一设备连点两次升级，返回同一个 updateId。
  15. **升级中断线**：broker 处于 drain 时切断连接，exec 被立即杀掉，升级继续完成；重连后对账为 succeeded。
  16. **信任链**：签名错误、sha256 不符、tgz 内含 `../x` 或 symlink 的制品都被拒绝，`releases/` 下无残留。
  - 所有时限都写成常量，供测试注入为短值（待确认期 3s、drain 2s），保证用例在 CI 里能稳定跑完。
- 手动验证：`pnpm dev` 后在浏览器中依次检查设备列表、exec、终端、新建会话与节点热更新。
- 清理检查：测试结束后不残留隔离 tmux socket，系统默认 tmux server 无变化。


## 6. Web 工作区与核心交互

### 6.1 项目工作区（2026-11-20 定稿）

- **项目 = 设备 + 文件夹绝对路径**，列表由工作区状态（NS2）对等同步，通过 `GET/POST/DELETE /api/projects` 管理（添加幂等，删除只解除归属、不结束会话），增删后经 `/ws/ui` 推送全量 `projects` 事件；设备吊销时级联清理。
- **主界面**：侧栏列「设备 → 项目」，另有「发现项目」建议、「其他会话」与「本地未保存」分组；项目内为对话列 | 文件树 | 编辑器，底部终端横跨后两者。会话按工作目录在同设备内取最深项目归属；设备信息、新会话、添加设备、设置、命令面板均为浮层。
- **数据分层**：工作区状态（NS2）决定有哪些项目；浏览器决定本窗口看什么（每个项目的现场按项目分键存 localStorage，当前选中存 sessionStorage）；设备 tmux 决定哪些会话还活着。未保存的文本不随远端移除项目而丢失。
- **终端**：只为正在显示的终端建立通道；切走只发 `term.close`（不结束会话，「结束会话」走 `DELETE` 并需二次确认）。连接与每次 attach 带代次，迟到响应不得接管新连接。
- **快捷键**：⌘K/Ctrl+K 命令面板、⌥1–9 切项目、⌥L 对话列、⌥I 对话输入、⌥E 文件树、⌥J（项目内）底部终端／（项目外）运行命令、⌥T 新终端、⌥W 按焦点收起终端或关闭文件、⌥B 侧栏。
- **外观**：默认整屏浅色（编辑器、终端同色系），设置里可选深色或跟随系统；终端开启最低对比度 4.5。
- **向后兼容接口**：`GET /api/gateway`（历史兼容路由，返回当前节点运行版本、协议、启动时间、可用更新与 `workspace` 角色）。

### 6.2 图形对话列能力对齐（2026-11-22 批准，`chat.v3` + `agentConfig.v2` 定稿）

审批记录：2026-11-22 用户批准图形对话列能力对齐原型（`docs/design/chat-parity/prototype.html` 与 `agent-models.html`），按三批上线完成后设计目录已按 page-design-flow 删除，协议与状态机细则见 `packages/protocol/README.md` §`chat.v3`。

- **布局与停靠区**：列头（引擎 + 标题历史面板 + 未读圆点 +「改动」抽屉按钮 + 新建 + 收起）→ 状态横幅（重连 / 旧版 host 需重开 / OpenCode 暂存回退 / 子会话只读提示）→ 消息流 → 停靠区 `.cdock`（常驻待办条 + 问题卡 / 提案审阅卡 / 计划审阅卡 / 权限审批条）→ 输入区（排队面板、图片缩略图、引用芯片、输入框、快捷提示、底栏模式与模型选择器、上下文环与主动压缩）。
- **两引擎能力对齐（同一套组件，按 `catalog.features` 门控）**：
  - Claude（对齐 VS Code 扩展 2.1.330）：`/` 命令与 Skills、`@file#Lx-y` 提及、模型思考开关与力度（Effort）、运行中切模式即时生效、排队与立即发送（中断当前轮）、AskUserQuestion 问题卡、Edit/Write 提案审阅与编辑后接受、ExitPlanMode 计划审阅（批准切换 `acceptEdits`/`default` 或编辑计划后批准）、用户消息分叉（`--fork-session --resume-session-at`）与文件检查点回退（`rewind_files` 先 dry-run 再执行，注明 Bash 改动不回退，部分失败列出文件可在编辑器查看）、会话内 MCP 启停与重连。
  - OpenCode（对齐 v2.2.1 官方 Web）：`/` 命令、`@` 提及、`!` 显式 shell（按字节 cursor 流式输出）、模型 variant、运行中切 primary agent（下一轮生效）、inbox 排队 / 插话（steer）与排队项行内替换（先 DELETE 再补发防双送达）、原生 form 问题卡（按 `ownerRef` 路由）、用户消息分叉（共享 `<chatDir(familyRoot)>/opencode/` 家族存储并回填原输入）、暂存回退（`revert/stage`、横幅恢复 `clear`、下次发送带 `revertVersion` 定稿，非 git 目录提示仅回退对话）、子代理卡片只读下钻查看子会话历史、会话导出（Markdown / JSON）与轮次/整会话改动对比、SSE 断线重连权威快照对账。
- **历史面板与可选模型目录**：对话切换菜单支持搜索、进行中/已归档分组、未读圆点、行内重命名与归档（须先结束对话）；可选模型目录只在全局维护（`agentConfig.v2`），设备范围只覆盖默认模型。

### 6.3 并行 Task、Worktree 隔离与远端 SCM/CI（2026-11-25 批准，`tasks.v1` + `scm.v1` 定稿）

审批记录：2026-11-25 用户批准并行 Task 与 Git Worktree 方案及交互原型（`docs/design/task-worktree/`）；全部三期实现与 Playwright 真机截图验收完成后，原型与设计目录已按 page-design-flow 删除，定稿协议细节见 `packages/protocol/README.md` §`tasks.v1 与 scm.v1`。

- **Session 与 Task 分层建模**：同一项目下区分 `session`（共享主项目根目录）与 `task`（`kind: 'task'`，独占一个关联 Git worktree 与独立分支，工作目录、`fs.*`、SCM/`git.*`、底部 `ShellPanel` 均严格以 `effectiveRoot` 隔离；侧栏分 `TASKS · WORKTREE` 与 `SESSIONS · 主目录` 展示，Task 行附带 PR `#N`、CI 状态与「可回收」徽标）。
- **Draft 延迟创建与 5 阶段流水线**：新建 Task 先进入纯本地 Draft 表单（选择工作目录同步/新 Worktree、基线分支、分支名、引擎、模型与模式），用户确认并发送首条消息时才执行 `task.create`（按基线分支切换并 `worktree.add` → 复制 `.worktreeinclude` 与项目 `worktreeInclude` 并过滤符号链接与敏感路径 → 可选执行 `setupCommand` 并将进度与尾部日志实时经 `task.setupProgress` 推送给前端 `WorktreeSetupCard` → 启动 `chat` 与首轮发送）；支持 `task.cancelSetup` 中断并回滚清理。
- **合并门禁与安全回收**：归档 Task（`task.archive`）同时校验本地 `git merge-base --is-ancestor` 与远端 `remoteStatus.mergedIntoBase` / `pr.state === 'merged'`（兼容 GitHub/GitLab Squash Merge 与 Rebase Merge）；未合并且未干净时拒绝回收并返回 `TASK_NOT_MERGED`，前端经 `TaskArchiveDialog` 展示未合并/未提交清单，需二次输入目标分支名强制废弃（`force: true`，`archiveReason: 'abandoned'`）；同时检测共享同一工作区的 fork/分支避免误删他人现场。
- **Broker 侧远端凭据与 SCM 能力**：GitHub 与自托管 GitLab Personal Access Token 仅保存在各设备 Broker 的 `<root>/state/scm-secrets.json`（文件权限 `0600`），Web BFF 与前端绝不落盘或回显明文令牌，并全链路脱敏（`redactSecrets`）及在 `/ws/ui` 透传层统一遮蔽；`git.fetch` / `git.push` 通过临时一次性 `GIT_ASKPASS` 脚本注入认证并遵循账号代理策略（`auto` / `direct` / `proxy`），显式拒绝向 `main`/`master` 等保护分支强推；支持 `scm.account.*`（含多在线设备同步配置）、`scm.project.*` 与 `scm.prCreate`。
- **分支 CI 自动监控与修复闭环**：Broker 侧 `TaskMonitor` 对开启 `ciMonitorEnabled` 的活跃 Task 实施自适应轮询（存在进行中 Check 或刚刚触发 Push/CreatePR 时 `20s`，有打开 PR/MR 时 `60s`，其余无 PR 场景 `5min`，并发上限 `3`，支持 HTTP ETag `If-None-Match` 304 缓存复用与 403/429 `rateLimitedUntil` 限流退避），状态变化经 `task.remoteStatus` 推送至前端，并在 `TaskContextBar`、`TaskChecksPopover` 与 `ScmView` 实时联动；点击「让 Agent 修复 CI」可通过 `task.failedCheckLog` 拉取脱敏并截取尾部的失败日志上下文，一键回填到当前 Task 对话输入区。

### 6.4 Agent 插件化管理、内置 Skill/统一 AGENTS.md 声明式投递与自动热更新（2026-11-26 批准，`agentConfig.v4` 定稿）

审批记录：2026-11-26 用户批准 Agent 管理插件化、内置 Skill / 统一 `AGENTS.md` 声明式投递、Subagents 归属各 Agent 插件独立设计以及 Agent 版本自动热更新下发方案与交互原型（`docs/design/agent-plugins/prototype.html`）；全栈实现与 Playwright 真机截图验收完成后，设计目录已按 page-design-flow 删除，定稿协议细节见 `packages/protocol/README.md` §`agentConfig.v4`。

- **三层统一插件注册表**：
  - `@starhive/protocol`（`agentPlugins/`）：以 `AgentPluginDescriptor` 声明每个已注册 Agent 插件（`claude` / `codex` / `opencode` / `agy`）的统一托管生命周期（均已收口为 `managed`：前三者走 npm 包通道，`agy` 走官方 manifest 通道）、统一指令投递契约（`file` vs `runtime-append`）、内置 Skill 适配提示（`builtinSkillAdapter`）、Skills/MCP/Subagents 能力矩阵与兼容性判定。新增 Agent 只需按统一契约注册插件并实现对应适配器。
  - `@starhive/broker`（`agentPlugins/`）：`BrokerAgentPlugin` 封装各自配置目录渲染（`renderConfigFiles`）、运行时统一指令合成（`composeRuntimeInstructions`）、订阅登录探测与对话适配器工厂，解耦原有硬编码 `render.ts` 与 `manager.ts`。
  - `@starhive/web`（`components/agent/plugins/`）：`WebAgentPlugin` 挂载每个插件的专属扩展区与独立 Subagents 面板。
- **内置 Skills 与统一 `AGENTS.md` 声明式投递**：
  - 统一 `AGENTS.md` 作为单一事实源支持所有已注册插件（含 Antigravity `byEngine.agy.append`）的专属追加正文与按插件实时生效预览。
  - 系统内置 8 个 Skills（工作流类：`starhive-plan`、`starhive-cross-task`、`starhive-task-delivery`、`starhive-prompt-slimming`；运维类：`starhive-tailnet-ops`、`starhive-node-governance`、`starhive-agent-cron-config`、`starhive-sudo-ops`）保留托管只读正文，支持全局、设备与按插件启停（`builtinSkills` 与 `deviceOverrides[deviceId]['builtinSkill:<id>']`），并通过 `renderSystemSkillBrief(skill, plugin)` 按各插件契约生成指令引导（低频运维类与 `starhive-cross-task` / `starhive-prompt-slimming` 默认零常驻 Brief，Subtask 禁反问约束于创建 Subtask 时动态注入首轮提示词）。
- **Agents 主从工作台与独立 Subagents**：
  - 左栏分组收拢为「接入与插件」（`Provider`、`Agents`）、「统一规范与能力」（`统一 AGENTS.md`、`Skills`、`MCP 服务`）、「用量统计」（`用量与费用`）。
  - `Subagents` 从共享左栏移入每个 Agent 插件详情内独立设计：Claude（`agents/<name>.md`，支持工具白名单）、Codex（`agents/<name>.toml`，纯 TOML 不暴露工具权限限制）、OpenCode（原生与 `oh-my-opencode-slim` 角色编排融合）、Antigravity（`agents/<name>.md` + ACP 指令引导，支持工具白名单）。
- **Agent 版本自动热更新并下发**：
  - `ZeroHubEngineAutoUpdater` 按 `engineAutoUpdate`（全局默认开关、检查周期与按插件覆盖策略）定时检查 npm / manifest 最新稳定版，严格执行 SemVer 向上升级并自动跳过已知失败版本防循环；写入 `config.engineVersions` 锁定表后通过 `engines.ensure` / `engines.updateSystem` 通道平滑下发至在线及新上线设备，进行中的对话不受影响。

## 7. 部署：Zero-Hub TLS、Tailnet 接入与服务托管

设计约定：所有设备均运行对等 `broker` 进程（Linux 通过 systemd user unit 托管，macOS 使用 LaunchDaemon，Windows 使用原生 `scripts/install-win.ps1` 免管理员部署）；生产环境启用 Zero-Hub mTLS 与 Tailnet 接入。详细运维操作命令与多端打包步骤见 [`docs/ops.md`](./ops.md)。

### 7.1 拓扑与端口
- 每个计算节点运行 `broker`，默认开启 `:8445` mTLS PeerServer 直连；按需通过 `current/main.mjs web enable` 热开启本地 Web BFF（`:8443`，HTTPS + WSS，同一端口）。
- 本机开发环境 `pnpm dev` 保持 `127.0.0.1:18080`（Vite 代理）+ `127.0.0.1:18081`（broker 内嵌本地 Web），与生产互不影响。
- Tailnet 控制面由 Headscale（回环）+ `broker net-front` 控制面入口（`127.0.0.1:18443`）+ 反向隧道与 DERP/STUN 中继组成，全部通过 `scripts/install-net.mjs` 幂等编排。

### 7.2 证书与身份信任
- **Zero-Hub 节点身份**：每个节点使用永久 Ed25519 `identity.sign` 私钥签发自签名 X.509 证书，节点间 `:8445` mTLS 由工作区 NS1 公钥目录直验，无中心 CA 单点。
- **本地 Web TLS**：非 loopback 地址监听必须启用 TLS（启用 TLS 时 cookie 自动加 `Secure`）；证书到期前自动续签，收到 SIGHUP 时通过 `setSecureContext` 热加载不断连。
- **防代理劫持**：访问内网或 Tailnet（`100.64.0.0/10`）地址时，安装命令与脚本内所有 `curl` 调用均强制加 `--noproxy '*'` 直连。

### 7.3 新设备接入与修复安装
- 通过 Web「设置 → 工作区与角色」生成一次性入域邀请码 / 配对令牌二维码（`starhive-pair-v1`）、导出成员包（`workspace apply-bundle <member-bundle.json> [--enable-web]`），或经「添加设备」复制入网命令完成接入。
- 安装流程统一先拉取到 staging 目录，经 Ed25519 验签与 SHA-256 校验后再原子切换；重复运行对已入域设备仅做幂等修复（不触碰 `starhive-tmux.service`，不中断运行中会话）。
- 移除设备走成员吊销与前向密钥轮换（`DELETE /api/devices/:id` / `/api/workspace/members/:deviceId/revoke`）。

### 7.4 运行时制品
- `scripts/build-release.mjs` 与 GitHub Release 流水线为各节点平台构建签名三件套：`broker`（内嵌 `web/`）、`runtime`（独立 Node 二进制，不随 broker 热更新，仅在安装/修复时更新并保留 `runtime/node.prev`）与 `launcher`。

### 7.5 服务托管（Linux systemd / macOS LaunchDaemon）
- **Linux tmux**：`starhive-tmux.service`（`Type=simple`，`ExecStart=/usr/bin/tmux -L starhive2 -f <root>/tmux.conf -D`，`tmux.conf` 配置 `exit-empty off` 与 `status off`）。会话进程归属 tmux unit 的 cgroup，**重启 `starhive-broker.service` 不影响会话，停止 `starhive-tmux.service` 会结束该设备全部会话**。
- **Linux broker**：`starhive-broker.service`（`Wants`/`After=starhive-tmux.service`，`Restart=always`、`RestartPreventExitStatus=78`、`KillMode=mixed`）。systemd 托管模式下 broker 所有 tmux 命令加 `-N`，不自行拉起 server；开发模式不加 `-N`。开启 linger 后开机无需登录即自启。
- **macOS**：由系统级 LaunchDaemon 托管（`/Library/LaunchDaemons/com.starhive.{tmux,broker}.plist`，日志位于 `~/Library/Logs/starhive/`，修复安装只重载 broker 不动 tmux）。

### 7.6 工具可用性
- broker 在设备信息中上报 `tools`（按登录 shell 的 PATH 检测 `codex` / `claude` / `opencode` / `agy`）；Web 新会话里不可用的类型置灰提示。

---

## 8. 分布式 Zero-Hub Mesh 架构终态（`mesh.v1`）

自 2026-12-01 完成单轨 Zero-Hub 收敛后，中心化 `packages/gateway` 及旧 Hub 过渡桥接/迁移脚本均已彻底退役；所有设备运行对等 `broker` 节点，核心能力分层如下：

### 8.1 对等节点、mTLS 与本地 Web BFF

- **无中心 CA 的 mTLS 与对等同步**：节点使用永久 Ed25519 `identity.sign` 私钥签发自签名 X.509 证书，`:8445` mTLS `PeerServer` 与 `MtlsPeerPool` 依据工作区 NS1 成员公钥目录直验身份与角色（`root` / `trusted` / `untrusted`），并复用 `workspace.sync` 帧完成 Eager Push、Anti-Entropy 与吊销即时断连。
- **节点数据面与本地 Web**：
  - 访问本机走进程内零拷贝 `LocalPeerSession`（`linkMode: 'local'`），访问域内其他设备走按需建立的 1 跳 mTLS 直连池 `MtlsPeerPool`（`linkMode: 'direct'`）。
  - 本地 Web BFF（`@starhive/web-server`，制品打包自动内嵌 `web/`）支持不重启守护进程、不断开 tmux/PeerServer 的热启停（`current/main.mjs web {enable|disable|status|open}` 或 `GET/PUT /api/devices/:id/web-config`）；认证采用 NS1 单向 `scrypt-v1` 域管理员口令或本机 CLI 签发的 60s 一次性登录票据。

### 8.2 工作区共享状态、成员治理与直连自更新

- **共享配置与加密 Secrets（NS2）**：`WorkspaceAgentConfigService` 将 `AgentConfig` 写入 NS2 `agent.config`，大文本与 Skill 附件走内容寻址 `WorkspaceBlobStore`，密钥以 `secret:<id>` 经 X25519 + AES-256-GCM 密封信封对等同步；任意节点收到变更后在本地解封并原子渲染隔离配置目录。
- **去中心化成员与角色门控**：提供 `/api/workspace/{status,invites,join-requests/:id/approve|reject,members/:deviceId/revoke}` 与 `workspace {status,members,invite,revoke,export-member,apply-bundle}` CLI；写操作严格执行双级信任门控（仅 `root` / `trusted` 可写，授予/吊销 `trusted` 与推进 `ConfigEpoch` 仅限 `root`，`untrusted` 一律返回 `403`）。
- **节点直连自更新**：`BrokerDirectReleaseService` 从 NS2 `release.source` 读取发布源与加密 Token，对接 GitHub Releases API 校验更新；管理节点经 `broker.directUpdate` P2P RPC 触发目标节点直连下载、Ed25519 验签、SHA-256 校验、安全解压与 `exit(75)` 交由 launcher 原子切换。

### 8.3 域内 Tailnet 网络策略（`tailnet-admin` 能力化）

- **能力化下沉与单一事实源**：声明式策略编译器与连通性仿真位于 `@starhive/protocol`（`tailnetPolicyCompiler.ts`）；具备 Headscale 访问能力的 Broker 挂载 `BrokerTailnetPolicyService` 并宣告 `tailnet-admin` 能力，通过 `tailnet.policy.*` P2P RPC 管理策略，发布后同步至 NS2 `tailnet.policy`。
- **防自锁基线与安全门禁**：`scripts/install-net.mjs policy migrate-db` 将 Headscale 迁至 `policy.mode: database`；编译期强制注入只读系统保护基线（4 个保留标签锁定、`mesh-p2p` `:8445`、`admin-guard` `*:*`、`relay-minimal` 仅 `icmp` 等），硬拦截危险子网路由并按活跃节点生成防自锁 `tests` 经 Headscale `check` 预检后才发布，支持漂移检测、历史回滚与连通性仿真。

### 8.4 全仓分层治理与静态守卫

- 全仓 6 包及 `scripts/` 消除全部循环依赖并接入零依赖门禁 `pnpm check:cycles`；`eslint.config.mjs` 强制跨包与包内单向分层规则及生产源码文件 **650 行** 上限。
- `broker/src/chat/adapters/` 复用 `shared/` 公共原语（`pendingQueue`、`jsonRpcTransport`、`parse`/`errors`/`process`/`prompt`），对称拆分 4 大引擎适配器，支持 Antigravity / Codex 子代理异步生命周期跟踪、`<childConvId>:` 工具调用隔离与真实 `transcript.jsonl` 解析。

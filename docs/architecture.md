# starhive 架构设计

本文件是架构事实源。自 Zero-Hub 架构重构完成后，starhive 采用**纯 Zero-Hub 分布式 Mesh 架构**（§8.7）：所有设备均运行对等的 `broker` 进程（`:8445` mTLS PeerServer 直连 + 按需启停的内嵌本地 `@starhive/web-server` Web BFF），中心化 `packages/gateway` 已彻底退役。§1–§7 保留核心协议、热更新、终端/AI 会话与 Tailnet 组网设计基线，§8 记录 Mesh 与 Zero-Hub 终态演进。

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
- `packages/protocol`：纯函数包，按 `schemas/` → `compat/` → `domain/` 分层（zod schema、帧编解码、特性协商、Tailnet 策略编译器与用量计费），提供 subpath exports，不碰 IO。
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
  - 升级：`broker.update{version,sha256}`，事件 `update.progress`/`update.failed`
- 协议版本：gateway 接受一个区间，`hello.protocol` 超出区间时以 `PROTOCOL_UNSUPPORTED` 拒绝，broker 的 launcher 据此判定新版本不可用并回滚。
  升级顺序约定：先升 gateway，再升 broker；gateway 同时兼容 N 和 N-1。

### 连接与 channel 生命周期
- **连接代际**：broker 每次连上分配新的 `connGen`，req、exec、channel 都绑定在当前 gen 上，旧 gen 来的帧直接丢弃。同一 deviceId 新连接到来时踢掉旧连接。
- **channel**：由 gateway 分配 u32 并登记归属（浏览器连接 + 设备 + 会话），每帧都校验归属，不匹配就丢弃并关闭该 channel。
- **浏览器断开**：通知 broker `term.close`，杀掉 pty 里的 attach 客户端，**不杀 tmux session**。
- **broker 断线**：
  - gateway 侧：该 gen 下挂起的 req 以 `BROKER_DISCONNECTED` 失败；exec 标记为 `lost`；channel 以 `term.closed{reason:'broker_offline'}` 关闭。**不做自动重放**。
  - broker 侧：WS 一断就按 pgid 杀掉自己启动的 exec，并关闭全部 pty。
- **Web 自动恢复**：`/ws/ui` 断开后用退避重连。之前打开的终端标签记住 `{deviceId, session}`，在设备重新 online 或 gateway 恢复后自动 `term.open`，并显示「重连中」。
  tmux 自身保留历史，重新 attach 后屏幕可恢复。
- **背压**：
  - ws 的 `bufferedAmount` 上限暂定 4MiB。终端超限时以 `slow_consumer` 关闭；exec 输出超限时截断并标记 truncated。
  - broker 侧 pty 在输出积压时 `pause()`，回落后 `resume()`。
- **在线判定**：超过 15s 没心跳即 offline；重连后用 `session.list` 对账。

### 鉴权
- join token：
  - 32 字节随机数，一次性使用，TTL 1h，库里只存 sha256。
  - 用单条条件 UPDATE 原子消费，影响行数为 0 即拒绝。
  - enroll 成功后返回 `deviceId` + `deviceSecret`，broker 存到 `<root>/state/credentials.json`（0600）。
  - MVP 不做人工审批。
- deviceSecret：库里只存 sha256，比对用 `timingSafeEqual`。broker 连接时带 `Authorization: Bearer <deviceId>.<secret>`。
- 管理员：
  - 令牌来自环境变量或首次启动时生成的 0600 文件。
  - 登录后换成 HttpOnly + SameSite=Strict 的 cookie，12h 过期，服务端保存 session。
  - `/ws/ui` 和所有浏览器发起的写类 API 都校验 Origin 与 Host 一致。设备侧调用的 `/api/enroll`（凭 join token）与 `/ws/broker`（凭 Bearer）没有浏览器 Origin，豁免此项校验。
- 监听：默认 `127.0.0.1:18080`，避开生产端口。非 loopback 地址又没配 TLS 时拒绝启动。下一期加 TLS 只改 listener 层。

## 3. 热加载与热更新（保状态快速重启）

### 目录布局（gateway 和 broker 相同，root 不同）
```
<root>/launcher.mjs            常驻启动器（不随业务版本更新）
<root>/releases/<ver>/         解压后的版本目录（<ver> 本身已含 git 短 sha，如 0.1.0-9952a8a）：main.mjs + node_modules/node-pty（仅 broker）+ web/ 与 rollback-hook.mjs（仅 gateway）+ manifest.json（解包后由外置 manifest 原样写入）
<root>/current  -> releases/…  唯一的符号链接（上一版本记在 state/update-txn.json）
<root>/state/                  sqlite / credentials / trust.json / 管理员令牌 / 制品缓存 / 事务文件 / 升级日志 —— 永远不放进版本目录
```
- gateway 默认 root 为 `~/.local/share/starhive-hub`，broker 为 `~/.local/share/starhive-broker2`，都不与旧部署目录冲突。
- 开发和测试时用隔离的 root。

### 切换事务（oracle 二审 BLOCKER 修订）
- 只保留**一条** `current` 符号链接。上一版本记在事务文件里，不再维护 `previous` 链接，避免两条链接无法整体原子切换。
- 事务文件 `state/update-txn.json` 记录 `{txnId, from, to, phase, gen, startedAt}`，phase 依次为：
  `prepared → switched → confirming → committed | rolling_back → rolled_back | halted`
- 落盘方式：一律写临时文件 → fsync → rename → fsync 目录。
  切链同样是在同目录建临时 symlink 后 rename 覆盖 `current`，再 fsync 目录。
- launcher 每次启动先读事务文件，按 phase 续做：
  - `switched`/`confirming`：视为候选版本未确认，重新进入待确认期。
  - `rolling_back`：把回滚做完。

### launcher（`packages/launcher`，两端共用）
- 以子进程方式运行 `current/main.mjs`，并通过环境变量传入 `STARHIVE_LAUNCH_GEN`。子进程经 IPC 发 `ready{gen}`，**gen 不一致的 ready 一律忽略**。
  - gateway 的 ready 条件：开始监听且 DB 迁移完成。
  - broker 的 ready 条件：WS 已连上且 hello 被接受。
- 子进程以 **75** 退出表示「事务已写到 switched，请立即拉起新的 current」。
- **待确认期 30s**：
  - 超时：先终止候选进程（SIGTERM，5s 后 SIGKILL，按进程组），再回滚。
  - ready 之前崩溃：直接回滚。
  - 收到 ready：phase 写为 `committed`。
- **回滚**：phase 写为 `rolling_back` → 切回 `from` →（gateway）恢复 DB → `rolled_back` → 拉起旧版本。旧版本启动后读到事务结果并上报。
- **halt**：`from` 缺失、回滚后的版本同样在 ready 前失败、或事务文件损坏时，写 `halted`，同时记 `state/update-log.jsonl` 和 stderr 告警，launcher 以非零码退出。**禁止循环回滚**。
- 其他非预期退出（已 committed 的版本运行中崩溃）：指数退避重启，不触发回滚。
- launcher 自身崩溃：由 systemd（下一期写 unit）或 dev 脚本拉起，重启后靠事务文件续做。本期本机联调由 dev 脚本直接启动 launcher。

### 制品与信任链（oracle 二审 BLOCKER 修订）
- **可信发布者 = 构建机**。release 签名私钥 ed25519 放在 `~/.config/starhive-hub/release-signing.key`（0600，不入库），首次 `build:release` 时生成。
  公钥在安装时写入 gateway 和 broker 的 `state/trust.json`。
- `pnpm build:release` 产出三样东西：
  - `dist/starhive-{gateway,broker}-<ver>.tgz`
  - 外置的 `<…>.manifest.json`：字段为 name、version、protocol 区间、tgz 的 sha256、node 范围、platform。
  - `<…>.manifest.sig`：对 manifest 的签名。
  - 版本号取 `package.json` 的 version 加 git 短 sha。
- gateway（上传时）和 broker（下载后）都要：
  1. 先验签名，再验 tgz 的 sha256。
  2. 解压时逐条过滤：拒绝绝对路径、`..`、symlink/hardlink、设备文件和 FIFO，只允许普通文件和目录。
  3. 先解压到 `releases/.staging-<txnId>`，校验完再 rename 成正式目录。
- manifest 不放进 tgz（避免 sha256 自引用），始终外置。
- 上传：`POST /api/artifacts`，JSON 里放 base64 的 tgz、manifest 和签名，整包在内存中处理，上限约 64MiB 二进制。更大的制品要改流式，放到下一期。
- broker 通过 `GET /api/artifacts/broker/<ver>`、`…/manifest`、`…/signature`（设备 Bearer 鉴权）下载。
- **平台隔离**：平台标识为 `linux-x64 | darwin-arm64 | darwin-x64 | any`，由设备 hello 的 `os/arch` 推出；未知平台无可用制品。launcher 是纯 JS，制品可标记为 `any`。
  - 存储：`linux-x64`（含旧制品）沿用 `<root>/state/artifacts/<name>-<version>`；其余平台（`darwin-*`、`any`）放 `<root>/state/artifacts/platforms/<platform>/<name>-<version>`。旧版 gateway 只扫描 `state/artifacts` 的直接子目录，回退到 N-1 时看不到新目录里的 Mac 制品。
  - 选包：broker/gateway/runtime 精确匹配设备平台；launcher 可匹配 `any`，并保留旧 `linux-x64` launcher 对 Linux 设备的兼容。同一版本不同平台可共存，互不覆盖。
  - 下载接口的 `platform` 查询参数可选，缺省 `linux-x64`（兼容旧 install.sh 与旧 broker）。新版 broker 先取 manifest 定版本，再按 version+platform 取 tgz/sig，并在验签后核对 kind/version/platform。
  - `broker.update` 消息体保持 `{updateId, version}` 不变（旧 broker schema 为 strict）；hub 按设备平台选包，设备平台无对应版本时返回 409。

### 升级编排（oracle 二审 MAJOR 修订）
- gateway DB 中 `updates` 表的字段：`updateId, target(gateway|deviceId), from, to, status, createdAt, finishedAt, detail`。
- 互斥与串行化：
  - **每个 target 同一时刻最多一个进行中的升级**。重复点击会返回已有的 updateId，保证幂等。
  - gateway 自升级与任何 broker 升级互斥：有 broker 升级在进行时拒绝 gateway 自升级，反之亦然。
  - 连续升级必须等前一个结束后才能发起。

### gateway 自升级（Web 一键）
1. 验签名、验 sha256、解压到 staging，再 rename 成 `releases/<ver>`。事务 phase 写为 `prepared`。
2. 进入**维护态**：写类 API 返回 503，broker 帧暂存不落库，即停止写 DB。
3. 用 `VACUUM INTO` 生成一致性快照 `state/db.pre-<txnId>.sqlite`，WAL 内容也包含在内。
4. selfcheck：在快照的**副本**上执行 `node releases/<ver>/main.mjs --selfcheck --db <副本>`，检查 manifest、协议区间并试跑迁移，不监听端口。
5. 切链，phase 写为 `switched`，退出码 75。
6. launcher 拉起新版本，新版本跑迁移，ready 后 phase 写为 `committed`，updates 记为 succeeded。
7. 浏览器和 broker 各自自动重连。

回滚：
1. 终止新进程。
2. 删除 `-wal`/`-shm`。
3. 用快照覆盖 DB（同样走 rename）。
4. 切回 `from`。
5. 旧版本启动后把 updates 记为 `rolled_back`。

快照最多保留最近 3 份。

### broker 升级（Web 选设备 + 版本，一键）
1. gateway 写入 updates 行，向 broker 发 `broker.update{updateId,version}`。broker 把 updateId 落到自己的事务文件，phase 为 `prepared`。
2. broker 下载制品，验签名和 sha256，解压。
3. drain：
   - 新的 exec 以 `BROKER_UPDATING` 拒绝。
   - 进行中的 exec 最多等 60s，超时就杀掉。
   - 期间发 `update.progress`。
   - **WS 断线时立即杀掉 exec，优先级高于 drain**。断线不会中止升级本身，只要事务已到 prepared，升级就继续进行。
4. 关闭 pty（tmux session 保留），切链，phase 写为 `switched`，退出码 75。
5. 新版本连上后在 hello 中携带 `{version, update:{updateId,phase,result}}`，gateway 据此对账 updates 行：succeeded、rolled_back 或 halted。
   - broker 离线超过 10 分钟仍未对账的，记为 `unknown`，等它再上线时补记。
- 状态查询：`GET /api/updates/:id` 与 `/api/updates?target=`，Web 轮询或通过 `/ws/ui` 事件推送。

### GitHub Release 同步、Changelog 与每设备独立自动更新（2026-11-25 新增）
- **发布流水线**：`.github/workflows/release.yml` 监听 `master` 分支推送、手动 `v*` tag 推送与 `workflow_dispatch`，内置串行 `concurrency` 防并发竞态；先通过 `scripts/resolve-next-version.mjs` 判断是否需要发版并按 Conventional Commits 自动递增版本号（仅非发版提交、已打 tag 或含 `[skip release]` 时跳过），再跑构建/类型检查/lint/测试，最后在 `ubuntu-22.04` 上通过 `scripts/build-release.mjs --version <ver>`（私钥取自 GitHub Secret `STARHIVE_RELEASE_SIGNING_KEY`）构建并签名全平台制品与 `release-index.json`，经 `scripts/generate-changelog.mjs` 从 `CHANGELOG.md` 提取（缺失时按 Conventional Commits 自动生成）Release Notes，最终以 `--target $GITHUB_SHA` 创建 GitHub Release 与对应 tag。
- **Hub 集中同步与验签**：`GitHubReleaseSyncService`（配置存 `state/release-source.json` 0600，Token 不回显；缓存存 `state/github-releases.json`）定期或按需拉取 GitHub Releases 与 Changelog（支持 HTTP CONNECT 代理、`If-None-Match` 304、跨源 302 重定向自动剥离 `Authorization`），按 Hub 与已注册设备平台集合下载三件套并完整经 `ReleasesHub.uploadArtifact`（ed25519 验签 + sha256 + 严格解包）入库；保留手动上传作为离线兜底。
- **版本比较**：`compareArtifactVersions` 对不同 SemVer 核心三段按数值比较（防止后同步的旧 Release 引发错误降级），对同核心开发/测试后缀回退 `uploadedAt` 比较。
- **独立自动更新开关与编排**：DB Migration v11 在 `devices` 表增加 `auto_update` 列并新增 `gateway_settings` 表，Hub 自身与每台设备各自独立开关自动更新（默认关闭）；`AutoUpdateOrchestrator` 在同步入库、手动上传、开启开关、设备上线及前次更新终态时评估触发，严格遵守「先 Hub 后 Broker」与失败/回滚/halted 版本防循环跳过。
- **REST 接口**：`GET /api/releases/github`、`PUT /api/releases/source`、`POST /api/releases/sync`、`PUT /api/releases/auto-update`（均需管理员鉴权与同源校验）；Web 在设置「版本与更新」与「设备信息」弹窗内展示 Changelog、同步源配置及各自独立的自动更新开关。

### 热加载（不重启即生效）
- gateway 的 Web 静态资源始终从 `current/web` 读取，Vite 构建的文件名带 hash，换版本后刷新页面即为新 UI。
- gateway 配置（`state/config.json` 中的心跳周期、背压上限、在线阈值）：
  - 通过 SIGHUP 或 Web「重载配置」生效，不需要重启。
  - 配置带递增的 `rev`。
- broker 可调参数采用**推送加确认**：gateway 发 `config.update{rev,params}`，broker 应用后回 `config.applied{rev}`。
  - Web 显示每台设备已生效的 rev。
  - hello 时也会补发一次最新 rev。
- 监听地址和端口的变更需要重启，会在界面里注明。

## 4. node-pty
- 实施第 0 步在本机验证 node-pty 能在 Node 22.22 / linux-x64 / glibc 下安装并 spawn 成功（g++/make/python3 已具备），版本锁死。
- 编译产物随 broker 制品一起放在 `node_modules` 里。
- 本期只保证与构建机同平台，跨平台预编译放到下一期。
- 安装失败时退回 tmux control-mode（旧实现可参考 git 历史里的 `packages/node/src/tty`）。


## 5. 验收矩阵
- `pnpm typecheck && pnpm test && pnpm lint` 全绿。
- e2e vitest（真实进程，使用隔离 HOME、root 和 tmux socket）：
  1. 签发 token → enroll → online，metrics 在刷新。
  2. `exec echo hi`：stdout 为 `hi`，exit 为 0；超时可杀。
  3. 新建 shell 会话 → attach → 写入 `echo $((40+2))`，输出中出现 `42`；resize 到 100 列后 `tput cols` 输出 100。
  4. 新建 codex/claude 会话：只断言 tmux session 和进程已存在。
  5. 停 broker：15s 内 offline；重启后自动重连，会话对账一致。
  6. 断线竞态：`sleep 30` 进行中断开 broker，请求以 BROKER_DISCONNECTED 结束，进程组已被杀。
  7. 浏览器断开：tmux session 仍在，重新 attach 能看到旧输出。
  8. 慢消费者：`yes` 刷屏而浏览器不读，channel 以 slow_consumer 关闭，内存不增长。
  9. 安全：token 重用返回 401；错误 secret 被拒；Origin 不匹配被拒；非 loopback 且无 TLS 时拒绝启动。
  10. **broker 热更新**：以 v1→v2 两个制品（版本号盖章不同）测试。
      - 活跃 shell 会话里预先写入标记，升级后会话还在，PID 不变。
      - 终端自动重新 attach，设备上报 v2，升级记录为 succeeded。
      - 升级期间进行中的 exec 被 drain，完成后才切换。
  11. **broker 回滚**：坏制品（启动即退出，或协议号越界）会自动回到 v1，记录为 rolled_back，设备重新 online。
  12. **gateway 热更新**：v1→v2 后 DB 数据（设备、会话记录）完好，broker 和 Web 客户端自动重连，tmux 会话不受影响。
  13. **gateway 回滚**：坏制品（selfcheck 通过但启动后不 ready）会自动回到 v1，DB 快照恢复。
  14. **热加载**：Web「重载配置」修改心跳周期后，5s 内收到 `config.applied{rev}`，心跳间隔随之变化，期间 connGen 不变（无连接重建）。
  15. **故障注入（launcher）**：分别在 prepared / switched / confirming / rolling_back 各阶段 SIGKILL launcher 并重新拉起。
      - 最终状态只能是 committed 或 rolled_back，`current` 链接有效。
      - 回滚版本同样坏时进入 halted 并以非零码退出，不出现循环。
  16. **迁移后回滚**：v2 带新迁移，ready 前崩溃。回滚后 DB 的 schema 版本等于 v1，且 v1 升级前写入的数据全部存在（逐行断言）。
  17. **重复与并发**：同一设备连点两次升级，返回同一个 updateId；broker 升级进行中发起 gateway 自升级返回 409。
  18. **升级中断线**：broker 处于 drain 时切断 WS，exec 被立即杀掉，升级继续完成；重连后 updates 行对账为 succeeded。
  19. **信任链**：签名错误、sha256 不符、tgz 内含 `../x` 或 symlink 的制品都被拒绝，`releases/` 下无残留。
  - 所有时限都写成常量，供测试注入为短值（待确认期 3s、drain 2s），保证用例在 CI 里能稳定跑完。
- 手动验证：`node scripts/dev-local.mjs` 后在浏览器中依次检查设备列表、exec、终端、新建 codex，以及上传 v2 后一键升级 broker 和 gateway。
- 清理检查：测试结束后不残留隔离 tmux socket，系统默认 tmux server 无变化。


## 6. Web（桌面应用风，v2 定稿）

审批记录：2026-11-15 用户否决原型 v1（「不够简单易用美观」：信息太技术化、页面层级多、视觉粗糙、核心操作不直接），同日批准原型 v2（`docs/design/web-v2/prototype-v2.html`，实现完成后按 page-design-flow 删除设计目录，考古走 git 历史）。

定稿语义：
- **只有一个主界面**：左侧「设备 → 会话」树，右侧终端标签页工作区，底部状态栏。设备信息、新会话、添加设备、设置、命令面板都是浮层，Esc 关闭后回到原处。
- **一步到位**：单击会话打开终端（已打开则切过去）；新会话选 Shell / Codex / Claude 后直接创建并打开终端，工作目录按设备记住上次（首次用设备 home）。
- **去技术化**：界面只用人话，内部字段（connGen、configRev、phase、updateId、协议区间、指纹）不上界面；版本等信息收进设备信息浮层。会话显示名由前端推算为「类型 · 目录名」。
- **状态要轻**：离线设备行变灰并显示「离线 · N 分钟前」；终端断线时标签上出现小圆点，终端上方显示细提示，恢复后自动消失；只有需要用户动手时才给按钮（重新连接 / 关闭标签 / 重试 / 处理指引）。
- **收起的能力**：一次性命令放在默认隐藏的底部面板；设备更新只在设备行显示「↑」，点一下即可更新；gateway 自身更新、上传新版本、可热加载配置都放在设置窗口。不提供批量更新。
- **快捷键**：⌘K/Ctrl+K（另备 F1）命令面板、⌥T 新会话、⌥W 关标签、⌥B 侧栏开关（避开浏览器占用的 ⌘T/⌘W）。
- 关闭标签只发 `term.close`，不结束会话；「结束会话」走 `DELETE`，并需要二次确认。写操作一律不自动重放。

为 v2 补的接口（向后兼容）：`GET /api/gateway`（运行版本、协议、启动时间、可用更新）；`DeviceSummary.home`、`DeviceSummary.updateAvailable`（服务端判定）；`hello.home`；`resume` 响应的 `failedTerminals`（带失败原因）。

### 6.1 项目工作区（2026-11-20 批准，覆盖上文与之冲突的「标签页」语义）

审批记录：2026-11-20 用户批准项目工作区原型 v3（项目工作区布局 + 整屏浅色）；实现完成后原型与 DESIGN 已按 page-design-flow 删除，定稿语义即本节。

- **项目 = 设备 + 文件夹绝对路径**，列表存 gateway 状态库 `projects` 表：`GET/POST/DELETE /api/projects`（添加幂等，删除只解除归属、不结束会话），增删后经 `/ws/ui` 推送全量 `projects` 事件；删除设备同事务级联。旧 hub 无此路由时 Web 视为「不支持」，不迁移、不当作零项目。
- **主界面**：去掉顶部标签栏。侧栏只列「设备 → 项目」，另有「发现项目」建议、「其他会话」与「本地未保存」分组；项目内为对话列 | 文件树 | 编辑器，底部终端横跨后两者。会话按工作目录在同设备内取最深项目归属。
- **数据分层**：hub 决定有哪些项目；浏览器决定本窗口看什么（每个项目的现场按项目分键存 localStorage，当前选中存 sessionStorage）；设备 tmux 决定哪些会话还活着。未保存的文本不随远端移除项目而丢失。
- **终端**：只为正在显示的终端建立通道；切走只发 `term.close`。连接与每次 attach 带代次，迟到响应不得接管新连接。
- **快捷键**：⌥1–9 切项目、⌥L 对话列、⌥I 对话输入、⌥E 文件树、⌥J（项目内）底部终端／（项目外）运行命令、⌥T 新终端、⌥W 按焦点收起终端或关闭文件、⌥B 侧栏。
- **外观**：默认整屏浅色（编辑器、终端同色系），设置里可选深色或跟随系统；终端开启最低对比度 4.5。
- **对话**：图形对话（Phase C）已上线，按设备与 host 能力协商渐进增强。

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
- **Broker 侧远端凭据与 SCM 能力**：GitHub 与自托管 GitLab Personal Access Token 仅保存在各设备 Broker 的 `<root>/state/scm-secrets.json`（文件权限 `0600`），Gateway 与 Web 绝不落盘或回显明文令牌，并全链路脱敏（`redactSecrets`）及在 `/ws/ui` 透传层统一遮蔽；`git.fetch` / `git.push` 通过临时一次性 `GIT_ASKPASS` 脚本注入认证并遵循账号代理策略（`auto` / `direct` / `proxy`），显式拒绝向 `main`/`master` 等保护分支强推；支持 `scm.account.*`（含多在线设备同步配置）、`scm.project.*` 与 `scm.prCreate`。
- **分支 CI 自动监控与修复闭环**：Broker 侧 `TaskMonitor` 对开启 `ciMonitorEnabled` 的活跃 Task 实施自适应轮询（存在进行中 Check 或刚刚触发 Push/CreatePR 时 `20s`，有打开 PR/MR 时 `60s`，其余无 PR 场景 `5min`，并发上限 `3`，支持 HTTP ETag `If-None-Match` 304 缓存复用与 403/429 `rateLimitedUntil` 限流退避），状态变化经 `task.remoteStatus` 推送至前端，并在 `TaskContextBar`、`TaskChecksPopover` 与 `ScmView` 实时联动；点击「让 Agent 修复 CI」可通过 `task.failedCheckLog` 拉取脱敏并截取尾部的失败日志上下文，一键回填到当前 Task 对话输入区。

### 6.4 Agent 插件化管理、内置 Skill/统一 AGENTS.md 声明式投递与自动热更新（2026-11-26 批准，`agentConfig.v4` 定稿）

审批记录：2026-11-26 用户批准 Agent 管理插件化、内置 Skill / 统一 `AGENTS.md` 声明式投递、Subagents 归属各 Agent 插件独立设计以及 Agent 版本自动热更新下发方案与交互原型（`docs/design/agent-plugins/prototype.html`）；全栈实现与 Playwright 真机截图验收完成后，设计目录已按 page-design-flow 删除，定稿协议细节见 `packages/protocol/README.md` §`agentConfig.v4`。

- **三层统一插件注册表**：
  - `@starhive/protocol`（`agentPlugins/`）：以 `AgentPluginDescriptor` 声明每个已注册 Agent 插件（`claude` / `codex` / `opencode` / `agy`）的运行形态（`managed` / `system`）、包安装信息、统一指令投递契约（`file` vs `runtime-append`）、内置 Skill 适配提示（`builtinSkillAdapter`）、Skills/MCP/Subagents 能力矩阵与兼容性判定。新增 Agent 只需按统一契约注册插件并实现对应适配器。
  - `@starhive/broker`（`agentPlugins/`）：`BrokerAgentPlugin` 封装各自配置目录渲染（`renderConfigFiles`）、运行时统一指令合成（`composeRuntimeInstructions`）、订阅登录探测与对话适配器工厂，解耦原有硬编码 `render.ts` 与 `manager.ts`。
  - `@starhive/web`（`components/agent/plugins/`）：`WebAgentPlugin` 挂载每个插件的专属扩展区与独立 Subagents 面板。
- **内置 Skills 与统一 `AGENTS.md` 声明式投递**：
  - 统一 `AGENTS.md` 作为单一事实源支持所有已注册插件（含 Antigravity `byEngine.agy.append`）的专属追加正文与按插件实时生效预览。
  - 系统内置 Skills（`starhive-plan`、`starhive-cross-task`、`starhive-task-delivery`、`starhive-prompt-slimming`）保留托管只读正文，支持全局、设备与按插件启停（`builtinSkills` 与 `deviceOverrides[deviceId]['builtinSkill:<id>']`），并通过 `renderSystemSkillBrief(skill, plugin)` 按各插件契约生成指令引导。
- **Agents 主从工作台与独立 Subagents**：
  - 左栏分组收拢为「接入与插件」（`Provider`、`Agents`）、「统一规范与能力」（`统一 AGENTS.md`、`Skills`、`MCP 服务`）、「用量统计」（`用量与费用`）。
  - `Subagents` 从共享左栏移入每个 Agent 插件详情内独立设计：Claude（Markdown + 工具白名单）、Codex（纯 TOML，不暴露工具权限限制）、OpenCode（原生与 `oh-my-opencode-slim` 角色编排融合）、Antigravity（原生自管，不展示 Subagents 标签页）。
- **Agent 版本自动热更新并下发**：
  - `EngineAutoUpdater` 在 Gateway 侧按 `engineAutoUpdate`（全局默认开关、检查周期与按插件覆盖策略）定时检查 npm 最新版或触发系统引擎 `agy update`，仅执行 SemVer 升级并自动跳过已知失败版本防循环；解析三平台 sha512 锁定表后通过现有 `engines.ensure` / `engines.updateSystem` 通道平滑下发至在线及新上线设备，进行中的对话不受影响。

## 7. 部署：TLS、内网开放、设备安装与 systemd（第二期）

设计约定：启用私有 CA TLS 并对内网/Tailnet 开放；gateway 与 broker 通过 systemd user unit 托管（macOS 使用 LaunchDaemon）。

### 7.1 拓扑与端口
- gateway（hub）运行在中心宿主机（`hub-node`），监听 `https://192.0.2.10:8443`（HTTPS + WSS，同一端口）。内网/Tailnet 其他机器用浏览器访问这个地址。
- 本机开发环境 `pnpm dev` 保持 `127.0.0.1:18080` 明文，与生产互不影响。
- 设备：各工作节点安装 broker；hub 宿主机自身也可安装一个 broker 作为设备，便于在同一台机器上直接开启会话。

### 7.2 证书：gateway 自管私有 CA
- `starhive-gateway tls init --san 192.0.2.10 [--san …]` 调用系统 `openssl` 生成私有 CA 和服务器证书，放在 `<hub>/state/tls/`：
  - CA：私钥 0600，有效期 10 年。
  - 服务器证书：SAN 包含 `192.0.2.10`、`127.0.0.1`、`localhost` 和配置的名字，有效期 397 天，**续签复用同一把服务器私钥**（公钥固定，便于钉扎）。
  - 启动时检查，剩余不足 30 天自动续签；SIGHUP 时热加载证书。
- 监听规则不变：非 loopback 必须有 TLS。启用 TLS 时 cookie 加 `Secure`。
- 浏览器信任：`GET /ca.crt` 公开下载 CA，设置页给出 CA 指纹和安装说明。装一次 CA 之后不再有警告；不装也能用，只是浏览器会提示风险。

### 7.3 设备首次接入（钉扎引导，无需预先信任 CA）
- Web「添加设备」给出一行命令：
  `curl -fsSk --pinnedpubkey 'sha256//<服务器公钥哈希>' https://192.0.2.10:8443/install.sh | sh -s -- --token <一次性令牌>`
  - `--pinnedpubkey` 钉住服务器公钥，所以下载到的 install.sh 是可信的，不怕中间人。
- install.sh 由 gateway 动态生成，内嵌 CA 证书 PEM、release 签名公钥，以及固定的 gateway 地址。之后所有请求都用 `--cacert` 做正常校验，按以下步骤执行：
  1. 检查平台（仅 linux-x64）、curl、openssl、tmux。
  2. 下载 runtime（Node 单文件）、launcher、最新 broker 制品（tgz + manifest + sig）。下载接口凭 join token 鉴权，**不消耗**令牌。
  3. 用 openssl 验 ed25519 签名，用 sha256sum 比对 manifest。
  4. 安装到 `~/.local/share/starhive-broker2/{runtime/node, launcher.mjs, releases/<ver>, current, state/trust.json, state/gateway-ca.pem}`。
  5. 运行 `node current/main.mjs enroll --gateway https://… --token … --ca <pem>`，此时消耗令牌。
  6. 写入 systemd unit，然后 `daemon-reload` 并 `enable --now`。
  7. 输出「已接入：<hostname>」。
- 重复运行：已有凭据时跳过 enroll，只修复安装（覆盖 runtime/launcher/unit），整个过程幂等。
- broker 连接 gateway：`wss://`，`ca` 取 `state/gateway-ca.pem`，严格校验证书。

### 7.4 运行时制品
- `build-release` 新增 runtime 制品 `starhive-runtime-node-<nodeVersion>-linux-x64.tgz`，内容是构建机上 `/usr/bin/node` 的实体拷贝（只依赖 libc/libstdc++ 等系统库），同样签名。
- runtime 不随 broker 热更新，只在 install.sh 重跑时更新。
- 设备侧 launcher 与 broker 都由 `<root>/runtime/node` 运行；hub 侧用系统 node。

### 7.5 systemd user unit
- **hub**：`starhive-hub.service`
  - `ExecStart=/usr/bin/node %h/.local/share/starhive-hub/launcher.mjs --root %h/.local/share/starhive-hub -- --host 192.0.2.10 --port 8443`
  - `Restart=always`、`RestartSec=5`（开机时虚拟网卡地址可能还没就绪，靠重试等它出现）。
  - launcher halted 时用专用退出码 **78**，配 `RestartPreventExitStatus=78`，避免无意义的重启循环。
  - `KillMode=mixed`、`TimeoutStopSec=30`、`UMask=0077`、`NoNewPrivileges=true`。
- **设备侧 tmux**：`starhive-tmux.service`
  - `Type=forking`
  - `ExecStart=/usr/bin/tmux -L starhive2 -f /dev/null start-server ; set -g exit-empty off ; set -g status off`
  - `ExecStop=tmux -L starhive2 kill-server`
  - 会话进程归属 tmux unit 的 cgroup。**重启 broker unit 不会杀掉会话**；停 tmux unit 才会结束全部会话。
- **设备侧 broker**：`starhive-broker.service`
  - `Wants`/`After=starhive-tmux.service`
  - `ExecStart=%h/.local/share/starhive-broker2/runtime/node %h/.local/share/starhive-broker2/launcher.mjs --root … -- run --tmux-socket starhive2`
  - `Restart=always`、`RestartPreventExitStatus=78`、`KillMode=mixed`
- 两台机器 linger 均已开启，开机后无需登录即自启。

### 7.6 工具可用性
- broker 的 hello 携带 `tools: {codex: bool, claude: bool}`（`command -v` 检测，PATH 取登录 shell 的）。
- Web 新会话里不可用的类型置灰，提示「这台设备上没有安装 Claude」。

### 7.7 生产安装
- `scripts/install-hub.mjs`：在 hub 机器上构建并签名制品，安装 launcher、gateway release、tls init、trust，上传 broker 与 runtime 制品，写入 hub unit 并 `enable --now`。整个过程幂等。
- 打印 Web 地址、管理员令牌文件路径（不打印内容）和 CA 指纹。

### 7.8 评审修订（oracle，2026-11-15，以下内容覆盖 7.2–7.5 中冲突的部分）
- **tmux unit**（原 BLOCKER）：
  - 不再用 `start-server ; set …` 命令链，因为 systemd 会把 `;` 拆成多条命令。改为 `Type=simple`，`ExecStart=/usr/bin/tmux -L starhive2 -f <root>/tmux.conf -D`，由前台托管。
  - `tmux.conf` 由安装器写入，内容为 `set -g exit-empty off`、`set -g status off`。
  - broker 在 systemd 托管模式（`run --tmux-managed`）下所有 tmux 命令加 `-N`，绝不自行拉起 server。server 不在时，新建会话返回人话错误「终端服务未运行，正在恢复」，并按退避重试检测。
  - 开发模式（`pnpm dev`）不加 `-N`，保持现状。
- **安装可恢复**：
  - install.sh 先检查 `state/credentials.json`。凭据已存在时，用设备 Bearer 鉴权下载并修复安装，不再需要令牌，也不重复 enroll。
  - 令牌已被消耗但安装失败时，需要在 Web 重新生成命令。
  - runtime、launcher、release 都先下载到 staging，校验通过后再原子切换；runtime 额外保留上一版 `runtime/node.prev`。
  - Web 设备信息里新增「移除设备」（二次确认）。对应接口 `DELETE /api/devices/:id`，会吊销凭据并断开连接，用于清理半途失败留下的孤儿设备。
- **令牌暴露**：
  - 安装命令改为 `curl -fsSk --noproxy '*' --pinnedpubkey 'sha256//…' https://192.0.2.10:8443/i/<token> | sh`。gateway 按令牌生成脚本，sh 不带参数，令牌只出现在 URL 里。
  - 设备可能设置了 `https_proxy` 而未覆盖内网网段：安装命令与脚本内所有 curl 调用都加 `--noproxy '*'`，直连 gateway（钉扎与 CA 校验针对直连）。
  - 脚本通过 stdin 把令牌传给 `enroll --token-stdin`，不出现在进程参数中。
  - 令牌一次性使用、1 小时过期、enroll 后即作废。
  - 插值内容只允许白名单字符（令牌 `[A-Za-z0-9_-]`，地址取配置值并校验），常量一律放在单引号 heredoc 里，并补注入测试。
- **证书续签**：
  - 每天检查一次，剩余不足 30 天时续签。生成新证书后原子替换文件，再用 `setSecureContext` 热加载，连接不中断。
  - launcher 收到 SIGHUP 时转发给子进程。
  - CA 私钥单独放在 `~/.config/starhive-hub/ca/`（0700/0600），不放进 hub state。这和 hub 是同一账户，是已知风险，在这里明确说明。
  - CA 失陷或需要换钥时：执行 `tls rotate-ca`，然后在每台设备上重新运行安装命令（用设备鉴权的修复路径）。
- **broker 的所有 https 请求**（enroll、制品下载、热更新下载）都用 `state/gateway-ca.pem` 严格校验。
- 只换叶子证书、CA 不变时，已接入的 broker 无需任何操作。IP 地址不适用 HSTS，不加。

---

## 8. 分布式 Mesh 架构（`mesh.v1`）

2026-11-25 起引入 `mesh.v1` 分布式能力：保留轻量级 Domain Authority（运行于现有 `gateway` 进程内）负责身份签发与成员目录，数据面由设备间直连承载，每个入域节点均可按需热启停本地 Web 服务。

### 8.1 控制面与数据面职责划分

- **Domain Authority（控制面，低频）**
  - 私有 CA 签发/续签 30 天设备 mTLS 证书（`POST /api/certs/bootstrap`、`POST /api/certs/renew`，强制绑定 `URI:spiffe://starhive/device/<deviceId>` 与 `serverAuth,clientAuth`，忽略 CSR 扩展防伪造）。
  - 使用独立 Ed25519 密钥（`<root>/state/authority/authority.key`）签发单调递增 `epoch` 的 `SignedPeerDirectory`（`GET /api/directory` + 控制面事件 `directory.sync`），内含在线节点地址、`revoked` 吊销表与管理员口令单向 `scrypt-v1` 校验器（绝不广播明文令牌）。
  - 仍是全局 `AgentConfig`/Secrets、一次性入域码、设备吊销与签名制品仓库的唯一写入口。
- **Device Node（数据面，P2P 直连）**
  - 每个节点默认监听 mTLS Peer 服务（`:8445`，`requestCert: true, rejectUnauthorized: true`，强制核验对端证书 SPIFFE URI 与吊销表，支持多并发隔离 `PeerSession` 共享单例 `DeviceRuntime`）。
  - 节点本地持久化自身项目清单（`<root>/state/projects.json`）与用量账本（`<root>/state/usage-ledger.jsonl`）；Tailnet ACL 放行 `tag:starhive-device -> tag:starhive-device:8445, tag:starhive-hub:8445`。
  - 节点可按需开启本地 Web BFF（`@starhive/web-server`，默认关闭，监听 `127.0.0.1:8443` 或 Tailnet IP）：
    - 访问本机设备走进程内零拷贝 `LocalPeerSession`（`linkMode: 'local'`）；
    - 访问域内其他设备走按需建立的 1 跳 mTLS 直连池 `MtlsPeerPool`（`linkMode: 'direct'`，强制校验对端证书 SPIFFE URI 等于目标 `deviceId`）；
    - Authority 临时离线时，本地 Web 凭缓存的 `directory.json` 与 `scrypt-v1` 校验器仍可正常登录并直连全部在线节点，仅全局管理写操作降级返回 `503 AUTHORITY_OFFLINE`。

### 8.2 本地 Web 热启停与认证

- **认证**：浏览器访问任意节点本地 Web 均使用统一域管理员口令（本地 `scrypt-v1` 校验，在线时同步向 Authority 换取独立管理员 Cookie 隔离权限，防止节点证书提权），或使用本机 CLI 生成 60 秒一次性登录链接。
- **热启停（不重启守护进程、不断 tmux / PeerServer）**：
  - CLI（经 `<root>/state/control.sock` `0600`）：
    - `current/main.mjs web enable [--bind loopback|tailnet] [--port 8443]`
    - `current/main.mjs web disable`
    - `current/main.mjs web status`
    - `current/main.mjs web open`（签发 `https://127.0.0.1:8443/#login_ticket=<60s单次票据>`）
  - 远程 API / Web UI：`GET / PUT /api/devices/:id/web-config`（经 `node.webConfig.get|set` RPC），设备信息弹窗可直接切换。
- **制品内嵌**：`scripts/build-release.mjs` 打包 `broker` 时自动内嵌 `packages/web/dist` 至 `web/` 目录，滚动升级 broker 即可具备本地 Web 能力。

### 8.3 域内 Tailnet 网络策略与设备接口管理（2026-11-27 批准定稿）

审批记录：2026-11-27 用户批准域内 Tailnet 网络策略管理工作台交互原型（原 `docs/design/tailnet-policy/prototype.html`），确认边界为「零公网暴露、仅管理入域设备、默认最小权限、同步收敛中继权限」；全栈实现与 Playwright 真机截图验收完成后，设计目录已按 `page-design-flow` 清理，定稿语义如下：

- **Headscale 控制面与权限收敛**：
  - `scripts/install-net.mjs policy migrate-db` 支持将现有 Headscale 从 `policy.mode: file` 幂等迁移至 `policy.mode: database`（自动备份原 `acl.json`、切换 `config.yaml`、重启 headscale 并经 `checkPolicy` + `setPolicy` 导入数据库）。
  - `renderAcl` 与 `TailnetPolicyService` 统一将 `tag:starhive-relay` 收敛为 `proto: "icmp"` 最小可见性规则（满足 `derper --verify-clients` 节点识别，阻止中继访问任意内网 TCP/UDP 业务端口）。
- **单一事实源、防自锁基线与四道安全门禁**：
  - Gateway SQLite（Migration v14 `tailnet_policy_revisions`）保存结构化意图模型（`@starhive/protocol` `TailnetPolicyModel`）、编译产物快照、SHA-256 指纹与审计摘要；分布式本地 Web 通过 `MtlsAuthorityBridge` 代理 `/api/tailnet/*`，Hub 保持唯一写入口。
  - 编译期强制注入只读系统保护基线（4 个系统身份标签锁定、`device -> hub:8443`、`device -> device/hub:8445`、`admin -> *:*`、`hub -> device:*`、`hub -> relay:10808`、`relay` ICMP 最小可见性），静态硬拦截与 `100.64.0.0/10` / `127.0.0.0/8` / `169.254.0.0/16` 等冲突的危险子网路由，并按活跃节点自动生成防自锁 `tests` 断言经 Headscale `POST /api/v1/policy/check` 预检后才执行 `PUT /api/v1/policy`、同步节点 `tags`（保留系统标签）与 `approved_routes`。
  - 支持外部策略漂移检测（SHA-256 对比）、任意历史版本一键回滚及实时连通性仿真查询。
- **Web 工作台与就地入口**：
  - 主侧栏底部与设置页提供「网络策略」入口（独立懒加载 `NetworkPolicyView`），包含「设备与接口」「角色标签」「访问规则与基线」「子网与出口节点」「连通性测试」「编译预览与高级（Raw Append）」「发布历史」7 个子分区与底部草稿聚合发布流；兼容 Headscale `file` 只读模式降级横幅与迁移命令复制。
  - `DeviceInfoDialog` 展示该设备的域内接口暴露与待审批路由摘要，并支持一键直达对应设备的策略详情。

### 8.4 Zero-Hub 运行时接入与 `tailnet-admin` 能力化去 Hub（Phase 2A，2026-11-27）

- **无中心 CA 的 mTLS 与 Zero-Hub 独立运行**：
  - `packages/broker/src/workspace/runtime.ts` 与 `tls.ts` 将 `WorkspaceStore` / `WorkspaceSyncEngine` 正式接入 Broker 运行时；节点用永久 Ed25519 `identity.sign` 私钥签发自签名 X.509 证书，`PeerServer` 与 `MtlsPeerPool` 支持 Zero-Hub NS1 公钥直验与传统私有 CA 证书双模认证，并在现有 `:8445 /ws/peer` 上双向复用 `workspace.sync` 帧完成实时 Eager Push、周期性 Anti-Entropy 与吊销即时断连。
  - `createBroker` 与 `starhive-broker run --zero-hub` 支持在无 `credentials.json` / `gatewayUrl` 环境下纯 Zero-Hub 独立启动，`LocalWebService` 由 NS1 `webAuth` 与 NS1+NS4 目录直接驱动；新增 `starhive-broker workspace init|status|invite|members|revoke` CLI 与 `control.sock` 热控制命令。
- **Tailnet（Headscale）能力化下沉与管理角色强校验**：
  - 声明式策略编译器与连通性仿真抽离至 `@starhive/protocol`（`tailnetPolicyCompiler.ts`）供 `broker` 与过渡期 `gateway` 共用；任意可访问 Headscale 的普通 Broker 挂载 `BrokerTailnetPolicyService` 并宣告 `tailnet-admin` 能力，提供 `tailnet.policy.*` P2P RPC。
  - `@starhive/web-server` 收到 `/api/tailnet/policy*` 时优先经 `PeerRouter` 直调本机或在线 `tailnet-admin` 节点（仅集群无该能力节点时回退旧 `AuthorityBridge`）。
  - **严格双级信任权限门控**：`GET /api/gateway` 暴露当前节点的 `workspace.role` / `canWrite`；仅 `root` / `trusted` 管理角色节点允许执行策略发布与回滚（在 Web UI、Web BFF 与 `tailnet-admin` 执行器三层同时强制拦截 `untrusted` 写请求），发布成功后将策略模型写入 Workspace NS2 `tailnet.policy` 供全网对等同步。
  - Web「网络策略」取消「控制面 Hub」独立设备分组，所有工作区设备平等展示，弱化底层组网协调节点的中心化感知。

### 8.5 剩余控制面能力迁离 Hub（Phase 2B，2026-11-27）

- **Zero-Hub `AgentConfig` 与加密密钥对等同步**：
  - 新增 `WorkspaceAgentConfigService`（`packages/broker/src/workspace/agentConfigService.ts`），将 `AgentConfig` 写入 Workspace NS2 `agent.config`，大文本与 Skill 附件直接复用内容寻址 `WorkspaceBlobStore`（`AgentConfigManager.requestBlob` 优先直读本机 `WorkspaceBlobStore`，脱离中心 Hub `agentConfig.blobGet`），密钥统一以 `secret:<id>` 单向 X25519 + AES-256-GCM 密封信封同步。
  - 任意节点通过 `:8445` 收到 NS2 变更或完成启动后，自动在本地解封密钥并调用 `AgentConfigManager.apply` 原子渲染隔离配置目录，完全脱离 Hub 推送。
  - 所有写接口（`PUT /api/agent-config`、`PUT/DELETE /api/agent-config/secrets/:id`、`POST /api/agent-config/skills/:id/files`）严格门控管理角色（仅 `root` / `trusted` 可写，`untrusted` 返回 `403` 且前端 `AgentConfigView` 自动切换只读）。
- **去中心化工作区成员、角色与配对审批（REST + Web UI）**：
  - `@starhive/protocol`（`workspaceRest.ts`）与 `@starhive/web-server`（`workspaceRoutes.ts`）提供 `/api/workspace/status`、`/api/workspace/invites`、`/api/workspace/join-requests/:id/approve|reject`、`/api/workspace/members/:deviceId/revoke` 及 Zero-Hub 模式 `DELETE /api/devices/:id`（映射为成员吊销与前向密钥轮换）。
  - Web 设置页新增「工作区与角色」面板（`SettingsWorkspacePane`），支持展示当前节点角色与权威纪元、生成一次性入域邀请码、核对 6 位 SAS 验证码审批工作节点或 Trusted 管理员（授予/吊销管理角色仅限 Root）、吊销成员，并在 `untrusted` 节点自动呈现只读门禁。
- **节点直连 GitHub Releases 检查与 Ed25519 验签自更新**：
  - 新增 `BrokerDirectReleaseService`（`packages/broker/src/releases/directReleaseService.ts`），发布源配置存于 NS2 `release.source`（访问令牌走 NS2 加密 `secret:release.github_token`），直接对接 GitHub Releases API 拉取签名三件套元信息并计算节点 `updateAvailable`。
  - 扩展 `broker.directUpdate` P2P RPC 与 `Updater.startDirect`，管理节点经 `POST /api/updates` 触发目标设备直连下载、Ed25519 验签、SHA-256 校验、严格解压与 `exit(75)` 交由 launcher 原子切换重启，目标侧 `PeerSession` 强制校验发起方为 `root` / `trusted` 管理角色。

### 8.6 旧集群平滑迁移至 Zero-Hub 与 Hub 退役（Phase 3，2026-11-27）

- **无损状态迁移引擎（`packages/broker/src/workspace/migration.ts`）**：
  - `migrateHubToZeroHub` 只读解析旧 Hub `state/`（`gateway.db`、`admin-token` / `admin-auth-verifier.json`、`agent-config.json`、`agent-secrets.json`、`agent-blobs/`、`release-source.json`、`trust.json`、`headscale-api-key`），完整保留原有 `deviceId` 与 Web 登录口令：
    - 将 `AgentConfig`、加密 Secrets、Blobs、最新 `tailnet_policy_revisions`、`release-source`（含加密 Token）与设备 `auto_update` 开关一次性写入 Root Workspace NS2 与 `WorkspaceBlobStore`；
    - 将 `headscale-api-key` 从 `~/.local/share/starhive-hub/state/` 解耦迁至 `~/.local/share/starhive-net/headscale-api-key` 并写入 `state/tailnet-provider.json`，彻底切断 `tailnet-admin` 对旧 Hub 目录的依赖；
    - 为集群其余未吊销设备按指定角色（`trusted` / `untrusted`）预签发永久身份、自动 Re-wrap 加密 Secrets 并输出 `0600` 自包含成员迁移包（`member-bundle-<deviceId>.json`）；24 词恢复短语独立落盘至 `state/workspace/recovery-phrase.txt`（`0600`，不打印明文）。
  - Broker CLI 新增 `workspace apply-bundle <bundle.json> [--force] [--enable-web]` 与 `workspace export-member <deviceId> --out <file> [--role trusted|untrusted]`，支持 Linux / macOS / Windows 节点跨平台一键入域。
- **生产滚动切换、退役与一键回滚（`scripts/migrate-to-zero-hub.mjs`）**：
  - 所有子命令均支持 `--dry-run` 预演，且严格不触碰 `starhive-tmux.service`（会话 0 中断）：
    1. `migrate`：构建 Root Workspace 与各成员迁移包（保持双模过渡，不中断现有服务）；
    2. `apply-bundle`（或远端 `current/main.mjs workspace apply-bundle`）：向其他设备导入迁移包；
    3. `switch-broker`：备份原 `starhive-broker.service` 与 `credentials.json` 至 `state/legacy-hub-backup/`，为 `ExecStart` 幂等注入 `--zero-hub` 并仅重启 `starhive-broker.service`；
    4. `retire-hub`：校验四道安全门禁（Workspace 快照就绪、Broker 已切换 `--zero-hub` 且 `active`、Headscale 密钥已独立迁出）后停用并禁用 `starhive-hub.service`（保留 `starhive-headscale`、`starhive-net-front`、`starhive-net-tunnel@*` 与 `starhive-tmux`），并保留旧 `state/` 供随时回滚；
    5. `rollback-hub`：应急恢复原 `starhive-broker.service` 与 `credentials.json` 并重新启用 `starhive-hub.service`。

### 8.7 终态收敛：彻底退役 `packages/gateway` 与全仓分层治理（2026-12-01）

- **单轨 Zero-Hub 架构落地**：
  - 彻底删除过渡期中心包 `packages/gateway/`、旧 Hub 安装/迁移脚本（`scripts/install-hub.mjs`、`scripts/migrate-to-zero-hub.mjs`）及 `broker` / `web-server` 中的旧 Hub 双轨桥接代码（`MtlsAuthorityBridge`、`MeshCertManager`、`workspace/migration.ts`）。
  - `controlFront.ts`（`net-front` 控制面入口）迁入 `packages/broker/src/tailnet/` 并通过 `broker` CLI `net-front` 子命令运行；`scripts/net/*` 独立为纯 ESM 模块，不再引用已退役的 `gateway` 源码。
  - `scripts/dev-local.mjs` 切换为纯 Zero-Hub 本地启动（单 `broker` + 内嵌 `@starhive/web-server` + Vite 代理）。
- **`@starhive/web-server` 模块化与协议补齐**：
  - 拆分为 `http/`（LRU 静态资源缓存、压缩、`MultiHostListener` 退避重试）、`auth/`（`scrypt-v1` + 签名 Cookie）、`ui/`（完整 6 项特性门控、channel 防碰撞与断连清理的 `UiHub`）、`routes/`（设备、Tailnet、Workspace 控制器），并补齐单元测试。
- **全仓分层治理与静态守卫**：
  - 全仓 6 包及 `scripts/` 消除全部循环依赖并接入零依赖门禁 `pnpm check:cycles`（`scripts/check-cycles.mjs`）；
  - `eslint.config.mjs` 强化跨包与包内单向分层规则，并将所有生产源码文件上限收紧至 **650 行**；
  - `broker/src/chat/adapters/` 激活 `shared/` 公共原语（`pendingQueue`、`jsonRpcTransport`、`parse`/`errors`/`process`/`prompt`），对称拆分 4 大引擎适配器，并补齐 Antigravity / Codex 子代理异步生命周期跟踪、`<childConvId>:` 工具调用隔离与真实 `transcript.jsonl` 解析。

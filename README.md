# Starhive

面向多机研发与多 AI Agent 协作的分布式远程工作台。

Starhive 在统一的桌面风格 Web 界面中整合了多设备管理、持久化终端、AI Agent 图形化对话与配置中心、并行 Git Worktree Task / SCM / CI 闭环，以及基于 mTLS 的分布式 Mesh / Zero-Hub 对等同步能力，并支持全链路签名校验的保状态热更新。

- **技术栈**：Node.js `>= 22.22.0` · TypeScript · React 18 + Vite · Monaco Editor · xterm.js · `node:sqlite` · `node-pty` · `pnpm` Monorepo
- **支持平台**：Linux (`linux-x64`) · macOS (`darwin-arm64` / `darwin-x64`)
- **许可证**：MIT

---

## 核心特性

### 1. 桌面风项目工作区
- **单屏一体化布局**：左侧「设备 → 项目 / Task / 会话」导航树，右侧集成图形对话列、文件树、Monaco 代码编辑器与底部多标签 `xterm.js` 终端。
- **高效交互体验**：默认浅色外观（支持深色与跟随系统）、文件树与预览区文件下载、Markdown / HTML 一键导出 PDF、全局快捷键与命令面板（`⌘K` / `Ctrl+K`）。
- **持久化终端与远程执行**：设备侧使用独立 `tmux` socket（`-L starhive2`）与 `node-pty` 托管会话；关闭浏览器标签、网络闪断或重启/升级 Broker 均不中断会话，重连后自动恢复终端现场。

### 2. 多引擎 AI Agent 插件化与统一管理
- **多引擎统一接入**：通过统一插件体系原生集成 **Antigravity (`agy`)**、**Claude Code**、**Codex**、**OpenCode**，支持统一 Web 登录与按设备独立启用/停用。
- **图形化对话列（`chat.v3`）**：
  - 支持 `/` 斜杠命令与 Skills、`@file` 文件行号引用、模型与思考力度（Effort / Variant）切换、上下文占用监控与主动压缩；
  - 支持运行中插话（Steer）/ 排队发送、代码修改提案与计划审阅、用户消息分叉（Fork）、文件检查点回退、子代理只读下钻与会话导出；
  - 内置各引擎 Token 用量与费用统计账本。
- **配置中心与热更新下发**：支持声明式统一 `AGENTS.md`、内置与自定义 Skills、MCP 服务配置、按插件定制的 Subagents、端到端加密密钥同步，以及 Agent 引擎版本的自动检查与平滑下发。

### 3. 并行 Task、Git Worktree 隔离与跨项目协作
- **Worktree 隔离开发**：同一项目下区分共享主目录的 `Session` 与独占 Git Worktree 及分支的 `Task`；新建 Task 支持延迟建树流水线（自动拷贝 `.worktreeinclude` 并执行初始化脚本，实时展示进度日志）。
- **远端 SCM 与 CI 自动闭环**：
  - 原生对接 GitHub 与自托管 GitLab，Personal Access Token 仅存于目标设备本地（权限 `0600`），全链路自动脱敏；
  - 支持站内创建 PR/MR、防强推保护分支、基于本地与远端合并状态的归档门禁；
  - 自适应轮询分支 CI 状态（支持 ETag 与限流退避），失败时可一键拉取脱敏日志上下文交由 Agent 修复。
- **跨项目 Subtask 与后台任务管理**：支持在父任务中向集群其他托管项目派发独立 Worktree 只读 Subtask，实时追踪状态、运行中纠偏、手动停止与归档时级联回收。

### 4. 分布式 Mesh、Zero-Hub 与私有 Tailnet 组网
- **分布式 P2P 直连（`mesh.v1`）**：每个节点默认运行 `:8445` mTLS PeerServer，并可按需热启停本地 Web 服务（`:8443`）而不中断任何 `tmux` 会话；访问本机零拷贝，访问域内其他节点走 1 跳 mTLS 直连。
- **Zero-Hub 去中心化模式**：支持脱离中心 Hub 独立运行，基于节点 Ed25519 身份与 X25519 + AES-256-GCM 加密信封实现配置、密钥、成员目录与双级角色权限（`root` / `trusted` / `untrusted`）的对等同步，支持一次性邀请码与 6 位 SAS 验证码审批，并提供旧 Hub 无损迁移与退役工具。
- **私有 Tailnet 与声明式网络策略**：内置基于 Headscale + 自建 DERP 中继的一键组网工具，并在 Web 端提供「网络策略」工作台，支持端口暴露、角色标签、子网路由、连通性仿真、防自锁预检与历史版本一键回滚。

### 5. 保状态热更新与全链路信任校验
- **原子切换与自动回滚**：由常驻 `launcher` 与事务状态机（`state/update-txn.json`）驱动，实现 1–2 秒保状态切换；新版本启动崩溃、协议不兼容或超时未就绪时自动回滚（含 SQLite `VACUUM INTO` 快照恢复），内置防循环保护。
- **签名信任链与自动发布**：全平台制品（`linux-x64` / `darwin-arm64` / `darwin-x64` / `any`）均附带外置 `manifest.json` 与 Ed25519 签名；支持 GitHub Actions 自动按 Conventional Commits 发版、支持代理同步与按节点独立开启自动更新。

---

## 系统架构与目录结构

### 架构拓扑

```text
                        浏览器 (Desktop-style Web SPA)
                                  │ HTTPS / WSS
               ┌──────────────────┴──────────────────┐
               ▼                                     ▼
   节点本地 Web BFF (:8443)               过渡期 Hub / Gateway (:8443)
   (@starhive/web-server)                 (控制面 + 静态资源 + SQLite)
               │                                     │
               └────────── mTLS Mesh (:8445) ────────┘
                                  │
           ┌──────────────────────┼──────────────────────┐
           ▼                      ▼                      ▼
   Device Broker A        Device Broker B        Device Broker C
   ├─ launcher (热更新)   ├─ Workspace 对等同步   ├─ tailnet-admin (可选)
   ├─ tmux (-L starhive2) ├─ node-pty / fs / git ├─ AI Agent 插件运行时
   └─ TaskMonitor / SCM   └─ Local Web (按需)     └─ 直连 GitHub Release 更新
```

### Monorepo 目录结构

| 路径 | 职责说明 |
|---|---|
| `packages/protocol` | 纯函数协议包：Zod Schema、帧编解码、REST DTO、Agent 插件注册表与 Tailnet 策略编译器（不依赖其他 `@starhive/*`） |
| `packages/launcher` | Gateway 与 Broker 共用的常驻启动器，负责版本切换事务、健康确认、自动回滚与 `halted` 防循环保护 |
| `packages/release` | 制品打包、Ed25519 签名/验签、SHA-256 校验与防路径穿越的安全解包 |
| `packages/web-server` | 可复用的 Web BFF 层：静态资源托管、`/ws/ui` 通道、本地认证与 `PeerRouter` / `AuthorityBridge` 抽象 |
| `packages/gateway` | 过渡期中心 Hub（`node:http` + `ws` + `node:sqlite`）：设备接入、制品仓库、升级编排与 Web 托管 |
| `packages/broker` | 设备代理：mTLS PeerServer、Zero-Hub Workspace 同步、tmux/pty 终端、文件/Git/SCM/CI、AI Agent 运行时与本地 Web |
| `packages/web` | 前端 SPA（React 18 + Vite + Monaco Editor + xterm.js），构建产物由 Gateway 与 Broker 共同内嵌托管 |
| `scripts/` | 本地开发（`dev-local.mjs`）、制品构建（`build-release.mjs`）、安装部署（`install-hub.mjs`、`install-net.mjs`）、Zero-Hub 迁移（`migrate-to-zero-hub.mjs`）与隐私检查（`check-privacy.mjs`） |
| `docs/architecture.md` | 系统架构、协议演进与分布式 Zero-Hub 设计的权威技术文档 |

> 包边界由根目录 `eslint.config.mjs` 强制约束：`protocol` 不依赖其他工作区包，`launcher` 不依赖业务包，`gateway` 与 `broker` 仅通过协议消息交互。

---

## 快速开始（本地开发）

### 环境要求

- **Node.js**：`>= 22.22.0`
- **包管理器**：`pnpm@12.16.1`（推荐使用 Corepack：`corepack enable`）
- **系统工具**：`tmux`（`>= 3.2`）、`openssl`、`git`
- **原生模块编译环境**：`g++`、`make`、`python3`（用于编译 `node-pty`）

### 安装依赖与本地运行

```bash
# 1. 安装工作区依赖
pnpm install

# 2. 一键拉起本机开发联调环境（构建制品 → 启动 gateway 与本机 broker → 自动入域）
pnpm dev
```

启动完成后访问 `http://127.0.0.1:18080`（终端日志会打印管理员令牌文件路径，不回显明文）。开发环境默认使用隔离根目录 `.tmp/dev` 与隔离 tmux socket `starhive2-dev`，不会影响本机已有生产服务或用户默认 tmux 会话。

`dev-local.mjs` 常用参数：

```bash
node scripts/dev-local.mjs --rebuild   # 强制重新构建制品后启动
node scripts/dev-local.mjs --reset     # 清空 .tmp/dev 状态后全新启动
node scripts/dev-local.mjs --smoke     # 等待设备上线、执行一次远程 exec 冒烟测试后退出
```

### 构建与验证

提交代码前建议运行完整校验链路：

```bash
pnpm build          # 构建全部 packages/*
pnpm check:privacy  # 隐私与敏感信息门禁检查
pnpm typecheck      # 全工作区 TypeScript 类型检查
pnpm test           # 运行 Vitest 单元与端到端测试
pnpm lint           # ESLint 代码规范与包边界检查
```

---

## 部署与运维

> 所有长期状态均持久化于 `<root>/state/` 目录，绝不写入 `releases/<ver>/` 版本目录。运维脚本均遵循幂等原则并支持 `--dry-run` 预演。

### 1. 安装或升级 Hub（过渡期中心节点）

在目标宿主机执行（可先加 `--dry-run` 预览步骤与 systemd unit 内容）：

```bash
node scripts/install-hub.mjs \
  --root ~/.local/share/starhive-hub \
  --host <tailnet-ip> \
  --port 8443 \
  --public-url https://<tailnet-ip>:8443
```

脚本会自动构建签名制品、初始化私有 CA 与 TLS 证书（默认存于 `~/.config/starhive-hub/ca/`）、写入并启动用户级 `starhive-hub.service`，并自动上传多平台 Broker / Runtime 制品。

### 2. 私有 Tailnet 组网（可选）

使用 `scripts/install-net.mjs` 部署 Headscale 控制面、公网 DERP/STUN 中继与 macOS 引导包：

```bash
# 初始化 Headscale 与控制面入口（net-front）
node scripts/install-net.mjs init

# 添加公网中继节点（DERP / STUN + 反向隧道）
node scripts/install-net.mjs relay add <alias> \
  --public-ip <relay-ip> \
  --derp-port 10443 \
  --region-id 901 \
  --label "<region-label>"

# 交叉编译并生成 macOS tailscaled 引导包
node scripts/install-net.mjs macos

# 将 Headscale ACL 策略从 file 模式无损迁移至 database 模式
node scripts/install-net.mjs policy migrate-db
```

### 3. 新设备接入

在 Web 界面点击「添加设备」生成一次性入网命令（令牌 1 小时有效，采用 `--pinnedpubkey` 公钥钉扎，无需预先信任私有 CA）：

- **Linux (`linux-x64`)**：由用户级 `starhive-tmux.service` 与 `starhive-broker.service` 托管（重启 Broker 不影响会话）。
- **macOS (`darwin-arm64` / `darwin-x64`)**：需提前通过 Homebrew 安装 `tmux >= 3.2`，由系统级 LaunchDaemon（`/Library/LaunchDaemons/com.starhive.{tmux,broker}.plist`）托管；支持「仅加入网络」或完整设备接入。

### 4. 节点本地 Web 热启停

每台已接入的 Broker 节点均内置 Web 静态资源，可随时热启停本地 Web 服务，不中断任何现有会话：

```bash
BROKER=~/.local/share/starhive-broker2/current/main.mjs

node "$BROKER" web enable --bind tailnet --port 8443   # 开启本地 Web（可选 loopback 或 tailnet）
node "$BROKER" web status                              # 查看本地 Web 状态
node "$BROKER" web open                                # 生成 60 秒一次性免密登录链接
node "$BROKER" web disable                             # 关闭本地 Web
```

### 5. 迁移至 Zero-Hub 并退役旧 Hub

所有节点升级至支持 Zero-Hub 的版本后，可通过 `scripts/migrate-to-zero-hub.mjs` 无损切换至纯 P2P 架构（全程不触碰 `starhive-tmux.service`，所有子命令均支持 `--dry-run`）：

```bash
# 1. 在旧 Hub 宿主机导出状态、初始化 Root Workspace 并生成其他节点的成员迁移包
#    （请离线妥善备份生成的 state/workspace/recovery-phrase.txt）
node scripts/migrate-to-zero-hub.mjs migrate \
  --hub-root ~/.local/share/starhive-hub \
  --broker-root ~/.local/share/starhive-broker2

# 2. 将成员迁移包分发至其他节点导入（Linux / macOS 通用）
node ~/.local/share/starhive-broker2/current/main.mjs \
  workspace apply-bundle <member-bundle.json> --enable-web

# 3. 滚动将各节点切换为 --zero-hub 运行模式
node scripts/migrate-to-zero-hub.mjs switch-broker \
  --broker-root ~/.local/share/starhive-broker2 \
  --enable-web --web-bind tailnet --web-port 8443

# 4. 验证全部节点互连与本地 Web 正常后退役旧 Hub（应急回退可执行 rollback-hub）
node scripts/migrate-to-zero-hub.mjs retire-hub
```

### 6. 发布与构建制品

- **GitHub Release 自动发布（推荐）**：合入 `master` 分支后自动触发 `.github/workflows/release.yml`（需配置 Secret `STARHIVE_RELEASE_SIGNING_KEY`）。流水线会依据 Conventional Commits 自动计算下一个 SemVer 版本（`feat` 升 minor，`fix`/`perf`/`refactor`/`revert` 升 patch；仅 `docs`/`chore`/`ci`/`test`/`style`/`build` 或包含 `[skip release]` 时跳过），在 `ubuntu-22.04` 环境构建并签名全平台制品并发布 GitHub Release。
- **本地手工构建**：

```bash
node scripts/build-release.mjs --out dist --only broker
```

默认产出 `linux-x64`、`darwin-arm64`、`darwin-x64` 三平台制品并内嵌 `web/` 静态资源，可通过 `--platform` 指定目标平台。

---

## 安全设计

- **传输安全**：非 loopback 地址强制要求 TLS；节点间 Mesh 通信默认启用双向 mTLS（`:8445`），严格校验 SPIFFE URI / 节点 Ed25519 公钥与成员吊销表。
- **最小权限与角色门控**：Zero-Hub 工作区实施 `root` / `trusted` / `untrusted` 分级授权，Web UI、Web BFF 与设备执行端三层同步校验写权限；浏览器写类接口强制同源（Origin）校验。
- **密钥隔离与脱敏**：私有 CA 私钥、Release 签名私钥、SCM 个人访问令牌、设备凭据与恢复短语均以 `0600` 权限独立存储于配置/状态目录，全链路禁止回显，并由 `pnpm check:privacy` 作为提交与 CI 门禁防止敏感信息入库。
- **制品完整性**：所有下载与上传的升级包均严格校验 Ed25519 签名、SHA-256 摘要，并过滤符号链接与路径穿越。

---

## 相关文档与致谢

- [架构设计文档 (`docs/architecture.md`)](docs/architecture.md) — 拓扑、协议、热更新状态机、部署方案与分布式 Zero-Hub 详细设计
- [开发与运维指引 (`AGENTS.md`)](AGENTS.md) — 常用运维命令、目录约定与安全纪律
- [协议规范 (`packages/protocol/README.md`)](packages/protocol/README.md) — 帧格式、RPC 操作表与特性协商细节
- [更新日志 (`CHANGELOG.md`)](CHANGELOG.md) — 版本发布历史
- [第三方声明 (`THIRD_PARTY_NOTICES`)](THIRD_PARTY_NOTICES) — 开源组件许可说明

## License

本项目采用 [MIT License](package.json) 开源协议。

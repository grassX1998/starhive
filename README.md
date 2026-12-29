# Starhive

**把你手头的 Linux / macOS / Windows 机器连成一个统一的 AI 编程远程工作台——无论在电脑桌面、浏览器还是手机上，都能随时操控多台机器上的 AI Coding Agent、持久化终端与代码仓库。**

平时写代码时，服务器、台式机、笔记本常常分散在各地：AI Agent（Antigravity / Codex / OpenCode / DeepSeek Harness / OmO）各自跑在不同终端里，合盖断网就丢进度，同时开几个需求又容易互相踩代码。Starhive 用一套自托管的分布式工作台把它们串起来：在一个界面里切换设备、同时推进多个隔离的 AI 开发任务、浏览/编辑代码、操作永不断线的终端，并一路走完提 PR/MR 与盯 CI 的研发闭环。

[核心能力](#核心能力) · [快速上手](#快速上手) · [日常怎么用](#日常怎么用) · [多端与多机接入](#多端与多机接入) · [本地开发与构建](#本地开发与构建) · [架构与安全](#架构与安全)

- **支持形态**：Linux / macOS / Windows 原生计算节点 · Web 工作台 · macOS / Windows 桌面客户端 · Android 移动客户端
- **集成 AI 引擎**：Antigravity (`agy`) · Codex · OpenCode · DeepSeek Harness (`dsh`) · OmO (`omo`)
- **技术栈**：Node.js `>= 22.22.0` · TypeScript · React 18 + Vite · Monaco Editor · xterm.js · Electron · Kotlin (Android) · `pnpm` Monorepo
- **许可证**：MIT

---

## 核心能力

### 1. 一个工作台管理多台机器，终端永不断线
- **统一桌面风界面**：左侧「设备 → 项目 / Task / 会话」导航树，右侧集成 AI 图形对话列、文件树、Monaco 代码编辑器与底部多标签 `xterm.js` 终端，支持 `⌘K` / `Ctrl+K` 命令面板、深浅色主题与 Markdown / HTML 导出 PDF。
- **断网、关页、重启都不丢现场**：Linux / macOS 节点由独立 `tmux`（`-L starhive2`）托管会话，Windows 节点由独立保活宿主 `starhive-pty-host` + ConPTY 托管（免 WSL、免管理员）；关闭浏览器、切换网络或热更新服务都不会中断正在运行的终端与任务。

### 2. 主流 AI Coding Agent 一站式操控与配置同步
- **统一图形化对话**：原生集成 **Antigravity (`agy`)**、**Codex**、**OpenCode**、**DeepSeek Harness (`dsh`)** 与 **OmO (`omo`)**，按设备独立启停与统一登录。支持 `/` 斜杠命令与 Skills、`@file` 文件行号引用、切换模型与思考力度、运行中直接插话纠偏（Steer）或排队、计划/Diff 审阅、消息分叉（Fork）、子代理进度追踪与 Token/费用统计。
- **配置一次写，全设备自动同步**：在配置中心统一维护 `AGENTS.md`、内置与自定义 Skills、MCP 服务、Subagents 与端到端加密密钥，自动下发到域内所有机器，无需逐台手动折腾。

### 3. 并行多任务开发（Git Worktree 隔离）+ PR / CI 闭环
- **互不干扰的并行 Task**：同一项目下区分共享主目录的 **Session** 与独占 Git Worktree 及分支的 **Task**；新建 Task 自动拷贝 `.worktreeinclude` 并执行初始化脚本，同时让多个 Agent 推进不同需求也不会互相覆盖代码。
- **内置 GitHub / GitLab 与 CI 追踪**：站内创建 PR/MR、保护分支防强推、自适应追踪分支 CI 状态；CI 失败时可一键将脱敏日志交由 Agent 修复，合并后归档自动回收 Worktree 与后台任务。
- **跨项目协作**：支持在父任务中向其他托管项目派发独立 Worktree 的只读 Subtask，实时追踪状态、运行中纠偏并支持级联归档。

### 4. 桌面端、浏览器、Android 随时接入
- **电脑端**：可直接使用任意节点内嵌的 Web 界面，也可安装 macOS / Windows 桌面客户端（Electron），支持系统托盘与本机常驻节点一键挂载。
- **手机端（Android）**：原生 Kotlin + 移动专版 UI，提供收件箱、对话流、Diff 审阅抽屉与终端快捷键条，出门在外也能随时查看进度、回复消息、批准计划。

### 5. 纯去中心化自托管（Zero-Hub）
- **无需额外部署中心服务器**：每台计算节点平等运行轻量 `broker`，节点间基于 mTLS 点对点直连，配置、密钥与成员目录加密对等同步，自带基于 Headscale + DERP 的私有 Tailnet 组网工具与带自动回滚的 Ed25519 签名热更新。

---

## 快速上手

### 方式一：3 分钟本机体验（最快上手 / 本地开发）

**前置环境**：Node.js `>= 22.22.0`、`pnpm`（`corepack enable`）、`tmux >= 3.2`（Linux / macOS）、`git`、`openssl`（以及编译 `node-pty` 所需的 `g++` / `make` / `python3`）。

```bash
# 1. 克隆仓库并安装依赖
pnpm install

# 2. 一键拉起本机隔离环境（自动构建并启动 Zero-Hub 节点与本地 Web）
pnpm dev
```

启动完成后，终端会直接打印**一键免密登录链接**和本地默认口令（`dev`），浏览器打开 `http://127.0.0.1:18080` 即可立刻体验。

> 开发环境完全隔离在 `.tmp/dev` 目录与 `starhive2-dev` tmux socket 中，不会影响本机已有的服务或默认 tmux 会话。

---

### 方式二：下载多端产品，配对即用

所有发版制品均通过 **GitHub Releases** 统一发布。根据设备角色选择对应形态：

| 平台 | 角色 | 获取与运行方式 |
|---|---|---|
| **Linux (`linux-x64`)** | 计算 / 托管节点 | 通过已有工作台「添加设备」复制入网命令，或下载签名三件套运行（由 `systemd` 托管 `tmux` + `broker`，无桌面 App） |
| **Windows (`win32-x64`)** | 原生计算节点 + 桌面客户端 | 计算节点运行 `scripts/install-win.ps1`（免 WSL、免管理员）；桌面客户端安装 Release 中的 Windows Setup `.exe` |
| **macOS (`darwin-arm64` / `darwin-x64`)** | 桌面客户端 + 可选本地节点 | 桌面客户端安装 Release 中的 `.dmg`；如需作为计算节点，先 `brew install tmux`（`>= 3.2`）再按「添加设备」接入 |
| **Android (`arm64-v8a`)** | 移动纯客户端 | 安装 Release 中的 `Starhive-<version>-android-arm64.apk` |

#### 客户端 3 步零密码配对（macOS / Windows 桌面端 & Android）

1. 在任意已运行的 Starhive Web 界面打开 **「设置 → 工作区与角色」**，生成一次性配对令牌 / 二维码（`starhive-pair-v2:...`）。
2. 打开桌面客户端或 Android App：桌面端粘贴令牌，Android 直接扫码（桌面端若检测到本机已运行常驻 Broker，也可直接一键挂载）。
3. 核对两端显示的 **6 位安全验证码（SAS）**，在管理端点击批准，客户端即自动完成加密接入并进入工作台。

---

## 日常怎么用

登录工作台后，一个典型的多机 AI 研发闭环只需 4 步：

1. **选设备，打开项目**
   在左侧导航树选择任意在线机器，点击打开目标代码仓库目录（也支持直接新建目录）。
2. **开 Session 或建并行 Task**
   - 临时探索、查日志或简单修改：直接开共享项目主目录的 **Session**。
   - 独立需求或修 Bug：新建 **Task**，系统自动拉起独占的 Git Worktree 与新分支，并行开多个任务互不干扰。
3. **协同开发：AI 对话 + 代码编辑 + 终端验证**
   - 选择 AI 引擎（Antigravity / Codex / OpenCode / DSH / OmO）与模型，输入需求，支持 `@file` 引用代码行、`/` 调用内置或自定义 Skills。
   - Agent 执行过程中可随时**插话纠偏**，在右侧编辑器查看 Diff 与改代码，在底部持久化终端跑命令验证；改坏了可直接回退到检查点。
4. **交付 PR/MR、盯 CI 与归档**
   - 在工作台内配置 GitHub / GitLab Token（仅存于目标节点本地 `0600` 文件）后，即可一键建 PR/MR 并自动追踪 CI 检查。
   - CI 失败可一键把日志交回 Agent 修复；合并完成后归档 Task，自动清理 Worktree 与后台任务。

---

## 多端与多机接入

### 1. 添加 Linux / macOS 计算节点

在 Web 界面点击 **「添加设备」** 复制一次性入网命令到目标机器执行（令牌 1 小时有效，内置公钥钉扎校验）：
- **Linux**：自动由用户级 `starhive-tmux.service` 与 `starhive-broker.service` 托管（重启或升级 Broker 不影响正在运行的会话）。
- **macOS**：需提前 `brew install tmux`（`>= 3.2`），由系统级 LaunchDaemon 托管；仅需访问内网而不托管会话时，可勾选「只加入网络」。

也支持离线成员包方式将新节点加入已有 Zero-Hub 工作区：

```bash
# 在新节点导入由 Root 节点导出的成员包并开启本地 Web
node ~/.local/share/starhive-broker2/current/main.mjs \
  workspace apply-bundle <member-bundle.json> --enable-web
```

### 2. 安装 Windows 原生计算节点（免 WSL / 免管理员）

在目标 Windows 机器的 PowerShell 中执行 `scripts/install-win.ps1`，脚本会自动从 GitHub Releases 下载并校验 `win32-x64` 签名三件套，使用免管理员 NTFS Junction 部署并注册用户级自启计划任务（`StarhivePtyHost` + `StarhiveBroker`）：

```powershell
# 从 GitHub Releases 安装（请传入信任公钥路径 -TrustKeyPath，或首次显式确认 -TrustDownloadedKey）
.\scripts\install-win.ps1 -TrustKeyPath .\release-signing.pub.pem

# 若需离线目录安装或走代理，可附加 -ArtifactDir / -Proxy
.\scripts\install-win.ps1 -ArtifactDir .\dist -TrustKeyPath .\release-signing.pub.pem
```

### 3. 在任意节点按需开关本地 Web

每个 Broker 节点都内置完整的 Web 静态资源与 BFF，可随时热启停本地 Web 服务，不中断任何已有终端或 Agent 会话：

```bash
BROKER=~/.local/share/starhive-broker2/current/main.mjs

node "$BROKER" web enable --bind tailnet --port 8443   # 开启本地 Web（bind 可选 loopback 或 tailnet）
node "$BROKER" web status                              # 查看监听地址与运行状态
node "$BROKER" web open                                # 生成 60 秒一次性免密登录链接
node "$BROKER" web disable                             # 关闭本地 Web
```

### 4. （可选）搭建私有 Tailnet 打通异地多机

如果你的机器分布在家中、公司与云服务器之间，可使用内置脚本一键部署私有 Headscale 控制面与公网 DERP/STUN 中继（所有命令幂等且支持 `--dry-run`）：

```bash
# 初始化 Headscale 与控制面入口（net-front）
node scripts/install-net.mjs init

# 添加公网 DERP / STUN 中继节点与反向隧道
node scripts/install-net.mjs relay add <alias> \
  --public-ip <relay-ip> \
  --derp-port 10443 \
  --region-id 901 \
  --label "<region-label>"

# 交叉编译并生成 macOS tailscaled 引导包
node scripts/install-net.mjs macos
```

组网完成后，可在 Web 端 **「网络策略」** 工作台声明式管理端口暴露、角色标签、子网路由，支持连通性仿真、防自锁预检与历史版本一键回滚。

---

## 本地开发与构建

### 常用开发与校验命令

```bash
# 本地开发常用参数
node scripts/dev-local.mjs --rebuild   # 强制重新构建制品后启动
node scripts/dev-local.mjs --reset     # 清空 .tmp/dev 状态后全新启动
node scripts/dev-local.mjs --smoke     # 等待本地节点就绪并执行状态冒烟检查后退出

# 构建与提交前全量门禁校验
pnpm build
pnpm check:privacy && pnpm check:cycles && pnpm typecheck && pnpm test && pnpm lint
```

### 多端制品本地构建与自动发布

- **GitHub Release 自动发版（推荐）**：合入 `master` 后由 `.github/workflows/release.yml` 按 Conventional Commits 自动计算版本号（`feat` 升 minor，`fix`/`perf`/`refactor`/`revert` 升 patch；仅 `docs`/`chore`/`ci`/`test`/`style`/`build` 或含 `[skip release]` 时跳过），并行构建并签名四端制品发布至同一 Release；各节点支持直连 GitHub Releases 验签自更新。
- **本地手工构建**：

```bash
# 构建节点 Broker 制品（默认 linux-x64 / darwin-arm64 / darwin-x64，可用 --platform 限定）
node scripts/build-release.mjs --out dist --only broker

# 构建 macOS / Windows 桌面端安装包（--target 可选 mac | mac-arm64 | mac-x64 | win-x64）
node scripts/build-desktop.mjs --target mac-arm64 --unsigned

# 构建 Android APK（arm64-v8a）
node scripts/build-android.mjs --version 0.1.0 --unsigned
```

---

## 架构与安全

### 分布式 Zero-Hub 拓扑

```text
    浏览器 Web SPA      macOS / Windows 桌面端      Android 移动客户端
          │                       │                         │
          └──────────── HTTPS / WSS / 回环代理 ─────────────┘
                                  │
                     任意节点内嵌本地 Web (:8443)
                       (@starhive/web-server)
                                  │
            ┌───────────── mTLS Mesh (:8445) ─────────────┐
            ▼                     ▼                       ▼
     Linux Broker          macOS Broker            Windows Broker
   ├─ launcher (热更新)  ├─ Workspace 对等同步    ├─ pty-host (ConPTY 保活)
   ├─ tmux (-L starhive2)├─ node-pty / fs / git   ├─ NTFS Junction 原子切换
   └─ AI Agent / SCM/CI  └─ 本地 Web (按需启停)   └─ 直连 GitHub Release 更新
```

### 仓库结构（严格 6 包 DAG + 双端 App）

| 路径 | 职责说明 |
|---|---|
| `packages/protocol` | 纯协议包：Zod Schema、帧编解码、REST DTO、Agent 插件注册表与 Tailnet 策略编译器（零工作区依赖） |
| `packages/launcher` | 零依赖常驻启动器，负责版本切换事务、健康确认、失败自动回滚与防循环保护 |
| `packages/release` | 制品打包、Ed25519 签名/验签、SHA-256 校验与防路径穿越的安全解包 |
| `packages/web-server` | 可复用本地 Mesh Web BFF：静态资源托管、`/ws/ui` 通道、本地认证与对等路由 |
| `packages/broker` | 设备代理：mTLS PeerServer、Zero-Hub Workspace 同步、tmux/ConPTY 终端、文件/Git/SCM/CI、AI Agent 运行时与 `net-front` |
| `packages/web` | 前端 SPA（React 18 + Vite + Monaco Editor + xterm.js + 移动专版 UI），构建产物由 Broker 与客户端共同内嵌 |
| `apps/desktop` | macOS / Windows Electron 桌面客户端（薄壳 + 本地 Host 进程 + OS 钥匙串持久化） |
| `apps/android` | Android 纯客户端（原生 Kotlin WebView + Keystore + SPKI 钉扎回环代理） |
| `scripts/` | 本地开发（`dev-local.mjs`）、四端构建与发版（`build-release.mjs` / `build-desktop.mjs` / `build-android.mjs`）、Windows 节点安装（`install-win.ps1`）、Tailnet 组网（`install-net.mjs`）与门禁脚本 |

> 跨包依赖边界、单文件行数上限（650 行）由 `eslint.config.mjs` 强制约束，零循环依赖由 `pnpm check:cycles` 强制校验。

### 安全设计要点

- **传输与成员认证**：非 loopback 地址强制 TLS；节点间 Mesh 默认启用双向 mTLS（`:8445`），校验节点 Ed25519 公钥与成员吊销表；新客户端接入强制核对 6 位 SAS 验证码。
- **角色分级与权限门控**：工作区实施 `root` / `trusted` / `untrusted` 分级授权，前端、Web BFF 与设备执行端三层同步校验写权限；浏览器写类接口强制同源校验。
- **密钥隔离与防泄漏**：私有 CA 私钥、Release 签名私钥、SCM Token、设备凭据与恢复短语均独立存储于 `0600` 权限目录或系统钥匙串，全链路禁止回显，并通过 `pnpm check:privacy` 防止敏感信息入库。
- **全链路制品信任**：所有升级包与安装制品均强制校验 Ed25519 签名与 SHA-256 摘要，启动异常或超时自动回滚至上一个健康版本。

---

## 相关文档

- [架构设计文档 (`docs/architecture.md`)](docs/architecture.md) — Zero-Hub 拓扑、协议演进、热更新状态机与详细设计
- [开发与运维指引 (`AGENTS.md`)](AGENTS.md) — 常用运维命令、目录约定与安全纪律
- [协议规范 (`packages/protocol/README.md`)](packages/protocol/README.md) — 帧格式、RPC 操作表与特性协商细节
- [更新日志 (`CHANGELOG.md`)](CHANGELOG.md) — 版本发布历史
- [第三方声明 (`THIRD_PARTY_NOTICES`)](THIRD_PARTY_NOTICES) — 开源组件许可说明

## License

本项目采用 [MIT License](package.json) 开源协议。

import type { SystemSkillDefinition } from './types.js'

export const STARHIVE_TAILNET_OPS_SKILL_ID = 'starhive-tailnet-ops'

export const STARHIVE_TAILNET_OPS_SKILL: SystemSkillDefinition = {
  id: STARHIVE_TAILNET_OPS_SKILL_ID,
  name: STARHIVE_TAILNET_OPS_SKILL_ID,
  description:
    '排查或调整 Starhive Tailnet / Headscale 网络配置时使用；覆盖 ACL/PacketFilter 端口放行、policy.mode=database 迁移、系统标签基线、DERP 中继与节点入网连通性排障。',
  body: `# starhive-tailnet-ops — Tailnet / Headscale 组网与 ACL 运维规范

用于排查 Starhive 组网连通性、调整 Headscale ACL/端口暴露、管理 DERP 中继与节点入网。默认先只读诊断，**任何 ACL/路由/DERP 写变更必须先通过原生问题卡让用户确认差异与回滚方案**。

## 1. 核心路径、服务与控制面接口

- **控制面根目录**：\`~/.local/share/starhive-net/\`（\`config.yaml\`、\`derp.yaml\`、\`acl.json\`）
- **Broker 策略配置**：\`<root>/state/tailnet-provider.json\`、\`tailnet-policy-history.json\`（保留最近 50 版）
- **Linux 服务**：\`starhive-headscale.service\`（回环 API，如 \`127.0.0.1:18080\`）、\`starhive-net-front.service\`（\`127.0.0.1:18443\`，TLS \`control.hive.internal\`）、\`starhive-net-tunnel@<relay>.service\`、中继 \`starhive-derper.service\`
- **策略控制面 API / RPC**（仅活跃入域 \`root\` / \`member\` 节点）：
  - \`GET /api/tailnet/policy\`（\`tailnet.policy.get\`）
  - \`POST /api/tailnet/policy/validate\`（\`tailnet.policy.validate\`）
  - \`POST /api/tailnet/policy/simulate\`（\`tailnet.policy.simulate\`）
  - \`POST /api/tailnet/policy/publish\` / \`PUT /api/tailnet/policy\`（须带 \`expectedRevision\`；遇 \`driftDetected\` 时不可盲目传 \`forceOverrideDrift: true\`，覆盖前建议附带 \`expectedLivePolicySha256\` 防并发变更；\`revision=0\` 首次纳管若模型完整覆盖现网未纳管规则可无损直通升至 \`v1\`）
  - \`POST /api/tailnet/policy/rollback\`（回滚历史版本）
  - 跨节点 Peer RPC \`tailnet.issueClientPreAuthKey\`（任意活跃 \`root\`/\`member\` 生成配对码时路由至 \`tailnet-admin\` 签发一次性、不可复用、TTL ≤ 15m 且强制绑定 \`tag:starhive-client\` 的 \`preAuthKey\` 与控制面引导元数据；原始 API key 永不离机，失败静默降级）
- **运维脚本**：\`node scripts/install-net.mjs {init | relay add <alias> ... | policy migrate-db | macos}\`（幂等，支持 \`--dry-run\`）

## 2. ACL / 端口放行标准流程

1. **检查策略模式**：确认 Headscale 为 \`policy.mode=database\`；若仍为 \`file\`，先用 \`node scripts/install-net.mjs policy migrate-db --dry-run\` 演练再迁移。
2. **只读校验与模拟**：通过 \`GET /api/tailnet/policy\` 读取当前基线，使用 \`validate\` 与 \`simulate\` 验证目标 \`nodePolicies.exposures\` / \`globalRules\` / \`routes\`。
3. **6 条不可覆盖系统基线**：
   - \`mesh-p2p\`：\`tag:starhive-device -> tag:starhive-device:8445, tag:starhive-hub:8445\`
   - \`client-minimal\`：\`tag:starhive-client -> tag:starhive-device:8443,8445, tag:starhive-hub:8443,8445\`（客户端最小权限，禁横向访问其他端口）
   - \`admin-guard\`：\`tag:starhive-admin -> *:*\`（防管理员自锁）
   - \`relay-minimal\`：\`tag:starhive-relay -> icmp\`（严禁放宽中继横向 TCP/UDP）
   - \`device-hub\` / \`hub-manage\`（兼容基线）
4. **先拍板后发布**：通过原生问题卡列出增删规则、受影响节点/端口与回滚方式，用户确认后再调用 \`publish\`。

## 3. 连通性、DERP 与入网排障

- **代理隔离**：宿主机存在代理环境变量时，访问内网或 Tailnet（\`100.64.0.0/10\`）\`curl\` 必须加 \`--noproxy '*'\`。
- **\`net-front\` 边界**：仅放行 \`GET /key\`、\`GET /health\`、\`HEAD /machine/ping-response\`、\`GET /bootstrap/*\` 与 \`POST /ts2021\`（Upgrade），其余路径（含 \`/api/*\`）一律 404；改动 \`controlFront.ts\` 须重启 \`starhive-net-front.service\`。
- **DERP 修改**：一律通过 \`scripts/install-net.mjs\` 维护 \`derp.yaml\`（键名全小写，IP 自签证书带 \`certname: sha256-raw:<DER sha256>\`）。
- **新设备与 Android 入网**：优先通过 Web「工作区与角色」配对码（\`starhive-pair-v2\`，兼容 \`v1\`，含 \`lanEndpoints\` 与可选 \`tn\` 引导载荷）或 \`/bootstrap/join.sh\`（接入码 \`sh1.<base64>\`）。Android 内嵌纯用户态 Go \`tsnet\` AAR（零 \`VpnService\` 冲突），局域网直连优先、跨网经 SPKI 钉扎拉取 \`/bootstrap/ca.crt\`（校验 \`SHA-256 == tn.ca\`）后走本机回环代理隧道回连 \`:8443\`/\`:8445\`；排障核查 \`tailnet-admin\` 在线态、\`client-minimal\` ACL 与 \`net-front\` \`/bootstrap/ca.crt\`。macOS 升级 \`TAILSCALE_VERSION\` 后须重跑 \`node scripts/install-net.mjs macos\`。
- **Tailscale 版本强对齐（红线）**：全集群统一钉扎 \`1.104.4\`（见 \`scripts/net/constants.mjs\` \`TAILSCALE_VERSION\`、\`scripts/install-win.ps1\` \`$ExpectedTailscaleVersion\` 与 \`apps/android/tsnet-go/go.mod\`）；严禁混用 \`1.106.x\`（默认后量子 \`hybrid\` WireGuard 握手会导致 \`Received invalid initiation message\` 全量丢包）。Linux 由 \`join.sh\` 安装钉扎版 \`/usr/local/bin/tailscaled\`，Windows 安装对应官方 MSI，Android 升级后须重跑 \`node apps/android/scripts/build-tsnet-aar.mjs\`。

## 4. 安全红线

- 严禁读取或回显 \`~/.local/share/starhive-net/headscale-api-key\`、一次性 \`preAuthKey\`、CA 私钥或中继 SSH 私钥。
- 严禁审批前缀 \`< /8\` 或与 \`100.64.0.0/10\`、\`127.0.0.0/8\`、\`169.254.0.0/16\`、\`fd7a:115c:a1e0::/48\` 重叠的危险子网路由。
- 严禁手写 HuJSON 注释进 \`acl.json\` 或覆盖系统保留标签（\`tag:starhive-{hub,device,admin,relay,client}\`）。
`,
  renderBrief(): string {
    return ''
  },
}

export const STARHIVE_NODE_GOVERNANCE_SKILL_ID = 'starhive-node-governance'

export const STARHIVE_NODE_GOVERNANCE_SKILL: SystemSkillDefinition = {
  id: STARHIVE_NODE_GOVERNANCE_SKILL_ID,
  name: STARHIVE_NODE_GOVERNANCE_SKILL_ID,
  description:
    '管理 Starhive Zero-Hub 设备成员与节点运维时使用；覆盖 root/member 全员平权模型、无领地 Bot、Flow 二元来源权限、成员审批与吊销、export-member/apply-bundle、本地 Web 启停、项目注册与自更新排障。',
  body: `# starhive-node-governance — 极简三层权限治理与节点运维规范

用于排查或调整 Zero-Hub 成员入域审批与吊销、节点本地 Web、托管项目注册、发布自更新及 Broker/tmux 服务状态。

## 1. 极简三层权限架构

- **设备层（\`root\` / \`member\` 全员平权）**：所有通过 mTLS 入域且未吊销的节点均拥有完整集群管理与 NS2 配置写权限（AgentConfig、SkillSource、Tailnet 策略、Vibe Onboarding、跨节点 RPC 与本地 Web）；仅 \`root\` 持有 \`WorkspaceRootKey\`，独占推进 \`ConfigEpoch\`、\`export-member --force\` 公钥轮换、恢复短语重建与吊销 \`root\` 权限。已吊销（\`revoked\`）或未入域节点一律拒绝（403）。
- **Bot 层（无领地全集群放行）**：彻底移除 Bot 领地（\`scope\`）与动态标签（\`botTags\`）；创世 \`bot:starhive\` 与全部 Scenario Bot 默认覆盖全集群纳管项目与在线设备，仅按 \`telemetrySubscriptions\` 路由遥测事件。
- **Flow / 来源层（二元 \`SourceTrust\`）**：统一收敛为 \`trusted\`（常规放行）与 \`untrusted\`（外部隔离，如公开 GitHub Issue），无 \`T0/T1/T2\` 分级；\`untrusted\` 来源强制围栏隔离、仅只读分诊且禁止一键按推荐确认与自动公开写回。

## 2. 高频 CLI 与控制面入口

- **成员与入域（\`starhive-broker\` CLI）**：
  - \`workspace status\` / \`workspace members\` / \`workspace invite\` / \`workspace revoke <deviceId>\`
  - 离线成员包：\`workspace export-member <deviceId> --out <bundle.json> [--force]\`（既有 \`deviceId\` 默认拒绝覆写，传 \`--force\` 须在 Root 节点走 \`WorkspaceRootKey\` 轮换公钥）与 \`workspace apply-bundle <bundle.json> [--force] [--enable-web]\`
  - Web API：\`/api/workspace/{status,invites,join-requests/:id/approve|reject,members/:id/revoke}\`（审批统一签发 \`member\`；配对码 \`starhive-pair-v2\` 含 \`lanEndpoints\` 并按需经 \`tailnet.issueClientPreAuthKey\` 附带 \`tag:starhive-client\` 一次性引导载荷）
- **节点本地 Web 热启停（不中断 tmux 会话）**：
  - \`node ~/.local/share/starhive-broker2/current/main.mjs web {enable [--bind loopback|tailnet] [--port 8443] | disable | status | open}\`
- **托管项目注册**：Bot 控制面 \`register_project(projectPath, name?, initGit?, deviceId?)\` 或 \`POST /api/projects\`；路径须真实存在且位于 \`$HOME\` 或 \`STARHIVE_ALLOWED_PROJECT_ROOTS\` 下，禁止 \`/\`、\`$HOME\` 自身、系统目录、\`.ssh\`/\`.config\` 与 \`<brokerRoot>\`。
- **诊断与自更新**：\`GET /api/gateway\`（版本/角色/写权限）、\`GET /api/releases/github\`、\`PUT /api/releases/{source,auto-update}\`、\`POST /api/releases/sync\`、\`GET/POST /api/updates\`；Broker 就绪 60s 后（及每 24h）自动清理 \`releases/\` 旧版，默认保留最新 5 版（\`STARHIVE_RELEASES_KEEP\` 覆盖，\`0\` 禁用）并保护 \`current\`/运行进程/回滚指针。
- **Vibe Onboarding（创世 \`Starhive Bot\` 纳管）**：开放 \`/api/onboarding/{ssh-credential,probe,deploy,discover,incubate}\`（其中 \`ssh-credential\`/\`probe\`/\`deploy\` 与带 \`sshTarget\` 的 \`discover\` 仅限 Root 会话）；临时 SSH 密码/私钥严禁落盘、严禁进 \`transcript.jsonl\` 或日志，仅通过内存态一次性 \`SSH_ASKPASS\` 消费即毁；签发 \`0600\` 一次性 Member Bundle 入域后立即清理远端与本地临时包。
- **跨节点遥测汇聚（\`telemetry.pullClusters\`）**：活跃节点按 \`BotDefinition.telemetrySubscriptions\`（\`platform_engine\`/\`infra_ops\`/\`project_domain\`）增量拉取遥测聚类（单包 ≤ 8KB）并路由至归属 Bot 宿主；标记为 \`sourceTrust: 'untrusted'\` 的观测强制围栏隔离并仅入聚合观测（\`bot.rpc\` \`telemetry.{list,promoteToPlan,dismiss}\`），人工确认后再升级 Plan Task 或全网静默忽略。

## 3. 服务托管与安全红线

- **高危操作必须先经原生问题卡确认**：吊销成员、\`export-member --force\`、\`apply-bundle --force\`、或停止 \`starhive-tmux.service\`。
- **进程与 tmux 红线**：严禁 \`pkill -f\` 模糊杀进程；生产 tmux 固定 \`-L starhive2\`（开发 \`starhive2-dev\`），重启 \`starhive-broker.service\` 不影响会话，停止 \`starhive-tmux.service\` 会结束该设备全部会话。
- **凭据禁区**：\`<root>/state/\` 为文件 API \`deniedRoots\`（含 \`fs.rename\`/\`fs.delete\` 祖先目录逃逸阻断）；严禁读取或回显 \`workspace/root.key\`、\`workspace/recovery-phrase.txt\`、\`workspace/identity.json\` 与 \`release-signing.key\`。
`,
  renderBrief(): string {
    return ''
  },
}

export const STARHIVE_AGENT_CRON_CONFIG_SKILL_ID = 'starhive-agent-cron-config'

export const STARHIVE_AGENT_CRON_CONFIG_SKILL: SystemSkillDefinition = {
  id: STARHIVE_AGENT_CRON_CONFIG_SKILL_ID,
  name: STARHIVE_AGENT_CRON_CONFIG_SKILL_ID,
  description:
    '配置或排查 Starhive Agent 引擎/模型、Skills 订阅源、MCP 及定时任务（Cron）策略时使用。',
  body: `# starhive-agent-cron-config — Agent 引擎、Skills 与定时任务（Cron）配置规范

用于排查或调整默认引擎与 Provider/模型、Skills Git 订阅源、MCP 凭据以及定时任务（Cron）执行策略。

## 1. 引擎、AgentConfig 与渲染边界

- **引擎与自动热更新**：3 个对称引擎（\`agy\` / \`codex\` / \`dsh\`）；\`agy\` 与 \`dsh\` 共享 ACP stdio 底座，\`dsh\` 支持隔离前缀 \`npm-package\` 与 \`latest\`/\`next\`/\`alpha\` 通道。开启 \`engineUpdate.autoUpdate\` 自动检查并经 \`retain\`/\`release\` 零中断热切。
- **核心配置域**（NS2 \`agent.config\`，活跃 \`root\`/\`member\` 节点可写）：\`engines\`（启停/鉴权/默认模型）、\`engineUpdate\`、\`accounts\`（\`agy\`/\`codex\` 订阅账号池零密钥元数据，含 \`hostDeviceId\`/\`storageKind\`/\`sharedTo\`/\`enabled\`/\`maxConcurrent\`/\`egressHint\`）、\`providers\`（扁平模型目录 + \`SecretRef\`）、\`hostAgent\`（\`defaultModel\` / \`dreamModel\`）、\`instructions\`、\`skills\`、\`skillSources\`、\`mcp\`、\`deviceOverrides\`。
- **关键接口**：\`GET/PUT /api/agent-config\`、\`POST /api/agent-config/model-test\`（连通性测试）、\`POST /api/agent-config/skill-sources/:id/sync\`、\`/api/devices/:id/engines*\`、\`/api/accounts\`（列表 / \`login/{start,poll,submit,cancel}\` / \`adopt-local\` 一键纳管 / \`PATCH|DELETE /:id\` / \`POST /:id/refresh-quota\`）；Bot 控制面 \`list_skill_sources\` / \`manage_skill_source\`。
- **订阅账号池与跨机租借边界**：\`refresh_token\` 仅存宿主机 \`<root>/state/accounts/<id>/\`（\`0600\`）或 \`host-home\` 原生目录，严禁跨机分发或写入 NS2；远端节点经 \`:8445\` mTLS \`account.lend\` 仅租借短期 \`access_token\`，由宿主机单主刷新与单点采集 Quota（经 5s 心跳汇总），多账号自动按 Quota 调度并在 429/401 时故障转移；跨机共享默认 \`sharedTo: 'all'\`，建议共享节点配置统一出口代理或 Tailnet Exit Node 防上游风控。
- **渲染目录与防双份注入**：渲染产物位于 \`<root>/state/agent-config/<rev>/<engine>/\`；**严禁**在 \`CODEX_HOME\`、\`<rev>/agy/\` 或 \`<rev>/dsh/\` 下手写 \`AGENTS.md\`（Codex 走 \`model_instructions_file\`、Agy 走 ACP \`systemPrompt.append\`、DSH 走 \`instructions.md + starhive.patch.yml\`，重复写入会导致全局指令双份加载）。
- **Skills 订阅源红线**：URL 仅允许 \`https://\`、\`ssh://\` 或 \`user@host:path\`（禁 \`file://\`、\`http://\`、\`ext::\`、内嵌密码）；拉取强制禁 symlinks/hooks/submodules；外部 Skill 名称禁止与内置 \`SYSTEM_SKILLS\` 冲突。

## 2. Unified Flow（定时 × 事件统一自动化）与执行策略

- **唯一调度引擎（\`UnifiedFlowEngine\`）**：
  - 统一承载定时（\`trigger.kind: 'schedule'\`）与事件/指标/GitHub 触发的自动化编排，控制面能力全面收敛至 \`flow.{list,get,upsert,toggle,delete,runNow,runs}\`。
  - 统一控制面工具与 Origin Gate：全部 Bot（\`bot:starhive\` 与 Scenario Bot）控制面提供 8 个统一 Flow 工具——只读/预览 \`list_flows\` / \`get_flow\` / \`list_flow_runs\` / \`draft_flow\`（事件轮可用），写操作 \`upsert_flow\` / \`toggle_flow\` / \`delete_flow\` / \`run_flow_now\`（受 Origin Gate 硬拦截，后台事件轮禁止直接执行，须经 \`draft_flow\` 预览卡确认后写入）。仅创世总控 \`bot:starhive\` 支持 \`targetBotId\`（\`list_flows\` 支持 \`"*"\`）跨 Bot 核查与管理 Flow（委托轮次禁止跨 Bot 写操作）。
  - 核心能力与闭环：支持 \`schedule\` / \`event\` / \`metric_threshold\` / \`github_issue\` / \`github_workflow_run\` 触发、二元来源信任 \`sourceTrust\`（\`trusted\` / \`untrusted\`）、零 Token \`preflight\`（Git/目录变更指纹与 Shell 门控）、跨机 \`remote_check\`（\`flow.remoteCheck\` 须协商 \`bot.v1\`）/ \`dispatch_task\`（支持等待收敛、Finding 提取转 Plan Task 与 \`readonly_scout\` 完成后交由 \`TaskAutoRecycler\` 0-Token 自动安全回收）/ \`bot_synthesize\` 与 \`AttentionGate\`（默认 \`on_anomaly_or_finding\` 正常零打扰 + 同指纹冷却防刷屏 + 静默期推迟）。
  - 主分支 CI/CD 监控（\`github_workflow_run\`）：ETag 轮询主分支 Workflow 失败/取消并按 \`(runId, runAttempt)\` 幂等去重；只读诊断需 PAT \`Actions: Read-only\`，开启 \`autoRerunTransient\` 瞬态自动重跑需 \`Actions: Read and write\`（403 或超限自动降级只读诊断）。开启 \`auto_if_trusted\` 自动修复时，\`approvalPolicy.autoRepairGuardrails\` 强制生效：连续 \`2\` 次 \`Starhive-Auto-Repair:\` 提交引发新红灯即触发熔断降级只读 Plan Task（绿灯或手动恢复清零）、同失败签名 \`24h\` 冷却与单仓并发锁（默认 \`1\`）。

## 3. 安全红线

- 修改全局 \`agentConfig\`（默认引擎、Provider、MCP 或 Skills 订阅源）前，**必须先通过原生问题卡向用户确认变更范围**。
- 严禁将 API Key / Token 明文写入配置、URL 或日志，一律使用 \`SecretRef\`。
`,
  renderBrief(): string {
    return ''
  },
}

export const STARHIVE_SUDO_OPS_SKILL_ID = 'starhive-sudo-ops'

export const STARHIVE_SUDO_OPS_SKILL: SystemSkillDefinition = {
  id: STARHIVE_SUDO_OPS_SKILL_ID,
  name: STARHIVE_SUDO_OPS_SKILL_ID,
  description:
    '在本机或向域内其他节点执行受控免密 sudo 特权运维命令、查询节点提权状态与审计日志时使用。',
  body: `# starhive-sudo-ops — 受控本地与远程免密 Sudo 运维规范

用于在本机或向域内其他在线节点执行受控特权命令，替代手工 SSH 密码或到处分发公钥。默认先只读诊断，**任何系统级写变更（重启系统服务、修改防火墙/网络/内核参数、安装卸载系统包、编辑 \`/etc\`）必须先通过原生问题卡向用户确认目标节点、命令与回滚方案**。

## 1. 接口契约（\`starhive-sudo\` 会话桥接 CLI & \`starhive-broker sudo\` 主 CLI）

Agent 会话中 \`PATH\` 已自动注入受限桥接命令 \`starhive-sudo\`（经本机 UDS + 会话 Token 与 Broker 通信，不暴露任何底层凭据）：

- **探测状态（只读）**：
  - \`starhive-sudo status [--node <deviceId|hostname>] [--json]\`（含 \`osIsolation\`、\`unitNeedsRefresh\` 与 \`legacyUnrestrictedRemoteBlocked\`）
  - \`starhive-sudo nodes [--json]\`（列出本机与域内在线节点、角色与在线态）
- **本机受控特权执行**（优先 \`-- <argv...>\` 无 shell 注入）：
  - \`starhive-sudo exec [--cwd <dir>] [--timeout <sec>] [--reason "<why>"] [--json] -- <cmd> [args...]\`
  - 需管道/重定向时显式使用：\`starhive-sudo exec --shell "<script>" [--cwd <dir>] [--timeout <sec>] [--json]\`
- **远程特权执行（活跃入域节点、非 Subtask，且目标节点须显式配置远程白名单）**：
  - \`starhive-sudo exec --node <deviceId|hostname> [--timeout <sec>] [--reason "<why>"] [--json] -- <cmd> [args...]\`
- **审计日志查询（只读）**：
  - \`starhive-sudo audit [--node <deviceId|hostname>] [--limit 20] [--json]\`
- **节点管理员一次性初始化 / 卸载**（须在目标节点交互终端由管理员以 \`sudo\` 运行）：
  - 仅本机（默认 Default Deny，\`allowRemote: false\`）：\`sudo node ~/.local/share/starhive-broker2/current/main.mjs sudo setup\`
  - 开启受控远程只读诊断白名单：\`sudo node ~/.local/share/starhive-broker2/current/main.mjs sudo setup --allow-remote --remote-profile readonly-diag\`
  - 开启指定服务远程启停：\`sudo node ~/.local/share/starhive-broker2/current/main.mjs sudo setup --allow-remote --remote-profile service-ops --remote-service tailscaled.service\`
  - 卸载：\`sudo node ~/.local/share/starhive-broker2/current/main.mjs sudo uninstall\`

## 2. 权限边界、默认拒绝与平台内核隔离

- **严格 Default Deny 与结构化白名单**：\`allowRemote\` 默认 \`false\`；即使开启 \`allowRemote: true\`，未配置 \`remoteProfile\`（\`readonly-diag\` / \`service-ops\` / \`custom\`）或 \`remoteRules\` 的存量节点升级后立即 Fail-Closed 拒绝远程 \`sudo.exec\`。远程一律禁止 \`--shell\`、未转义通配符、切目录/逃逸旗标（\`-C\`/\`--root\`/\`--file\` 等）及默认自定义 \`cwd\`；\`service-ops\` 硬禁止 \`starhive-sudod\` / \`com.starhive.sudod\`。
- **后端与平台防线边界**：\`sudoers\`（\`sudo -n\`）回退后端强制仅限本机调用（拒绝一切远程 \`sudo.exec\`）；Linux \`starhive-sudod\` 实施「systemd Unit \`InaccessiblePaths=\`/\`ReadOnlyPaths=-/etc/starhive-sudod\` + 子进程独立 Mount Namespace 遮蔽 \`/etc/starhive-sudod\` 与 \`/var/log/starhive-sudod\`」双层内核隔离（远程若无法创建子进程 mount ns 按 Fail-Closed 拒绝）；macOS \`sudod\` 在 \`status\` 如实上报 \`osIsolation: 'none'\`，禁止远程白名单放行通用 Shell/解释器/归档/文件工具，并通过 \`STARHIVE_SUDOD_AUTH_TOKEN_FILE\` 注入认证凭据。
- **单元漂移诊断与刷新**：若 \`status\` 返回 \`unitNeedsRefresh: true\`，在目标节点幂等重跑 \`sudo setup\` 升级 systemd unit（保留原有 \`auth.token\`）。

## 3. 安全红线

- **高危操作先确认**：执行破坏性或系统级变更前，必须先通过原生问题卡列出目标节点、精确命令与影响范围，获得确认后再执行。
- **多基址敏感路径硬拦截**：禁止借 \`sudo\` 访问 \`<root>/state/\`、\`/etc/starhive-sudod\`、\`/var/log/starhive-sudod\`、\`starhive-sudod.service*\`、\`10-sudod-auth.conf\`、\`/etc/sudoers*\`、\`starhive-net\`、\`starhive-hub\` 或其祖先目录（含隐式 \`/\` 基址相对路径校验）；严禁使用 \`pkill -f\` 等模糊杀进程命令。
`,
  renderBrief(): string {
    return ''
  },
}

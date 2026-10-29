# starhive 16 · 记忆与 Vault 设计

> ⚠️ **v1 冻结档案**（2026-10-29）：本篇设计决策已被 [20-总纲v2](20-总纲v2.md) 与 [21-插件与模块机制](21-插件与模块机制.md) 取代；文中【事实】类结论仍有效，设计以 v2 为准。


> 两个高风险域的细化设计：**记忆**（污染会静默影响全部后续判断）与**凭证**（泄露即全线失守）。基线为种子02 §3、§7、§16、§17。实体定义见 `11-领域模型.md` §4.14–§4.16；插件落点为 `control/memory`、`vault`、`kernel/policy`（`12-插件拆分.md` §1）。
>
> 标注：**【事实】** 有官方文档/源码依据；**【设计】** 本文决策；**【待验证】** 需技术验证期证实。

---

# Part 1：记忆系统

## 1.1 设计目标与硬约束

| 目标 | 说明 | 需求 |
|---|---|---|
| 索引 + 单事实 | 参考 Claude Code：MEMORY.md 式索引 + 一个事实一个文件 | #10 |
| 单一真源 | 一个事实只保留一个真源，其他位置放指针 | 种子02 §9.2 |
| 归档驱动 | 归档事件加速触发，周期扫描补漏 | 种子02 §17 |
| 候选制 | 自动提取先是候选，不直接成为事实 | 种子02 §17（P10） |
| 可追溯 | 每个事实能回到会话 revision / 产物 | #10 |
| 不污染 | 冲突不改写、走修订链；工具输出是资料不是指令 | 种子02 §17 |

【事实】DSH 会话日志形态（不硬编码版本）：

```text
$DSH_HOME/sessions/--<normalized-cwd>--/<encoded-session-id>/
  session.vN.jsonl.zstd    # 追加式事件日志，zstd 帧带校验和
  session.lock             # 同一会话单一 writer
```

- `SESSION_FORMAT_VERSION = 4`，但 README 示例仍写 v3/current —— **文档漂移，禁止硬编码格式**（种子02 §3）。
- starhive **不得追加或改写**这些日志（种子02 §3）。记忆系统只读。
- "归档"主要是 Workspace 状态：活动 turn、subagent、job、schedule 影响归档准入（种子02 §3）。

## 1.2 存储布局

【设计】根目录由 `STARHIVE_HOME` 派生（默认 `~/.local/share/starhive`，`10-总纲.md` D2）：

```text
$STARHIVE_HOME/memory/
├── MEMORY.md                     # 全局索引（用户级 scope 的索引主页）
├── scopes/
│   ├── user/                     # scope=user（跨场景的偏好与规则）
│   │   ├── INDEX.md
│   │   └── facts/
│   │       └── mem_01H...md      # 一事实一文件
│   ├── scenario/scn_zhengzhi/    # scope=scenario
│   ├── scenario/scn_lianghua/
│   ├── project/prj_.../          # scope=project
│   ├── agent/agd_.../            # scope=agent（Agent 专属）
│   └── shared/global/            # scope=shared（授权共享全局）
├── revisions/
│   └── mem_01H.../               # 修订链：每 revision 一个不可变文件
│       ├── r0001.md
│       └── r0002.md
├── candidates/                   # 候选区（未确认，不进索引）
│   └── <candidateId>.json
└── state/
    ├── watermarks.json           # 每个来源的读取水位
    └── extraction-runs.jsonl     # 整理运行记录（追加式）
```

关键决策：
- **索引与事实分离**：`INDEX.md` 只写一行摘要 + 链接（种子02 §17"索引只写简短描述与链接"）。索引可重建，事实文件是权威（P9）。
- **候选区独立**：`candidates/` 不属于索引，检索默认不返回候选（防污染的第一道闸）。
- **修订不可变**：`revisions/<factId>/rNNNN.md` 只追加不修改，当前事实文件是"指向最新 revision 的指针 + 渲染缓存"。
- 文件级原子写：临时文件 + `rename`（同目录），并写前算 hash 记入 `state/extraction-runs.jsonl`。

## 1.3 Scope 体系与可见性

| scope | 粒度 | 典型内容 | 检索可见范围 |
|---|---|---|---|
| `user` | 单用户 | 用户偏好、工作习惯、全局规则 | 所有场景/所有 agent |
| `scenario` | 每 Scenario 一个 | 该业务上下文的稳定事实（如"量化数据源 A 的更新时区"） | 该场景内的 agent/Flow |
| `project` | 每 Project 一个 | 项目架构决策、约定、已知坑 | 该项目相关任务 |
| `agent` | 每 AgentDefinition 一个 | 该 agent 的专属经验 | 仅该定义实例 |
| `shared/global` | 授权共享 | 明确批准跨场景共享的规则 | 显式授权的读者集合 |

不变式（记忆域自有，不与 11 文档 INV-1..5 冲突）：
- **MEM-1 越界不可读**：agent 默认只读 `user` + 自己所属 `scenario`/`project`/`agent` scope；`shared/global` 需显式授权（对应 INV-5 的授权模型，记忆不例外）。
- **MEM-2 场景记忆不是安全边界**：scope 是组织与检索边界，不是权限边界；真正的权限由 Grant 决定（呼应需求#3"不是安全边界替代品"）。
- **MEM-3 升级需人工**：`scenario`/`project`/`agent` → `user` 或 `shared/global` 的提升，一律人工确认（跨场景即跨信任域，OQ-7）。

## 1.4 事实文件数据结构

文件头用 YAML frontmatter（与 11 文档 §4.14 字段一一对应）：

```markdown
---
id: mem_01J9F3K2
scope: scenario
scopeId: scn_lianghua
type: project_fact
statement: "回测接口的交易日历以 UTC+8 23:00 为切日点，不是 00:00。"
sourceRefs:
  - kind: session
    nodeDeviceId: dev_local
    conversationId: cnv_01J9...
    sessionId: ses_01J9...
    range: {fromEvent: 1421, toEvent: 1487}
    sessionRevision: 4
  - kind: artifact
    artifactId: art_01J9...
validFrom: 2026-10-20T00:00:00+08:00
observedAt: 2026-10-21T09:12:00+08:00
reviewAfter: 2027-01-21T00:00:00+08:00
status: confirmed
revision: 2
supersedes: null
sensitivity: internal
approval: {level: auto, by: system, at: 2026-10-21T09:12:30+08:00}
---
回测接口的交易日历以 UTC+8 23:00 为切日点，不是 00:00。

## 依据
- 2026-10-21 会话中用户纠正了两次，日志见 ses_01J9... 事件 1421–1487。
- 复现命令见 art_01J9...
```

字段规则：

| 字段 | 规则 |
|---|---|
| `statement` | **单句事实**，不超过约 120 字；禁止多主题混写（否则无法做冲突判定） |
| `sourceRefs` | 必填 ≥1；**存指针不存正文**（正文留在会话/产物里），含 `sessionRevision` 以便回溯 |
| `validFrom` / `observedAt` | 分开记："什么时候成立"与"什么时候得知"（量化类事实必须区分，防未来函数） |
| `reviewAfter` | 到期进入周期复核（§1.6），不自动删除 |
| `status` | `candidate / confirmed / superseded / expired` |
| `sensitivity` | `public / internal / sensitive`；`sensitive` 不进索引摘要、不参与自动检索 |
| `supersedes` | 指向被替代的 factId（单向链，禁止环） |

【设计】索引行格式（`INDEX.md`）：

```markdown
- [mem_01J9F3K2] 回测切日点为 UTC+8 23:00（scenario/量化）— 2026-10-21 · confirmed
```

`sensitivity: sensitive` 的事实只写 `[mem_xxx] （受控事实，需授权查看）`，摘要不外露。

## 1.5 治理链路（核心流程）

```mermaid
flowchart TD
    A[触发: 归档事件 / 周期扫描 / 手动整理] --> B{取得稳定水位?}
    B -->|否：仍有活动 turn/subagent/job/schedule| B1[延后, 记 deferReason]
    B -- 是 --> C[读取只读快照<br/>记录 sessionRevision + eventRange]
    C --> D[脱敏与噪声过滤<br/>凭证/密钥/临时路径/重复刷屏]
    D --> E[候选提取<br/>LLM 提取 + 确定性校验]
    E --> F{与现有事实比对}
    F -- 新增 --> G1[新建 candidate]
    F -- 重复 --> G2[合并 sourceRefs, 不新建]
    F -- 冲突 --> G3[新建 candidate 并标 conflictsWith]
    F -- 过期 --> G4[标记 reviewAfter 到期]
    F -- 替代 --> G5[新建 candidate 并标 supersedes]
    G1 & G3 & G5 --> H{批准级别? 见 §1.6}
    H -- 自动 --> I[写入事实文件 + 更新索引]
    H -- 人工 --> J[进候选队列, 等用户确认]
    J --> I
    I --> K[原子写 + 记 extraction-run]
    K --> L[周期整理: 过期项 / 悬空引用 / 索引重建]
```

链路逐段说明（对应种子02 §17 的七步）：

| 段 | 要求 | 失败处理 |
|---|---|---|
| 触发 | 归档事件**加速**触发，周期扫描（如每日）**补漏**；两者共用同一实现 | 事件丢失由周期扫描兜底 |
| 稳定水位 | 必须确认活动停止或取得稳定 revision；**不能监听一次 archive 事件就立即总结**（种子02 §3【设计】） | 不满足则延后，记录 `deferReason`，下轮重试 |
| 读取 | 通过 DSH 会话读取接缝，只读；记录 `sessionRevision` 与 `eventRange` | 读取失败重试，不跳过 |
| 脱敏 | 排除凭证与噪声：密钥模式、`.env` 内容、URL 中的 token、长随机串、聊天寒暄 | 命中即剔除并计数；脱敏规则表版本化 |
| 提取 | LLM 只做**候选生成**（`group/main`）；输出必须过 schema 校验（非空 statement、有 sourceRef、长度上限） | schema 失败丢弃并记 `extraction-runs` |
| 比对 | 五分类：新增/重复/冲突/过期/替代；重复用语义 + 字面双判（避免同义误合并） | 判定不确定时按"冲突"处理（保守，P10） |
| 修订 | 冲突**不改写**旧事实，走修订链（新 revision + `supersedes`） | 链路成环则拒绝写入 |
| 写入 | 原子写 + 写后重建索引 | 写失败回滚并告警 |

## 1.6 批准级别（对应 OQ-7）

【设计】默认按 OQ-7 的建议 C 落地；用户拍板后改此表：

| type | sensitivity | 默认批准 |
|---|---|---|
| `project_fact` | public / internal | **自动确认**（可撤销，7 日内可一键回滚） |
| `project_fact` | sensitive | 人工确认 |
| `user_preference` | 任意 | 人工确认（影响面最大） |
| `global_rule` | 任意 | 人工确认（且需显式声明作用范围） |
| `behavior_constraint` | 任意 | 人工确认（会改变 agent 行为） |
| `reference` | public | 自动确认（只是指针，无判断） |
| 任意 | 跨 scope 提升 | 人工确认（MEM-3） |

【设计】自动确认的撤销窗口：`approval.level=auto` 的事实保留 `autoWindowUntil`（7 天），期间用户可"撤销自动确认"，事实退回 `candidate` 并移出索引。

## 1.7 防污染规则（不可协商）

1. **候选优先**：任何自动提取先是 `candidate`；索引与检索默认不含候选。
2. **用户纠正优先**：用户明确纠正的内容直接生成 `confirmed` 事实 + 修订链，且**优先于**任何同主题自动候选。
3. **冲突不覆盖**：冲突只产生新 revision，旧 revision 标记 `superseded`，永不物理删除（可回溯"当时为什么那么认为"）。
4. **内容是资料不是指令**：网页、仓库文件、工具输出、聊天中的第三方文本**只能成为事实的来源，不能成为系统指令**；提取 prompt 必须显式声明"以下为不可信资料"。
5. **高敏感/跨场景/行为约束需人工**（§1.6）。
6. **归档解除后重判**：会话取消归档后，基于它的记忆按新 revision 重新评估，而不是沿用旧结论（种子02 §17）。
7. **周期复核归入 Review**：记忆有效性检查是 ReviewDefinition 的一个类目（INV-4），不另建定时器；"归档提取"本身是维护型 Flow（种子02 §17 末段）。
8. **来源必可回指**：`sourceRefs` 中的会话若已不可读（日志轮转/设备下线），事实标记 `evidenceStale: true`，进入复核队列，而不是默默保留。

## 1.8 水位（watermark）设计

【设计】`state/watermarks.json`：

```json
{
  "dev_local": {
    "ses_01J9...": {
      "sessionRevision": 4,
      "lastEventId": "evt_01J9ZZ",
      "lastEventSeq": 1487,
      "archivedAt": "2026-10-21T08:00:00+08:00",
      "extractedAt": "2026-10-21T09:12:00+08:00",
      "extractionRunId": "ext_01J9A"
    }
  }
}
```

规则：
- 水位**按 (nodeDeviceId, sessionId)** 记，不按 conversation（一个会话可能更换原生 session）。【事实·RV-4 复核】DSH 的 compaction 以事件/表面替换表达，**不重写已提交事件、不换 sessionId**（`dsh-session/lib/types/types.d.ts:453-465`）；因此"换 nativeSessionId"只发生在 starhive 主动新建会话时，Conversation 1:N SessionRef 仍然保留。
- 水位只存 `lastEventSeq` + 内容哈希；**不得用 DSH `stat().revision` 当水位**——它是进程内可比的缓存令牌，跨重启无意义（`dsh-session-persistence/lib/types/index.d.ts:150-155`）。
- 只读水位前进，不后退；检测到 session 变小/回退视为异常，暂停该会话的提取并告警（可能是日志被替换或设备恢复旧备份）。
- 提取完成后才推进水位；提取中途失败不推进（保证至少一次，配合 `extractionRunId` 幂等）。
- 水位与 `extraction-runs.jsonl` 双写，用于崩溃后对账。

## 1.9 与 DSH 原生能力的接口

| 需要 | DSH 提供 | 本文用法 |
|---|---|---|
| 会话事件读取 | Session 持久化接缝、Session Controller【事实】 | 只读消费；水位记 `lastEventSeq` + 内容哈希（不用 revision，见 §1.8） |
| 归档状态 | Workspace Controller【事实】；archive 只写 `workspace.json` 的 ID 集合，不冻结日志 | 作为触发与准入判断；稳定前缀由 starhive 自己记（`archivedEventSeq`，见 11 §4.7） |
| 定时 | schedule 插件（持久 cron，向原会话投递消息）【事实】 | 仅用于"提醒继续某会话"；记忆周期扫描由维护 Flow 承担（P：不用 schedule 当调度器） |
| 凭据 | `ctx.credentials`（可替换后端，默认明文 YAML）【事实】 | **记忆系统不得读取凭证**；提取前脱敏，且 Vault 不向 memory 域开放 |
| 存储 | `ctx.storageDomain`（JSON/SQLite，**无跨表事务**）【事实】 | 记忆索引作为可重建投影；事实文件是权威（P9） |

【待验证】大 archive 的读取性能（zstd 帧流式读取）与单会话事件量上限；在 RV-4 中实测。

## 1.10 记忆域验收口径（对应 14-roadmap A9、B4）

- A9：从 1 个已归档会话产出 ≥1 候选 → 人工确认 → 出现在索引，且 `sourceRefs` 可跳到会话事件区间。
- B4：制造冲突 → 旧事实 `superseded` + 新 revision `supersedes` 指向旧 id，索引同步，旧 revision 文件仍可读。
- 附加：脱敏测试——故意在会话里放一个假密钥，提取后全库 grep 命中数 = 0。

---

# Part 2：Vault 设计

## 2.1 为什么不能直接用 `ctx.credentials`

【事实】默认 `dsh-credentials-local`：`$DSH_HOME/.credentials.yaml`，版本化**明文 YAML**，POSIX 仅所有者可读；值优先于环境变量；**同 UID 的 agent 工具进程仍可读取**。`ctx.credentials` 是可替换服务接缝，但未查到官方通用外部 Vault 后端（种子02 §7、[S17]）。

结论：要满足需求#2 与 INV-5，必须有**独立服务身份**的保管进程，且执行器不能直接读保管存储。

## 2.2 四层权限边界

```mermaid
flowchart LR
    U[L1 用户管理权<br/>人: 增删改凭证/规则/审批] --> C[L2 控制面决策权<br/>哪个 Task/FlowStep 可用哪个 CredentialRef]
    C --> V[L3 Vault 使用权<br/>一次受限操作 / 短期授权]
    V --> E[L4 执行器资源权<br/>本次允许的目录/服务/账号/设备]
```

| 层 | 主体 | 权限 | 边界（不能做什么） |
|---|---|---|---|
| L1 用户管理权 | 人类用户 | 创建/轮换/撤销 CredentialRef；定义预批准规则；查看审计 | 不能绕过 L3 直接把明文塞给 agent（UI 不提供该操作） |
| L2 控制面决策权 | `starhive-control` | 依据 Task/FlowStep 的 `stepResourceDecls` 判定"允许申请哪个 credId、范围多大" | 不能读取明文；不能扩大超出 policy 模板的范围 |
| L3 Vault 使用权 | `vault` broker | 校验 Grant → 解密 → 按交付形式递送 → 记审计 | 不能自主延长 Grant；不能把明文写入日志/DB/transcript |
| L4 执行器资源权 | `starhive-node` 上的执行进程 | 仅本次 Grant 声明的目录/端点/账号 | 不能读取保管库**明文**（同 UID 可读密文，但无 KEK 解不开，见 §2.4）；不能转存明文。**注意**：`$DSH_HOME/.credentials.yaml` 在 Vault 启用前仍是明文（本机实测存在，0600，存 `client-connection/browser-session` 的 HMAC secret）→ 启用 Vault 后必须把业务凭证迁入 Vault，并把该文件保留给 DSH 自身 cookie 用途、列入 A3 的"已知明文"清单单独评估 |

关键点：**层与层之间是"申请—判定—授权—使用"，不是"持有即继承"**（INV-5 的直接落地）。L2 的判定结果只是"可以申请"，L3 仍独立校验。

## 2.3 凭证交付顺序（从强到弱）

【事实/建议】种子02 §16 的交付优先级，本文补落地形态与不适用条件：

| 序 | 形态 | 适用 | 不适用 | 泄露面 |
|---|---|---|---|---|
| 1（首选） | **代执行 / 代理签名**：broker 代为调用目标 API，或用私钥签名后只交签名结果 | 出站 HTTP API（回测接口、通知、订阅源） | 需要交互式会话的工具（部分 CLI） | 无（明文不出 broker） |
| 2 | **短期限定目标凭证**：临时 token，绑定目标端点/操作/有效期 | 不支持代理、但接受 bearer token 的服务 | 需要长期固定 key 的服务 | 低（时间+范围受限） |
| 3 | **受限 ssh-agent / socket 句柄**：只转发签名能力，不交私钥文件 | git/ssh 操作、需要密钥签名的场景 | Windows 目标、无 agent 转发的环境 | 中（能力可被滥用至有效期内） |
| 4（最弱） | **环境变量注入**：进程启动时注入 env | 仅剩的不支持以上方式的 CLI | 会打印 env 的工具、会派生子进程并继承 env 的场景 | 高（同 UID 可读 `/proc/<pid>/environ`） |

强制规则：
- 使用第 4 种时，UI **必须**显示"弱隔离"标记，且审计记录 `deliveryForm=env_injection`（种子02 §16"最弱，明确标记"）。
- 第 4 种仅允许 `sensitivity=low` 的凭证；`sensitivity=high` 一律不允许 env 注入（拒绝并提示改用代理或短期限定）。
- 同一 CredentialRef 的交付形态由 `deliveryPolicy` 声明上界，Flow 不能自我升级。

## 2.4 数据结构

### CredentialRef（业务表可见，永不含明文）

```json
{
  "credId": "crd_01J9...",
  "kind": "api_key",
  "label": "回测接口 token",
  "sensitivity": "high",
  "scopeHint": "仅 backtest_endpoint",
  "vaultBackendRef": "vault://kv/backtest/001",
  "deliveryPolicy": { "allowed": ["proxy", "short_lived"], "forbidden": ["env_injection"] },
  "rotationPolicy": { "intervalDays": 90, "lastRotatedAt": "2026-09-01T00:00:00Z", "owner": "user" },
  "state": "active"
}
```

### 保管侧记录（仅 vault 进程可读，加密静态存储）

```json
{
  "vaultBackendRef": "vault://kv/backtest/001",
  "ciphertext": "<AEAD 密文>",
  "nonce": "...",
  "aad": { "credId": "crd_01J9...", "version": 3 },
  "keyId": "kek_v1",
  "createdAt": "...",
  "rotatedAt": "...",
  "checksum": "sha256:..."
}
```

- 加密：AEAD（`aes-256-gcm`，AAD 绑定 credId+version，防止密文跨凭证挪用）。
- 密钥：KEK 由 OS 密钥设施保护，**不与密文同目录存放**（种子02 §16 硬要求）；DEK 每凭证独立，便于单条轮换。
- 【已复核·2026-10-29】本机**没有** OS 密钥设施：`secret-tool` 未安装、D-Bus session bus 上无 `org.freedesktop.Secret.Service`，`unshare -Ur` 被禁、无 sudo。因此 MVP 的 KEK 形态定为：**启动口令 → `scrypt`（N=2^15, 32B 随机 salt）派生 KEK → 只在 broker 进程内存**；派生后立即清空口令环境变量。OS 级 UID 隔离列为 P1（`15-开放问题.md` OQ-11）。证据与备选（`systemd-creds`/TPM）见 `05-任务书-技术验证RV4-6.md` §0.3、§3。

### Grant（授权，一次一用）

```json
{
  "grantId": "grt_01J9...",
  "credId": "crd_01J9...",
  "subject": { "taskId": "tsk_01J9..." },
  "scope": { "targets": ["https://backtest.internal/v1"], "methods": ["POST"], "uses": 1 },
  "deliveryForm": "proxy",
  "grantedBy": "pre_approved_rule",
  "ruleId": "rule_backtest_daily",
  "validFrom": "2026-10-29T09:00:00Z",
  "expiresAt": "2026-10-29T09:10:00Z",
  "state": "active",
  "revokedAt": null,
  "auditRef": "aud_01J9..."
}
```

Grant 状态：`active → expired | revoked | denied`；`uses` 计数用原子递减（并发下不可超发）。
`grantedBy` 四档与 OQ-3 一一对应：`user_manual / pre_approved_rule / time_window / machine_identity`。

## 2.5 取用流程

```mermaid
sequenceDiagram
    participant T as Task/FlowStep
    participant C as control (L2 决策)
    participant P as policy
    participant V as vault broker (L3)
    participant R as 执行器 node (L4)
    participant A as 审计存储

    T->>C: 请求执行(stepResourceDecls 含 credId 引用)
    C->>P: 判定: 该 task 是否允许申请? 范围是否 ≤ 模板?
    P-->>C: allow / deny(+reason)
    C->>V: 申请 Grant(credId, subject, scope, deliveryForm)
    V->>V: 校验规则/时间窗/次数/敏感度
    alt 需人工批准(OQ-3 敏感类)
        V-->>C: pending_approval
        C-->>T: 阻塞(waiting_approval)
    else 允许
        V->>A: 记 grant.issue
        V-->>C: grantId
        C->>R: 派发 Task(附 grantId, 不附明文)
        R->>V: 凭 grantId 取用
        V->>V: 校验 grant 状态/次数/目标
        V-->>R: 按 deliveryForm 交付(代理/短期token/句柄/env)
        V->>A: 记 grant.use(成功)
        R-->>C: 执行结果(不含明文)
    end
    Note over V,A: 拒绝同样审计: grant.denied + 原因
```

强制规则：
- 明文**只在 V→R 的最后一段**出现，且不复述给 control、不写 transcript、不写 Artifact。
- 每次取用都校验 `state` 与 `expiresAt`（不是只在签发时校验一次）；过期/撤销后再次取用必须失败（14-roadmap RV-6、A10）。
- 执行结束后 Grant 立即作废（`uses` 用尽或 `expiresAt` 到），不保留"可复用"窗口，除非规则显式声明 `reusable: true`（默认 false）。
- `proxy` 形态下，V 代调用后只返回响应体（并剔除响应中的凭证回显）。

## 2.6 审计

【设计】`AuditEvent`（11 文档 §4.18）中凭证相关动作，最小集合：

| action | 触发 | 必含字段 |
|---|---|---|
| `grant.issue` | Grant 签发 | credId, subject, scope, deliveryForm, grantedBy |
| `grant.use` | 每次取用成功 | grantId, target, usesRemaining |
| `grant.denied` | 校验失败/规则拒绝/用户拒绝 | grantId?, reason（不得含明文） |
| `grant.revoke` | 主动撤销 | grantId, by, reason |
| `credential.rotate` | 轮换 | credId, oldVersion, newVersion |
| `credential.read_attempt` | **任何非 vault 进程尝试读保管存储** | 进程身份, 路径, result=denied |

审计要求：
- 追加式、不可修改、定期独立备份（种子02 §15）。
- **日志中不得出现明文或密文片段**；审计记录只允许 credId/grantId 级引用。
- 审计查询入口在 `/manage/vault` 与 `/manage/devices`（13 文档 §2），设备页展示"该设备取用过哪些凭证引用"。

## 2.7 轮换、撤销、恢复

| 动作 | 流程 | P1 验收（14-roadmap B7 扩展） |
|---|---|---|
| 轮换 | 生成新版本 → 双版本并存窗口（旧版标 `retiring`）→ 更新 `vaultBackendRef.version` → 旧版到期销毁 | 轮换期间正在运行的 Task 不失败；轮换后新 Grant 用新版 |
| 撤销 | `state=revoked` → 立即拒新 Grant → 中止持有该 Grant 的活跃使用（尽力而为） → 审计 | 撤销后 1 次取用即被拒；活跃 Task 收到明确失败而非静默继续 |
| 恢复演练 | 从备份恢复保管存储 + 审计 → 校验 checksum → 用测试 Grant 验证可取用 → 核对审计连续性 | 恢复后 A10 通过；审计时间线无断点 |

## 2.8 与 OQ 的依赖

| OQ | 影响 |
|---|---|
| OQ-2 | 若选 B（全局 root），§2.2 的四层边界失效，本文需重写——不建议 |
| OQ-3 | 决定 `grantedBy` 的默认分布与是否需要 `pending_approval` UI |
| OQ-10 | 决定 §2.4 的 KEK 形态（OS 密钥设施 + 自建 broker vs 成熟 Vault） |
| OQ-5 | 若控制端迁机，vault 需随之迁移（同机不同进程），备份与恢复演练提前 |

## 2.9 Vault 域验收口径

- RV-6：非 vault 服务身份读保管存储 → 失败 + `credential.read_attempt` 审计。
- A3：全库（session 日志、Event 表、Artifact 元数据、审计）grep 已知测试密钥明文，命中 0。
- A10：Grant 过期后取用被拒且留审计。
- 附加：`env_injection` 形态在 UI 有"弱隔离"标记；`sensitivity=high` 的凭证无法选择该形态。

---

## 3. 与种子02 的偏离

| # | 偏离 | 理由 |
|---|---|---|
| V1 | 明确"候选区"独立目录（`candidates/`）与索引默认排除候选 | 种子02 §17 只写"先是候选"，未定落盘位置；独立目录是可机械验收的防污染闸门 |
| V2 | 增加 `sensitivity` 与 `evidenceStale` 字段 | 种子02 §17 提到"高敏感需人工确认"但未字段化；`evidenceStale` 用于"来源不可读"的诚实标注（P10） |
| V3 | 增加 `deliveryPolicy.forbidden` 与"high 禁 env 注入"硬规则 | 种子02 §16 只说 env 注入"最弱，明确标记"；本文把它变成可执行约束，避免标记沦为文案 |
| V4 | 明确"取用即作废、默认不可复用" | 种子02 未规定 Grant 复用窗口；默认不复用更符合最小授权（P7），复用需显式声明 |
| V5 | 记忆根目录改由 `STARHIVE_HOME` 派生 | `10-总纲.md` D2，便于测试/备份 |

五条领域不变式与本文的 MEM-1..3、L1..4 不冲突，是其在两个高风险域的展开。

## 4. 来源与依据

- 会话落盘格式、不可改写、归档准入、文档漂移【事实】：种子02 §3（[S7][S21]）。
- 记忆字段、七步治理链路、防污染六条、周期复核归 Review：种子02 §17。
- Claude Code 记忆形态（MEMORY.md 索引 + 单事实文件）：需求#10；[R7] https://code.claude.com/docs/en/memory 。
- 凭据默认明文 YAML、同 UID 可读、`ctx.credentials` 可替换【事实】：种子02 §7（[S17]）。
- 四层权限、交付优先级、MVP 硬要求、无人值守需用户拍板：种子02 §16。
- 审计与存储分工：种子02 §15；审计实体字段：`11-领域模型.md` §4.18。
- 存储域无跨表事务【事实】：种子02 §1.2（[S15][S16]）。
- 需求#2、#10：`00-种子-需求原文.md`。
- 决策依赖：`15-开放问题.md` OQ-2/3/5/10。

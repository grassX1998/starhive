# starhive 迁移为单个标准 DSH 插件 · 迁移计划（v2，未实施）

> 状态：**已实施并在生产切换完成（2026-11-14）**。落地记录见 docs/PROGRESS.md 当日条目；本文件保留为设计依据与 runbook。
> 生成：2026-11-14。依据：上一轮 workflow 草案 + 两路对抗评审（生产安全 / DSH 机制），本轮补跑的 6 路清点（前端+契约、核心层、通信层、设备层、仓库消费方、DSH 机制补测，含 `/tmp` 下纯内存 Cordis 实验）。
> 目标（用户已拍板）：starhive 以**一个 bundle、Plugins 页一张卡片、一个 Loader 行**出现；内部模块在父插件 `apply` 内组合，对用户只暴露一个插件、一份 Config。
> 仓库纪律：设计变更先改 `docs/21-插件与模块机制.md` 再动代码——本计划落地时 P1 第一步就是改 docs/21。

---

## 0. 结论

1. **单行可行，且 host + web 能同在这一行。** 同一个包既有 host `apply` 又声明 `dsh.client` 时，Plugins 页只显示 1 行；客户端模块挂在该 entry 上，不另成行（`dsh-plugin-manager/lib/index.js:2930-2944`；`dsh-client-modules/lib/index.js:600-613,780-816`）。代价：这一行的开关同时启停 host 与浏览器两半。
2. **必须新建聚合包 `packages/dsh`（`@starhive/dsh`）。** 不能放进 `packages/web`（D-4 禁止 web 依赖 control：`eslint.config.mjs:65-71`、`scripts/check-package-deps.mjs:96-104`、`.dependency-cruiser.cjs:113-120`）；也不能放进 `packages/control`（D-5 禁止 control 依赖 web；且 DSH 只对 Loader 行的**精确包名**读 `dsh.client`，子路径名如 `@starhive/control/api` 读不到，`dsh-client-modules/lib/index.js:812-816`）。
3. **浏览器模块 id = 行的包名**，所以 shell 模块 id 要从 `@starhive/web` 改为 `@starhive/dsh`。改动面很小：`packages/web/build.client.mjs:30`（SHELL_ID）及输出目录，`packages/web/src/views/device/terminal-xterm.ts:43,47,53,84` 共 4 处字面量。`@starhive/web-icons` / `@starhive/web-term-xterm` 可以不改名，**前提是新旧行原子切换**：同页两个包都注册同一 factory id 会抛 `duplicate factory registration`（`dsh-client-modules/lib/client.js:708-710`）。
4. **"整组重启"正是必须的语义，也是最大的运维代价。** 实验证实：entry 的非 volatile 配置一变，Loader 就 `restart()` 整棵子树（`cordis-plugin-loader/src/config/entry.ts:101-109`；实测 dispose 后全部重新 apply）。这对正确性是好事：policy / sessions-mgmt / devices 的仓库注册不能单独重入，transport 的 HTTP 路由和 durable consumer 也不可注销，只有整组重建才安全。代价是**任何一次配置改动**都会让 8791/8792 关闭后重绑、所有 node 断线重连，并让 artifacts 对每个 release 目录做一次**同步**全量重哈希（R1_FIN 约 7 万文件），期间阻塞 control 事件循环（3081 也受影响）。
5. **新发现的高危项：父插件（entry 根 fiber）绝不能调用 `ctx.fiber.update()`（不带 `noSave`）或 `ctx.fiber.dispose()`。** 实验证实：两者都会让 Loader 把整棵已求值的配置树写进受 git 跟踪的 `profiles/default/cordis.yml`，`!!js` 会被展开成明文 token（`cordis-plugin-loader/src/index.ts:115-121,160-165`；`dsh-app-boot/lib/index.js:295-331`）。Plugins 页开关（只写 `disabled`）和 config-editor 会保留 `!!js` 标签，是安全的。
6. **node broker 不在范围内。** node-local 与远端 broker 都不经过 starhive profile 或 Loader 行（`scripts/node-local.mjs:37,130-201`；`scripts/deploy/broker-launcher.mjs:16,126-128`）。

---

## 1. 已核实事实（对上一版草案的修正）

| 主题 | 事实 | 出处 |
|---|---|---|
| 生产进程 | control = pid 3913917，监听 10.156.217.13:3081、127.0.0.1:8791（mTLS）、127.0.0.1:8792（bootstrap）。生产 gateway 是**另一个进程**：systemd user 服务 `starhive-gateway`（pid 2520214，监听 10.156.217.13:8843/8844）。另有 4 个 `/tmp/starhive-gw-*`、`/tmp/gwcli2-*` 测试 gateway（如 pid 3532378 占 127.0.0.1:8843/8844），control DB 里没有它们的记录 | `ss -ltnp`；`ps`；设备层清点 |
| HMR | profile 模式下 dsh-base 的 `hmr` 默认开启，profile 里没有覆盖。改 patch / bundles 会**立即热重组**；重组时还会替换"磁盘上已变化的 linked 包模块" | `dsh-base/cordis.patch.yml:28-32`；`dsh-hmr README:49` |
| **web lib 已比进程新** | `packages/web/lib/*` 6 个文件构建于 11-14 11:10，晚于 control 启动（11-02 19:21）；control/contracts/vault/gateway 的 lib 没有变化。也就是说，**下一次任意 HMR 重组都会把当前 web 产物热换进生产**，而这份产物对应的源码含他人未提交的改动 | `find -newermt` |
| config 覆盖 | 按 id 覆盖时**整体替换**，不深合并；覆盖不存在的 id 只 warn 后跳过 | `cordis-plugin-include/lib/index.js:90-101` |
| 子插件 | 父插件 dispose 时子插件全部 dispose，并发执行，顺序受依赖约束；兄弟子插件可以互相 inject（服务在根 reflect store，全局可见，重名抛错）；子插件**不进** inventory / Plugins 页；**子插件 FAILED 时父插件仍显示 ACTIVE** | `cordis/src/fiber.ts:265-297,702-713`；`reflect.ts:237-336`；实验 q1/q1b |
| volatile | 只改 `Schema.xxx().volatile()` 字段时不重启，只发 `loader/volatile-update`（按 entry 根 fiber 过滤）；Plugins 页行配置表单**只覆盖 volatile 字段** | `entry.ts:141-197`；`dsh-client-ui-plugin-manager/lib/client.js:6857-6864`；实验 q3 |
| markConsumersReady | api 的 inject 已包含所有注册 transport consumer 的服务（tasks、devices、agents 等 16 项），它在 apply 末尾调用 `markConsumersReady` 有依赖保证，不依赖"最后一行"这个行顺序 | `packages/control/src/api/index.ts:78-95,418-420` |
| 迁移 | 42 个迁移 id 按字符串去重，每条独立事务，**没有 down 迁移**；含不可逆项：devices/0008 DROP 两张表，transport/0003 DELETE tty 行等。生产库 `schema_migrations` 已有 42 行，与代码一致 | 核心层清点（只读查询） |
| DB 与 PKI | 生产没有设 `STARHIVE_HOME`，实际是 `~/.local/share/starhive/starhive.db`（约 48 MB，WAL 约 15 MB）；PKI 在 `~/.local/share/starhive/pki`。PKI 与 DB 里的 control_instance 行绑定，两者不一致时 transport 直接 throw | `/proc/3913917/fd`；`transport/pki.ts:333-341` |
| 生产 env | control 进程环境里有 `STARHIVE_ARTIFACT_RELEASES`、`STARHIVE_INITIAL_RELEASE_DIGEST`；**没有** `STARHIVE_HOME`、`STARHIVE_TRANSPORT_PORT`、`STARHIVE_GATEWAY_*`。重启时必须原样复现这份环境 | `/proc/3913917/environ`（只过滤 STARHIVE_*/HOME） |
| cordis 双实例风险 | 只有 profile `node_modules` 顶层的外链才算 linked root，peer `@deepseek-ai/cordis` 才会路由到 DSH 自带那份。如果 profile 只链接 `@starhive/dsh`，contracts/control 会落到各包 devDependency 里的 cordis，形成两份实例（源码推断，未实测） | `dsh-app-boot/lib/index.js:744-772,1425-1433` |
| contracts / web host 行 | 两行的 host `apply` 都只打一行日志，没有服务、没有 config，合并时直接丢掉 | `packages/contracts/src/index.ts:37-46`；`packages/web/src/index.ts:29-31` |

---

## 2. 目标形态

### 2.1 包结构

```
packages/dsh/                 @starhive/dsh   （新，仅组装，不含业务代码）
  package.json                dsh.bundle.patch / dsh.client / exports / files / engines.dsh 0.2.2-alpha.2
  cordis.patch.yml            bundle patch：insert 一行 id=starhive, name=@starhive/dsh（可分发默认 config）
  src/index.ts                具名 name / Config / inject / apply（host 父插件）
  lib/index.js                tsup 产物
  lib/client.js               由 packages/web/build.client.mjs 以 SHELL_ID='@starhive/dsh' 输出
  lib/client.term.js          xterm 懒加载 chunk，必须与 client.js 同目录
  locale/{zh,en}.json         meta.title / meta.description / meta.detail
  icon.svg                    ≤256 KiB，包内真实文件（非软链）
```

- `@starhive/web` 保留为**源码/构建包**，去掉它的 `dsh.client` 声明，也不再作为 Loader 行。
- `@starhive/control` 的 18 个子路径 exports 和 tsup entry **全部保留**：m1–m5 acceptance、node-local-smoke、gw-local-up、toolchain-pack 都直接 load `lib/<域>/index.js`（消费方清点）。
- `@starhive/contracts` 不再是插件行，只作为库依赖。

### 2.2 父插件 apply

- 根入口用具名 `name / Config / inject / apply`，不 default 导出 class（host-plugin 规则）。父插件自身 `inject: []`，让各子插件按自己的 inject 等待依赖。
- 按依赖顺序调用 `ctx.plugin(子, cfg.子)`：
  `store → policy → dshkit → sessions-mgmt → transport → artifacts → devices → gateways → tasks → agents → scenarios → todo → flow → review → memory → vaultsvc → mainagent → api`
  - store、dshkit 没有 `plugin` 对象导出，用 `import * as` 拿命名空间传入；其余子模块用 `x.plugin`。
  - artifacts 没有导出 Config schema，传入时要补写一份 Schemastery（否则既没有校验，也没有表单）。
  - **调用顺序不等于激活顺序**：激活由 inject 决定。两条顺序约束要用 inject 显式表达，并写进测试：(a) scenarios 早于 todo（roadmap seed 依赖，`cordis.patch.yml:146-148`）；(b) agents 早于 flow 的 catch-up（tasks 的 target resolver 由 agents 设置）。约束 (c) "api 最后、再 markConsumersReady"已由 api 的 inject 保证（§1）。
- **健康汇总**：子插件 FAILED 时父插件仍是 ACTIVE（实验 q1b）。父插件要监听子 fiber 状态，任一子插件失败时打 error 日志，并对外暴露一个 `starhive.health` 状态（供 api 和 web 显示）。否则 Plugins 页上一张绿卡片背后可能挂着一个起不来的 transport。
- **禁用调用**：父插件代码里禁止 `ctx.fiber.update(…)`（不带 noSave）和 `ctx.fiber.dispose()`（§0-5）。建议加一条 lint 规则或单测守住。
- 内部开关：`gateways.enabled=false` 只阻断 deploy 类操作，服务和 API 照常注册（`gateways/service.ts:665,1771-1776`）。如果需要真正关闭，由父插件决定是否 `ctx.plugin` 它，但共享仓库 `gateways`（control_instance）不能随之移除，transport/devices/api 都在用。

### 2.3 web 客户端随行交付

- `build.client.mjs`：`SHELL_ID='@starhive/dsh'`，输出到 `packages/dsh/lib/`。
- `terminal-xterm.ts:43,47,53,84`：`__DSH_BOOT__` 行 id、rev 匹配串、`plugins/@starhive/dsh/client.term.js`。
- `packages/dsh/package.json` 的 `dsh.client`：`platform: 'web'`，inject 照抄 web 现有的 4 项（dsh-client-connection、dsh-client-ui-layout、dsh-client-ui-session、dsh-api-session-controller）。
- `packages/web` 下有他人未提交的改动（plugins.tsx 等），**P1 开始前先与改动者协调合并**，不要在其上直接改。

---

## 3. 单一 Config 设计

### 3.1 分节与"单一来源"字段

| 分节 | 字段 | 派生到 | 可分发默认 | 本机值来源 |
|---|---|---|---|---|
| `home` | home?、dbPath? | store、transport（pki 根） | 不写（回落 env → `~/.local/share/starhive`） | 不写（生产就是默认值） |
| `webUser` | id、token | policy.tokens、api.webUserId/Token、flow.webUserId（gateways 里硬编码的 'web' 顺带收敛） | id=`web`，token 无 | **token 只走 env**（`!!js process.env.STARHIVE_WEB_TOKEN`） |
| `self` | deviceId、name、capabilities | devices.self*、agents.definitions[].deviceId、memory.maintenanceDeviceId | 不写（不自注册） | profile |
| `endpoints` | publicHost、transportPort、bootstrapPort、gatewayBootstrapPort、gatewayMtlsPort | transport.serverHost/port/bootstrap.port/public*Url，gateways.bindHost/ports/control*Port，api.enrollment.trustedOrigins | 127.0.0.1 / 8791 / 8792 / 8843 / 8844（**修正 transport 代码默认 8787 与 gateways 源码默认 ZT 地址**） | profile（10.156.217.13） |
| `transport` | path、bootstrap.{enabled,routeId,installScriptPath,bootstrapArtifactPath,initialReleaseDigest} | transport | 结构默认，路径为空 | profile + env（`STARHIVE_INITIAL_RELEASE_DIGEST`） |
| `artifacts` | releaseDirectories、limits | artifacts | [] | env（`STARHIVE_ARTIFACT_RELEASES`，现在只在进程环境里） |
| `gateways` | enabled、defaultDeploymentMode、releaseDirectories、ssh* | gateways | enabled=true、local-managed、[] | profile / env |
| `agents` | definitions | agents | [] | profile（modelGroup 依赖 magpie provider） |
| `memory` | maintenanceAgentDefId、maintenanceSchedule | memory | 不写（不发布维护定义） | profile |
| `sessions` / `review` | tickIntervalMs | sessions-mgmt / review | 30000 / **待拍板**（代码默认 0，生产 30000） | — |
| `vault` | lockPolicy、readProbeIntervalMs | vaultsvc | wait / 5000 | — |
| `tty` | allowDevices | policy.ttyDevices | [] | — |
| `dsh` | promptTimeoutMs、pageSize | dshkit | 空 | — |

- 删除 transport 的死字段（ackTimeoutMs、drainBatchSize、reconcile*、tty*，没有接线，transport 清点）。或者至少不在新 Config 里暴露。
- **volatile 候选**：`sessions.tickIntervalMs`、`review.tickIntervalMs`、`vault.readProbeIntervalMs`、`tty.allowDevices`。标成 volatile 后，改它们不会触发整组重启，Plugins 页行配置表单也能编辑（§0-4、§1）。需要子模块支持运行时读取（P1 内改造，逐项评估；做不到的就保持非 volatile）。

### 3.2 两层落点（因为覆盖是整体替换）

- **bundle patch**（`packages/dsh/cordis.patch.yml`）：insert `id: starhive`，只含可分发默认值，不含任何本机地址、路径或密钥。
- **profile patch**：`- id: starhive` + **完整 config**。本机值写字面量，密钥和随发布滚动的值写 `!!js process.env.*`。不能只写一个分节，否则其余分节会被清空。
- `!!js` 只在 entry 根 fiber 上求值，子插件拿到的是父插件传下来的已求值对象（`cordis-plugin-loader/src/index.ts:104-113`），所以父插件里不需要做任何 env 处理。

### 3.3 token

- 合并为 `webUser.token` 一处，值为 `!!js process.env.STARHIVE_WEB_TOKEN`。
- 现有 token 明文在受 git 跟踪的 `profiles/default/cordis.patch.yml:40,202`，**已进入 git 历史，必须轮换**（不是可选项）。轮换后要同步所有使用方（浏览器登录、脚本）。
- 启动守卫：token 缺失时 api 会走 webUserId 直通分支，少一条 policy 审计（`api/index.ts:175-179`）。新父插件在 token 缺失时应**拒绝启动 api**（fail closed）。

---

## 4. 显示元数据与配置入口

- `package.json`：`dsh.bundle.patch`、`exports` 含 `./package.json`、`./locale/*.json`、`./icon`、`./client`；`files` 含 lib、locale、icon、patch；`engines.dsh: 0.2.2-alpha.2`。参考 `/home/grasszhang/workspace/dsh-bundles/magpie-agents/package.json`。
- `locale/zh.json`：`meta.title`="Starhive 控制面"，`meta.description` 一句话说明组合内容；`meta.detail` 指向一份 md（否则回落 README）。`en.json` 标题用 sentence case。
- **配置入口（P1 先做最小版）**：
  - 非 volatile 字段只能通过 profile patch 或 dsh-config-editor 修改，二者都会保留 `!!js`。
  - volatile 字段由 Plugins 页行配置表单编辑（`plugins.row.config`，key=`@starhive/dsh#starhive`）。
  - 自定义配置页（`plugins.bundle.config`，只渲染 page，表单要自己实现）放到 P5 以后再说。

---

## 5. 重载、HMR 与状态连续性约束（写进 docs/21）

1. **starhive 是一个重启单元**：只允许整组 restart，不允许子插件单独重载。当前代码在单独重载时会出问题：仓库重复注册抛错、路由重复挂载抛错、consumer 残留为旧闭包、task.receipt 被静默标成 processed。
2. **每次整组重启的代价**：8791/8792 重绑 + 所有 node 重连；内存中的 challenge、限流、tty 缓冲丢失；artifacts 同步重哈希。建议 P1 顺带优化：artifacts 对已入库且 digest 未变的 release 跳过重哈希。
3. **outbox / inbox 连续性**：出站行在 ack 前一直是 pending，重启后会重发，靠 node 侧 messageId 去重；入站 processing 行由新 bootId 重领（`transport/inbox.ts:236-246`）。同进程热重组时旧 drainer 不等进行中的消费者，存在重复执行窗口，要靠消费者在事务内去重。所以**生产切换走进程重启，不走热重组**。
4. **生产一律关闭 HMR**：profile patch 加 `- id: hmr` / `disabled: true`。关闭之后，改 patch 或 package.json 都要重启进程才生效；config-editor 的写入仍然即时生效。
5. **gateways 恢复扫描**：每次 apply 都会在微任务里执行 `recoverInterrupted()`；有 running 的操作时，可能对生产 `starhive-gateway.service` 执行 systemctl stop/enable。当前 DB 里 gw_main=ready、没有 running 操作，所以切换前要再确认一次。

---

## 6. 安装方式

- **不用 `install_bundle`**：它会直接改受 git 跟踪的 profile（package.json、pnpm-lock、bundles 列表），而且在 HMR 下立即生效。手工改更可控：
  1. `profiles/default/package.json`：新增 `"@starhive/dsh": "link:../../packages/dsh"`，**保留** `@starhive/control`、`@starhive/contracts` 的 link（避免 cordis 双实例，§1）；`@starhive/web` 的 link 可以去掉（它不再是 Loader 行，构建依赖由 packages/dsh 的 devDependency 承担）。
  2. `dsh.profile.bundles` 在末尾追加 `@starhive/dsh`。
  3. 在 profile 目录运行 `pnpm install`，更新 lock。
- profile 目录在 git 仓库里，而且**有他人未提交的改动**（magpie 模型列表、`!!js` 被折行）。动手前先让改动者提交，或者快照当前工作区。

---

## 7. 生产切换 Runbook（P4）

**前置条件（全部满足才能进入窗口）**：P0–P3 验收通过；token 已轮换；profile 与 packages/web 没有他人未提交的改动；DB 里没有 running 的 gateway 操作。

1. **冻结**：通知其他会话或写入者停止修改 `profiles/default` 和 `packages/*`；**窗口内禁止任何 build**（HMR 开着时，已变化的 linked 模块会被热换进生产）。
2. **快照**：带时间戳 `cp -a` 整个 `profiles/default`（含 `.plugin-manager/`，它在 .gitignore 里），记录 sha256；导出 `/proc/3913917/environ` 中的 `STARHIVE_*`、`MAGPIE_KEY`、`HOME`，作为新进程的环境模板（只保存到 0600 文件，不进 git）。
3. **记录基线**：`ss -ltnp`（3081/8791/8792 → 3913917；8843/8844 → 2520214）；`devices/list` 中 glu 设备（dev_0c4a750d…）的在线状态与 metrics 新鲜度；`schema_migrations` 行数（42）。
4. **停 control**：只按 pid 精确执行 `kill -TERM 3913917`，**不按端口或进程名匹配**（还有 4 个测试 gateway 占着相近端口）。确认 8791/8792 已释放。gateway 2520214 **不动**。
5. **DB 备份**：进程停止后 `sqlite3 ~/.local/share/starhive/starhive.db ".backup <备份路径>"`，连同 `pki/` 目录一起 `cp -a`。
6. **一次性写入新 profile**（进程已停，HMR 不在场，所以没有中间态）：patch 删掉 20 行，加入 `id: hmr disabled: true` 和 `id: starhive` 完整 config；更新 package.json 并运行 `pnpm install`。
7. **启动**：用第 2 步的环境模板加 `STARHIVE_WEB_TOKEN` 启动 `dsh --profile default --port 3081 --host 10.156.217.13 --no-open`（建议同时把它纳入 systemd user 服务，以后可按 unit 管理，不再靠 pid）。
8. **验证清单**：
   - `plugin_manager list_bundles`（只读）：`@starhive/dsh` 一张卡片、一行，标题和描述正确；旧的 20 行不再存在。
   - 日志：每个子模块 apply 成功，`starhive.health` 全绿，出现 `[starhive-api] registered /api/starhive`。
   - `ss -ltnp`：3081/8791/8792 归新 pid；`schema_migrations` 仍为 42 行（没有新迁移）。
   - glu broker 重连：设备在线，metrics 在 5 s 内刷新。
   - 浏览器刷新 :3081：starhive 面板加载，`@starhive/dsh` 模块 id 正确；终端可打开（client.term.js 不 404）；用新 token 登录成功。
   - 审计中 flow catch-up 发生在 agents 就绪之后。
   - `git status`：`profiles/default/cordis.yml` **没有被改写**（§0-5 的泄漏路径）。

## 8. 回滚

- **配置回滚**：停新进程（按新 pid）→ 用第 2 步快照恢复 `profiles/default` 整个目录（**不能用 `git checkout`**，会丢掉未提交的 magpie 配置）→ 按旧环境启动。
- **数据回滚**：本次切换预期不新增迁移（迁移 id 不变）。如果 P1 引入了新迁移，**只能整库恢复**第 5 步的 `.backup`（没有 down 迁移，且含 DROP/DELETE），并接受窗口内新数据丢失。
- **回滚演练放在 P3**：在隔离环境把"新 → 旧"完整走一遍，证明旧版本能用快照启动。

---

## 9. 同步修改清单

**必须改**
- `docs/21-插件与模块机制.md`：§1 插件职责清单（"control 运行时 13 个插件" → "1 个 Loader 插件 + 18 个内部子模块"，并补齐表格里漏掉的 artifacts、gateways、dshkit、sessions-mgmt、api）；:8 的发布包列表；:95 的 D5 白名单；:125 的 overlay 粒度说明；新增"重启单元 / HMR 关闭 / 禁止 fiber.update"等约束（§5）。
- `docs/20-总纲v2.md:36,38,60`；`docs/README.md:35`（包数与域数）。
- `profiles/default/cordis.patch.yml`、`package.json`、`pnpm-lock.yaml`。
- `scripts/gw-local-up.mjs:424-458,832-837`：overlay 现在按 `starhive-transport/artifacts/devices/gateways` 覆盖，合并后这些 id 不存在，overlay 会**被静默跳过**，测试 control 会回落到生产端口（8792 冲突）和生产身份。要改成覆盖 `id: starhive` 的完整 config。`:856` 的日志判定保持不变。
- `packages/web/build.client.mjs:30` 及输出目录；`terminal-xterm.ts:43,47,53,84`；`packages/web/package.json` 去掉 `dsh.client`。
- `packages/control/src/api/index.ts:418-420` 的注释（"最后一个插件" → "依赖 inject 保证"）。

**可能受影响**
- `packages/control/tsup.config.ts`、`scripts/verify-build.mjs`：现有 entry 保留，新包另配构建。
- `.dependency-cruiser.cjs`、`tsconfig.depcruise.json`：登记 `packages/dsh`；新增规则"只有 packages/dsh 可以同时依赖 control 与 web"。
- `scripts/check-package-deps.mjs:109`：把 packages/dsh 纳入扫描。
- `scripts/check-web-externals.mjs:27`：WEB_DIR 写死为 packages/web，需要同时扫描 packages/dsh 的 client 产物。
- `scripts/m4-web-assert.mjs`：依赖 `!!js` 的 `STARHIVE_HOME` / `STARHIVE_TRANSPORT_PORT`，新的 profile 完整 config 必须保留这两个 env 读取。
- `packages/control/README.md`、`packages/web/README.md`（后者有他人改动，需协调）。

**无影响**：m1–m5 acceptance、node-local-smoke、各子插件单测（都是 `new Context()` + `ctx.plugin(lib 子插件)`）；docs-check；ESLint 现有规则；node 侧全部。

---

## 10. 分阶段与验收

| 阶段 | 内容 | 验收标准 |
|---|---|---|
| **P0 隔离实测** | 复制 profile 到临时目录，用独立 `STARHIVE_HOME` 和空闲端口（避开 3081/8791/8792/8843/8844）启动一个原型聚合包：① Plugins 页显示 1 张卡片、1 行；② config 改动触发整组 restart 且无报错（重点：transport 重绑、devices 和 policy 仓库重建）；③ 子插件失败时父插件的健康汇总；④ cordis 是否双实例（保留与去掉 control link 两种情况各试一次）；⑤ `!!js` 不回写；⑥ client.term.js 的 rev 与懒加载 | 一份可复现记录，6 项全部有结论 |
| **P1 docs 与代码** | 先改 docs/21；新建 packages/dsh（父插件、Config、健康汇总、fiber.update 守卫）；web 构建改为输出到新包；artifacts 补 Schema；可选：volatile 改造、artifacts 跳过重哈希 | typecheck、lint、selftest、depcruise 全绿；父插件在临时 store 上完整 apply、restart 三次无错误 |
| **P2 Config 与 token** | 单一来源字段的派生；token 改走 env；token 缺失时 fail closed；**轮换 token** | schema 单测；新 token 生效，旧 token 被拒 |
| **P3 预演与回滚演练** | 改 gw-local-up overlay；在隔离环境跑 gw-local-up 全链路与 m4-web-assert；"新 → 旧"回滚演练 | 与旧版行为一致（派发、审批、memory 维护定义、终端）；回滚后旧版本能启动 |
| **P4 生产切换** | 按 §7 执行 | §7 第 8 步验证清单全部通过 |
| **P5 收尾** | 更新 PROGRESS 回执；删除 contracts/web 的空 host apply（可选）；评估配置页 | 仓库内无明文 token；docs 与代码一致 |

---

## 11. 需要你拍板

1. **token 轮换**：必须做。确认可以在 P2 执行，并告诉我除浏览器外还有哪些使用方。
2. **停机窗口**：P4 需要停 control 一次（预计几十秒，加上 glu broker 重连时间）。是否接受？时间由你定。
3. **生产关闭 HMR**：关闭后，以后改 profile 都要重启进程才生效。是否接受？（建议接受，并把 control 纳入 systemd user 服务。）
4. **`review.tickIntervalMs` 默认值**：0（代码默认）还是 30000（生产当前值）？
5. **包名**：`@starhive/dsh` / `packages/dsh` 是否可以？
6. **packages/web 与 profile 下他人未提交的改动**（plugins.tsx 插件中心 rail、magpie 模型列表）：谁来先提交？P1 要等这些改动落地。
7. **volatile 改造**是否放进 P1？（放进去的好处是改几个定时参数时不必整组重启。）

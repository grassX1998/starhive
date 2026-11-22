# 图形对话列能力对齐 · 设计说明（2026-11-22 v1）

page-design-flow 第 2 步产物。只是原型和设计说明，不包含产品代码改动。

- `prototype.html`：对话列可交互 demo。顶栏可切 Claude / OpenCode、选场景、模拟本轮结束、切列宽 360/480、勾「上下文上限未知」；右上「设计说明」浮层逐条对应 1–21，每条都有「演示」按钮。
- `agent-models.html`：第 21 项，Agent 配置 › 模型服务 › 可选模型目录。
- `proto.css`、`proto-*.js`：零依赖，离线直接双击打开。数据都是 mock。

对齐目标：Claude 一侧按 VS Code Claude Code 扩展 2.1.330 聊天面板的操作语义，OpenCode 一侧按 OpenCode v2.2.1 官方 Web。只对齐能力和交互语义，不追像素；视觉沿用现有浅色风格（theme.css 变量、chat.css 的 `.c*` 类、对话列默认 360px，范围 300–560）。

---

## 1. 布局

对话列从上到下（宽度、背景、分隔线都沿用现有 `.chat-col`）：

| 区域 | 内容 | 与现状的关系 |
|---|---|---|
| 列头 `.chead`（40px） | 引擎图标 + 引擎名 + 标题（点开就是历史面板）· 其他对话有新内容时显示圆点 ·「改动 N」· 新建 · 收起 | 列头结构不变；切换菜单升级为历史面板；新增「改动 N」 |
| 横幅 `.cbreak` | 旧对话限制 / 需重新打开 / OpenCode 已回退 / 子会话提示 | 复用现有断线横幅样式 |
| 消息流 `.cscroll` | 用户消息、思考、Markdown、按类型的工具卡、子代理树、压缩分隔线、本轮小结（用时、改动文件） | 扩展现有 MessageList |
| 停靠区 `.cdock`（新） | 待办条（常驻一行）+ 当前需要你处理的卡片（问题 / 提案 / 计划 / 权限），最高 62%，超出时内部滚动 | 就是现在 ApprovalBar 的位置，扩展成卡片家族 |
| 输入区 `.ccomposer` | 排队面板 → 发送失败提示 → 图片缩略图 → 当前文件/选区芯片 → 输入框 → 快捷提示行 → 底栏 | 在现有结构上增加内容 |
| 底栏 `.cbar` | 图片 · 模式药丸 · 模型药丸 · 弹性空白 · 上下文环 · 停止 · 发送/排队 | 原生 select 改成药丸 + 弹层 |
| 浮层 | `/`、`@`、模型、模式、上下文详情、发送方式、添加图片都从输入区向上弹出；消息「⋯」菜单固定定位；MCP / Skills / 改动清单用整列抽屉 `.csheet` 盖住列头以下的区域 | 新增 |

处理过的卡片不会消失，而是以记录的形式留在消息流里（「你回答了 3 个问题」可以展开，「你接受了这处修改」后面跟着 diff 卡），方便回看。

## 2. 两个引擎的差异（同一套组件，靠能力开关切换）

| 能力 | Claude | OpenCode |
|---|---|---|
| `/` 菜单来源 | 内置 + 项目命令 + Skills | 服务端命令 + 客户端命令（/new /undo /redo /compact /fork /export /model /agent /mcp） |
| `@` 菜单 | 文件 / 目录，`@file#5-10` 引用行范围 | 文件 / 目录 + @子代理 + Skill |
| 模型附加项 | 思考开关 + 力度 | variant |
| 模式 | 修改前询问 / 自动接受编辑 / 只做计划 / 全部放行 | 构建 / 规划 + 自定义 agent |
| 运行中发送 | 排队；立即发送 = 停止当前这一轮再发（标红） | 排队；插话 = 不打断 |
| `!` 命令模式 | 无 | 有 |
| 当前文件/选区芯片 | 有 | 无（靠 @） |
| 提案审阅 / 计划审阅 | 有（修改前询问 / 只做计划模式下） | 无 |
| 子代理 | 卡片里的可展开树 | 子会话，进入后只读查看，可返回 |
| 命令输出 | 前台命令结束后才有输出；后台任务显示最后 3 行 | 实时滚动 |
| 消息操作 | 从这里分叉 / 仅回退代码 / 分叉并回退代码 | 从这里分叉（原消息放回输入框）/ 回退到这里（下次发送才永久生效，可 /redo） |

## 3. 交互状态清单

| 组件 | 状态 |
|---|---|
| `/` 菜单 | 打开（行首 `/`）· 筛选中 · 无匹配 · 键盘高亮 · 选中后插入参数 / 直接执行 · Esc 关闭 |
| `@` 菜单 | 文件 · 目录（选中后继续下钻）· 行范围预览（Claude `#a-b`）· 子代理 / Skill（OpenCode）· 无匹配 |
| 图片 | 上传中（转圈，发送按钮禁用并提示）· 已就绪 · 失败（红框 +「重试」）· 移除 · 超过 8 张（提示，多出的不加）· 拖入遮罩 · 只有图片也能发 |
| 发送 | 空闲可发 · 运行中「排队 ▾」· 发送失败（草稿和图片保留 +「重试发送」）· 子会话只读 |
| 排队面板 | 排队 / 插话 / 立即三种标签 · 编辑（放回输入框）· 移除 · 改为插话 / 改为排队（OpenCode）· 立即发送（Claude，提示会停止当前这一轮）· 停止后「不会自动发送」+「现在发送」· 本轮结束后自动发出下一条 |
| 模式 | 各模式 · 「全部放行」红色 · Shift+Tab 循环 · 运行中切换时提示生效时机 |
| 模型 | 目录里的各模型及能力标记 · 思考开 / 关 · 力度档位 · variant · 模型不支持时显示「没有可调…」· 运行中切换从下一轮生效 |
| 上下文环 | 低于 50% 浅灰无数字 · 50–80% 黄色带百分比 · 高于 80% 红色 · 上限未知时只显示 token 数 · 详情弹层 · 立即压缩 |
| 问题卡 | 第 i/N 题 · 已答打勾 · 单选（选完自动下一题）· 多选 · 「其他」输入 · 还差 N 题（提交禁用）· 提交 · 跳过 · 已回答记录（可展开） |
| 提案卡 | 待审阅 · 折叠 / 展开 diff · 按需加载全文 · 拒绝说明输入 · 编辑后接受 · 文件已变（接受禁用）→ 重新载入 · 已接受 / 已拒绝记录 |
| 计划卡 | 审阅 · 选中文字出浮钮 → 批注输入 → 高亮 + 列表 · 删除批注 · 执行方式下拉 · 要求修改（带批注数）· 已批准（模式随之切换）· 已要求修改 |
| 权限卡 | 普通（黄）· 高风险（红、默认焦点在拒绝、没有「都允许」）· 拒绝说明输入 · 还有 N 个待确认 · OpenCode 拒绝后本轮停止 · 断线禁用（沿用现有） |
| 工具卡 | 运行中（计时）· 完成（耗时）· 失败 · 折叠 / 展开 · 后台任务尾部 · 实时输出 |
| 子代理 | 树展开 / 折叠 · 运行中节点 · 嵌套子代理 · OpenCode 子会话进入 / 返回 |
| 消息菜单 | 复制 · 三种（Claude）/ 两种（OpenCode）操作 · 回退前二次确认 · 全部成功 · 部分失败（列出文件 +「在编辑器查看」）· 命令行改动不回退提示 · 旧对话禁用并说明原因 |
| 历史 | 搜索 · 无结果 · 进行中 / 已归档 · 未读圆点 · 待确认标记 · 行内重命名（Enter 保存 / Esc 取消）· 归档（进行中的需先结束）· 取消归档 |
| 抽屉 | 改动清单（本轮 / 整个对话）· MCP（已连接 / 失败原因 / 本对话已断开 / 连接中）· Skills 只读 |
| 旧对话 | 缺能力（菜单禁用）· 需重新打开（横幅 + 按钮）→ 已重新打开 |

## 4. 设计语义调整（建议 + 前后对比）

| # | 现在 | 建议 | 理由 |
|---|---|---|---|
| S1 | 模式用原生 `<select>`，Claude 文案「询问 / 自动接受编辑 / 只规划 / 全部放行」 | 药丸 + 弹层，每项一句说明；文案「**修改前询问** / 自动接受编辑 / **只做计划** / 全部放行（红色）」；OpenCode「构建 / 规划」，自定义 agent 单独分组 | 「询问」没说问什么；「只规划」没说之后还要你批准。只有弹层能放说明和危险标记 |
| S2 | 运行中禁止切模式（`CHAT_UI.modeBusy`） | 允许切换，Claude 提示「从下一步开始生效」，OpenCode 提示「下一条消息生效」 | 两个参照产品都能随时切；Claude 的计划审阅批准后本来就要在运行中切模式。若核实发现 Claude 挂起审批时切模式有问题，退回为「有待确认时禁用」 |
| S3 | 运行中发送按钮变成红色「停止」，不能发送 | 「停止」和「排队 ▾」同时出现；Enter = 排队；Claude 的立即发送明确写「会停止当前这一轮」并标红；OpenCode 的插话写「不打断」 | 对齐两个参照产品的运行中输入；把会打断的操作讲清楚 |
| S4 | 底栏「引用当前文件」按钮（复制图标） | 去掉。Claude 改为自动的「当前选区 / 当前文件」芯片（可关）；两边都可以用 `@` 引用；编辑器里的「引用此文件 / 引用选区」保留（`ChatColumnHandle.attach`） | 图标表意不清，而且需要手动点；VS Code 扩展默认自动带上下文 |
| S5 | 思考块「思考过程 / 正在思考…」 | 「思考了 N 秒」；没有文本时只显示标签、不能展开；生成中仍显示「正在思考…」 | 对齐参照产品；空的折叠块会误导 |
| S6 | 审批条整块黄色 | 同一位置做成卡片家族：权限卡保持黄色（与现状一致）；问题 / 提案 / 计划卡用白色中性卡（`.ccard`）；高风险用红卡 | 大面积黄色底会降低 diff 和计划正文的可读性；颜色只用来表示风险 |
| S7 | 对话切换菜单只有列表、结束、新建 | 历史面板：搜索、进行中 / 已归档、未读、待确认、重命名、归档；「结束当前对话」和新建保留 | 第 18 项；仍然放在原来的位置，不新增页面层级 |
| S8 | 工具卡统一为一行摘要 + 参数 / 输出原文 | 按类型出卡（命令、读 / 搜分组、网页、编辑、子代理、Skill、MCP）；未识别工具保留原文卡 | 第 12 项；读 / 搜合并能少一大半卡片 |
| S9 | 发送失败时草稿已被清空，只有 toast 和一条提示 | 收到回执前不清空；失败时保留文字和图片，输入框上方显示原因和「重试发送」 | 第 3 项要求；现在 `ChatSession.send` 是先清空再请求 |
| S10 | 部分小字用 `--faint`（#9a9aa2，约 2.8:1） | 承载文字的地方统一用 `--muted`（约 5.3:1）；`--faint` 只用于装饰线、圆点、禁用态 | 达到小字 ≥4.5:1。现有 `.ctool-status`、`.cmenu .mi small`、`.ecard small` 也在其中 |

## 5. 与既有风格冲突、需要明确的决策

1. **原生 select → 自绘弹层**（S1）。现有输入区和配置中心都用原生 select；这里改为自绘，因为需要说明文字、危险标记和能力标签。配置中心不跟着改。
2. **停靠区可能挤压消息流**：卡片最多占列高 62%，超出时卡片内部滚动；处理完立即收进消息流。
3. **悬停才显示「⋯」**：桌面优先。窄屏单列模式（`.proj-ws.narrow`）下建议常显。
4. **OpenCode 子会话只读**：参照产品允许浏览子会话，这里把它设为只读，避免用户以为在和主会话对话。需要用户确认。
5. **归档必须先结束对话**：避免归档后后台还在跑、却看不到。
6. **模型目录只在全局维护**：设备范围下只能改这台设备的默认模型（就是原来「默认模型」的设备覆盖）。理由：同一个对话不会因为换设备而出现不同的可选模型。
7. **费用估算**：引擎按公开价自己估算，经 hub 模型服务转发时可能不准，所以只放在详情弹层里，并注明「仅供参考」，不放在底栏。

## 6. 落地映射表（界面区域 → 组件 → 后端能力 / 协议）

图例：**已有** = 现在就有；**新协议** = 需要扩展 protocol（建议按功能拆 feature 标志协商，参照 `chat.images.v1`）；**待核实** = explorer 需要按锁定版本确认。

| # | 区域 | 实现组件 | 后端能力 / 协议 |
|---|---|---|---|
| 1 | `/` 菜单 | 新 `SlashMenu`（列表组件与 `MentionMenu` 共用） | 新协议 `chat.commands`（broker 汇总并过滤 login / logout / connect / share 等）；Claude SDK `supportedCommands()`；OpenCode `GET /command`（待核实） |
| 2 | `@` 菜单 | 新 `MentionMenu` | 新协议 `fs.find`（现有 fs.* 只有 list / stat / read，没有搜索）；已有 `ChatAttachment.startLine/endLine`；子代理来自配置中心 |
| 3 | 图片 | 已有 `chatImages.ts`、`.cimages`；新拖入遮罩与重试 | 已有 fs.mkdir / fs.write*、`chat.images.v1`；`send` 改为收到回执后再清草稿 |
| 4 | 模型 / 模式 | 新 `ModelPicker`、`ModePicker` | 新协议 `chat.setModel {model, thinking?, effort?, variant?}`；模型目录（#21）；已有 `chat.setMode`；Claude `setModel()` / `setPermissionMode()`；思考 / 力度字段、OpenCode variant 传参（待核实） |
| 5 | 排队 | 新 `QueuePanel`、分体发送按钮 | 新协议 `chat.send.delivery = queue / steer / interrupt` + `queue_changed`（排队放在 broker，多窗口一致）；已有 `chat.interrupt`；OpenCode 原生插话（待核实，不支持就只留排队） |
| 6 | `!` 命令模式 | ChatComposer shell 状态 | 新协议 `chat.shell`；OpenCode `POST /session/:id/shell`（待核实） |
| 7 | 上下文芯片 | ChatColumn 订阅编辑器选区 | 已有 `requestAttachment()`、`ChatAttachment` |
| 8 | 问题卡 | 新 `QuestionCard` | 新协议 `question_req / question_res`、`chat.answer`；Claude AskUserQuestion 经 `canUseTool`；OpenCode question 工具（待核实） |
| 9 | 提案卡 | 新 `ProposalCard`；已有 `.cdiff` 与 `onOpenDiff` | 新协议 `approval_req.proposal {path, patch, baseHash}`、`accept_edited`、拒绝带 `note`、`approval_stale`；已有 `fs.watch`、`fs.read`、`git.diffBase` |
| 10 | 计划卡 | 新 `PlanCard` | 新协议 approval kind `plan`（批准带 nextMode，拒绝带 note + annotations）；Claude ExitPlanMode 经 `canUseTool` |
| 11 | 权限卡 | 已有 `ApprovalBar` 扩展 | 新协议 `reason`、`risk`、`allowScope`、拒绝 `note`；已有 `choices`；Claude decisionReason / suggestions（待核实） |
| 12 | 工具卡 | 扩展 `ToolCard` / `DiffPreviewCard` | 新协议 `tool_call.kind / startedAt / endedAt / parentId / background / exitCode / server`、`tool_output_delta` |
| 13 | 子代理 | 新 `AgentTree`、`ChildSessionView` | Claude `parent_tool_use_id`；新协议子会话订阅；OpenCode 子会话（待核实） |
| 14 | 待办条 | 新 `TodoBar` | 新协议 `todo` 快照；Claude TodoWrite；OpenCode todowrite（待核实） |
| 15 | 上下文 / 压缩 | 新 `ContextRing`、`CompactDivider` | 新协议 `usage`、`compacted {trigger}`；上限取模型目录 `contextWindow`；Claude result.usage / compact_boundary；OpenCode 用量与压缩事件（待核实） |
| 16 | Markdown / 思考 | 扩展 `MarkdownView` | 新依赖：代码高亮 + remark-math / rehype-katex（字体本地打包；需 oracle 评审体积）；新协议 `reasoning.durationMs` |
| 17 | 消息操作 | 新 `MessageActions` | 新协议 `chat.fork`、`chat.rewindCode`、`chat.revert / unrevert`、消息稳定 id；Claude 文件检查点 / forkSession（待核实）；OpenCode revert / fork（待核实） |
| 18 | 历史 / 改动清单 | 扩展列头菜单为 `ChatHistory`；新 `ChangesSheet` | 已有 `chat.list`、`pendingApprovals`、`lastSeq`（未读 = lastSeq 大于本机已读 seq，存 localStorage）；新协议 `chat.update {title?, archived?}`、`chat.changes {scope}` |
| 19 | /mcp、/skills | 新 `McpSheet`、`SkillsSheet` | 新协议 `chat.mcpStatus / mcpToggle / mcpReconnect`；Claude `mcpServerStatus()`；会话级断开 / 重连（待核实）；Skills 读配置中心 |
| 20 | 旧对话 | 已有 `.cbreak` | 新协议 `ChatSummary.capabilities[]`（缺省 = 旧对话）、`chat.reopen` |
| 21 | 模型目录 | 扩展 `ModelPanel` | 新协议 `agentConfig.model.catalog[engine][] = {id, label, note, thinking?, effort[]?, variants[]?, contextWindow?, default}`；Codex 用 `codexCatalog` 内置目录 |

需要新增的图标（`icons.tsx`）：fork、clock、globe、puzzle、pencil、archive、eye、brain、at、slash、clip、layers、list、redo。路径见 `proto-core.js` 里「↓ 新」之后的部分。

## 7. 给 fixer 的实现要点

1. **先过 oracle 评审协议**。第 6 节里所有「新协议」项需要先出一份协议草案给 oracle 评审，并让 explorer 核实所有「待核实」项（锁定的 Claude SDK 版本与 OpenCode v2.2.1）。核实不通过的项按第 4、6 节写的降级方式处理，不要自己发明接口。
2. **分三批，每批能单独上线**：
   - **A 纯前端**（不改协议）：S4 芯片、S5 思考标签（暂时不显示秒数）、S7 历史搜索和未读、S9 草稿保留、S10 对比度、图片拖入与重试、代码块头部 / 高亮 / LaTeX、模式弹层与 Shift+Tab、读 / 搜分组（先按 `tool_call.name` 推断类型）。
   - **B 小协议**：tool_call 扩展字段、usage / compacted / todo 事件、审批 reason / risk / note、`chat.update`、模型目录 + `chat.setModel`、`chat.commands`、`fs.find`。
   - **C 引擎深能力**：问题卡、提案卡、计划卡、排队 / 插话、`!` 命令、分叉 / 回退、子会话、MCP 状态、`capabilities` / `chat.reopen`。
3. 每个新能力都要走 feature 协商，旧 broker 没有时整块隐藏（不是置灰）；对话级缺失用 `capabilities` 判断并显示第 20 项的限制态。
4. 停靠区卡片和 ApprovalBar 一样，断线时保持可见但禁用，重连对账完成前不能提交（沿用 `synced`）。
5. 回退和分叉的结果文案必须带「命令行（Bash）造成的改动不会回退」；部分失败要列出文件，并能在编辑器里打开。
6. OpenCode「回退到这里」之后的下一次发送会永久提交回退，发送前不再额外确认（横幅已经说明）；`/redo` 和横幅上的「恢复」行为一致。
7. 所有新文案放进 `copy.ts`；界面上不出现 requestId、seq、sessionID 等内部字段。模型选择器显示别名和说明，不显示 `group/…` ID（ID 只在配置中心出现）。
8. 验收：按 page-design-flow 用 Playwright 真机截图，至少覆盖 360 / 480 两种列宽下的每个场景（顶栏场景列表就是截图清单）。

## 8. 审批重点（请用户重点看这几处）

1. **停靠区卡片家族**（场景：问题卡 / 提案审阅 / 计划审阅 / 权限卡高风险）：问题、提案、计划卡改为白卡、不再用黄色，是否接受？（S6）
2. **运行中的输入语义**（场景：运行中继续输入）：Enter = 排队；Claude「立即发送」会停止当前这一轮并标红；OpenCode「插话」不打断。文案是否清楚？（S3）
3. **模式文案**：「修改前询问 / 自动接受编辑 / 只做计划 / 全部放行」替换「询问 / 只规划」，以及运行中允许切换模式。（S1、S2）
4. **去掉「引用当前文件」按钮**，改为 Claude 自动芯片 + `@`。（S4）
5. **消息菜单里三种回退 / 分叉的说法**（场景：完整对话，点用户消息左侧「⋯」），以及部分失败的结果提示。
6. **OpenCode 子会话只读**（场景：子会话下钻）和「回退到这里」的横幅说法（场景：已回退）。
7. **上下文环的显示门槛**：低于 50% 不显示数字；费用只放在详情里。
8. **历史面板**：归档必须先结束对话。
9. **可选模型目录**（agent-models.html）：目录只在全局维护，「默认」列取代原来的「默认模型」分区，设备范围下只能改默认。

## 9. 交给 explorer 核实的清单

- Claude Agent SDK（锁定版本）：`supportedCommands()`、`supportedModels()`、`setModel()`、`setPermissionMode()` 在运行中及有挂起审批时的行为；思考 / 力度参数名；`canUseTool` 的 decisionReason / suggestions；AskUserQuestion 与 ExitPlanMode 的拦截和回填方式；`enableFileCheckpointing` / `rewindFiles`；`resume` + `forkSession` + 指定消息分叉；`mcpServerStatus()` 以及会话级断开 / 重连；流式输入下排队消息是合并发送还是逐条发送。
- OpenCode v2.2.1：`/command`、`/session/:id/shell`、revert / unrevert / fork、子会话列表与事件、question 工具事件与回复、todo 事件、插话（steer）、variant 传参、MCP 状态与连接控制、`/find/file`、消息 tokens / cost 与压缩事件、拒绝权限时能否附带说明。

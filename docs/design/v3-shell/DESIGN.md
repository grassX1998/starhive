# starhive v3.1 shell 设计规格

2026-10-30 · 供用户审。配套 `prototype.html`。**本版完整覆盖初稿 `prototype.html` / `DESIGN.md`，不要据初稿实施。** 收到追加需求时初稿已创建；设计代理遵守不修改任何现有文件的硬约束，因此另建版本文件，不覆盖初稿。最终入口文件名的收口由协调者安排。

## 1. 决策与布局

最终仅四个域导航：**ToDo / Scenario / Flow / Device**。待办→ToDo，场景→Scenario，管理→Device，架构→删除；对话是左侧常驻列，不是 tab。Scenario / Flow / Device 只显示视图名、“待与用户讨论后设计”和 TODO，不预先摆放卡片、管理表单或假数据。

```text
56px rail │ 左 43% 常驻对话              │ 右 57% 工作区
新会话    │ 会话标题 / 下拉统一历史       │ ToDo Scenario Flow Device
          │ 来源 · agent · 设备          │ 四选一
          │ 消息流                       │ ToDo 主体组 / 状态分段 / 决策
          │ 输入框 + 发送                │ 其余三个仅 TODO 空态
设置      ├──────────────────────────────┴─────────────────────────
          │ 终端折叠条 / 展开后跨左右的只读演示
```

主区头部 76px；rail 点击区 42px；左区最小 340px；终端展开内容高 178px。≤760px 对话在上、工作区在下，保留最左两 icon，内容独立可滚动。暗色单主题：背景 #18191a，工作区 #1d1f20，边线 #343638，正文 #e6e5e2，次文字 #a4a7a5，低饱和绿 #c4d5bd；系统字体，无依赖。

其他域放右侧文字导航，使用户不离开当前对话即可作决定，也不增加 icon 列入口。终端跨双列下置，默认收起，不把执行现场混为消息输入通道。后三个域刻意留白，是需求确认前的边界，不是设计遗漏。

## 2. 读取依据与现状事实

已读 `docs/21-插件与模块机制.md` §1.3 / §4.4、`packages/web/src/shell/routes.ts`、`packages/web/src/views/TodoView.tsx`、`packages/control/src/todo/service.ts`；真实 DOM 使用属性抽取读取，避免超长单行被截断。

- M1 conversation-main root 为 280px | 1fr | 0px；M4 admin 实际为 56px | 1fr | 0px，但 stock 折叠列仍有杂项。因此 stock 折叠不等于仅两个 icon。
- root 下 sidebar / main(keyed) / rightbar / shell.bottom / shell.overlay 保留；题设指定 shell.leading 可注入，但其具体布局位置需 fixer 核实。
- main 内已有 starhive.upper / starhive.lower；overlay 是自有导航。
- conversation.content embedded 只有正文和 composer，没有 header factory；主 agent 仍使用 stock session 路径，子 agent 仍走受理链。
- routes 注释称五 tab，实际 topTab:true 六项；本版取消对话 tab 和架构，剩四项。
- opencode v2 只作组织意图参考，未取得像素证据，不声称视觉复刻。保持细线图标、面板边界、14px 正文和技术元信息的既有气质。

## 3. ToDo 完整设计

### 3.1 信息结构

七个主体组 `device / agent / scenario / project / roadmap / review / system` 用具名分组按钮及数量表示，默认 roadmap。一次展示一组，避免右侧细长区域被七组长列表占满；组名始终可见。组内严格按 `proposed → accepted → deferred → rejected → dismissed` 顺序分段；空分段不占位。

每行显示标题、类别、主体引用、日期、来源、prompt 补充、最近决策、允许的操作及已派发 Task 入口。按钮不是批量操作，不将决策应用到整组。accepted 行就地出现 agent@版本、设备、可选派发 prompt 与明确派发按钮。Task 详情用只读 dialog 呈现，不切走会话或工作区。

### 3.2 状态与操作对应现有语义

| Todo 状态 | 原型可用动作 | 结果 |
|---|---|---|
| proposed | accept / reject / defer / dismiss | accepted / rejected / deferred / dismissed |
| deferred | accept | accepted |
| accepted | dismiss；派发 | dismissed；或保持 accepted 并新增 Task |
| rejected / dismissed | 无决策动作 | 不提供伪造恢复路径 |

补充 prompt 可在 proposed / deferred 填写；显式派发 prompt 优先，其次补充，再其次正文。原型简化正文为标题；实际产品保留 todo.body。agent 选择自动带出对应演示设备，设备仍可选择。目标均为 mock dsh，不将 tty 自动降级成 send-keys。

一个 Todo 可有多个 Task；派发不把 Todo 标为 succeeded。Task 只从 dispatchedTaskIds 关联读取，dismiss 不取消任何 Task（INV-2）。详情链接显示 task status、delivery、attempt、时间线、cancelRequested、stalled、Task 与 Todo 审计；演示使用 mock ID，不冒充真实记录。project 组预置 running Task，便于验证 dismiss 后链接仍存在。

### 3.3 roadmap 内容与数据纪律

用户提供的截至 2026-10-30 清单，内容真实；原型展示映射不宣称已经存在数据库 Todo。

**P1 待办：12 条，映射 proposed 候选**

1. review LLM 输出源接线
2. memory LLM 提取
3. vault low 模式 node env 注入
4. vault-broker 独立进程
5. tty sessions 节点绑定上报
6. 浏览器 WS 推送替代轮询
7. transport 游标持久化
8. flowRun principal+Grant 收紧
9. 完整 cron 库
10. 冲突键跨 supersede 治理
11. D5 域登记元规则
12. node-core close drain

**讨论中：2 条，映射 proposed 候选，类别显示“讨论中”**

- v3 页面重设计（本原型）
- Scenario·Flow·Device 三视图设计

**已交付：5 条，roadmap 组底部独立只读事实段**

- M0 基座
- M1 单机指挥闭环
- M2 待办与场景
- M3 跨机与 Flow
- M4 Review·Memory·Vault

五项显示 `succeeded / 已交付`，该标签只表达用户给定的交付事实，**不是 TodoStatus，不伪造历史 Task、attempt 或 Task 链接**。roadmap 数量 19 明确包括 14 条决策候选和 5 条只读交付记录。不得为满足视觉而新增 succeeded Todo 状态。其余主体全部标为 mock。

## 4. 交互状态清单

- 会话头点击展开 12 条统一历史，含来源、agent、设备、时间；主 agent 与子 agent 不分组。选中高亮，切换消息与标题，恢复独立草稿；右侧域不变。
- 历史使用原生按钮列表，Tab/Enter 可操作；打开聚焦当前项，选择后焦点回标题；外点或 Escape 关闭。不是宣称支持方向键的 ARIA listbox。
- 新会话创建本地 mock 并聚焦输入；设置原生 dialog 仅更改下次 mock agent，不新增产品配置接口。
- 发送仅在内存追加消息和 mock 提示，不连接模型。真实运行中仍须保留明确停止按钮，不能因去杂项而取消必要控制。
- 四域切换更新 hash，左侧草稿不动；浏览器前进后退更新工作区。后三域严格空态。
- ToDo 主体切换保留本地决策与表单值；决策后重新分段并给通知。接受后显示行内派发，派发增加 queued/pending mock Task，可再次派发。
- 任务详情弹窗可关闭 / Escape；dismiss 后 Task 数据与链接保持。
- 终端默认折叠；展开后可切 ops shell / agent TUI 只读演示，收起不是 terminate。真实连接状态与布局状态分开。
- 设计说明非模态浮层可关闭 / Escape 并归还焦点。审稿 footer 不进入产品。
- 原型刷新重置；没有网络调用。真实 loading / empty / unauthorized / failed / offline / 并发更新状态由既有 API 事实驱动，禁止沿用 mock 成功提示掩盖错误。

## 5. 设计语义建议与前后对比

| 之前 | 本版建议 | 理由 |
|---|---|---|
| 280px stock 导航或杂项折叠栏 | 56px 两 icon | 降低导航噪音 |
| 主/子入口与全局对话 tab | 左侧唯一常驻对话 + 会话选择器 | 统一入口，不统一后台身份 |
| 待办 / 场景 / Flow / 架构 / 管理 | ToDo / Scenario / Flow / Device | 执行最新命名与删除要求 |
| 为所有域安排内容 | 仅 ToDo 完整；后三域 TODO | 未讨论不预设信息架构 |
| 七组长列表 | 七类主体按钮，选中组内状态分段 | 适应并排右区，保留分组语义 |
| 含混“完成” | Todo 决策、Task 事实、里程碑交付分层 | 不污染领域状态机 |
| 关闭终端 | 收起终端 | 不暗示 kill |

## 6. 落地映射表

| 区域 | 实现手段 | 约束 |
|---|---|---|
| stock sidebar | CSS 隐藏实际子布局与占位轨道 | 保留注册；display:contents wrapper 不是布局盒 |
| 两 icon rail | shell.leading 注入自建 rail | fixer 核实 slot 落点；保留 stock root，不 replace root |
| stock rightbar 与杂项 | CSS 隐藏 / 保持收起 | 不注销插件，不把隐藏当授权 |
| 原 overlay 导航 | 自有内容停画或重排入 main | 不遗留顶部空白或透明遮挡层 |
| 左右主体 | keyed main=starhive 面板重画 | 所有四域使用同壳，左侧不能随路由卸载 |
| 会话头 / 历史 | 自建；现有数据适配 | stock session 与 Conversation 区分真实身份，缺失设备显示未知 |
| 主 agent 内容 | conversation.content factory embedded | 自建 header；保留 stock prompt 路径 |
| 子 agent 内容 | 既有 web-conv 投影与 composer | 保留受理、Task、幂等、权限边界 |
| composer 杂项 | 范围限定 CSS 隐藏 | 保留发送及运行中停止，不隐藏整块 composer.bar |
| ToDo | 既有 TodoView / API 能力重新排版 | 不修改模型；真实 todoDecide/todoDispatch/tasksGet/auditList 语义保持 |
| Scenario / Flow / Device | starhive 面板内仅空态 | 先确认范围；不能把改名视作删除后台域能力 |
| 终端 | 既有 starhive.lower / web-term 外加折叠壳 | 不另在 shell.bottom 实例化第二个终端 |
| 图标 | 产品统一 web-icons | 原型允许内联 SVG，遵守 P11 |
| 四域路由 | ToDo #/todo；Scenario #/scn；Flow #/flow；Device #/admin | 本版改标签，不未经讨论重命名 URL |
| #/ 与旧 #/conv | 统一壳入口，无对话 tab | 产品保留旧会话身份语义；原型回默认 ToDo |
| 旧 #/arch | 移除可见入口；原型回 ToDo | 产品退役路由的提示/兼容策略待审，不默默还原架构视图 |

“拿掉”候选来自真实 DOM 与题设，全部隐藏可见入口而非移除注册：Global panels、Plugins、Automation tasks、More、Search sessions、Account menu、Sessions 常驻列表、View options、Add workspace、New session in Ungrouped、Open/Collapse sidebar、stock New session 与设置重复入口；sidebar.brand.mark/name、sidebar.toggle.badge、sidebar.panellist、sidebar.workspaces/directoryFlow、sidebar.footer.action、sidebar.settings、settings.launcher；conversation.hero.brand.mark/workspace/workspace.directoryFlow/agentPreset；Choose workspace、Add files or run commands、conversation.input.attachments 及 composer 附加控制。Send message 和执行中停止不属于杂项。不能断言这些都在输入框下；未展开菜单的全部子项不凭空推测，升级时检查动态挂载泄漏。

## 7. 三视图讨论提纲（只提问，不设计）

### Scenario

- 主要组织场景、项目还是资源？三者的第一层入口是什么？
- 是否需要跨设备视角？场景与当前对话是否有关联、是否允许自动筛选？
- 第一期只读还是可编辑？现有项目薄实体哪些字段必须露出？
- 空态的第一步由用户创建还是从已有数据选择？

### Flow

- 用户主要看定义、运行记录还是待人工确认步骤？
- automation / review / memory_maint 是否同等展示？
- 运行失败、uncertain、等待审批分别需要哪些人工动作？
- 与 ToDo 的跳转边界是什么，避免另建一套决策与调度语义？

### Device

- Device 仅管设备，还是同时包含 agent 定义与 tmux 会话？
- 原管理的 Vault / Grant / Review 配置 / Memory 确认队列应放哪里？改名并不自动删除这些能力。
- 设备详情首先关注在线、能力、资源还是执行记录？
- 是否允许在此创建 shell / 终止会话，权限四段与确认交互如何呈现？
- 与最左“设置”的职责边界是什么？

## 8. 对 21 §1.3 / §4.4 的影响与实施 gate

1. §1.3 web-shell 改为保留 root、leading 两 icon、统一 main 内左右区和下终端；原 overlay 导航不再占位。
2. §1.3 web-conv 改为统一可见入口，底层仍按实际来源选择发送/渲染适配。
3. §1.3 域视图说明要记录四个新标签与架构入口删除；后三域未设计，不自动撤销插件或授权能力。
4. §4.4 四入口受理链不变，主 agent 不因壳重画而新增 Task。采用已验证 embedded factory，自建 header，重验会话切换、恢复、草稿和发送。
5. §4.4 tty 权限、generation/pane、控制权、断线不重放、detach≠kill 保持，收起终端不等于安全隔离。
6. §8 历史“对话两入口”须追加新批准决策；实施先改基线再改产品。本次不修改基线。

## 9. 风险与 fixer 实施清单

- stock CSS 升级脆弱：避免散列 class / 本地化 aria-label 唯一锚点；用稳定 slot + 自建范围，检查内联网格、display:contents、隐藏节点焦点与快捷键泄漏。
- 会话合流不是现成接口：必须确认 stock/session 与 Conversation 历史公开能力，不按标题去重，不猜元数据。并发响应隔离、草稿和滚动恢复需要测试。
- ToDo 状态严格复用服务端 guard；原型不能代替 optimistic conflict、任务受理失败、离线与重复提交验证。刷新失败不能覆盖为成功；显式展示未知 Task 事实。
- roadmap 为用户给定快照；映射只是 mock，不向真实库导入，不造里程碑 Task 或新 TodoStatus。
- 长标题和代码块不能撑开双列；窄屏、低高度、ToDo 行内表单和终端同时展开要测。
- 真实 Task 详情需要既有 attempt/audit 数据，不能沿用固定 mock 事实。dismiss 后 Task 继续可读，是必要回归点。
- 四域切换不卸载对话。架构入口退役与 Device 承接原管理范围要分开评审。
- 验收建议：两 icon 数量；杂项无焦点；12 条历史/独立草稿；四个英文标签；三个纯空态；七组；五状态分段；四决策合法性；accepted 行内多次派发；dismiss 不取消 Task；19 条 roadmap 完整性；hash 前进后退；终端开合；Tab/Escape；1440/1024/760/390px 截图。

## 10. 复跑

直接用浏览器打开本目录 `prototype.html`，或运行：

```sh
python3 -I -m http.server 8765 --bind 127.0.0.1 --directory '/home/grasszhang/workspace/projects/starhive/docs/design/v3-shell'
```

浏览 `http://127.0.0.1:8765/prototype.html`。顺序建议：历史切换→写草稿→四域切换→roadmap 接受一条并派发→任务详情→project 忽略已派发 Todo→确认 Task 仍在→终端展开→设计说明。

没有执行浏览器自动化、截图或真实 API 验证；仅完成自包含设计资产。所有变更只新增在指定目录。

## v3.2 配色修订（2026-10-30）

用户反馈：取消偏绿视觉，整体改中性灰。覆盖文件 palette-v3.2-gray.css 已内联至 prototype.html 的既有 style 之后（保持单文件零依赖）。

- 基底：背景 #19191b、工作区 #1e1e20、边线 #363638/#4c4c50
- 强调：#d4d4d7（主按钮/选中），hover #e5e5e8；选中态靠灰阶明度与 aria 态区分，**不以颜色单独表达状态**
- 全量覆盖面：主按钮/选中 chip/边框/状态徽标/提示/Task 链接/弹窗/composer/终端/设计说明浮层

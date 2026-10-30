# starhive v3.3 最终设计规格

2026-10-30，供审。**配套 prototype.html**；覆盖所有旧版及 `prototype-v3.3.html` 中间稿。收到“推进走 ToDo 整体”纠正时中间稿已创建，因设计代理禁止修改任何现有文件，新增 final 文件；请协调者最终收口文件名。本版没有独立 roadmap 子导航或独立推进流程。

## 1. 最终口径与结构

**项目推进事项以 ToDo 为唯一决策面，roadmap 是其中承载规划类条目的主体分组。**

```text
56px 双 icon │ 约 30% 对话列             │ 约 70% 工作面
新会话       │ 会话选择框 / 统一历史      │ ToDo / Scenario / Flow / Device
             │ 消息流                   │ 七类主体分组（roadmap 默认选中）
             │                         │ roadmap 场景 / Flow 筛选
             │ 输入框                   │ proposed 优先的决策条目
设置         │ [模型 pill]         (↑)   │ 已交付只读事实
```

- 主体宽度不含 rail；左列 `minmax(280px,30%)`，右列余量，桌面目标 30:70。最小宽度保护窄对话，≤800px 上下堆叠，对话优先，避免 composer 被挤坏。
- 顶部 76px，两区对齐；消息与右区分别滚动。底部终端区、折叠条、唤起按钮全部消失，不占空白行。
- 右区 footer 只有审稿版本与设计说明，不是终端条，不进入产品。
- 最左仅新会话与设置；对话不是 tab，无主/子切换；12 条历史统一展示来源、agent、设备、时间，保留各自草稿。
- 四个域英文标签不变。Scenario / Flow / Device 严格只有名称、“待与用户讨论后设计”、TODO。

## 2. 中性灰视觉

取消绿色强调。背景 #19191c，右区 #202024，边线 #3b3b41，正文 #e8e8ed，次文字 #aaaab2；选中态 #42424b 与亮边线；发送圆钮 #e0e0e8。视觉用明度、边框、文字共同区分状态，不依赖彩色状态点。字体为系统字体，图标为简单内联 SVG，产品必须统一走 web-icons（P11）。

## 3. composer 规范与交互

采用用户指定的 **DeepSeek 式输入框组织**，不是声称经官方页面取证的像素复刻。

- 一个 20px 圆角输入容器，上部文本区 100px；底栏在容器内部。
- 底栏左侧圆角 pill：默认 `mainagent · group/main`，小下箭头提示可展开。长标签单行省略，不挤压右按钮。
- 右侧固定 34×34px 圆形发送按钮，内联 SVG 上箭头，无“发送”文字，不可能换行成“发/送”；`aria-label` 与 title 均为“发送消息”。
- 空白消息禁用发送；输入后启用。原型点击发送添加 mock 回复；textarea 的 Enter 换行，不暗加未经批准快捷键。
- pill 点击向上展开假菜单，选中更新当前会话的演示标签；外点或 Escape 关闭，关闭后焦点回 pill。历史与模型菜单互斥展开。
- 菜单演示 mainagent / explorer / fixer / reviewer；明确标注纯 mock，**不会修改真实 agent 身份、session、受理目标或模型配置**。实际哪些配置可切、能否改 agent，须核实已有 API 后另审；不能从界面推导不存在的接口。
- 不恢复附件、命令、账户等杂项。生产执行中仍须明确停止动作；可用同一圆钮切为停止图形并有正确 aria-label，但本原型不模拟真实运行状态。

## 4. ToDo 信息架构与 roadmap 筛选

七类主体仍同级：`device / agent / scenario / project / roadmap / review / system`。按钮显示组名和数量，默认选中 roadmap；**没有 Roadmap / 其他主体 二级导航**。每组状态顺序为 proposed、accepted、deferred、rejected、dismissed；只读交付事实位于最后独立段，不参与 Todo 状态机。

### 4.1 roadmap 所属关系与筛选

- 全部 20 项场景均为 **starhive 开发**，这是用户指定的第一个真实场景实例名称。仅展示场景徽标不意味着 Scenario 页面已设计或后台已有对应 ID。
- 每行都有场景徽标。Flow 有真实关联才显示 Flow 徽标；当前未提供任何真实 Flow 关联，统一显示“未关联 Flow”，不虚构名为“开发流程”的实例。
- 顶部场景与 Flow 两行 chip。支持可切换多选、再次点击取消及“清除筛选”；同维度 OR、跨维度 AND，无选择表示不限。
- 当前场景只有一个真实选项，不为演示多选编造第二场景。Flow 以“未关联 Flow / 已关联 Flow”两个关联状态 chip 演示可多选语义；二者同时选中取全集。后续有真实 Flow 后再增加按实际 Flow 名称/ID 的 chip，空关联继续单独可选。
- **当前实际行为**：不限/未关联→20项；仅已关联→0项并显示明确空态；同时选两类→20项；清除→20项。所有 20 项包括已交付事实、暂缓条目一起参与筛选。
- 场景/Flow 是本次原型展示元数据，未在已读 Todo service 中找到这两个直接字段。fixer 必须确认公开关系来源/适配，不擅自新增 Todo 字段、数据库关系或聚合接口。

### 4.2 真实内容清单（2026-10-30）

14 条初始 proposed 候选：

| 类别 | 标题 |
|---|---|
| P1 | review LLM 输出源接线 |
| P1 | memory LLM 提取 |
| P1 | vault low 模式 node env 注入 |
| P1 | vault-broker 独立进程 |
| P1 | tty sessions 节点绑定上报 |
| P1 | 浏览器 WS 推送替代轮询 |
| P1 | transport 游标持久化 |
| P1 | flowRun principal+Grant 收紧 |
| P1 | 完整 cron 库 |
| P1 | 冲突键跨 supersede 治理 |
| P1 | D5 域登记元规则 |
| P1 | node-core close drain |
| 讨论中 | v3 页面重设计（本原型） |
| 讨论中 | Scenario·Flow·Device 三视图设计 |

新增 1 条初始 deferred：**终端视图（下区 web-term）恢复设计**，类别 **P1 / 已暂缓**。它承担能力恢复设计跟踪，不代表终端后台实现被删除。

5 条只读 `succeeded / 已交付`：M0 基座、M1 单机指挥闭环、M2 待办与场景、M3 跨机与 Flow、M4 Review·Memory·Vault。该标签只表达交付事实，不新增 TodoStatus，也不伪造历史 Task ID 或 attempt。

总计 20：14 proposed + 1 deferred + 5 只读交付。清单内容由用户提供；Todo 映射为原型示意，不宣称是真实库记录。其他六类主体用明确 mock 数据。

### 4.3 既有领域行为保留

| 状态 | 决策动作 |
|---|---|
| proposed | accept / reject / defer / dismiss |
| deferred | accept |
| accepted | dismiss；行内派发 |
| rejected / dismissed | 无恢复动作 |

accepted 行展示 agent@版本、设备、prompt 和派发按钮。prompt 优先级为显式派发→补充→正文；原型正文简化为标题，产品保留 body。一条 Todo 可多次派发多个 Task，派发后仍为 accepted。任务详情链接打开只读 dialog，含 status、delivery、attempt、时间线、Task/Todo 审计、cancelRequested、stalled。忽略 Todo 不取消 Task（INV-2）；project 组提供 running mock Task 便于复验。

后续推进流程为：在 ToDo 对应主体组记录事项→人工决定→accepted 后明确派发→独立查看 Task 证据→保留决策与交付事实。规划类放 roadmap，设备/评审等仍放各自主体；不把所有推进强塞进 roadmap，不另造规划状态机。

## 5. 设计语义前后对比

| 原先 / 中间稿 | 最终建议 |
|---|---|
| 左列 43% | 约 30%，工作区优先 |
| 偏绿强调 | 中性灰明度与边线 |
| composer 文字发送，可能挤成竖排 | 内部底栏：模型 pill + 固定圆形 ↑ |
| 下区终端可展开 | 本版无终端区，恢复设计记 P1/deferred |
| roadmap 独立子流程 | ToDo 七类主体之一，规划类展示最完整 |
| 推进走 roadmap | ToDo 是唯一决策面，roadmap 承载规划类 |
| 无场景/Flow 上下文 | 每条场景徽标；真实关联才显示 Flow 徽标；chip 筛选 |
| 为后三视图预设内容 | Scenario / Flow / Device 纯 TODO 待讨论 |

## 6. 依据、落地映射和基线影响

已读 `docs/21-插件与模块机制.md` §1.3/§4.4、routes.ts、TodoView.tsx、Todo service.ts；已按属性读取 M1 conversation-main 与 M4 admin 真实 DOM。M1 root 为 280px|1fr|0px，M4 为 56px|1fr|0px 但仍有杂项，不能只靠 stock 折叠。routes 原 topTab 实际六项，注释“五项”过时。

| 区域 | 实现建议与约束 |
|---|---|
| rail | CSS 隐藏 stock sidebar 内容及占位；shell.leading 注入自建两 icon，核实 slot 布局；不 replace root、不删除注册 |
| rightbar | 保持收起，隐藏 stock 唤起杂项，不替代授权 |
| main | keyed main=starhive 内重画 30:70 壳，所有路由维持左对话挂载 |
| overlay | 自有旧顶栏不再占位，避免透明遮挡和残余 padding |
| 对话头 | 自建统一历史；stock session / Conversation 身份适配，来源缺失显示未知 |
| 对话正文 | 主 agent 复用 conversation.content factory embedded；不假设 header factory；子 agent 保留 web-conv 投影和受理 |
| composer | 只重排呈现及隐藏杂项；真实模型选择能力必须取证，不改变主/子受理链 |
| ToDo | 复用 todoDecide / todoDispatch / tasksGet / auditList 语义；场景/Flow 元数据来源另审 |
| 三空态域 | 仅 placeholder，不提前实现管理卡片或流程编辑器 |
| 下区 web-term | 本版不呈现 starhive.lower 终端内容，不保留占位；不移除插件注册或服务能力 |
| 图标 | 产品仅经 web-icons；原型内联 SVG |
| 路由 | ToDo #/todo，Scenario #/scn，Flow #/flow，Device #/admin；#/ 与旧 #/conv 兼容统一壳，保留旧会话身份；#/arch 退役策略另审，原型默认 ToDo |

stock 隐藏候选仍包括 Global panels、Plugins、Automation tasks、More、Search sessions、Account menu、Sessions 常驻列表、View options、Add workspace、New session in Ungrouped、Open/Collapse sidebar、重复 stock 新建/设置；sidebar.brand.mark/name、toggle.badge、panellist、workspaces/directoryFlow、footer.action、settings、settings.launcher；conversation.hero.brand.mark/workspace/workspace.directoryFlow/agentPreset；Choose workspace、Add files or run commands、conversation.input.attachments 和 composer 附加控制。发送/停止是必要控制，不属于杂项。display:contents 槽外壳不等于实际布局盒。

基线影响：§1.3 shell 描述需变为 leading 双 icon、统一 main 左右区、无下区终端；web-term 能力保留并登记暂缓恢复设计。§4.4 四入口受理链、主 agent 不建 Task、embedded 复用、tty 权限及断线纪律全部不变；仅当前界面不暴露终端。§8 原两入口与当前统一入口冲突需追加批准记录。用户批准后由 fixer 先修订基线再动产品，本次不修改任何基线文件。

## 7. 三视图讨论提纲

### Scenario

starhive 开发如何成为持久实体？主体是场景、项目还是资源？ToDo 的场景关联从何而来？是否跨设备？第一版只读还是可编辑？当前对话是否影响筛选？

### Flow

优先看定义、运行还是人工审批？automation/review/memory_maint 如何呈现？与 ToDo 的关联字段/来源是什么？无关联与多关联如何表达？失败与 uncertain 的人工动作如何避免另建状态机？

### Device

只管设备还是含 agent/tmux？原 Vault/Grant/Review 配置/Memory 确认队列放哪里？终端暂缓期间哪些管理能力必须保留入口？与设置职责如何划分？改名不能自动删除后台能力。

## 8. 风险与验证清单

- CSS 隐藏升级脆弱，优先稳定 slot 与自建作用域，避免散列 class 或本地化 aria-label 作唯一锚点；验证 grid 轨道、display:contents、隐藏焦点和快捷键泄漏。
- 30% 左列要验证长标题/代码、280px 下限及 pill 截断；圆形发送固定尺寸不能 shrink。
- model pill 是假菜单，真实模型/agent 切换会涉及身份和权限，不能照 mock 擅自接线。
- ToDo 仍用服务端合法迁移、并发 guard 与实际任务事实；真实失败、离线、加载、无权限不可显示为 mock 成功。
- 本次未设计场景/Flow 后端关系。只有一个真实场景、没有实际 Flow，筛选数据必须诚实；不得为漂亮 demo 编造关系。
- 终端移出 UI 不删除能力；恢复项不能丢，终端连接的卸载/保活必须明确，不把不显示等同 terminate。
- 手工/自动验收：仅两 icon；四英文域；三纯空态；七同级主体且无 roadmap 子导航；20 项 roadmap；全部场景徽标；Flow 无关联/已关联/多选/清除分别 20/0/20/20；已交付也参与筛选；接受和多次派发；dismiss 后 Task 可查；历史与独立草稿；模型菜单外点/Escape；空白发送禁用；无终端 DOM；390/800/1024/1440 宽度与低高度。

## 9. 复跑

`prototype.html` 单文件、零依赖、无网络请求，可 file:// 直接打开。或：

```sh
python3 -I -m http.server 8765 --bind 127.0.0.1 --directory '/home/grasszhang/workspace/projects/starhive/docs/design/v3-shell'
```

浏览 `http://127.0.0.1:8765/prototype.html`。所有修改仅内存 mock，刷新重置。未执行浏览器自动化或截图验证，不把原型作为产品验收证据。

## v3.4 定稿数值（2026-10-30 用户拍板）

- 对话列宽度 25%（min 260px）——用户定稿值，取代 v3.3 的 30%/280px
- 本版为实现基线：后续 packages/web 按本文件落地映射表实现

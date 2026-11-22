/* chat-parity 原型 · 设计说明浮层：逐条对应任务 1–21，标注实现手段与依赖的后端能力 */
(function () {
  const P = window.P;
  const { ic } = P;

  const st = document.createElement('style');
  st.textContent = '.cmsg.dim{display:flex;flex-direction:column}.note code{font:11.5px var(--mono);background:var(--hover);border-radius:3px;padding:0 3px}';
  document.head.appendChild(st);

  // 标记：复用现有 / 新建组件 / 新增协议 / 需 explorer 按锁定版本核实
  const R = t => `<span class="tagr">复用</span> ${t}`;
  const N = t => `<span class="tagn">新建</span> ${t}`;
  const X = t => `<span class="tagn">新协议</span> ${t}`;
  const Q = t => `<span class="tagq">待核实</span> ${t}`;

  function typeIn(text) {
    const ta = document.getElementById('ta');
    ta.focus(); ta.value = text; ta.setSelectionRange(text.length, text.length);
    ta.dispatchEvent(new Event('input'));
  }
  function scen(engine, sc) { P.act.scenario({ dataset: { v: sc, e: engine || P.S.engine } }); }

  const NOTES = [
    { n: 1, t: '/ 命令菜单',
      ux: '行首输入 / 弹出；模糊筛选；↑↓ 选择、Enter/Tab 确认、Esc 关闭；右侧标来源（内置 / 项目命令 / Skill / 服务端 / 客户端）。带参数的命令插入输入框，客户端命令（/compact /model /mcp /undo…）直接执行。不出现登录、登出、连接账号、分享类命令。',
      impl: [N('SlashMenu（视觉复用 .menu/.mi，新增 .cpop 定位）'), R('ChatComposer 文本框，补光标前 token 解析')],
      be: [X('chat.commands：broker 汇总并过滤黑名单（login / logout / connect / share…）'), 'Claude：SDK <code>supportedCommands()</code>', Q('OpenCode：<code>GET /command</code>（v2.2.1 路径）')],
      demo: () => typeIn('/') },
    { n: 2, t: '@ 引用',
      ux: '文件 / 目录模糊搜索，选目录继续下钻；Claude 在文件后接 <kbd>#5-10</kbd> 引用行范围；OpenCode 另列 @子代理 与 Skill。插入为文本 token，发送后在气泡里高亮。',
      impl: [N('MentionMenu（与 SlashMenu 共用列表组件）'), R('ChatAttachment 已有 startLine / endLine，可把 #range 转为 selection 附件')],
      be: [X('fs.find：项目内文件模糊搜索（现有 fs.* 只有 list/stat/read，没有搜索；broker 用 git ls-files / rg --files，限条数）'), Q('OpenCode 也可用 <code>/find/file</code>'), R('子代理列表来自 Agent 配置中心 Subagents')],
      demo: () => typeIn('@ses') },
    { n: 3, t: '图片 / 附件',
      ux: '粘贴、拖入（整列遮罩提示）、按钮选择；缩略图；上传中转圈并禁止发送；失败显示「重试」；可移除；只有图片也能发。发送失败时草稿文字和图片都保留，输入框上方给「重试发送」。',
      impl: [R('chatImages.ts / .cimages / .cimage（工作区未提交改动）'), N('拖入遮罩 .cdrop、失败「重试」（需保留原 File）'), '<b>需改</b>：ChatSession.send 现在先清草稿再请求，改为成功回执后再清'],
      be: [R('fs.mkdir + fs.write* 上传、chat.images.v1 协商（已有）')],
      demo: () => P.set({ pop: 'img' }, 'pop') },
    { n: 4, t: '模型 / 思考 / 力度 / variant / 模式',
      ux: '底栏两个药丸：模式、模型。模型只列 hub「可选模型目录」里的条目，并按能力标记显示：Claude 的思考开关与力度、OpenCode 的 variant。模式弹层每项带一句说明，「全部放行」标红；输入框里 Shift+Tab 循环。运行中也能切换，并提示生效时机。',
      impl: [N('ModelPicker / ModePicker 弹层，替换原生 select（需要说明文字与危险标记）'), R('CHAT_ENGINE_MODES、chat.setMode')],
      be: [X('chat.setModel {model, thinking?, effort?, variant?}'), X('模型目录（第 21 项）下发到 Web 与 broker'), 'Claude：SDK <code>setModel()</code> / <code>setPermissionMode()</code> 可在运行中调用', Q('Claude 思考 / 力度参数在锁定 SDK 版本里的字段名'), Q('OpenCode 请求里携带 model / agent / variant 的方式')],
      demo: () => P.set({ pop: 'model' }, 'pop') },
    { n: 5, t: '运行中继续输入（排队）',
      ux: '运行中输入框不锁：Enter = 排队；Claude 的 ⌘Enter / 菜单「立即发送」会停止当前这一轮（文案和红色标出）；OpenCode 的 ⌘Enter = 插话（不打断）。排队面板可编辑（放回输入框）、移除、改为立即发送 / 插话；停止后排队不自动发送，给「现在发送」。',
      impl: [N('QueuePanel、运行中的分体发送按钮'), R('chat.interrupt')],
      be: [X('chat.send 增加 delivery: queue | steer | interrupt；排队存 broker，queue_changed 事件让多窗口一致'), 'Claude：流式输入模式；立即发送 = interrupt() 后发送', Q('OpenCode v2.2.1 是否原生支持插话；不支持就只留排队')],
      demo: () => scen('claude', 'running') },
    { n: 6, t: 'OpenCode ! 命令模式',
      ux: '空输入时敲 ! 进入：输入框变成命令行样式（$ 前缀、等宽、绿色边），Enter 在项目目录运行，结果以「你运行了…」卡片进入对话；Esc 或空输入时退格退出。',
      impl: [N('ChatComposer shell 状态与 .cinput.shell 样式'), R('工具卡渲染输出')],
      be: [X('chat.shell {command}（只对 OpenCode 开放）'), Q('OpenCode <code>POST /session/:id/shell</code>')],
      demo: () => scen('opencode', 'shell') },
    { n: 7, t: 'Claude 当前文件 / 选区芯片',
      ux: '输入框上方自动显示「当前选区 session.ts · L12–30」（或当前文件），发送时一起带上；点 × 本条不带，点 + 恢复。右侧编辑器选区变化时芯片跟着变（演示：编辑器上方「取消选区」）。',
      impl: [R('ChatColumn.requestAttachment()（已能读编辑器当前文件 / 选区，含未保存内容）'), N('订阅编辑器选区变化；去掉原「引用当前文件」按钮，由芯片 + @ 取代（见 DESIGN.md 冲突说明）')],
      be: [R('ChatAttachment kind=file / selection（已有）')],
      demo: () => scen('claude', 'flow') },
    { n: 8, t: '问题卡',
      ux: '停靠在输入框上方。多个问题用标签切换并显示已答数；单选选完自动跳下一题；多选可勾多个；每题都有「其他」自由输入；全部答完才能提交；「跳过，不回答」让 AI 自己判断。提交后卡片收进消息流，可展开回看问答。',
      impl: [N('QuestionCard（复用 .ccard 骨架）'), R('停靠位置沿用 ApprovalBar')],
      be: [X('question_req / question_res 事件写入 jsonl，op chat.answer'), 'Claude：AskUserQuestion 经 canUseTool 拦截并回填答案', Q('OpenCode question 工具的事件名与回复接口')],
      demo: () => scen(null, 'question') },
    { n: 9, t: '执行前提案审阅',
      ux: '「修改前询问」模式下 Claude 要改文件时出卡：精确 diff（带行号），长 diff 折叠「展开其余 N 行」，完整文件按需加载或在编辑器对比全文。接受 / 编辑后接受 / 拒绝并说明原因。文件在提案后被改过时变为「请重新审阅」，接受禁用直到重新载入对比。',
      impl: [N('ProposalCard'), R('.cdiff 行样式、onOpenDiff 编辑器 Diff 子标签'), N('编辑后接受：编辑器里可编辑的对比视图')],
      be: [X('approval_req 增加 proposal {path, patch, baseHash}；decision 增加 accept_edited + 最终内容；reject 带 note'), X('approval_stale 事件（broker 用 fs.watch / 内容哈希判断）'), R('fs.read、git.diffBase 取全文')],
      demo: () => scen('claude', 'proposal') },
    { n: 10, t: '计划审阅',
      ux: '「只做计划」模式下 Claude 交计划时出卡：完整 Markdown；选中文字出「添加批注」，批注高亮并列在下方；「批准并执行」可选执行方式（自动接受编辑 / 逐项询问）；「要求修改」时批注随说明一起发出。',
      impl: [N('PlanCard + 选区批注浮钮'), R('MarkdownView')],
      be: [X('approval kind=plan；approve 带 nextMode，reject 带 note + annotations[]'), 'Claude：ExitPlanMode 经 canUseTool，input.plan 是计划正文'],
      demo: () => scen('claude', 'plan') },
    { n: 11, t: '权限卡增强',
      ux: '在原审批条上补「为什么要确认」一行；命令原样显示；允许一次 / 本对话都允许（显示允许范围）/ 拒绝并说明。高风险请求：红色卡、默认焦点在「拒绝」、不提供「都允许」并写明原因。',
      impl: [R('ApprovalBar、.capprove 配色、choices'), N('原因行、拒绝说明输入、高风险样式')],
      be: [X('approval_req 增加 reason、risk、allowScope（「都允许」的范围文本）；reject 带 note'), R('choices 不含 session 时不显示「都允许」（已有）'), Q('Claude canUseTool 提供的 decisionReason / suggestions 字段'), 'OpenCode：once / always / reject'],
      demo: () => scen('claude', 'permHigh') },
    { n: 12, t: '按类型的工具卡',
      ux: '命令：Claude 前台命令运行中只显示计时，结束后给输出与退出码；后台任务常驻显示最后 3 行；OpenCode 实时滚动输出。读文件 / 搜索合并为「读取 5 个文件，搜索 2 次」。网页、编辑（带 diff）、子代理、Skill、MCP（服务 › 工具）、未识别工具通用卡，右侧都显示耗时。',
      impl: [R('ToolCard、DiffPreviewCard'), N('按 kind 分派的卡片与读 / 搜分组')],
      be: [X('tool_call 增加 kind、startedAt / endedAt、parentId、background、exitCode、server'), X('tool_output_delta 流式输出（OpenCode）'), 'Claude 前台 Bash 本来就只在结束时给结果'],
      demo: () => scen(null, 'flow') },
    { n: 13, t: '子代理嵌套',
      ux: 'Claude：子代理卡内是可展开的树（状态 / 耗时 / 工具次数，可再嵌套）。OpenCode：子会话卡「进入」后整列切到子会话（只读），列头与横幅都能返回主会话。',
      impl: [N('AgentTree、ChildSessionView'), R('MessageList')],
      be: ['Claude：消息上的 parent_tool_use_id 构树', Q('OpenCode 子会话列表与订阅方式（task 工具返回的子会话 id）'), X('chat.subscribe 支持子会话')],
      demo: () => scen('opencode', 'child') },
    { n: 14, t: '待办条',
      ux: '停靠区最上方一行：待办 2/5、正在做什么、进度条；展开看全部。只显示最新一份列表。',
      impl: [N('TodoBar')],
      be: ['Claude：TodoWrite 工具输入', Q('OpenCode todowrite / 待办更新事件'), X('todo 快照事件（只保留最新）')],
      demo: () => P.set({ todoOpen: true }, 'dock') },
    { n: 15, t: '上下文占比与压缩',
      ux: '底栏右侧小圆环：低于 50% 只是浅灰环；50% 起显示百分比并变色，80% 起变红。点开看输入 / 输出 / 思考 / 缓存读写 token、费用估算（注明仅供参考）、上限；上限未知显示「未知」只给用量。压缩用分隔线标出（自动 / 手动 /compact）。',
      impl: [N('ContextRing + 详情弹层、CompactDivider')],
      be: [X('usage 事件 {input, output, reasoning, cacheRead, cacheWrite, costUsd?, contextTokens}；compacted 事件 {trigger}'), '上限取自模型目录 contextWindow，没填就是未知', 'Claude：result.usage / modelUsage、compact_boundary 系统消息', Q('OpenCode 消息 tokens / cost 与压缩事件')],
      demo: () => P.set({ pop: 'ctx' }, 'pop') },
    { n: 16, t: 'Markdown 与思考',
      ux: '代码块带语言标签、复制按钮、语法高亮；支持 LaTeX 行内与块级；思考折叠为「思考了 N 秒」，没有文本时只显示标签、不能展开。',
      impl: [R('MarkdownView（react-markdown + remark-gfm）'), N('代码块头部；思考计时')],
      be: ['<b>新依赖</b>（需 oracle 评审体积）：rehype-highlight 或同类、remark-math + rehype-katex（字体随包离线）', X('reasoning 增加 durationMs（broker 计时）')],
      demo: () => { scen(null, 'flow'); P.S.open.t1 = true; P.render('flow'); } },
    { n: 17, t: '消息操作',
      ux: '悬停用户消息出「⋯」。Claude：从这里分叉 / 仅回退代码 / 分叉并回退代码，每项一句话讲清区别，回退前二次确认，结果写明「命令行改动不会回退」与「部分文件没能回退」。OpenCode：从这里分叉（原消息放回输入框）/ 回退到这里（后续变灰、顶部提示「继续发送会永久丢弃」、可恢复）。',
      impl: [N('MessageActions 菜单与结果提示')],
      be: [X('chat.fork {fromMessageId, rewindCode}、chat.rewindCode {messageId}、chat.revert / chat.unrevert；消息需稳定 id'), Q('Claude SDK 文件检查点与回退（enableFileCheckpointing / rewindFiles）、resume + forkSession 在锁定版本的可用性'), Q('OpenCode revert / unrevert / fork 接口')],
      demo: () => { if (P.S.empty || P.S.child) scen(null, 'flow'); P.S.msgMenu = 'u2'; P.render('flow'); } },
    { n: 18, t: '对话历史与改动清单',
      ux: '点列头标题展开：搜索、进行中 / 已归档、未读圆点、「待确认」标记、行内重命名、归档（进行中的对话需先结束）。列头「改动 3」打开改动清单（本轮 / 整个对话），点文件在编辑器看精确对比。',
      impl: [R('ChatColumn 切换菜单 .cmenu、onOpenDiff'), N('搜索、重命名、归档、改动清单抽屉')],
      be: [R('chat.list 全量分页、pendingApprovals、lastSeq（未读 = lastSeq 大于本机已读 seq，存 localStorage，不需要后端）'), X('chat.update {title?, archived?}'), X('chat.changes {scope} 返回本轮 / 整段对话的基准内容')],
      demo: () => P.set({ hist: true }, 'head') },
    { n: 19, t: '/mcp 与 /skills',
      ux: '/mcp 抽屉列出各服务状态（已连接 / 失败原因 / 本对话已断开），只能本对话临时断开或重连；添加、OAuth、改配置一律引导到 Agent 配置中心。/skills 只读列表。',
      impl: [N('McpSheet、SkillsSheet'), R('Agent 配置中心 Skills / MCP 数据')],
      be: [X('chat.mcpStatus、chat.mcpToggle {name, enabled}、chat.mcpReconnect'), 'Claude：SDK <code>mcpServerStatus()</code>', Q('本会话级断开 / 重连的控制接口（Claude 与 OpenCode）')],
      demo: () => P.set({ sheet: 'mcp' }, 'sheet') },
    { n: 20, t: '旧对话限制态',
      ux: '两种：只是缺能力（「此对话由旧版本创建，分叉 / 回退不可用」，菜单项禁用并给原因）；或需要重新打开才能用新功能（横幅 +「重新打开」，记录不受影响）。',
      impl: [R('.cbreak 横幅')],
      be: [X('ChatSummary.capabilities[]（创建时的能力集，缺省视为旧对话）'), X('chat.reopen：用新版 host 重启并恢复引擎会话')],
      demo: () => scen('claude', 'legacy') },
    { n: 21, t: '可选模型目录',
      ux: '在 Agent 配置 › 模型服务里新增分区：每个引擎一张模型表（显示名、模型 ID、说明、能力标记：思考 / 力度档位 / variant、上下文上限，可留空 = 未知），可排序、设默认。对话里的模型选择器只读这里。',
      impl: [R('ModelPanel、.acv 表单与 .vt 表格样式'), N('目录表格编辑器')],
      be: [X('agentConfig.model.catalog[engine][]'), R('Codex 可从锁定版本内置目录生成（commit ce78432 的 codexCatalog）')],
      demo: () => window.open('agent-models.html', '_blank') },
  ];

  function render() {
    const el = document.getElementById('notes');
    el.innerHTML = `<div class="notes-h">${ic('book')}<span class="grow">设计说明 · 1–21</span>
      <span class="small muted" style="font-weight:400"><span class="tagr">复用</span> <span class="tagn">新建 / 新协议</span> <span class="tagq">待核实</span></span>
      <button class="ib" data-a="notes" title="关闭">${ic('x')}</button></div>
      <div class="notes-b">${NOTES.map(x => `<div class="note"><h4><span class="n">${x.n}</span><span class="grow">${x.t}</span><button class="btn sm" data-a="noteDemo" data-n="${x.n}">演示</button></h4>
        <p>${x.ux}</p><p><span class="k">实现</span>${x.impl.join('；')}</p><p><span class="k">后端</span>${x.be.join('；')}</p></div>`).join('')}</div>`;
  }
  P.act.notes = () => { const el = document.getElementById('notes'); if (!el.innerHTML) render(); el.classList.toggle('on'); };
  P.act.noteDemo = el => { const x = NOTES.find(r => r.n === Number(el.dataset.n)); setTimeout(x.demo, 0); };
})();

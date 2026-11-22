/* chat-parity 原型 · mock 数据（全部为演示用假数据；真实来源见 DESIGN.md 落地映射表） */
(function () {
  const P = (window.P = window.P || {});

  const scenarios = {
    claude: [
      ['flow', '完整对话：工具卡 / 子代理树 / 待办 / 压缩'],
      ['question', '问题卡（多问题、单选/多选、其他）'],
      ['proposal', '执行前提案审阅（修改前询问模式）'],
      ['stale', '提案审阅：文件已被修改'],
      ['plan', '计划审阅（只做计划模式）'],
      ['perm', '权限卡：普通'],
      ['permHigh', '权限卡：高风险（默认焦点在拒绝）'],
      ['running', '运行中继续输入 / 排队'],
      ['sendfail', '发送失败，草稿保留'],
      ['legacy', '旧对话：分叉/回退不可用'],
      ['reopen', '旧对话：需重新打开'],
      ['empty', '新对话（空）'],
    ],
    opencode: [
      ['flow', '完整对话：实时命令输出 / 子会话 / 待办'],
      ['question', '问题卡'],
      ['perm', '权限卡'],
      ['running', '运行中：排队 / 插话'],
      ['shell', '! 命令模式'],
      ['child', '子会话下钻（只读查看）'],
      ['rewound', '已回退到某条消息'],
      ['sendfail', '发送失败，草稿保留'],
      ['legacy', '旧对话：分叉/回退不可用'],
      ['empty', '新对话（空）'],
    ],
  };

  // `/` 菜单。src：内置 / 项目命令 / Skill / 服务端 / 客户端。run：本地直接执行的动作。
  // 刻意不含任何登录、登出、连接账号、分享到外网类命令（凭据统一由 hub 管）。
  const slash = {
    claude: [
      { name: 'compact', desc: '压缩上下文，保留摘要继续聊', src: '内置', run: 'compact', arg: '[保留重点]' },
      { name: 'clear', desc: '开始一个新对话（当前对话保留在历史里）', src: '内置', run: 'new' },
      { name: 'context', desc: '查看上下文占用', src: '内置', run: 'ctx' },
      { name: 'model', desc: '切换模型、思考与力度', src: '内置', run: 'model' },
      { name: 'mcp', desc: '查看 MCP 服务状态，本对话临时断开/重连', src: '内置', run: 'mcp' },
      { name: 'skills', desc: '查看可用的 Skills', src: '内置', run: 'skills' },
      { name: 'init', desc: '分析项目并生成项目说明（CLAUDE.md）', src: '内置' },
      { name: 'review', desc: '审查当前分支的改动', src: '内置' },
      { name: 'rewind', desc: '回退：从某条消息分叉或恢复代码', src: '内置', run: 'rewind' },
      { name: 'fix-lint', desc: '修复 lint 报错并说明原因', src: '项目命令', arg: '[文件]' },
      { name: 'release-notes', desc: '按提交生成发布说明', src: '项目命令' },
      { name: 'changelog', desc: '整理变更日志', src: 'Skill' },
      { name: 'debugging-checklist', desc: '按清单定位前端白屏/崩溃', src: 'Skill' },
    ],
    opencode: [
      { name: 'new', desc: '新建会话', src: '客户端', run: 'new' },
      { name: 'undo', desc: '撤销上一条消息及其文件改动', src: '客户端', run: 'undo' },
      { name: 'redo', desc: '恢复刚撤销的内容', src: '客户端', run: 'redo' },
      { name: 'compact', desc: '压缩会话，保留摘要', src: '客户端', run: 'compact' },
      { name: 'fork', desc: '从当前位置分叉出新会话', src: '客户端', run: 'fork' },
      { name: 'export', desc: '导出会话为 Markdown', src: '客户端', run: 'export' },
      { name: 'model', desc: '切换模型与 variant', src: '客户端', run: 'model' },
      { name: 'agent', desc: '切换 agent（build / plan / 自定义）', src: '客户端', run: 'mode' },
      { name: 'mcp', desc: '查看 MCP 服务状态', src: '客户端', run: 'mcp' },
      { name: 'init', desc: '分析项目并生成 AGENTS.md', src: '服务端' },
      { name: 'review', desc: '审查未提交的改动', src: '服务端' },
      { name: 'test-all', desc: '跑全部测试并汇总失败原因', src: '服务端', arg: '[包名]' },
    ],
  };

  const files = [
    'packages/web/src/auth/session.ts', 'packages/web/src/auth/refresh.ts', 'packages/web/src/pages/Login.tsx',
    'packages/web/src/pages/Register.tsx', 'packages/web/src/router.tsx', 'packages/web/src/auth/',
    'packages/web/src/auth/session.test.ts', 'packages/gateway/src/uiHub.ts', 'packages/protocol/src/chat.ts',
    'docs/architecture.md', 'packages/web/src/chat.css',
  ];
  const ocAgents = [
    { name: 'explorer', desc: '子代理 · 检索与调研（只读）' },
    { name: 'debugger', desc: '子代理 · 根因诊断' },
    { name: 'fixer', desc: '子代理 · 有界实现' },
  ];
  const ocSkills = [
    { name: 'changelog', desc: 'Skill · 整理变更日志' },
    { name: 'debugging-checklist', desc: 'Skill · 前端白屏排查清单' },
  ];

  // 可选模型目录（来自 Agent 配置中心「模型服务 › 可选模型目录」；id 走 hub 模型服务的 group/<别名>）
  const models = {
    claude: [
      { id: 'group/main', name: 'main', note: '主力', thinking: true, effort: ['low', 'medium', 'high', 'max'], ctx: 200000 },
      { id: 'group/oracle', name: 'oracle', note: '评审', thinking: true, effort: ['medium', 'high', 'max'], ctx: 200000 },
      { id: 'group/flash', name: 'flash', note: '快速', thinking: false, effort: [], ctx: 200000 },
      { id: 'group/explorer', name: 'explorer', note: '检索', thinking: true, effort: [], ctx: null },
    ],
    opencode: [
      { id: 'group/main', name: 'main', note: '主力', variants: ['默认', 'high', 'max'], ctx: 200000 },
      { id: 'group/flash', name: 'flash', note: '快速', variants: [], ctx: 128000 },
      { id: 'group/fixer', name: 'fixer', note: '实现', variants: ['默认', 'high'], ctx: null },
    ],
  };
  const effortLabel = { low: '低', medium: '中', high: '高', max: '最高' };

  // 模式：label 为建议的新文案（前后对比见 DESIGN.md §4）
  const modes = {
    claude: [
      { v: 'default', label: '修改前询问', desc: '改文件、运行命令前都先问你' },
      { v: 'acceptEdits', label: '自动接受编辑', desc: '直接改文件；运行命令仍会询问' },
      { v: 'plan', label: '只做计划', desc: '只读分析并写计划，你批准后才动手', tone: 'plan' },
      { v: 'bypassPermissions', label: '全部放行', desc: '不再询问，命令和修改直接执行', tone: 'danger' },
    ],
    opencode: [
      { v: 'build', label: '构建', desc: 'build · 可以改文件和运行命令' },
      { v: 'plan', label: '规划', desc: 'plan · 只读分析，不改文件', tone: 'plan' },
      { v: 'review', label: '代码审查', desc: '自定义 agent · 来自 Agent 配置中心', custom: true },
    ],
  };

  const history = [
    { id: 'c1', engine: 'claude', title: '登录页偶尔白屏', time: '刚刚', unread: false, pending: 0, cur: true },
    { id: 'c2', engine: 'claude', title: '整理 gateway 升级流程文档', time: '12 分钟前', unread: true, pending: 0 },
    { id: 'c3', engine: 'opencode', title: '对话列图片上传', time: '1 小时前', unread: false, pending: 1 },
    { id: 'c4', engine: 'opencode', title: '登录页偶尔白屏（OpenCode）', time: '2 小时前', unread: false, pending: 0, curOc: true },
    { id: 'c5', engine: 'codex', title: 'broker 回滚测试', time: '昨天', unread: true, pending: 0 },
    { id: 'c6', engine: 'claude', title: '设计 token 统计口径', time: '3 天前', unread: false, pending: 0, archived: true },
  ];

  const changes = [
    { path: 'packages/web/src/auth/session.ts', add: 18, del: 6 },
    { path: 'packages/web/src/auth/refresh.ts', add: 9, del: 2 },
    { path: 'packages/web/src/auth/session.test.ts', add: 42, del: 0, created: true },
  ];

  const mcp = [
    { name: 'github', state: 'ok', tools: 14, note: '已连接' },
    { name: 'filesystem', state: 'ok', tools: 6, note: '已连接' },
    { name: 'sentry', state: 'fail', tools: 0, note: '连接失败：服务返回 401，请在 Agent 配置里检查密钥' },
    { name: 'figma', state: 'off', tools: 9, note: '本对话已临时断开' },
  ];
  const skills = [
    { name: 'changelog', desc: '按提交整理变更日志', src: '全局' },
    { name: 'debugging-checklist', desc: '前端白屏/崩溃排查清单', src: '全局' },
    { name: 'release-check', desc: '发版前检查清单', src: '仅本设备' },
  ];

  const todos = {
    claude: [
      { t: '复现白屏并定位触发路径', s: 'done' }, { t: '修复 session 刷新竞态', s: 'done' },
      { t: '给刷新失败加指数退避重试', s: 'now' }, { t: '补 session 单元测试', s: 'todo' }, { t: '跑全量测试', s: 'todo' },
    ],
    opencode: [
      { t: '定位白屏触发路径', s: 'done' }, { t: '修复刷新竞态', s: 'now' }, { t: '补测试', s: 'todo' },
    ],
  };

  const questions = [
    { header: '修复范围', q: '白屏修复要覆盖哪些页面？', multi: true, options: [
      { label: '登录页', desc: '只修 /login 的懒加载边界' }, { label: '注册页', desc: '同样的懒加载写法' },
      { label: '找回密码页', desc: '低频，但代码相同' }] },
    { header: '重试策略', q: '会话刷新失败时怎么处理？', multi: false, options: [
      { label: '指数退避重试 3 次（推荐）', desc: '间隔 1s / 2s / 4s，之后提示重新登录' },
      { label: '立即失败', desc: '直接回到登录页' }] },
    { header: '测试', q: '要补哪些测试？', multi: false, options: [
      { label: '只补单元测试', desc: '快，覆盖刷新逻辑' }, { label: '单元 + 端到端', desc: '多约 2 分钟运行时间' }] },
  ];

  // 提案 diff：[类型, 旧行号, 新行号, 文本]
  const proposal = {
    path: 'packages/web/src/auth/session.ts', add: 12, del: 3,
    why: '修复两个请求同时刷新会话时互相覆盖的问题',
    lines: [
      ['meta', '', '', '@@ -18,9 +18,18 @@ export function useSession()'],
      ['same', 18, 18, '  const [state, setState] = useState<Session | null>(null)'],
      ['del', 19, '', '  async function refresh() {'],
      ['del', 20, '', '    const next = await api.refresh()'],
      ['del', 21, '', '    setState(next)'],
      ['add', '', 19, '  const inflight = useRef<Promise<Session> | null>(null)'],
      ['add', '', 20, '  async function refresh(): Promise<Session> {'],
      ['add', '', 21, '    // 同一时刻只允许一个刷新请求，其余复用结果'],
      ['add', '', 22, '    inflight.current ??= api.refresh().finally(() => {'],
      ['add', '', 23, '      inflight.current = null'],
      ['add', '', 24, '    })'],
      ['add', '', 25, '    const next = await inflight.current'],
      ['add', '', 26, '    setState(next)'],
      ['add', '', 27, '    return next'],
      ['same', 22, 28, '  }'],
      ['same', 23, 29, ''],
      ['add', '', 30, '  useEffect(() => () => {'],
      ['add', '', 31, '    inflight.current = null'],
      ['add', '', 32, '  }, [])'],
      ['same', 24, 33, '  return { state, refresh }'],
    ],
    more: 26,
  };

  const plan = [
    '### 目标',
    '修复登录页偶发白屏：会话刷新竞态导致 Suspense 边界拿到空会话后抛错。',
    '### 步骤',
    '1. 在 `useSession` 里合并并发刷新请求，同一时刻只发一个。',
    '2. 刷新失败时按 1s / 2s / 4s 指数退避重试 3 次，仍失败再提示重新登录。',
    '3. 给 Login、Register 的懒加载边界补错误兜底，不再整页白屏。',
    '4. 补 `session.test.ts`：并发刷新、重试耗尽、卸载后不再写状态。',
    '### 不做的事',
    '不改后端接口，不动 gateway 的会话过期时间。',
  ];

  const usage = { input: 98200, output: 12400, thinking: 6100, cacheRead: 82000, cacheWrite: 9100, used: 124000, cost: 0.84 };

  const code = [
    "import { useEffect, useRef, useState } from 'react'", "import { api } from '../api'", '',
    'export interface Session {', '  user: string', '  expiresAt: number', '}', '',
    '/** 当前登录会话；过期前自动刷新。 */', 'export function useSession() {',
    '  const [state, setState] = useState<Session | null>(null)', '  async function refresh() {',
    '    const next = await api.refresh()', '    setState(next)', '  }', '',
    '  useEffect(() => {', '    const timer = setInterval(refresh, 60_000)', '    return () => clearInterval(timer)',
    '  }, [])', '  return { state, refresh }', '}',
  ];

  P.D = { scenarios, slash, files, ocAgents, ocSkills, models, effortLabel, modes, history, changes, mcp, skills, todos, questions, proposal, plan, usage, code };
})();

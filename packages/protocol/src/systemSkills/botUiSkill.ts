import type { SystemSkillDefinition } from './types.js'

export const STARHIVE_BOT_UI_SKILL_ID = 'starhive-bot-ui'

export const STARHIVE_BOT_UI_SKILL: SystemSkillDefinition = {
  id: STARHIVE_BOT_UI_SKILL_ID,
  name: STARHIVE_BOT_UI_SKILL_ID,
  description:
    '为 Bot 顶部 Tab 展示区开发或维护自定义页面与数据时使用；覆盖 ui/pages.json 契约、CSS Token、window.starhive SDK、免构建 ESM 骨架与安全红线。',
  body: `# starhive-bot-ui — Bot 自举展示页开发规范

用于通过控制面工具（\`bot_ui_*\`）或在 \`<brokerRoot>/bot-workspaces/<safeBotId>\`（由 \`create_bot_ui_task\` 派发）中构建、更新与回滚 Bot 顶部 Tab 自定义页面。

## 1. 工作区结构与 \`ui/pages.json\` 契约

- 目录布局：\`ui/pages.json\`（页面清单）、\`ui/<pageId>/\`（单页静态 Bundle）、\`data/\`（L2a 数据，仅限 \`.json/.md/.csv/.txt\`，单文件 \`≤ 1 MiB\`）。
- 预算限制：最多 \`12\` 页；单页 \`≤ 32\` 文件、单文件 \`≤ 2 MiB\`、总计 \`≤ 8 MiB\`；\`bot_ui_read\` 单次读取 \`≤ 256 KiB\`。
- \`pageId\` 须匹配 \`/^[a-z0-9][a-z0-9-]{0,47}$/\`，**严禁使用保留 ID \`"overview"\`**（系统默认状态页不可覆写或删除）。
- 受控内网反代嵌入页：设置 \`kind: "proxy-embed"\` 与 \`proxyTargets?: string[]\`（仅引用服务端 \`node-config.json\` 的 \`web.proxyTargets\` 白名单 ID，禁止传入任意 URL；\`kind: "dsh"\` 默认经 Broker RPC 自动免密授权并在失败时降级手工 Token，可配 \`auth: { type: "none" }\` 关闭；无需创建静态 \`ui/<pageId>/\` 目录，通用沙箱零放宽）。

\`\`\`json
{
  "schemaVersion": 1,
  "pages": [
    {
      "id": "metrics-board",
      "title": "指标看板",
      "icon": "📊",
      "entry": "index.html",
      "order": 0,
      "pinned": true,
      "badgeDataKey": "alerts.json",
      "dataSubscriptions": ["metrics.json", "alerts.json"]
    }
  ]
}
\`\`\`

## 2. Starhive CSS Token 变量表

宿主自动将当前主题注入到沙箱 \`:root\` 并同步 \`document.documentElement.dataset.scheme\`（\`"dark" | "light"\`），页面样式应优先复用 Token：

| 分类 | 核心 CSS 变量 |
|---|---|
| 表面与边框 | \`--bg\`, \`--panel\`, \`--card\`, \`--side\`, \`--sub\`, \`--line\`, \`--line-strong\` |
| 文字与交互 | \`--text\`, \`--muted\`, \`--faint\`, \`--hover\`, \`--sel\`, \`--pri\`, \`--pri-hover\`, \`--on-pri\`, \`--focus-ring\` |
| 语义状态 | \`--ok\`/\`--okbg\`/\`--okbd\`, \`--warn\`/\`--warnbg\`/\`--warnbd\`, \`--err\`/\`--errbg\`/\`--errbd\`, \`--run\` |
| 圆角与字体 | \`--r\`, \`--sh\`, \`--mono\` |

## 3. \`window.starhive\` SDK（L1 / L2a / L2b / 4A 回流）

- **L1 宿主快照**：\`await starhive.host.getState()\`、\`const off = starhive.host.onStateChange(state => ...)\`（含 \`botId/botKind/botName/pageId/scheme/online\`）。
- **L2a 数据与零重载订阅**：\`await starhive.data.read('metrics.json')\`（返回 \`{ key, ext, content, json?, sizeBytes, updatedAt }\`）；\`starhive.data.onChange('metrics.json', data => ...)\` 响应 \`bot_ui_write_data\` 零重载推送。
- **L2b 托管项目只读**：\`await starhive.data.listProjectFiles(projectPath, relDir?)\`（\`≤ 200\` 项）、\`await starhive.data.readProjectFile(projectPath, relPath)\`（\`≤ 512 KiB\`，单 Bot \`60 req/min\`）。
- **4A 受控回流**（单页 \`10s\` 最多 \`10\` 次）：
  - \`starhive.ui.prefillChat(text)\`（仅预填输入框，严禁静默发送）；
  - \`starhive.ui.openTab(tabId)\` / \`starhive.ui.openTask(chatId)\`；
  - \`starhive.ui.requestRunFlow(flowId)\` / \`starhive.ui.openExternal(httpsUrl)\`（强制经宿主原生确认弹窗放行）。
- **移动端手势避让**：框架自动支持在自定义页右滑切回概览并智能避让横滚/滑块/画布；自定义横向交互区可加 \`data-starhive-no-swipe="true"\` 显式避让。

## 4. 免构建 ESM 骨架示例

页面运行在 \`<iframe sandbox="allow-scripts">\` 且启用严格 CSP（\`default-src 'none'\`，禁止外链 CDN 与网络请求），推荐使用零依赖原生 HTML + CSS + ESM：

\`\`\`html
<!-- ui/metrics-board/index.html -->
<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <link rel="stylesheet" href="./style.css" />
</head>
<body>
  <main class="card">
    <h2 id="title">指标看板</h2>
    <pre id="metrics">加载中...</pre>
    <button id="ask">向 Bot 追问</button>
  </main>
  <script type="module" src="./app.js"></script>
</body>
</html>
\`\`\`

\`\`\`js
// ui/metrics-board/app.js
const el = document.getElementById('metrics')
const render = res => { el.textContent = JSON.stringify(res.json ?? res.content, null, 2) }
const state = await window.starhive.host.getState()
document.getElementById('title').textContent = \`\${state.botName} · 指标看板\`
try { render(await window.starhive.data.read('metrics.json')) } catch { el.textContent = '暂无数据' }
window.starhive.data.onChange('metrics.json', render)
document.getElementById('ask').onclick = () => window.starhive.ui.prefillChat('请分析最新指标波动原因')
\`\`\`

## 5. 安全红线与回滚

- **严禁外链与凭据泄露**：禁止引用外部 CDN/字体/脚本，禁止在页面或 \`data/\` 中硬编码密钥、Token 或读取 \`<brokerRoot>/state/\`。
- **污点与来源隔离**：所有写工具（\`bot_ui_write_page\` / \`bot_ui_manage_tabs\` / \`bot_ui_delete_page\` / \`bot_ui_write_data\` / \`bot_ui_rollback\` / \`create_bot_ui_task\`）仅允许在 \`origin="user"\` 且无外部污点的轮次执行。
- **版本回滚**：每次写入自动生成 Git 快照；页面渲染异常时优先调用 \`bot_ui_history\` 查看快照并用 \`bot_ui_rollback({ toLastKnownGood: true })\` 或指定 \`commit\` 恢复。
`,
  renderBrief(): string {
    return ''
  },
}

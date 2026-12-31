import type { SystemSkillDefinition } from './types.js'

export const STARHIVE_BOT_UI_SKILL_ID = 'starhive-bot-ui'

export const STARHIVE_BOT_UI_SKILL: SystemSkillDefinition = {
  id: STARHIVE_BOT_UI_SKILL_ID,
  name: STARHIVE_BOT_UI_SKILL_ID,
  description:
    '为 Bot 顶部 Tab 展示区开发或维护自定义页面与数据时使用；覆盖 ui/pages.json 契约、CSS Token、window.starhive SDK、免构建 ESM 骨架与安全红线。',
  body: `# starhive-bot-ui — Bot 自举展示页开发规范

通过控制面工具（\`bot_ui_*\`）或在 \`<brokerRoot>/bot-workspaces/<safeBotId>\`（\`create_bot_ui_task\`）中维护 Bot 顶部 Tab 自定义页面。

## 1. 工作区与 \`ui/pages.json\` 契约

- 布局：\`ui/pages.json\`（清单）、\`ui/<pageId>/\`（静态 Bundle）、\`data/\`（L2a，仅 \`.json/.md/.csv/.txt\`，单文件 \`≤ 1 MiB\`）。
- 预算：最多 \`12\` 页；单页 \`≤ 32\` 文件、单文件 \`≤ 2 MiB\`、总计 \`≤ 8 MiB\`；\`bot_ui_read\` 单次 \`≤ 256 KiB\`。
- \`pageId\` 匹配 \`/^[a-z0-9][a-z0-9-]{0,47}$/\`，**禁用保留 ID \`"overview"\`**。
- 受控反代嵌入页：设 \`kind: "proxy-embed"\` 与 \`proxyTargets?: string[]\`（仅引用 \`node-config.json\` 的 \`web.proxyTargets\` 白名单 ID，禁传任意 URL；\`kind: "dsh"\` 默认经 Broker RPC 自动授权，可配 \`auth: { type: "none" }\` 关闭；无需 \`ui/<pageId>/\`）。

\`\`\`json
{
  "schemaVersion": 1,
  "pages": [{ "id": "metrics-board", "title": "指标看板", "icon": "📊", "entry": "index.html", "order": 0, "pinned": true, "badgeDataKey": "alerts.json", "dataSubscriptions": ["metrics.json", "alerts.json"] }]
}
\`\`\`

## 2. CSS Token

宿主自动注入主题到 \`:root\` 并同步 \`document.documentElement.dataset.scheme\`（\`"dark" | "light"\`）：
- 表面/边框：\`--bg\`, \`--panel\`, \`--card\`, \`--side\`, \`--sub\`, \`--line\`, \`--line-strong\`
- 文字/交互：\`--text\`, \`--muted\`, \`--faint\`, \`--hover\`, \`--sel\`, \`--pri\`, \`--pri-hover\`, \`--on-pri\`, \`--focus-ring\`
- 语义/样式：\`--ok\`/\`--okbg\`/\`--okbd\`, \`--warn\`/\`--warnbg\`/\`--warnbd\`, \`--err\`/\`--errbg\`/\`--errbd\`, \`--run\`, \`--r\`, \`--sh\`, \`--mono\`

## 3. \`window.starhive\` SDK（L1 / L2a / L2b / 4A 回流）

- **L1 宿主快照**：\`await starhive.host.getState()\` / \`starhive.host.onStateChange(fn)\` 返回 \`{ botId, botKind, botName, pageId, pageTitle, scheme, themeId, online, hostDeviceId?, activeTabId?, updatedAt, meta }\`；\`meta\` 含 \`{ tasks, decisions, confirmations, flows, triggers, devices, scopedProjects, memorySummary }\`（桌面/移动端一致）。
- **\`hostState.meta.devices[]\` 契约**：
  - 必选：\`deviceId\`, \`hostname\`, \`status: "online" | "offline"\`（**在线态看 \`status\`，非顶层 \`online\`**）, \`os\`, \`arch\`, \`version\`, \`lastSeenAt: string | null\`（**无 \`role\` 字段**）；
  - 可选：\`tailnet?: { ip, dnsName, online }\`（**为 \`tailnet.dnsName\`，非 \`tailnet.name\`**）、\`engines?\`、\`linkMode?: "local" | "direct" | "relay"\`、\`metrics?: { cpuLoad: { load1, load5, load15 }, mem: { totalBytes, usedBytes }, disk: { totalBytes, usedBytes }, uptimeSec, cpuPercent?, cpuCores?, sampledAt?, disks?: Array<{ mount, totalBytes, usedBytes }> }\`；
  - **L1 + L2a 分工**：\`meta.devices\` 仅含实时单点心跳；历史趋势、告警与扩展指标应经 \`bot_ui_write_data\` 持久化到 L2a \`data/*.json\`，页面合并 \`host.onStateChange\` 与 \`data.read/onChange\` 渲染。
- **L2a 数据订阅**：\`starhive.data.read('metrics.json')\`（\`{ key, ext, content, json?, sizeBytes, updatedAt }\`）；\`starhive.data.onChange(key, fn)\` 零重载推送。
- **L2b 项目只读**：\`starhive.data.listProjectFiles(projectPath, relDir?)\`（\`≤ 200\` 项）、\`readProjectFile(projectPath, relPath)\`（\`≤ 512 KiB\`，\`60 req/min\`）。
- **4A 回流**（\`10s\` 最多 \`10\` 次）：\`ui.prefillChat(text)\`（仅预填）、\`ui.openTab(tabId)\` / \`ui.openTask(chatId)\`、\`ui.requestRunFlow(flowId)\` / \`ui.openExternal(httpsUrl)\`（弹窗确认）。
- **页内静态附件**（免确认、受 4A 限频、限当前 \`bundle.files\`）：\`ui.openAsset(path, { mode?: 'preview' | 'download', filename? })\` / \`ui.downloadAsset(path, filename?)\`；相对 \`<a href="./a.pdf">\` 自动预览（加 \`download\` 触发下载），PDF/位图右侧遮罩预览，HTML/SVG/XML/JS 强制降级 \`application/octet-stream\` 下载。
- **移动端手势**：右滑切回概览并避让横滚/滑块/画布；横向交互区加 \`data-starhive-no-swipe="true"\`。

## 4. 免构建 ESM 骨架

运行于严格 CSP（\`default-src 'none'\`，禁外链与网络请求），推荐零依赖 HTML + CSS + ESM：

\`\`\`html
<!doctype html><html lang="zh-CN"><head><link rel="stylesheet" href="./style.css" /></head>
<body><h2 id="t">指标看板</h2><pre id="m">加载中...</pre><button id="ask">追问</button><script type="module" src="./app.js"></script></body></html>
\`\`\`

\`\`\`js
const el = document.getElementById('m')
const render = r => { el.textContent = JSON.stringify(r.json ?? r.content, null, 2) }
const st = await window.starhive.host.getState()
document.getElementById('t').textContent = \`\${st.botName} · 指标看板\`
try { render(await window.starhive.data.read('metrics.json')) } catch { el.textContent = '暂无数据' }
window.starhive.data.onChange('metrics.json', render)
document.getElementById('ask').onclick = () => window.starhive.ui.prefillChat('请分析最新指标波动原因')
\`\`\`

## 5. 安全红线与回滚

- **禁外链与密钥泄露**：禁外部 CDN/脚本，禁硬编码凭据或读取 \`<brokerRoot>/state/\`。
- **污点隔离**：写工具（\`bot_ui_write_page/manage_tabs/delete_page/write_data/rollback\`、\`create_bot_ui_task\`）仅限 \`origin="user"\` 且无外部污点轮次。
- **回滚**：每次写入自动生成 Git 快照，异常时用 \`bot_ui_history\` 与 \`bot_ui_rollback({ toLastKnownGood: true })\` 恢复。
`,
  renderBrief(): string {
    return ''
  },
}

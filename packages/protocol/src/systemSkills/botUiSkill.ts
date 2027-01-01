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

- 布局：\`ui/pages.json\`、\`ui/<pageId>/\`、\`data/\`（L2a，\`.json/.md/.csv/.txt\`，单文件 \`≤ 1 MiB\`）。
- 预算：最多 \`12\` 页；单页 \`≤ 32\` 文件、单文件 \`≤ 2 MiB\`、总计 \`≤ 8 MiB\`；\`bot_ui_read\` \`≤ 256 KiB\`。
- \`pageId\` 匹配 \`/^[a-z0-9][a-z0-9-]{0,47}$/\`，**禁用 \`"overview"\`**。
- 反代嵌入：\`kind: "proxy-embed"\` + \`proxyTargets?: string[]\`（引用本机 \`web.proxyTargets\` 或集群 \`ns2\` 注册表 \`proxy.target.<id>\` 白名单 ID，同 ID 本机优先；支持 \`deviceEndpoint\` 动态解析、\`group\`/\`order\`/\`icon\`/\`embedMode\`/\`directUrl\`/\`queryAuth\` 及 \`GET /api/proxy/targets/health\` 批量探活；\`kind: "dsh"\` 默认自动授权，可配 \`auth: { type: "none" }\`；无需 \`ui/<pageId>/\`）。

\`\`\`json
{"schemaVersion":1,"pages":[{"id":"metrics-board","title":"指标看板","icon":"📊","entry":"index.html","order":0,"pinned":true,"badgeDataKey":"alerts.json","dataSubscriptions":["metrics.json","alerts.json"]}]}
\`\`\`

## 2. CSS Token

宿主注入主题到 \`:root\` 并同步 \`document.documentElement.dataset.scheme\`（\`"dark" | "light"\`）：
- 表面/边框：\`--bg\`, \`--panel\`, \`--card\`, \`--side\`, \`--sub\`, \`--line\`, \`--line-strong\`
- 文字/交互：\`--text\`, \`--muted\`, \`--faint\`, \`--hover\`, \`--sel\`, \`--pri\`, \`--pri-hover\`, \`--on-pri\`, \`--focus-ring\`
- 语义/样式：\`--ok\`/\`--okbg\`/\`--okbd\`, \`--warn\`/\`--warnbg\`/\`--warnbd\`, \`--err\`/\`--errbg\`/\`--errbd\`, \`--run\`, \`--r\`, \`--sh\`, \`--mono\`

## 3. \`window.starhive\` SDK（L1 / L2a / L2b / 4A 回流）

- **L1 快照**：\`host.getState()\` / \`host.onStateChange(fn)\` 返回 \`{ botId, botKind, botName, pageId, pageTitle, scheme, themeId, online, hostDeviceId?, activeTabId?, updatedAt, meta }\`；\`meta\` 含 \`{ tasks, topLevelTasks, rawTasks, taskCounts, decisions, confirmations, flows, triggers, devices, scopedProjects, memorySummary }\`。
- **\`hostState.meta.tasks[]\` / \`topLevelTasks[]\` 折叠契约**：已合并 Plan↔Mission 与阶段子任务（\`tasks === topLevelTasks\` 单卡；\`rawTasks\` 保留原始平铺；\`taskCounts\` 为 \`{ total, attention, running, merged }\`）。每项附加 \`compositeKind\`、\`defaultFace?\`、\`boundMission?\`、\`stageChildren[]\`、\`isRunning\`、\`isBlocked\`、\`pendingApprovalsCount\`、\`runningChildrenCount\`；\`ui.openTask(task.chatId)\` 自动按态落面。
- **\`hostState.meta.devices[]\` 契约**：
  - 必选：\`deviceId\`, \`hostname\`, \`status: "online" | "offline"\`（看 \`status\` 非 \`online\`）, \`os\`, \`arch\`, \`version\`, \`lastSeenAt: string | null\`（**无 \`role\` 字段**）；
  - 可选：\`tailnet?: { ip, dnsName, online }\`（为 \`tailnet.dnsName\`）、\`engines?\`、\`linkMode?\`、\`metrics?: { cpuLoad, mem, disk, uptimeSec, cpuPercent?, cpuCores?, sampledAt?, disks? }\`；
  - 历史趋势/告警写入 L2a \`data/*.json\`（\`bot_ui_write_data\`），页面合并 \`host.onStateChange\` 与 \`data.read/onChange\`。
- **L2a / L2b**：\`data.read(key)\` / \`data.onChange(key, fn)\`；\`data.listProjectFiles(projectPath, relDir?)\`（\`≤ 200\`）、\`readProjectFile(projectPath, relPath)\`（\`≤ 512 KiB\`）。
- **4A 回流**（\`10s ≤ 10\` 次）：\`ui.prefillChat(text)\`、\`ui.openTab(tabId)\` / \`ui.openTask(chatId)\`、\`ui.requestRunFlow(flowId)\` / \`ui.openExternal(httpsUrl)\`（弹窗确认）。
- **页内附件**：\`ui.openAsset(path, { mode?, filename? })\` / \`ui.downloadAsset(path, filename?)\`；相对 \`<a href="./a.pdf">\` 自动预览（加 \`download\` 下载），HTML/SVG/XML/JS 强制降级下载。横向交互区加 \`data-starhive-no-swipe="true"\`。

## 4. 免构建 ESM 骨架

严格 CSP（\`default-src 'none'\`），零依赖 HTML + CSS + ESM：

\`\`\`js
const st = await window.starhive.host.getState()
document.getElementById('t').textContent = \`\${st.botName} · 看板\`
window.starhive.data.onChange('metrics.json', r => { el.textContent = JSON.stringify(r.json ?? r.content, null, 2) })
document.getElementById('ask').onclick = () => window.starhive.ui.prefillChat('分析最新指标波动')
\`\`\`

## 5. 安全红线与回滚

- **禁外链与密钥泄露**：禁外部 CDN/脚本、硬编码凭据或读 \`<brokerRoot>/state/\`。
- **污点隔离**：写工具仅限 \`origin="user"\` 且无外部污点轮次；异常用 \`bot_ui_history\` + \`bot_ui_rollback({ toLastKnownGood: true })\` 恢复。
`,
  renderBrief(): string {
    return ''
  },
}

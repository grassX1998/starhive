# M0 前置实验报告：R1 注入 + 布局准入（E1/E2 双 pass）

> 日期：2026-10-29 · 执行：fixer 子代理 · 结论：**E1 pass / E2 pass** · 判定依据见各断言文件与源码 path:line

## 结论与设计影响

| 实验 | 判定 | 一句话 |
|---|---|---|
| E1 · R1 注入假设 | **pass** | 保留 stock root，keyed `main=starhive` 与 `shell.overlay` 顶栏均生效；stock 五区子槽正常、slot error 0、无 "Failed to load plugins"、控制台错误 0；两面板可页内切换 |
| E2 · 布局准入 | **pass** | stock conversation 的组件级入口 = slot factory **`conversation.content`（`variant:"embedded"`）**；自建 main 面板上区可渲染 stock transcript+composer，下区同屏终端。**不含 stock 会话头/视图 tab**，头部需 web-shell 自建 |

对 docs/21 的影响：R1 路线直接进 M0 web-shell；「全自建对话视图」降级**不触发**；可复用单元精确写为「`conversation.content` factory 的正文+composer，不含 `conversation.header`」。

## E1 方法与证据

- 临时 profile（stock dsh-base + dsh-web-app，**不挂 @starhive/web**，避免阴影 root 干扰）+ 实验插件注册 keyed main（`key:'starhive'`，自有子槽 `m0exp.upper/lower`）与 `shell.overlay` 顶栏；`ctx.layout.selectPanel()` 切页。
- 断言 `logs/e1-assert.json`：`pass:true`；starhive 18 项 / conversation 12 项全 ok；两模式 slotErrorCount=0；页面控制台错误 0。
- DOM（`dom/e1-*.html`）与截图（`shots/e1-*.png`）：overlay 顶栏 + stock 左栏 + 上区 stock 会话内容 + 下区占位终端同屏；两模式互斥切换正常。
- 源码依据：stock root 声明 `dsh-client-ui-layout/lib/client.js:641-668`；中央列 keyed 渲染 `:117-121`；`selectPanel` `types/client/service.d.ts:27-32`。

## E2 源码取证要点（`logs/e2-source-probes.txt`，256 行）

- stock conversation 无导出 React 组件（package.json 导出面 + `lib/client.js:23060-23073`），但存在 factory 入口 `conversation.content`（`lib/client.js:22732-22773`），输入显式 `variant: 'main' | 'embedded'`（`slots.d.ts:661-663`）。
- stock 先例：`dsh-client-ui-subagent/lib/client.js:790-802` 用 `renderFactorySlot("conversation.content", { variant:"embedded" })` 做右侧栏嵌入。
- `renderFactorySlot` 是注册项标准 kit 能力，不走 `entry.children` 所有权门禁（`dsh-client-ui-renderer/lib/client.js:736-740, 322-334`）。
- **边界**：`conversation.header` / `conversation.session.header` 无 factory、归 stock `main=conversation` 注册项所有（`:23035-23050`），自建面板声明同名子槽会冲突（RV-2 实测）——头部由 web-shell 自建或保留 stock 整屏对话路由。
- PoC 用 `sessions.retain(..., {source:"mainView"})` 取首个会话仅为验证；产品实现必须跟随用户当前会话。

## 复跑

```sh
bash docs/evidence/m0-exp-r1-layout/bin/run-e1.sh 3082   # exit 0
bash docs/evidence/m0-exp-r1-layout/bin/e2-source-probes.sh > logs/e2-source-probes.txt
```

## 未尽事项（后续里程碑）

- RV-10-c（sidebar/rightbar 注入）与 RV-10-d（深链）未测——本轮只回答 M0 两个假设。
- 下区为占位终端；xterm/tmux 真实接线是 M1 有界 tty 实验。
- `bin/` 下实验代码是一次性产物，不合入 packages/。

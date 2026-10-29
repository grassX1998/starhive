# @starhive/web

【域15–17】`starhive-web-shell` + `starhive-icons`（+ 未来的 `starhive-architecture`）合包（`docs/12-插件拆分.md` §1.1、§3.1）。

状态：**阶段0 RV-2 空壳**。五区布局与图标入口已可验收；无业务逻辑、不取数据（`docs/13-页面信息架构.md` §1/§2）。

## DSH 客户端插件产物形态（12 文档 §5【待验证】→ 已闭环）

结论以 `@deepseek-ai/dsh@0.2.2-alpha.2` 实装为准（证据：`dsh-client-modules/README.md`、`dsh-client-modules/lib/index.js`、`dsh-client-ui-goal/lib/client.js`、`dsh-web-frontend/dist` 的 boot 清单）。

1. **预构建产物，不是宿主编译。** 宿主只解析 `exports["./client"]` 的 `default`（字符串或 `{default}`），快照并通过 `/plugins/??<pkg>/client.js&rev=…` 组合路由提供；源码启动模式同样消费已构建的 client 导出。缺少构建产物会"loud fail"。
2. **产物形态是 lazy-CJS 工厂，不是独立浏览器 ESM。** 文件必须以
   `window.__ModuleLoader__.load({ id: "<package name>", factory: (require) => { … return module.exports } })`
   注册；`factory` 内用 `require("react")` / `require("react/jsx-runtime")` 等外部请求，模块体在首次物化时才执行（CSS 注入等副作用也在 factory 闭包内）。
3. **基线模块表由 shell 注入**（无需打包）：`react`、`react/jsx-runtime`、`react-dom`、`react-dom/client`、`@deepseek-ai/cordis`、`zod`、`@tanstack/react-virtual`、`@deepseek-ai/dsh-client-store`、`@deepseek-ai/dsh-client-ui-slots`、`@deepseek-ai/dsh-client-ui-primitives`、`@deepseek-ai/dsh-client-ui-dockkit`。其余请求走 `dsh.client.external` + 已加载的包行。
4. **manifest**：`package.json` 的 `dsh.client = { platform: "web", inject?: string[], immediately?: boolean, external?: string[] }`。其中 `inject` 是**包名**（用于 boot 图排序/供应商），不是 Cordis 服务名；服务依赖仍写在 client 模块的命名导出 `inject` 数组里。
5. **导出约定**：client 入口导出命名 `apply(ctx)` 与 `inject`（Cordis 模块对象插件）；宿主 `main` 仍需存在（本包 `src/index.ts` 是空 seat，用于 profile 行装载与产物服务）。

构建实现：`build.client.mjs` 用 esbuild 打 CJS，再把输出包进上述 loader 外壳；`react`/`react-dom`/`@deepseek-ai/*`/`zod`/`@tanstack/*` 全部 external。源码 `jsx: automatic`，TS 只做 typecheck。

## root 布局替换机制（替换而非叠加）

- 宿主渲染器只渲染 `entriesOfSlot("root")[0]`；single 槽的选举规则是 **priority 最低者渲染**，同 priority 重复注册直接抛错（`single slot "root" already has a registration … register at a different priority to shadow it (lowest renders)`）。
- 本包注册 `{ name: 'root', priority: -1 }`，**阴影** stock `ui-layout`（默认 0），但不注销它——`ui-layout` 继续提供 `ctx.layout`、panelInfo、主题/快捷键接线与子槽声明（`sidebar/main/rightbar/shell.bottom/shell.overlay/shell.leading`），因此 24 个依赖它的 stock 客户端插件仍能激活。
- 本包**不重复声明子槽**（重复声明会抛 `slot "…" is already declared`）。
- 已否决方案：直接 `disabled: true` 掉 `ui-layout`。实测其 24 个依赖变 pending，boot 审计把整页替换为 "Failed to load plugins" 卡片（见 PROGRESS RV-2 遗留）。
- 渲染器自带的 slot 错误兜底是空 `<div data-slot-error="root">`；本包因此自带 error boundary，把渲染错误显示为可见的 `data-starhive-error="render"` 卡片（含错误文本与"重试"），避免白屏。

## 图标入口

DSH 没有图标注册 API：`ui-theme` 只能替换 `ICON_SYMBOLS` 中已存在的 ID（未知 ID 拒绝）。因此 `src/icons/Icon.tsx` 是唯一入口，解析顺序：

1. starhive 自注册 SVG 表（13 个 ID，`data-starhive-icon="<id>"`）；
2. DSH 原生 sprite：静态映射到 `@deepseek-ai/dsh-client-ui-primitives` 的 `Icon*Regular` 组件（`data-native-icon="<id>"`，底层是 `#dsw-icon-*` `<use>`）；
3. 缺失图标兜底（`data-icon-missing="<id>"`，带无障碍标题）。

红线：页面不得直接 import 图标库或内联 svg（`docs/13` §3.4；需求#13 / A11）。

## 结构

```text
src/
├── index.ts          # 宿主 seat（空 Cordis 插件，name=starhive-web）
├── client.tsx        # client apply：root 注册(priority -1) + 可见错误边界
├── client-context.ts # 仅本包使用的 client ctx / slot 类型切片
├── icons/Icon.tsx    # 唯一图标入口
├── shell/AppShell.tsx# 五区空壳（topbar / left / center[main-upper+main-lower] / todo）
└── styles.ts         # 内联样式与设计 token（无 CSS 构建管线）
```

DOM 断言钩子：`data-starhive-shell="rv2"`、`data-zone="topbar|left|center|main-upper|main-lower|todo"`、`data-starhive-error="render"`、`data-starhive-icon`、`data-native-icon`。

## 验收（RV-2）

```sh
pnpm --filter @starhive/web build
dsh --profile default --port 3081 --host 127.0.0.1 --no-open   # profile 见 profiles/default
node scripts/rv2-dom-assert.mjs "http://127.0.0.1:3081/?token=<printed>" \
  --expect '[data-starhive-shell="rv2"]' --expect '[data-zone="main-lower"]' ...
```

证据：`.artifacts/rv2-zones.png`（五区）、`.artifacts/rv2-error.png`（可见错误态）、`scripts/rv2-dom-assert.mjs`（CDP，无 playwright 依赖）。

## 已知缺口（记入 PROGRESS，MVP 补齐）

- 五区是**空壳**：不渲染 stock 子槽内容（会话流/侧栏/详情），也不含路由（13 文档 §2 的 12 条路由）。
- 顶 tab / Todo 决策按钮 / 搜索均为静态占位；`管理▾` 未做下拉。
- 中央上下分区比例不可拖拽（仅视觉分隔）。
- `ui-layout` 的服务仍在，但本包未消费其 panelInfo/layout API；MVP 接入会话与侧栏时需评估是复用还是自建等价服务。

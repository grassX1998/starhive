# @starhive/web

【域15–17】`starhive-web-shell`（R1 注入布局、hash 路由、顶栏）+ `starhive-web-icons`（图标单一入口），合包发布为 `@starhive/web`（`docs/12-插件拆分.md` §1.1；v2 运行时见 `docs/21-插件与模块机制.md` §1.3）。

状态：**M0 R1 接线 + 占位视图**。保留 stock `ui-layout` 与 stock conversation，只注入 starhive 面板与顶栏；无业务数据接线、无 xterm/tmux、无左右栏注入（RV-10-c 未验）。

## 客户端产物：一个 bundle，两个 lazy-CJS 注册

DSH 的 client bundle 以**包名**寻址（一个包一个 `exports["./client"]` 产物），因此 `build.client.mjs` 产出一个文件，内部依次注册两个模块：

| module id | 内容 | 依赖 |
|---|---|---|
| `@starhive/web-icons` | `src/client-icons.ts` → `Icon` 入口 | 仅 React + shell primitives，零业务依赖 |
| `@starhive/web` | `src/client.tsx` → R1 布局/路由/顶栏 | `@starhive/web-icons`、stock `slots`/`layout` 服务 |

- shell 模块 id 必须等于包名（boot graph 行以包名寻址）。
- shell 在 `apply` 中 `require('@starhive/web-icons')` 并把 icons 模块作为**子插件** `ctx.plugin(icons)` 挂载；icons 工厂由同一脚本先行注册，因此 materialize 不依赖额外请求。
- `profiles/default/cordis.patch.yml` 的 starhive web 条目仍只有一行 `@starhive/web`；它加载整包，两个模块由同一产物注册。
- 构建：esbuild 分别编译两个入口（`format: cjs`，React / `@deepseek-ai/*` / `@starhive/web-icons` external），再拼进 `window.__ModuleLoader__.load({ id, factory })` 外壳；source map 为 indexed sections。

## R1 接线（不替换 stock root）

- **不注册 `root`**，不声明任何 stock 子槽。stock `ui-layout` 继续拥有 `sidebar/main/rightbar/shell.bottom/shell.overlay/shell.leading` 与 `ctx.layout`。
- keyed `main` 注册：`{ name: 'main', key: 'starhive', children: { 'starhive.upper', 'starhive.lower' } }`。
- `shell.overlay` 注册顶栏（list，`id: 'starhive-topbar'`，`order: 100`）。
- `starhive.upper`：占位视图区（single，`scope: 'session-maybe'`）；`starhive.lower`：终端占位（single，`scope: 'root'`）。
- 切换面板只看路由：`conversation → ctx.layout.selectPanel(null)`，其余 → `selectPanel('starhive')`。**只传 `null` 与 `'starhive'`**（传未注册 key 会抛错，E1 已取证）。
- 每个注入区域自带可见 error boundary；`?starhive-error=1` 在顶栏渲染时抛错，展示 `data-starhive-error="render"` 卡片，stock root 仍存活。重试会清除该查询参数。

## hash 路由（自建，无路由库）

| tab | hash | 面板 |
|---|---|---|
| 对话 | `#/` | stock conversation（`selectPanel(null)`） |
| 场景 | `#/scn` | starhive + 场景占位 |
| Flow | `#/flow` | starhive + Flow 占位 |
| 架构 | `#/arch` | starhive + 只读架构占位 |
| 管理 | `#/admin` | starhive + 管理占位 |

点 tab 改 hash；`hashchange` 回到同一 store，再驱动 tab 高亮与 `selectPanel`。空/未知 hash 用 `history.replaceState` 归一到 `#/`。占位内容全部静态，M1/M2 才接数据（`src/shell/PlaceholderView.tsx` 标注了各视图的接线里程碑）。

## 图标入口

DSH 没有图标注册 API：`ui-theme` 只能替换 `ICON_SYMBOLS` 中已存在的 ID（未知 ID 拒绝）。因此 `src/icons/Icon.tsx` 是唯一入口，解析顺序：

1. starhive 自注册 SVG 表（`data-starhive-icon="<id>"`）；
2. DSH 原生 sprite：静态映射到 `@deepseek-ai/dsh-client-ui-primitives` 的 `Icon*Regular` 组件（`data-native-icon="<id>"`）；
3. 缺失图标兜底（`data-icon-missing="<id>"`，带无障碍标题）。

红线：页面不得直接 import 图标库或内联 svg（`docs/13` §3.4；需求#13 / A11）。图标模块不 import shell / 路由 / 业务代码。

## 结构

```text
src/
├── index.ts             # 宿主 seat（空 Cordis 插件，name=starhive-web）
├── client.tsx           # @starhive/web：R1 注入 + 路由→layout + 样式注入
├── client-icons.ts      # @starhive/web-icons：Icon 导出 + 子插件 apply
├── client-context.ts    # 本包使用的 client ctx / slot / layout 类型切片
├── icons/Icon.tsx       # 唯一图标入口
├── shell/AppShell.tsx   # TopBar / StarhivePanel / UpperRegion / LowerRegion
├── shell/routes.ts      # 五条 hash 路由 + useSyncExternalStore 数据源
├── shell/PlaceholderView.tsx
├── shell/ErrorBoundary.tsx
└── styles.ts            # 顶栏/面板/占位/错误卡片样式（head 内注入一次）
```

DOM 断言钩子：`data-starhive-topbar="r1"`、`data-starhive-tab="<id>"`、`data-starhive-panel="starhive"`、`data-starhive-view="scn|flow|arch|admin"`、`data-starhive-terminal="placeholder"`、`data-starhive-error="render"`、`data-starhive-icon`、`data-native-icon`。旧阴影 root 标记 `data-starhive-shell` 已移除。

## 验收

```sh
pnpm -F @starhive/web typecheck
pnpm -F @starhive/web build
pnpm typecheck

dsh --profile default --port 3081 --host 127.0.0.1 --no-open   # 见 profiles/default
node scripts/rv2-dom-assert.mjs "http://127.0.0.1:3081/?token=<printed>" \
  --json docs/evidence/m0-web-r1/logs/assert.json \
  --dom-dir docs/evidence/m0-web-r1/dom \
  --shot-dir docs/evidence/m0-web-r1/shots
```

断言覆盖：stock `root/sidebar/main/rightbar` 与 stock conversation 在位、顶栏五 tab、keyed panel 与下区终端、无残留阴影 root（DOM + bundle 文本）、五 tab / hash 双向切换、slot error 0、`?starhive-error=1` 可见错误卡片且 stock root 存活。证据：`docs/evidence/m0-web-r1/`（断言 JSON、DOM、截图、stderr）。

## M0 明确不做

- `conversation.content` 嵌入（M1 `web-conv`）；上区目前只有占位。
- 真实数据接线、xterm/tmux、左栏/右栏注入（RV-10-c 未验，保持 stock）。
- 上区高度拖拽（P1）。

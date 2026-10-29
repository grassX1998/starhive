# @starhive/node

node 运行时（`docs/21-插件与模块机制.md` §1.2）：M0 仅含 `node-core` 骨架——出站 WS、信封校验、inbox 先持久化再 ack、messageId 去重、本地 SQLite；**不 import `@starhive/control` / `@starhive/vault` / `@starhive/web`**（D-2）。

## 目录与命令

```sh
pnpm --filter @starhive/node typecheck
pnpm --filter @starhive/node test
pnpm --filter @starhive/node build
```

- `src/core/`：Cordis 插件 `starhive-node-core`（`name` / `inject` / `Config` / `apply`），对外暴露 `NodeCore`、`NodeStore` 与传输控制帧类型。
- 本地库路径：`$STARHIVE_NODE_HOME/node.db`，默认 `~/.local/share/starhive-node/node.db`。
- 依赖规则：只依赖 `@starhive/contracts` + DSH（Cordis/Schemastery）；与 control 之间只有消息依赖。

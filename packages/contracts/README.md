# @starhive/contracts

【域1】`starhive-contracts`（`docs/12-插件拆分.md` §1.1、§1.2）。

职责：ID 规范、事件 Schema（全部实体 ID 前缀定义处）、跨域接口、版本规范。纯类型 + 协议，**零运行时业务依赖**。

## 当前状态（阶段0 RV-1）

同时充当**最小 DSH Cordis 插件**，用于验证：

1. monorepo 构建产物可被 DSH profile 引用；
2. `name` / `apply` / Schemastery `Config` 的插件契约在本机 DSH 版本（`0.2.2-alpha.2`）下成立；
3. 宿主日志可见 `apply()` 被调用。

实现：`src/index.ts`（空配置 + 一行 `ctx.logger.info`）。

## 插件契约（以 DSH 实装为准）

- ESM，`main`/`exports["."].default` 指向构建产物 `lib/index.js`。
- 命名导出 `name`、`inject`、`Config`（Schemastery）、`apply(ctx, config)`（对照 `@deepseek-ai/dsh-time-context`）。
- `@deepseek-ai/cordis ~4.0.6-alpha.1` 与 `@deepseek-ai/schemastery ~3.18.6-alpha.1` 必须与 DSH 锁定版本同区间；升级 DSH 时靠契约测试兜底（`docs/14-roadmap.md` §8）。

## 命令

```sh
pnpm --filter @starhive/contracts build
```

# @starhive/node

【域6】`starhive-node-runtime`：本机执行、进程监督、事件缓冲（`docs/12-插件拆分.md` §1.1、§3.1）。

状态：**骨架占位，未实现**（RV-5 才验证派单/重连/去重）。

## 边界（硬规则，来自 12 文档 §2）

- 只消费 Task 消息，不 import `@starhive/control`；不做调度决策（`docs/10-总纲.md` §3）。
- 依赖 `@starhive/contracts` 与 DSH 执行能力（DSH 版本随 profile 锁定）。

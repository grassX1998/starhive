# @starhive/control

【域5、7–14】控制面九域合包（`docs/12-插件拆分.md` §1.1、§3.1）。

状态：**骨架占位，未实现**（阶段0 不在 RV-1..RV-3 范围）。

## 子域 = 独立 Cordis 插件入口

```text
src/
├── devices/     # 域5  注册、心跳、能力、资源发现、连接管理
├── agents/      # 域7  定义、实例、Session 映射
├── catalog/     # 域8  Agent preset/Skill/MCP 版本与安装
├── tasks/       # 域9  派单、消息箱、回执、幂等
├── scenarios/   # 域10 场景、项目、资源上下文
├── flow/        # 域11 触发器、Run/Step 状态机、批准
├── todo/        # 域12 待办、prompt、人工决策
├── review/      # 域13 Review 定义、证据、Todo 去重
└── memory/      # 域14 归档整理、单事实、检索、修订
```

## 边界（硬规则，来自 12 文档 §2）

- 每域独立插件入口 + 独立存储域（storageDomain 各自命名）；域间只走接口/outbox。
- 跨域 import 仅限 12 文档 §2 白名单边（flow→tasks/catalog/vault，review→flow/todo，todo→tasks，memory→flow/kernel，tasks→agents/node）。
- 不得被 `@starhive/node`、`@starhive/vault` import。

# @starhive/kernel

【域2+3】`starhive-store` + `starhive-policy` 的合包（`docs/12-插件拆分.md` §1.1、§3.1）。

状态：**骨架占位，未实现**（阶段0 不在 RV-1..RV-3 范围；按 `docs/14-roadmap.md` §2 实施）。

## 边界（硬规则，来自 12 文档 §2）

- `store/`：仓储、迁移、事务、outbox。不含业务语义；只依赖 `@starhive/contracts`。
- `policy/`：用户、设备身份、资源授权、审批（判定与 Grant 生命周期）。
- 不得 import `@starhive/control`、`@starhive/web`、`@starhive/vault`。

## 目录（未来）

```text
src/
├── store/
└── policy/
```

每个子域一个独立 Cordis 插件入口（`src/<domain>/index.ts`）。

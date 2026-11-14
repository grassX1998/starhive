# Starhive 控制面（`@starhive/dsh`）

starhive 的**单一 DSH 插件**：一个 bundle、Plugins 页一张卡片、一个 Loader 行、一份 Config。host 侧在父插件 `apply` 内组合 control 的 18 个子模块，浏览器半部（工作台 shell 与视图）由 `packages/web` 源码构建、以本包名 `@starhive/dsh` 交付。

设计依据：`docs/21-插件与模块机制.md` §1.4；迁移全过程：`docs/design/single-plugin-migration/PLAN.md`。

## 组合内容（host 半部，按挂载顺序）

`store → policy → dshkit → sessions-mgmt → transport → artifacts → devices → gateways → tasks → agents → scenarios → todo → flow → review → memory → vaultsvc → mainagent → api`

子模块**不是 Loader 行**：激活顺序由各自 `inject` 依赖决定；`api` 在其全部依赖就绪后调用 `markConsumersReady` 放行业务队列。子模块失败不影响本行状态，由 `starhive.health` 服务汇总（`StarhiveHealth.snapshot()`）。

## 单一 Config（分节）

| 分节 | 说明 |
|---|---|
| `home` | STARHIVE_HOME 覆盖（省略 → env → `~/.local/share/starhive`） |
| `webUser` | 单一 web 主体：policy 静态令牌、api 认证、flow 步骤 principal；token 只经 `!!js process.env.STARHIVE_WEB_TOKEN` 注入 |
| `self` | 本机控制面设备身份（`deviceId` 同时作为 agents 种子与 memory 维护任务的默认设备） |
| `endpoints` | 公开入口（ZT host）与回环端口；一次派生 transport / gateways / trustedOrigins |
| `transport` | mTLS 监听与 bootstrap 入域服务 |
| `artifacts` | release 目录发布（不可变 blob + `/artifacts/v1`） |
| `gateways` | 网关域（apply 不绑端口，仅显式 deploy 后出现监听） |
| `agents` / `scenarios` / `sessions` / `review` / `memory` / `vault` / `tty` / `dsh` / `mainagent` / `api` | 各域配置，见 `src/config.ts` |

可分发默认值不含任何本机地址、路径、身份与密钥；profile 以按 id 覆盖（**整体替换**，不深合并）写完整 config。

## 重启语义（重要）

- 本插件是一个**重启单元**：entry 的非 volatile 配置变化 = 整组 restart（Loader 行为）。每次重启意味着 8791/8792 重绑、全部 node 断线重连、release 目录重新发布。
- 生产 profile 已关闭 HMR：改动只在 `systemctl --user restart starhive-control` 后生效。
- 父插件绝不调用 `ctx.fiber.update()` / `ctx.fiber.dispose()`——Loader 会把已求值配置写回 profile `cordis.yml`，`!!js` 展开为明文密钥。

## 运维

```bash
systemctl --user restart starhive-control   # 重启（GUI 会话会断开，属预期）
journalctl --user -u starhive-control -f    # 日志
```

密钥与环境：`~/.config/starhive/control.env`（0600，systemd `EnvironmentFile`）。

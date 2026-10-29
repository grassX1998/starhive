# @starhive/control

control 运行时（本机 DSH）：`core-store` 作为唯一 SQLite 单写者，承载迁移、事务（业务+outbox+audit 原子提交）、repository 分发与文件发布 intent 协议；后续通信/调度域按 `docs/21-插件与模块机制.md` 追加为独立 Cordis 插件入口。

## transport（`starhive-transport`）

`src/transport/` 是 docs/21 §1.1 的 `transport` 插件：独立 WS 端口、Bearer token 握手、信封校验、设备连接注册表（M0 内存态）与 outbox→发送→ack 的至少一次投递。对外服务键 `starhive.transport`，注入 `starhive.store`；任何插件与 node 通信一律经它。

tty relay 通道按 21 §1.1 归本插件，M3 落地。

## api（`starhive-api`）

`src/api/` 是 web 客户端的薄命令面（docs/21 §1.3）：通过 Connection 的
`HostConnectionFetch.register` 在 `/api/starhive` 注册精确 POST 路由，端点
（devices/agents/conversations/tasks/todo/transcript）用 contracts zod 校验后
转发到各域服务。它不持有状态、不改域逻辑；M1 单配置 web 用户 principal。
机制取证与浏览器侧封装见 `packages/web/README.md`。

```sh
pnpm --filter @starhive/control typecheck
pnpm --filter @starhive/control test
pnpm --filter @starhive/control build
```

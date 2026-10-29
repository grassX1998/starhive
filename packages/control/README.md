# @starhive/control

control 运行时（本机 DSH）：`core-store` 作为唯一 SQLite 单写者，承载迁移、事务（业务+outbox+audit 原子提交）、repository 分发与文件发布 intent 协议；后续通信/调度域按 `docs/21-插件与模块机制.md` 追加为独立 Cordis 插件入口。

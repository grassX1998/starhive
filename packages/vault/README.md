# @starhive/vault

【域4】独立进程与服务身份的 vault broker（`docs/12-插件拆分.md` §1.1、§3.1）。

状态：**骨架占位，未实现**（RV-6 才验证隔离边界）。

## 边界（硬规则，来自 12 文档 §2）

- 独立进程、独立服务身份、独立数据存储；对控制端只暴露 `@starhive/contracts` 接口。
- Vault 是被调用方：不 import 任何业务域。
- 拒绝与使用均产生审计记录；日志无密钥明文（`docs/14-roadmap.md` §1 RV-6）。

# @starhive/vault

【域4】独立进程与服务身份的 vault broker（`docs/12-插件拆分.md` §1.1、§3.1）。

状态：**M4 已实现 B′ 本地提供者**（`LocalVaultProvider`）。M4 由 control 的
`vaultsvc` 插件同进程装配；接口即 P1 独立 `vault-broker` 进程的接缝，切换时
control 侧调用不变。

## 边界（硬规则，来自 12 文档 §2）

- 独立进程、独立服务身份、独立数据存储；对控制端只暴露 `@starhive/contracts` 接口。
- Vault 是被调用方：不 import 任何业务域（D-3）。
- 拒绝与使用均产生审计记录；日志无密钥明文（`docs/14-roadmap.md` §1 RV-6）。

## B′ 存储形态（docs/21 §4.5、docs/16 §2.4）

```text
STARHIVE_HOME/vault/store.enc      # JSON 信封：salt/nonce/ciphertext/tag/kdf
```

- KEK：启动口令 → `scrypt(N=2^15, r=8, p=1, 32B salt)` → 32B key；**只在进程内存**。
- 加密：`aes-256-gcm`，AAD=`starhive-vault-store/v1`；整个明文结构
  （凭证明文 + 元数据 + vault Grant + 审计）一次加密。
- `unlock()` 后 KEK/明文驻留内存；`lock()` 清零 KEK buffer、丢弃明文与 probe 基线。
- 文件权限 `0600`，目录 `0700`；写临时文件 + fsync + rename。
- 威胁模型如实：防误泄漏/日志/transcript，**不防**同 UID 恶意进程。读探测只做
  stat(atime/mtime/size/inode) 检测并写 `credential.read_attempt` 审计，**不宣称阻止**。

## 接口

`unlock(passphrase)` / `lock()` / `isUnlocked` / `put(ref, secret, meta)` /
`list()` / `issue(ref, {subject, scope, uses, expiresAt, attemptId})` /
`consume(grantId, attemptId)` / `revoke(grantId, reason?)` /
`useProxy(ref, 'http_basic' | 'fill', input)` / `listAudit()` / `checkReadProbe()`。

- 原子消费：检查与递减在同一步完成（无 await 间隙），过期/撤销/次数/attempt
  任一不符即拒绝并审计。
- `http_basic`：vault 内发请求，明文不出 vault；超时/网络错误**不退还** uses，
  结果标 `uncertainSideEffect: true`。
- `fill`：仅 `kind=low`；返回一次性填充值给 control（用于 env 注入形态）。
- `high` → 只能代理；`token` → 短期 token；`low` → 白名单 + 弱隔离 env。

## M4 / P1 分工

| 能力 | M4 | P1 |
|---|---|---|
| B′ 同进程 provider | 已交付 | 独立 `vault-broker` 进程（接口不变） |
| 高敏感代理/`http_basic` | 已交付 | 更多代理形态（签名、SSH agent） |
| 低敏感 env 注入 | control 侧数据结构 `environmentFor()`（一次性 fill） | node-exec 读取 `task.dispatch.input.env` 后真正注入 |
| token 型 | 短期 Grant 语义（`deliveryForm=short_lived`） | token 续期/轮换策略 |
| 读探测 | stat 检测 + 审计 | 独立服务身份下的强制隔离 |

# @starhive/launcher

starhive 的常驻启动器（gateway 与 broker 共用）。它不随业务版本更新：构建产物
`lib/launcher.mjs` 是单文件、零外部依赖的 ESM 包，拷贝为 `<root>/launcher.mjs` 即可独立运行。
同包的 `@starhive/launcher/txn` 是给业务进程用的小库（切换事务、原子写、ready 通知）。

规格事实源：`docs/architecture.md` §3「热加载与热更新」。

## 运行

```bash
node launcher.mjs --root <root> [options] [-- <child args...>]

  --root <path>            starhive root（必填）
  --confirm-ms <ms>        切换后的待确认期，默认 30000
  --term-grace-ms <ms>     SIGTERM 后等待多久再 SIGKILL，默认 15000
  --backoff-ms <ms>        committed 版本崩溃后的初始重启退避，默认 1000
  --backoff-max-ms <ms>    退避上限，默认 30000
  --hook-timeout-ms <ms>   回滚钩子超时，默认 30000
  --help, -h
```

`--` 之后的参数原样传给每次拉起的 `current/main.mjs`：首次启动、exit 75 后的
重新拉起、committed 版本崩溃重启，以及回滚后拉起的旧版本都使用同一组参数。
例如 broker 由 launcher 启动时需要显式传入子命令与运行参数：

```bash
node launcher.mjs --root ~/.local/share/starhive-broker2 -- run \
  --tmux-socket starhive-dev --drain-ms 60000
```

所有时限都可通过 CLI 注入（测试使用短值）。launcher 以 `detached: true` 启动子进程，
因此停止候选版本时按**进程组**发信号（SIGTERM → term-grace → SIGKILL）。

## 目录与文件约定

```
<root>/launcher.mjs             常驻启动器（lib/launcher.mjs 的拷贝）
<root>/releases/<ver>/main.mjs  业务入口；可选 rollback-hook.mjs
<root>/current -> releases/…    唯一的符号链接（相对目标，root 可整体搬移）
<root>/state/update-txn.json    事务文件（原子写，0600）
<root>/state/update-log.jsonl   所有事件追加日志（JSON Lines）
<root>/state/launch-gen.json    单调递增的启动代际计数器
<root>/state/launcher-child.json 当前子进程 pid/gen（launcher 被 SIGKILL 后用于清理孤儿）
<root>/state/                     其余长期状态（DB、凭据、快照……），永远不放进版本目录
```

事务文件字段：

```jsonc
{
  "txnId": "…",
  "from": "releases/v1-abcd1234", // 回滚目标；可为 null（仅 halt 记录）
  "to": "releases/v2-efgh5678",   // 候选版本
  "phase": "prepared | switched | confirming | committed | rolling_back | rolled_back | halted",
  "gen": 42,                       // 该事务由 launcher 的哪个代际确认
  "startedAt": "ISO8601",
  "updatedAt": "ISO8601",
  "meta": { },                     // 可选，业务透传
  "reason": "…"                    // 可选，回滚/halt 原因
}
```

所有持久写统一走「临时文件 → fsync → rename → fsync 目录」。切链同样是在同目录创建
临时 symlink 后 rename 覆盖 `current`，再 fsync 目录。

## 状态机

```
                 (业务进程调用 switchCurrent)
prepared ───────────────────────────────▶ switched ──▶ confirming ──ready{gen}──▶ committed
   │                                          │             │
   │ launcher 重启且 current 仍指向 from       │ 重启        │ 超时 / ready 前退出
   ▼                                          ▼             ▼
rolling_back ◀──────────────────────────────────────────────┘
   │  (onRollback 钩子 → 切回 from → 拉起旧版本)
   ▼
rolled_back

任意阶段的致命条件（from 缺失、回滚目标 ready 前失败、事务文件损坏）→ halted
```

- `prepared`：业务进程已解压/自检候选版本，尚未切链。launcher 重启时若 `current` 仍指向
  `from`，则中止本次升级（`rolling_back → rolled_back`）；若已指向 `to`（切链后、写
  `switched` 前崩溃），则视为已切换并重新进入待确认期。
- `switched` / `confirming`：launcher 重启后一律重新进入待确认期。
- `rolling_back`：launcher 重启后把回滚做完（钩子可重入）。
- `committed`：运行中崩溃只做指数退避重启，**不回滚**；子进程稳定存活达到退避上限后重置退避计数。
- `halted`：禁止循环回滚；再次启动会直接以专用退出码 **78** 退出，需人工处理。
  systemd unit 用 `RestartPreventExitStatus=78` 避免重启循环（非 halted 的启动错误仍以 1 退出）。

## exit 75 协议

业务进程完成切链后：

```js
import { prepareSwitch, switchCurrent } from '@starhive/launcher/txn'

prepareSwitch({ root, from, to, txnId, meta })
// …selfcheck…
switchCurrent({ root, from, to, txnId, meta }) // 原子切 current，并写 phase=switched
process.exit(75)
```

launcher 观察到子进程以 75 退出后：读取事务文件，要求 `phase === 'switched'`，分配新
`gen`、写入 `confirming`、拉起新的 `current/main.mjs` 并开始待确认计时。协议不满足
（无事务、phase 不对、候选目录缺失）则直接 `halted`。

## ready 与代际

launcher 每次拉起子进程都分配新的 `STARHIVE_LAUNCH_GEN`（持久化在
`state/launch-gen.json`，单调递增），并注入 `STARHIVE_ROOT`。子进程准备就绪后：

```js
import { notifyReady } from '@starhive/launcher/txn'
notifyReady(Number(process.env.STARHIVE_LAUNCH_GEN))
```

`ready{gen}` 只有在 `gen === 当前子进程的 gen` 时生效；不匹配的 ready 只记日志
（`ready_gen_mismatch`）并忽略。待确认期内收到匹配的 ready → 事务写 `committed`。

- 待确认超时：终止候选进程组，再回滚。
- ready 之前子进程退出：直接回滚。
- 回滚后拉起旧版本，旧版本 ready 前再次失败 → `halted`（不再回滚）。

旧版本启动后可调用 `readLastResult(root)` 读取上次事务结果（`committed` /
`rolled_back` / `halted` 及 `meta`），用于向 gateway 上报。

## 回滚钩子约定

launcher 在写 `phase=rolling_back` 后执行钩子，然后切回 `from`、写 `rolled_back`、拉起旧版本。

**解析顺序（选定约定）：**

1. `<from 版本目录>/rollback-hook.mjs`（优先）
2. `<root>/current/rollback-hook.mjs`（候选版本，兼容尚无钩子的旧版本）

优先使用 `from` 是因为候选版本本身可能损坏；旧版本已知可运行，适合承担 DB 快照恢复。
钩子模块导出 `default` 或具名 `onRollback`，可以是 async 函数：

```js
export default async function onRollback({ root, txn, from, to, log }) {
  // txn.phase === 'rolling_back'
  // gateway 示例：删除 -wal/-shm，把 state/db.pre-<txnId>.sqlite rename 覆盖 DB
  // 钩子必须幂等：launcher 可能在钩子执行中被 SIGKILL，重启后会再次执行
  log('db_restored', { txnId: txn.txnId })
}
```

- 钩子超时（`--hook-timeout-ms`）或抛错只记 `rollback_hook_error`，回滚继续。
- 钩子缺失不报错（`rollback_hook_absent`）。

## SIGTERM / SIGHUP / 孤儿清理

- launcher 收到 SIGTERM/SIGINT：终止子进程组并优雅退出（不触发回滚）。
- launcher 收到 SIGHUP：原样转发给当前子进程（进程组），自身继续运行。
  gateway 据此重新加载配置与 TLS 证书，broker 可据此重载配置。
- launcher 自身被 SIGKILL：子进程成为孤儿。下次启动时读取
  `state/launcher-child.json`，校验 `/proc/<pid>/cmdline` 确实属于本 root 后，先清理
  旧进程组，再按事务文件续做。

## 公共 API（`@starhive/launcher/txn`）

```ts
prepareSwitch({ root, from, to, txnId, meta?, gen? }): UpdateTxn
switchCurrent({ root, from?, to, txnId?, meta?, gen? }): UpdateTxn
readTxn(root): UpdateTxn | null            // 损坏时抛 TxnCorruptError
writeTxn(root, txn): UpdateTxn
readLastResult(root): UpdateTxn | null
notifyReady(gen: number): boolean
atomicWriteFile(filePath, data, { mode? }): void
atomicSymlink(target, linkPath): void
```

附带导出 `TXN_PHASES`、`stateDir/txnPath/updateLogPath/currentLink/releasesDir/
releasePath/toLinkTarget/getCurrentRef/currentReleasePath/sameRelease` 等路径辅助函数。

## 构建与测试

```bash
pnpm --filter @starhive/launcher typecheck
pnpm --filter @starhive/launcher test   # tsup + vitest（真实子进程、tmp root 隔离）
pnpm --filter @starhive/launcher build
node <空目录>/launcher.mjs --help        # 单文件可直接运行
```

测试覆盖：正常 ready→committed、exit 75 重启、待确认超时回滚、ready 前崩溃回滚、
回滚目标失败→halted、from 缺失→halted、gen 不匹配忽略、committed 崩溃退避重启不回滚、
回滚钩子调用，以及在 prepared/switched/confirming/rolling_back 各阶段 SIGKILL 后续做。

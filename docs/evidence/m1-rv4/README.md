# M1 RV-4 — dshkit 会话创建/恢复/补读/归档/取消（真实 DSH）

本目录是 `docs/05-任务书-技术验证RV4-6.md` §1（RV-4）在 M1 的验证产物，执行对象是
`packages/control/src/core/dshkit/`（Cordis 插件 `starhive-dshkit`）的真实 DSH 驱动，
不是 mock。

## 目录

```text
docs/evidence/m1-rv4/
  run.sh                     # 入口：构建 → 起 mock LLM → phase1 → phase2 → 判定
  bin/profile/               # 一次性 DSH profile（dsh-base + dsh-web-app + dshkit 插件）
  bin/rv4-driver.mjs         # 两个进程阶段的驱动脚本
  logs/rv4-assert.json       # 断言汇总（12 项）
  logs/rv4-phase1.json       # 创建/prompt/事件数/seq/哈希
  logs/rv4-phase2.json       # resume/补读/归档/取消的完整证据
  logs/rv4-overlay.patch.yml # 每次运行生成的 mock LLM 路由 overlay
  runtime/                   # 临时 DSH_HOME（会话日志、workspace.json；运行后保留取证）
```

## 运行

```sh
bash docs/evidence/m1-rv4/run.sh
```

`run.sh` 在 `runtime/dsh-home/profiles/rv4` 建立一次性 profile 链接，用
`scripts/mock-llm.mjs` 提供 Anthropic Messages 兼容上游（成功路径返回 SSE），
phase 1 与 phase 2 是两个独立 Node 进程，共用同一个 `DSH_HOME` 与 mock 端口。

## 断言与最近一次结果（2026-10-29）

| 断言 | 结论 | 证据 |
|---|---|---|
| `rv4.plugin.loaded` / `rv4.create` | PASS | `logs/rv4-phase1.json` |
| `rv4.prompt.phase1`（turn/end=completed，assistant 文本） | PASS | 同上 |
| `R4-1.resume.prefix-preserved` | PASS | phase1 的 18 事件前缀哈希在重启后完全一致；resume 追加 1 条 `session/end-seed` 边界 |
| `R4-2.boundary.read` | PASS | `fromSeq=19` 返回 0 条 |
| `R4-2.catchup.increments-only` | PASS | cursor=18 补读到 10 条，首 seq=19，toSeq=29 |
| `R4-2.transcript.contiguous` | PASS | 29 条事件 seq 0..28 无洞 |
| `R4-3.archive.cold-read-prefix` | PASS | `readPath=sessionPersistence.open(read).read`，前缀哈希一致 |
| `R4-3.archive.file-untouched` | PASS | 归档前后 `.jsonl.zstd` 的 size/mtime/sha256 均不变 |
| `R4-3.archive.visible-id` | PASS | `archivedSessionIds` 含该 id；未使用 `stopActivity` |
| `R4-4.single-writer` | PASS | resume 持有写句柄时第二次 `open(id,'write')` 抛 `SessionAlreadyOwnedError` |
| `R4-5.has-events-after-watermark` | PASS | `hasEventsAfter(archivedEventSeq)=false` |
| `R4-cancel.aborted-observation` | PASS | slow 模型下 cancel 约 1.0s 观测到 `turn/end.reason.kind=aborted`，prompt 同路径结束 |

## 与任务书 §1 的偏差（按实装记录）

1. **恢复会追加一条 `session/end-seed`**：`dsh-session/lib/index.js:1430` 在恢复持久化
   Session 时，若日志末尾不是该标记则 append 一条不带 `inherited` 的边界事件。重启后
   事件数从 18 变 19 不是丢事件，也不是改写：前 18 条的哈希完全一致。断言因此改为
   “前缀不变 + 追加事件仅为 `session/end-seed`”。
2. **归档不是快照**：`workspaceRegistry.archiveSession` 只写
   `$DSH_HOME/storages/workspace.json` 的 `archivedSessionIds`；日志文件字节不变、归档后
   仍可冷读。starhive 的稳定前缀 = `sessionId + archivedEventSeq + sha256(事件 JSON)`。
3. **requestId 由适配层铸造**：进程内 `agent.followup()` 不返回原生 requestId；
   dshkit 生成并回传，关联证据是本次观察到的 `turn/end`。原生幂等语义需走
   `session/prompt` RPC（docs/05 §2.6）。
4. **`stat().eventCount` 可缺省**：prompt 返回的 `eventCount` 允许为 `null`；
   事件数以分页读 transcript 为准（本证据中的计数即如此得来）。

## DSH API 取证（代码注释同源）

路径相对 DSH 安装根 `$DSH`（本机：
`~/.local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/`）。

| 触点 | 源码 |
|---|---|
| `agents.create/resume` | `dsh-agent/lib/types/index.d.ts:292,300`；选项 `:49-117` |
| `agent.followup / whenIdle / cancel` | `dsh-agent/lib/types/runtime-types.d.ts:219,191,184` |
| `turn/start`、`turn/end`、`aborted`、事件 `seq` | `dsh-session/lib/types/types.d.ts:268,279,175,546` |
| `sessionPersistence.open(id,'read') / stat` | `dsh-session-persistence/lib/types/index.d.ts:133,160` |
| `SessionHandle.read(offset,length)`（包含式 offset） | `dsh-session-persistence/lib/types/handle.d.ts:75` |
| `archivedSessionIds / archiveSession` | `dsh-workspace/lib/types/index.d.ts:196,214` |
| `ctx.tools.register` / `defineTool` | `dsh-tools/lib/types/index.d.ts:50` / `schema.d.ts:248` |
| `createUserMessage` 只补 id+role 并冻结 | `dsh-llm/lib/types/message.d.ts:213` / `lib/index.js:59` |
| resume 追加 `session/end-seed` | `dsh-session/lib/index.js:1430` |

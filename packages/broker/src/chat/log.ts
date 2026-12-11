/**
 * Chat 存储层统一导出桶（向后兼容旧 `./log.js` 导入路径）。
 *
 * 具体实现已按职责拆分到 `storage/*`：
 * - `storage/paths.ts`：目录布局、ChatMeta 类型与原子 JSON IO
 * - `storage/meta-store.ts`：meta 读写与 OpenCode 家族锁/清理
 * - `storage/event-log.ts`：JSONL 事件日志读写、坏尾修复与尾部逆向分页
 * - `storage/state-reducer.ts`：纯事件状态折叠与重建
 * - `storage/snapshot-store.ts`：快照读写、预算打包、摘要构造与日志压缩
 * - `storage/blob-store.ts`：内容寻址 Blob 仓库与 fork 继承
 * - `storage/anchor-store.ts`：破坏性操作原生锚点与动作计算
 */
export * from './storage/paths.js'
export * from './storage/meta-store.js'
export * from './storage/event-log.js'
export * from './storage/state-reducer.js'
export * from './storage/snapshot-store.js'
export * from './storage/blob-store.js'
export * from './storage/lazy-compact.js'
export * from './storage/anchor-store.js'
export * from './storage/missionStore.js'

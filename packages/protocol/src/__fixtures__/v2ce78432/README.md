# v2 ce78432 旧解析器副本

`git show ce78432:packages/protocol/src/{chat,common,constants,engines,platform,frames,errors}.ts`
原样复制，用于 chat.v3 → v2 下行投影的兼容测试（V1）。

- 为什么不用 `v113ce0c`：那份副本早于 chat.v2，没有 `mode_changed`、snapshot.draft、
  `chatApprovalRequestSchema.kind/choices` 与 `subscriptionId`，无法代表 v2 Web。
- 这些文件保持冻结，不随协议演进修改；投影结果必须能被这里的 `chatEventSchema` 接受。

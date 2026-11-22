# v271c0c5 旧解析器副本（engines.v2 兼容测试，A4）

`git show 271c0c5:packages/protocol/src/<file>.ts` 原样复制（全部非测试源文件），代表
「未协商 `engines.v2`」的线上端：chat.v3 + engines.v1 的 Web、旧 broker、旧 gateway。

- `gatewayAgentConfig.ts`：`git show 271c0c5:packages/gateway/src/agentConfigStore.ts` 中
  `lenientParseAgentConfig` / `mergePreservedFields`（及其依赖的 `valueAtPath`、`isPlainObject`、
  已知键集合）的原样副本，只改为 `export` 并从本目录的 `agentConfig.js` 取 schema。用于验证
  「新 gateway 写的配置 → 旧 gateway 读、存 → 新 gateway 读」往返不丢 `systemEngines`。
- 这些文件保持冻结，不随协议演进修改；新端投影后的帧必须能被这里的解析器接受。

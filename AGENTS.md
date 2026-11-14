# starhive 项目指引（DSH 会话工作区指令）

本文件是 DSH 会话在本仓库工作时的项目事实源（user-role 注入，主会话与角色子代理均加载）。
编排协议（角色路由表等）不在本文件——它在独立插件仓库 `~/workspace/dsh-bundles/magpie-agents`
的 persona 中，二者职责正交。

## 服务拓扑与端口

| 服务 | 地址 | 说明 |
|---|---|---|
| control Web（DSH） | `10.156.217.13:3081` | ZeroTier 可达，token 鉴权；生产服务 `starhive-control.service` |
| control transport | `127.0.0.1:8791/8792` | loopback only（mTLS / bootstrap） |
| gateway | `10.156.217.13:8843/8844` | 设备入域/OTA 中转，`starhive-gateway.service` |

## 生产运维纪律（必读）

- **绝对禁止** `pkill -f 'dsh ...'` 或按模式杀 dsh 进程——2026-11-14 21:28 事故：DSH 会话内
  pkill 自杀宿主导致生产离线 1 小时+。操作生产进程一律走 systemd 或先查 unit 的 MainPID。
- 计划停服：`systemctl --user stop starhive-control`（显式 stop 不会被 Restart=always 拉起）。
- 改 profile/patch/web client 后：`systemctl --user restart starhive-control`（生产关 HMR，
  热改不生效）。
- 密钥经 `~/.config/starhive/control.env`（systemd EnvironmentFile，0600）注入，不入库、不回显。
- 生产健康检查点：`ss -ltn` 三端口（3081/8791/8792）唯一监听；journal 有
  `starhive-api registered`；gateway 日志无 `BACKEND_UNREACHABLE`。
- 新建 DSH 会话默认 preset 为 `magpie`（编排）；创造模式用 rail 的创造按钮（`cordis`）。

## 仓库约定

- 单插件交付：`@starhive/dsh`（packages/dsh），18 个子模块整组重启；profile 改动 = 重启服务
  （docs/21 §1.4）。禁止 `fiber.update` 式热改。
- 控制面的 `agents.definitions`（AgentDefinition DTO）是设备域资产，与 DSH 会话编排 preset
  （magpie 六角色）是两套概念，勿混用。
- 提交前验证：repo 根检查脚本（docs:check / depcruise / 各包 typecheck+test）。

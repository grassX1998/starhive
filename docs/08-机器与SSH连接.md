# ZeroTier 机器与 SSH 连接

更新日期：2026-10-29。以下连接均已从 glu-server 以公钥免密登录验证；ZeroTier 网段为 `10.156.217.0/24`。

| SSH 别名 | ZeroTier IP | 端口 | 登录用户 | 远端主机名 |
|---|---|---|---|---|
| `glu-server` | `10.156.217.13` | 22 | `grasszhang` | `glu-server` |
| `glu-research` | `10.156.217.237` | 22 | `grasszhang` | `glu-research` |
| `ivo-wsl` | `10.156.217.191` | 2222 | `grass` | `DP-DEV-ZHANGJP` |
| `gomami` | `10.156.217.223` | 22 | `ubuntu` | `VM-0-5-ubuntu` |

## 从 glu-server 连接

```bash
ssh glu-research
ssh ivo-wsl
ssh gomami
ssh glu-server  # 连接自身
```

别名和对应 IP 均已配置在 glu-server 的 `/home/grasszhang/.ssh/config`。`ssh 10.156.217.191` 也会自动使用 `grass` 用户及 `2222` 端口；脱离该配置时应使用 `ssh -p 2222 grass@10.156.217.191`。

glu-server 使用自己的 `/home/grasszhang/.ssh/id_ed25519` 私钥，其公钥已添加到各目标用户的 `~/.ssh/authorized_keys`；目标主机公钥已核验并加入 glu-server 的 `known_hosts`。凭据留在各机器的 SSH 目录中，不存入项目。

SSH 别名由客户端配置解析，`getent hosts glu-research` 等 DNS 查询不一定能解析，但不影响 `ssh glu-research`。

## gomami 服务

- Magpie 网关：`http://10.156.217.223:3425`，Anthropic Messages 接口使用此基础地址，OpenAI 兼容接口使用 `/v1`。
- Magpie 管理页：`http://10.156.217.223:3430`。
- 上述端口限 ZeroTier 接口的 `10.156.217.0/24` 客户端访问，并要求相应鉴权。

## 手工 SSH 与产品设备路径（WP14a 后）

| 用途 | 是否使用 SSH | 说明 |
|---|---|---|
| 人手工运维/观测 | 是 | 本文列出的别名与免密方式只服务人工操作；脚本不得暗中用它补齐设备生命周期 |
| 产品设备入域/注册/生命周期 | **否** | 设备经 gateway `join ticket` + `mTLS claim`；`devices/enroll`、`devices/credentials`、`ssh/targets` 已删除 |
| gateway 部署（`ssh-managed`） | 是（key-only） | 只使用指定的密钥/known_hosts，`-F /dev/null`、`BatchMode=yes`，禁 password/keyboard-interactive/agent 兜底；**不读取用户的 `~/.ssh/config`**，也不把设备凭据搬到 gateway 表 |

产品 key-only adapter 的约束：默认身份只取显式配置的 key 路径；不 `Include` 用户 config；host key 变化返回 `HOST_KEY_CHANGED` 且不重写 known_hosts；超时杀进程组。上述是产品行为，与人工 SSH 配置互不影响。

## ivo-wsl 当前状态（2026-11-01）

- SSH `10.156.217.191:2222`（`grass`）当前 `Permission denied (publickey,password)`，**BLOCKED**：不能把当前 SSH 作为后续验收通道。其环境版本此前经允许的只读通道取得（WSL2 / x86_64 / glibc 2.35 / tmux 3.2a / 免密 sudo）。
- `systemctl --user` 无 user bus（`Failed to connect to bus: No such file or directory`）；linger 为 yes 也不等于 user systemd 可开机常驻。ivo 仅作为**可选**验证目标，需额外明确授权；未创建/修改任何用户、sshd 或 Windows portproxy。
- 历史密码/key 档真机证据 `docs/evidence/m5-password-enroll/` 原位保留，但设备密码/key 产品路径已退役（WP14a/WP15）；这些证据只作历史背景，不计入当前 required PASS。

## 机器边界

- `magpie`/`gomami` 为硬排除：任何旧脚本不得探测/启动/修改这两台机器，不以历史 `rv3-magpie` 名称或旧验收授权突破边界。
- `glu`（`10.156.217.237`）当前归属旧验收 control（旧 server SPKI），迁移前不清理其 identity/release；迁移路径见 `PROGRESS.md` 与 gateway 计划。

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

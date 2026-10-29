# starhive 种子文档 01：调研报告——opencode V2 / omo-slim / dcp / magpie 接入

> 来源：searcher 调研代理，2026-10-29。所有事实来自实时抓取的仓库 README、官方 docs、npm registry 与 opencode 官方 JSON Schema。标注「未查证」处不得当作事实引用。
> 注：报告中出现的 `gpt-6.1-sol`、`claude-opus-5-5` 等模型名是各 README 原文内容；实际部署一律使用 magpie 的 `group/*`。

## 1. omo-slim（oh-my-opencode-slim）

### 1.1 身份与版本
- npm 包名 `oh-my-opencode-slim`，latest = 3.0.6（2026-10-24 发布）。
- 描述："Lightweight agent orchestration plugin for OpenCode - a slimmed-down fork of oh-my-opencode"。
- 运行期依赖含 `@opencode-ai/plugin`、`@opencode-ai/sdk`。
- 来源：https://www.npmjs.com/package/oh-my-opencode-slim

### 1.2 Agent 清单（README "Meet the Pantheon"）
| Agent | 角色 | 默认 model / variant |
|---|---|---|
| Orchestrator | Master delegator and strategic coordinator | `openai/gpt-6.1-sol` (medium) |
| Explorer | Codebase reconnaissance and external research | `openai/gpt-6-luna` (low) |
| Oracle | Strategic advisor and debugger of last resort | `openai/gpt-6.1-sol` (high) |
| Council | Multi-LLM consensus and synthesis | 配置驱动（council.presets） |
| Designer | UI/UX implementation and visual excellence | `openai/gpt-6-luna` (medium) |
| Fixer | Fast implementation specialist | `openai/gpt-6.1-sol` (low) |
| Observer（默认禁用） | Read-only visual analysis（图片/PDF/截图） | `openai/gpt-6-luna` |

- README 中**没有 Librarian** agent；Observer 默认在 `disabled_agents: ["observer"]`，启用需设 `[]` 并配视觉模型。
- 来源：https://github.com/alvinunreal/oh-my-opencode-slim/blob/master/README.md

### 1.3 安装方式
```bash
npx oh-my-opencode-slim@latest install
```
安装器把插件写进 `~/.config/opencode/opencode.json`（V1 写 `plugin` 数组；**opencode V2 用 `plugins` 复数键，本机已手工修正**）。安装后：`opencode auth login` → `opencode models --refresh` → 编辑 `~/.config/opencode/oh-my-opencode-slim.json`。

### 1.4 配置文件
| 文件 | 作用 |
|---|---|
| `~/.config/opencode/opencode.json` | opencode 核心（插件注册、provider） |
| `~/.config/opencode/oh-my-opencode-slim.json[c]` | 插件设置：agents、multiplexer、MCPs、council |
| `.opencode/oh-my-opencode-slim.json[c]` | 项目级覆盖（优先级更高） |

来源：https://github.com/alvinunreal/oh-my-opencode-slim/blob/master/docs/configuration.md

### 1.5 覆盖 agent 的 model
```jsonc
{
  "preset": "magpie",
  "presets": { "magpie": {
    "orchestrator": { "model": "magpie/orchestrator", "skills": ["*"] },
    "oracle": { "model": "magpie/oracle", "skills": ["simplify"] },
    "explorer": { "model": "magpie/explorer", "skills": [] },
    "designer": { "model": "magpie/designer", "skills": [] },
    "fixer": { "model": "magpie/fixer", "skills": [] }
  }}
}
```
- `presets.<name>.<agent>.model`：string 或有序 fallback 数组（`provider/model` 格式）。
- `variant`：low/medium/high/max（provider-specific）；**对 deepseek 后端是否有意义未查证，本机配置一律省略**。
- `disabled_agents` 默认 `["observer"]`。
- Prompt 覆盖：`~/.config/opencode/oh-my-opencode-slim/{agent}.md`（整体替换）或 `{agent}_append.md`（追加）。

## 2. opencode V2：provider / config / 安装

### 2.1 安装与版本（本机已验证）
- **V2 = `@opencode/cli`（2.2.1，本机 `npm i -g --prefix ~/.local`）**；V1 = `opencode-ai`（1.19.5）。两者共用 `opencode` 命令不可并存。
- V2 迁移警告：V1 插件实现在 V2 不跑；配置键 `plugin` → `plugins`。
- 来源：https://www.npmjs.com/package/@opencode/cli 、https://opencode.ai/v2/docs/migrate-v1/

### 2.2 V2 自定义 provider（本机已验证的写法）
官方 V2 文档（https://opencode.ai/v2/docs/providers）：
```jsonc
{
  "providers": {
    "acme": {
      "name": "Acme",
      "env": ["ACME_API_KEY"],                          // 凭证环境变量（有序）
      "package": "@opencode/ai/providers/openai-compatible", // 运行时 provider 包
      "settings": { "baseURL": "https://llm.acme.example/v1" },
      "models": { "qwen3-coder": { "name": "Qwen 3 Coder" } }
    }
  }
}
```
- **凭证用 `env` 数组**（不是 settings.apiKey）。
- **模型内部 ID 用 `modelID` 字段**："modelID changes the ID sent to the provider"；`models` 的键是 opencode 内部引用 id。
- `headers`：provider 级额外 HTTP 头（字符串值）。
- 本机内置 provider 包清单（二进制 strings 提取）：`@opencode/ai/providers/anthropic-compatible`、`anthropic`、`openai-compatible`、`deepseek`、`google` 等。
- **本机最终配置**（已跑通）：magpie provider 用 `@opencode/ai/providers/anthropic-compatible` + `env:["MAGPIE_KEY"]` + `settings.baseURL:"http://10.156.217.223:3425"`，9 个模型别名 main/flash/debugger/oracle/fixer/orchestrator/explorer/designer/observer → `modelID: "group/<name>"`；内置 anthropic/openai provider 一并覆写 baseURL+env 指向 magpie（用户要求所有 provider 走 magpie）。
- 坑1：`settings.apiKey` 对自定义 provider 不可靠（实测 key 没送到），用 `env` 数组。
- 坑2：后台 service 进程环境陈旧会导致 env 读不到——`opencode service restart`（在导出 MAGPIE_KEY 的 shell 里）或 `run --standalone`。
- 坑3：V1 文档的 `provider`/`npm`/`options` 是过渡期写法，V2 用 `providers`/`package`/`settings`。

### 2.3 agents 定义（V2 仍适用）
- 配置键 `agent`（opencode.json）或 `~/.config/opencode/agents/*.md`（frontmatter `model: provider/model-id`）。
- `mode`: primary/subagent/all；`description` 必填。
- 来源：https://opencode.ai/docs/agents

### 2.4 headless / serve / 程序化（本机已部分验证）
- V2 后台 service：`opencode service start/restart/stop/status`，常驻（本机 127.0.0.1:49374）。
- `opencode run [--agent <name>] [--model provider/model] [--standalone] "prompt"`。
- `opencode api <method path | OpenAPI operation ID> [-d data]`：向运行中 server 发请求（本机已确认命令存在；具体路径等集成时按 OpenAPI spec 对接）。
- V1 时代的 `/session/:id/message`（body 可带 agent+model）、SSE `/event`、`OPENCODE_SERVER_PASSWORD` 鉴权形态，V2 以 OpenAPI operation ID 为准，**未逐项查证**。

## 3. dcp（Dynamic Context Pruning）

- 原版 `@tarquinen/opencode-dcp` **3.2.0**（2026-09-20），beta 3.2.8-beta0；仓库 https://github.com/Opencode-DCP/opencode-dynamic-context-pruning ；AGPL-3.0。
- 安装（V2 CLI）：`opencode plugin add @tarquinen/opencode-dcp@latest`（写入 `plugins` 数组）。**本机已装 3.2.0 且 `opencode plugin list` 确认加载。**
- 配置：`~/.config/opencode/dcp.jsonc`（默认即可）；主要项：`enabled`、`compress.mode:"range"`、`strategies.deduplication.enabled` 等。
- 命令：`/dcp`（面板）、`/dcp-compress [focus]`；默认保护工具：task/skill/todowrite/write/edit 等。
- `@keakon/opencode-dcp` 是 2026-02 的旧快照转载（1.2.8 后无更新），**不选**。
- Sleev（https://sleev.ai）：原版作者后继的本地代理网关（127.0.0.1:17321），claude-code/opencode 通用，但带商业授权约束且叠加一层代理——本项目未采用。
- 注意：stable 3.2.0 的 peerDeps 仍写 `@opencode-ai/plugin`（V1 SDK 包名），但实测在 V2 2.2.1 宿主加载正常。

## 4. magpie 网关（本机运维事实）

- docker 部署于 gomami：`ghcr.io/yetone/magpie:0.1.1318`，端口 3425。
- Anthropic Messages 兼容（`/v1/messages`）+ OpenAI 风格 `/v1/models`；认证 `Authorization: Bearer <key>` 或 `x-api-key`。
- 配置目录 `~/magpie-docker/config/magpie/`（容器 uid 65532, mode 600——**写文件必须保留属主，否则容器读不到、全量鉴权崩溃**，已踩坑并修复）：
  - `providers.json` → `groups[]`：`{id, name, members[], routing:"order", firstToken, pick, unlists}`；成员可引用其他组（如 `["group/main"]`）。
  - `caller-keys.json`：`[{id, name, secret}]`。
  - `routing/YYYY-MM-DD.jsonl`：按组命中日志（验证路由用）。
- **配置热加载实测秒级生效，无需重启**。

## 5. 未查证清单（架构文档不得引用为事实）

1. V2 `/session/:id/message` 等旧 API 路径在 V2 service 上的对应形态（以 OpenAPI spec 为准）。
2. omo-slim `variant` 对 deepseek 后端的实际映射（已省略规避）。
3. dcp 3.2.0 与 omo-slim 3.0.6 同时启用是否存在钩子冲突（本机已同时加载、冒烟通过，未压测长会话）。
4. omo-slim council/multiplexer/MCP 子配置的深度行为。
5. opencode V2 会话数据落盘位置与格式（后续 starhive 集成时对接）。

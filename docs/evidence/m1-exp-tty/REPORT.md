# M1 有界 tty 实验报告（tmux control mode + xterm.js + 布局挂载）

> 日期：2026-10-29 · 结论：**三目标全 pass**（control-mode 门禁 10/10、终端接线 15/15、同屏截图）
> 性质：一次性实验取证，为 docs/21 §4.4 tty 完整交付（M3）服务；不合入 packages/ 与 profiles/ 产品代码。
> 复跑：`bash docs/evidence/m1-exp-tty/run.sh`（三次实测均 exit 0）

## 结论速览

| 目标 | 判定 | 关键证据 |
|---|---|---|
| 1 · tmux control mode 解码 | **pass** | `logs/g1-control.json` `gatePass:true`，必过门禁 10/10 + 背压观察项 |
| 2 · xterm.js 接线 | **pass** | `logs/m1-assert.json` `pass:true`，键盘 `echo hello-tty` → pane 执行 → 回显+输出回流 |
| 3 · 布局挂载 | **pass** | `shots/m1-final.png`（上区 stock conversation embedded + 下区 xterm 同屏） |

## 目标 1 · control mode 解码（tmux 3.4 实测）

1. **无 `%pane-add`**：启动序列 `%begin/%end` → `%window-add @0` → `%sessions-changed` → `%session-changed` → `%window-renamed` → `%output`。pane 集合靠 %output 首现 + `%window-pane-changed` 维护。
2. **%output = 行协议 + 字节级八进制转义**：`<0x20`、0x7f、`\` 转义为 `\015/\012/\033/\011/\134`；UTF-8 原样直传且可跨帧切开 → Buffer 字节级解码 + per-pane 流式 TextDecoder（1B 切分用例解出无 U+FFFD）。
3. **命令块内容不转义**：pane 输出 `%end 1 2 3` 与真终止符同形（实测 spoof=1）；终止符必须按 `%begin t N f` 的 cmdnum 配对。
4. **send-keys 坑**：tmux 命令层展开 `$VAR` 与 `#{fmt}`；`quoteTmuxArgument` 转义 `\\`/`"`/`$` + `--`；输入只接受白名单结构化操作。
5. **capture-pane 三形态**：`-p` 仅可见区；`-p -S -` 全 history；`-p -e -S -` 带 SGR。默认 history-limit 2000：2500 行压力下 history_size 1890，capture 1903 行从 line-600 起——line-1 永久丢失（快照是**有界**的）。
6. **%output 不补发**：detach 期间输出 reattach 后 0 字节，仅 `%session-changed`；control mode 只给 attach 后实时尾部。
7. **背压**：`refresh-client -f pause-after=1` 后输出改走 `%extended-output`（69 帧，ordinary 0），1 次 `%pause`；显式 `%0:continue` 后未观察到 `%continue`（M3 需真实 TUI 复核）。解析器必须同时支持两种帧型。
8. **kill**：`kill-session` → `%sessions-changed` → `%exit`（无 reason）；detach/kill 不可从通知区分。
9. **尺寸**：`refresh-client -C WxH` 生效（xterm fit → 88x7）。
10. **干净启动**：`-f /dev/null` + `env PS1=... bash --noprofile --norc -i`。

### 帧化结论（已回填 docs/21 §4.4）

- seq 必须由桥生成，一个 %output ≠ 一个语义帧；%output/%extended-output 在桥内归一化为 output 帧。
- 帧型补 **snapshot**（seqAtRequest/windowFrames）；streamId=`tty:<sessionId>:<paneId>`；generation=桥↔control 绑定代次（%exit 换代）。
- 断线重连：**MVP 只做「重置 + 快照刷新」**（capture-pane -p -e -S -N，受 history-limit 界，缺口显式声明）；tmux 不提供续读，「有界补发」需桥自建持久缓冲，超出 node-tty 只桥接边界，不做。
- 快照边界竞态：丢弃 ≤ 快照水位帧、flush 之后帧（不缺口、可能重复；windowFrames>0 可再拉）；补光标/备用屏状态用 `display-message -p '#{cursor_x},#{cursor_y} #{alternate_on}'`；capture 换行 LF→CRLF。

### xterm 依赖形态

@xterm/xterm 6.0.0（gzip 120 455B）+ css（2 512B）+ addon-fit 0.11.0（657B）≈ **124KB gzip**。产品建议：workspace 显式依赖 + esbuild 构建期 bundle + 首次进终端面板懒加载；不用 CDN、不用 headless。

## 目标 2 · xterm.js 接线

链路：CDP 键盘 → xterm onData → WS input → `send-keys -l` → bash → `%output` → 桥 → WS output → `term.write`。实测 `inputPath:"keyboard"`、hello-tty 出现 2 次、重连快照恢复、console error 0、slot error 0、桥 22 帧/客户端 20 帧（2 帧被快照水位吸收，无重排）。

## 目标 3 · 布局挂载

下区 38% 真 xterm + 上区 62% stock `conversation.content` embedded 同屏（`shots/m1-final.png`）；复用 M0 E2 factory 写法，keyed main + shell.overlay 正常。

## 对 docs/21 §4.4 的修正（已应用）

1. 帧型补 snapshot；output 归一化两种 tmux 帧型；seq 桥生成。
2. 删除 %pane-add 假设。
3. 断线恢复 MVP 只做重置+快照；补发不做（超边界）。
4. sessionGeneration=桥↔control 绑定代次。
5. 写死「终止符按 cmdnum 配对、块内容不转义」。
6. per-pane 流式 UTF-8 + 字节级 unescape；输入统一 quoteTmuxArgument + 白名单。
7. 快照有界性（history-limit 截断，非完整重建）写入语义。
8. xterm 6 + fit 0.11，懒加载 bundle。
9. pause-after 默认不开；若开需解析 %extended-output/%pause 并核实 %continue。

## 产物清单

```
docs/evidence/m1-exp-tty/
├── run.sh
├── bin/{tmux-control-parser.mjs,tmux-control-probe.mjs,tty-bridge.mjs,m1-dom-probe.mjs}
├── bin/exp-m1/{package.json,index.js,client.js}
├── bin/profile/{package.json,cordis.yml,cordis.patch.yml}
├── vendor/{xterm.js,xterm.css,addon-fit.js,SOURCE.json,LICENSE-*}
├── logs/{g1-control.json,g1-control.log,m1-assert.json,m1-page-console.log,m1-probe-*,bridge.log,dsh-boot.log}
├── dom/m1-starhive.html
└── shots/{m1-before-typing.png,m1-final.png}
```

## 未尽事项

多 pane/尺寸仲裁、控制权转移、detach≠kill 状态机、真实 TUI（opencode）会话形状未测（M3）；%continue 行为待核实；快照边界重复量未量化；仅 tmux 3.4/Linux。实验代码不合入 packages/。

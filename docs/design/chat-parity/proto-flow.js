/* chat-parity 原型 · 消息流：用户消息、思考、Markdown、按类型的工具卡、子代理、压缩线、消息操作菜单 */
(function () {
  const P = window.P;
  const { ic, esc } = P;

  const st = document.createElement('style');
  st.textContent = '.cmsg.assistant{position:relative}.cmsg.assistant .ccopy{position:absolute;right:-4px;top:-6px;opacity:0;background:var(--chat-bg)}.cmsg.assistant:hover .ccopy{opacity:1}';
  document.head.appendChild(st);

  const thumb = img => img.url
    ? `<img src="${img.url}" alt="${esc(img.name)}">`
    : `<span class="fake" style="background:linear-gradient(135deg,hsl(${img.hue} 45% 90%),hsl(${img.hue} 30% 68%))"></span>`;
  P.thumb = thumb;
  const mention = t => esc(t).replace(/(^|\s)(@[\w./#-]+)/g, '$1<span class="mention">$2</span>');

  P.codeBlock = (lang, html, id) => `<div class="ccode"><div class="ccode-h"><span>${lang}</span><span class="grow"></span>
    <button class="btn sm ghost" data-a="copyCode" data-id="${id}">${ic('copy')}复制</button></div><pre><code>${html}</code></pre></div>`;

  const base = {
    claude: [
      { k: 'user', id: 'u1', text: '登录页偶尔白屏，帮我查一下原因并修好 @packages/web/src/pages/Login.tsx', imgs: [{ name: '白屏截图.png', hue: 220 }], chips: ['session.ts · L12–30'] },
      { k: 'think', id: 't1', secs: 6, text: '白屏通常是渲染时抛错。先看 Login 的懒加载边界，再看 useSession 的刷新逻辑。截图里控制台报 Cannot read properties of null…' },
      { k: 'group', id: 'g1', secs: 1.2, items: [['读取', 'packages/web/src/pages/Login.tsx'], ['读取', 'packages/web/src/auth/session.ts'], ['搜索', '"useSession" · 12 处'], ['读取', 'packages/web/src/router.tsx'], ['搜索', '"Suspense" · 4 处']] },
      { k: 'agent', id: 'a1', name: 'explorer', task: '定位白屏触发路径', secs: 18, tools: 7, rows: [
        [1, 'ok', '读取 router.tsx', '0.2 秒'], [1, 'ok', '搜索 "api.refresh" · 3 处', '0.4 秒'],
        [1, 'agent', '子代理 repro · 写复现脚本', '6 秒'], [2, 'ok', '运行命令 node scripts/repro-race.mjs', '4 秒'], [2, 'ok', '读取 Login.tsx', '0.1 秒'],
        [1, 'sum', '结论：并发刷新时旧结果覆盖新会话', '']] },
      { k: 'md', id: 'm1', html: `<p>原因找到了：<code>useSession</code> 在会话快过期时，两个请求会<b>同时</b>触发刷新，后返回的旧结果覆盖了新会话，Suspense 边界拿到 <code>null</code> 后抛错，整页白屏。</p>
        ${P.codeBlock('ts', '<span class="tk-c">// 修复前：每次调用都单独发请求</span>\n<span class="tk-k">async function</span> <span class="tk-f">refresh</span>() {\n  <span class="tk-k">const</span> next = <span class="tk-k">await</span> api.<span class="tk-f">refresh</span>()\n  <span class="tk-f">setState</span>(next)\n}', 'm1')}
        <p>失败重试按指数退避：<span class="math">t<sub>n</sub> = t<sub>0</sub> · 2<sup>n</sup></span>，取 <span class="math">t<sub>0</sub></span> = 1 秒、最多 3 次，总等待：</p>
        <span class="math math-block">T = Σ<sub>n=0</sub><sup>2</sup> t<sub>0</sub> · 2<sup>n</sup> = 7 s</span>` },
      { k: 'web', id: 'w1', url: 'react.dev/reference/react/Suspense', title: '<Suspense> – React', secs: 0.8 },
      { k: 'mcp', id: 'mc1', server: 'github', tool: 'search_issues', arg: 'repo:starhive "白屏"', secs: 1.4, out: '找到 2 个相关 issue：#41 登录后偶发空白、#57 刷新令牌并发' },
      { k: 'skill', id: 's1', name: 'debugging-checklist', secs: 0.3 },
      { k: 'diff', id: 'd1', path: 'packages/web/src/auth/session.ts', add: 18, del: 6, secs: 0.6 },
      { k: 'bash', id: 'b1', mode: 'fg', cmd: 'pnpm test --filter web', secs: 14, exit: 0, out: ' ✓ src/auth/session.test.ts (6)\n ✓ src/auth/refresh.test.ts (3)\n\n Test Files  2 passed (2)\n      Tests  9 passed (9)' },
      { k: 'bash', id: 'b2', mode: 'bg', cmd: 'pnpm dev', since: '4 分钟', out: '  VITE v6  ready in 412 ms\n  ➜  Local:   http://127.0.0.1:18080/\n  [hmr] update /src/auth/session.ts' },
      { k: 'compact', id: 'cp1', text: '上下文已自动压缩 · 保留摘要，之前的消息仍可回看' },
      { k: 'user', id: 'u2', text: '顺便把重试逻辑加上测试' },
      { k: 'think', id: 't2', secs: 3, text: null },
      { k: 'tool', id: 'x1', name: 'NotebookEdit', summary: '调用工具 NotebookEdit', secs: 0.2, input: '{ "notebook_path": "docs/race.ipynb", "cell": 3 }', output: '已更新第 3 个单元格' },
      { k: 'diff', id: 'd2', path: 'packages/web/src/auth/session.test.ts', add: 42, del: 0, secs: 0.4, created: true },
      { k: 'md', id: 'm2', html: '<p>已补 3 个用例：并发刷新只发一次请求、重试 3 次后提示重新登录、组件卸载后不再写状态。测试全部通过。</p>' },
      { k: 'turnEnd', id: 'e1', files: 3, time: '1 分 12 秒' },
    ],
    opencode: [
      { k: 'user', id: 'u1', text: '登录页偶尔白屏，帮我查一下原因并修好 @packages/web/src/pages/Login.tsx', imgs: [{ name: '白屏截图.png', hue: 220 }] },
      { k: 'think', id: 't1', secs: 4, text: '先确认 Login 的懒加载边界，再交给 explorer 去找刷新逻辑的调用路径。' },
      { k: 'group', id: 'g1', secs: 0.9, items: [['读取', 'packages/web/src/pages/Login.tsx'], ['查找', 'packages/web/src/auth/*.ts · 5 个'], ['搜索', '"refresh(" · 6 处']] },
      { k: 'child', id: 'c1', name: 'explorer', task: '定位白屏触发路径', secs: 21, tools: 9 },
      { k: 'bash', id: 'b1', mode: 'live', cmd: 'pnpm test --filter web' },
      { k: 'diff', id: 'd1', path: 'packages/web/src/auth/session.ts', add: 18, del: 6, secs: 0.5 },
      { k: 'md', id: 'm1', html: '<p>原因：并发刷新时后返回的旧会话覆盖了新会话。已在 <code>useSession</code> 里合并同一时刻的刷新请求。</p>' },
      { k: 'compact', id: 'cp1', text: '已手动压缩（/compact）· 保留摘要' },
      { k: 'user', id: 'u2', text: '再加一个刷新失败的重试' },
      { k: 'md', id: 'm2', html: '<p>好的，已加上指数退避重试（1s / 2s / 4s），并补了测试。</p>' },
      { k: 'turnEnd', id: 'e1', files: 2, time: '48 秒' },
    ],
  };
  const childItems = [
    { k: 'notice', id: 'cn', tone: '', html: '主会话交给 @explorer 的任务：找出 refresh 的所有调用路径，并判断白屏的触发条件。' },
    { k: 'group', id: 'cg', secs: 3.1, items: [['读取', 'packages/web/src/router.tsx'], ['搜索', '"api.refresh" · 3 处'], ['读取', 'packages/web/src/auth/refresh.ts']] },
    { k: 'md', id: 'cm', html: '<p>结论：<code>refresh()</code> 被定时器与 401 拦截器同时调用，二者没有互斥。</p>' },
  ];

  const LIVE = ['$ pnpm test --filter web', '', ' RUN  v3 packages/web', ' ✓ src/auth/session.test.ts (6) 412ms', ' ✓ src/auth/refresh.test.ts (3) 88ms', ' ✓ src/pages/Login.test.tsx (4) 230ms', '', ' Test Files  3 passed (3)', '      Tests  13 passed (13)'];
  P.liveHtml = () => esc(LIVE.slice(0, P.S.live + 1).join('\n'));

  function status(kind, text) {
    const icon = kind === 'run' ? '<span class="spin"></span>' : ic(kind === 'err' ? 'x' : 'check');
    return [`<span class="ctool-st ${kind}">${icon}</span>`, `<span class="ctool-status">${text}</span>`];
  }
  function card(it, iconName, title, stKind, stText, body, opts) {
    const S = P.S;
    const open = S.open[it.id] ?? (opts && opts.open);
    const [si, stx] = status(stKind, stText);
    const tag = opts && opts.tag ? `<span class="ckind">${opts.tag}</span>` : '';
    return `<div class="ctool"><button class="ctool-head" ${body ? `data-a="toggleOpen" data-id="${it.id}"` : 'disabled'}>
      ${si}${ic(iconName, '', 'color:var(--muted)')}<span class="ctool-title">${title}</span>${tag}${stx}
      ${body ? ic('chev', open ? 'chev open' : 'chev') : ''}</button>${open && body ? `<div class="ctool-body">${body}</div>` : ''}${opts && opts.always ? opts.always : ''}</div>`;
  }

  function renderItem(it) {
    const S = P.S;
    switch (it.k) {
      case 'user': {
        const menu = S.msgMenu === it.id ? P.msgMenuHtml(it) : '';
        const tag = it.tag ? `<span class="ctag">${it.tag}</span>` : '';
        return `<div class="cmsg user" data-mid="${it.id}">
          <div class="cacts${menu ? ' open' : ''}"><button class="ib" title="更多操作" data-a="msgMenu" data-id="${it.id}">${ic('more')}</button>${menu}</div>
          ${it.imgs && it.imgs.length ? `<div class="cimages">${it.imgs.map(i => `<a class="cimage" title="点击查看原图" href="#" data-a="noop">${thumb(i)}</a>`).join('')}</div>` : ''}
          ${it.chips && it.chips.length ? `<div class="cchips">${it.chips.map(c => `<span class="cchip">${ic('code')}${esc(c)}</span>`).join('')}</div>` : ''}
          ${it.text ? `<div class="cbubble">${mention(it.text)}</div>` : ''}${tag}</div>`;
      }
      case 'think': {
        const open = S.open[it.id];
        const label = `${ic('brain')}思考了 ${it.secs} 秒`;
        if (!it.text) return `<div class="creason"><button disabled title="引擎没有返回思考内容">${label}</button></div>`;
        return `<div class="creason"><button data-a="toggleOpen" data-id="${it.id}">${label}<span class="grow"></span>${ic('chev', open ? 'chev open' : 'chev')}</button>${open ? `<div class="creason-body">${esc(it.text)}</div>` : ''}</div>`;
      }
      case 'md':
        return `<div class="cmsg assistant"><button class="ib ccopy" title="复制这段回复" data-a="copyMsg">${ic('copy')}</button><div class="md">${it.html}</div></div>`;
      case 'group': {
        const reads = it.items.filter(x => x[0] === '读取').length;
        const finds = it.items.length - reads;
        const body = `<div class="ctool-list">${it.items.map(([k, p]) => `<div class="ctool-li"><span class="ckind">${k}</span><span class="p" title="${esc(p)}">${esc(p)}</span></div>`).join('')}</div>`;
        return card(it, 'search', `读取 ${reads} 个文件${finds ? `，搜索 ${finds} 次` : ''}`, 'ok', `${it.secs} 秒`, body);
      }
      case 'agent': {
        const open = S.open[it.id] ?? true;
        const rows = it.rows.map(([d, kind, text, t]) => {
          const icon = kind === 'agent' ? ic('agent', '', 'color:var(--muted)') : kind === 'sum' ? ic('info', '', 'color:var(--faint)') : `<span class="ctool-st ok">${ic('check')}</span>`;
          return `<div class="ctree-row d${d}">${icon}<span class="p${kind === 'sum' ? ' muted' : ''}">${esc(text)}</span><span class="ctool-status">${t}</span></div>`;
        }).join('');
        const running = S.scenario === 'running';
        const [si, stx] = status(running ? 'run' : 'ok', running ? `运行中 · <span class="js-elapsed" data-start="${S.runStart}">${P.secs(S.runStart)} 秒</span>` : `完成 · ${it.secs} 秒 · ${it.tools} 次工具`);
        return `<div class="ctool"><button class="ctool-head" data-a="toggleOpen" data-id="${it.id}">${si}${ic('agent', '', 'color:var(--muted)')}
          <span class="ctool-title">子代理 <b>${it.name}</b> <span class="k">· ${esc(it.task)}</span></span>${stx}${ic('chev', open ? 'chev open' : 'chev')}</button>
          ${open ? `<div class="ctree">${running ? rows.split('</div>').slice(0, 3).join('</div>') + '</div><div class="ctree-row d1"><span class="spin"></span><span class="p">运行命令 node scripts/repro-race.mjs</span></div>' : rows}</div>` : ''}</div>`;
      }
      case 'child':
        return `<div class="ctool"><div class="cchild">${ic('agent', '', 'color:var(--muted)')}<span class="grow"><b>@${it.name}</b> 子会话 <span class="muted">· ${esc(it.task)}</span><br><small class="muted">完成 · ${it.secs} 秒 · ${it.tools} 次工具</small></span>
          <button class="btn sm" data-a="childOpen">进入${ic('chev')}</button></div></div>`;
      case 'web':
        return card(it, 'globe', `抓取网页 <span class="k">${esc(it.url)}</span>`, 'ok', `${it.secs} 秒`, `<div>标题：${esc(it.title)}</div><div class="muted">已读取正文约 6 千字，用于确认 Suspense 抛错行为。</div>`);
      case 'mcp':
        return card(it, 'plug', `MCP · ${it.server} › <b>${it.tool}</b>`, 'ok', `${it.secs} 秒`, `<div class="muted">参数</div><pre>${esc(it.arg)}</pre><div class="muted">结果</div><pre>${esc(it.out)}</pre>`);
      case 'skill':
        return card(it, 'puzzle', `使用 Skill <b>${it.name}</b>`, 'ok', `${it.secs} 秒`, '<div class="muted">已按清单逐项检查：懒加载边界、错误兜底、并发请求、卸载后写状态。</div>');
      case 'tool':
        return card(it, 'gear', esc(it.summary), 'ok', `${it.secs} 秒`, `<div class="muted">参数</div><pre>${esc(it.input)}</pre><div class="muted">输出</div><pre>${esc(it.output)}</pre>`, { tag: '未识别工具' });
      case 'diff': {
        const open = S.open[it.id];
        const lines = P.D.proposal.lines.slice(0, open ? 20 : 7).map(l => `<div class="cdl ${l[0]}"><i>${l[2] || l[1]}</i>${esc((l[0] === 'add' ? '+' : l[0] === 'del' ? '-' : ' ') + l[3])}</div>`).join('');
        return `<div class="cdiff"><div class="cdiff-head">${ic('diff')}<span class="cdiff-name" title="${esc(it.path)}">${esc(it.path.split('/').pop())}</span>
          ${it.created ? '<span class="ckind">新文件</span>' : ''}<span class="cdiff-stat"><span class="add">+${it.add}</span><span class="del">-${it.del}</span></span>
          <span class="grow"></span><span class="ctool-status">${it.secs} 秒</span><button class="btn sm" data-a="openDiff" data-path="${esc(it.path)}">${ic('out')}在编辑器打开</button></div>
          <div class="cdiff-body"><pre>${lines}</pre><button class="cdiff-more" data-a="toggleOpen" data-id="${it.id}">${open ? '收起' : '展开全部'}</button></div></div>`;
      }
      case 'bash': {
        if (it.mode === 'fg') return card(it, 'shell', `运行命令 <span class="mono">${esc(it.cmd)}</span>`, it.exit ? 'err' : 'ok', `完成 · 退出码 ${it.exit} · ${it.secs} 秒`, `<pre class="cterm"><span class="cmd">$ ${esc(it.cmd)}</span>\n${esc(it.out)}</pre>`);
        if (it.mode === 'bg') {
          const tail = esc(it.out.split('\n').slice(-3).join('\n'));
          return card(it, 'shell', `<span class="mono">${esc(it.cmd)}</span>`, 'run', `运行中 · 已 ${it.since}`, `<pre class="cterm">${esc(it.out)}</pre>`,
            { tag: '后台任务', always: S.open[it.id] ? '' : `<div class="ctool-body"><pre class="cterm"><span class="tail">…最后 3 行</span>\n${tail}</pre></div>` });
        }
        const done = S.live >= 9;
        return `<div class="ctool"><div class="ctool-head">${status(done ? 'ok' : 'run', done ? '完成 · 退出码 0 · 7 秒' : '实时输出中').join('').replace('</span><span class="ctool-status">', `</span>${ic('shell', '', 'color:var(--muted)')}<span class="ctool-title">运行命令 <span class="mono">${esc(it.cmd)}</span></span><span class="ctool-status" id="live-st">`)}</div>
          <div class="ctool-body"><pre class="cterm" id="live-out">${P.liveHtml()}</pre></div></div>`;
      }
      case 'compact':
        return `<div class="ccompact">${ic('layers', '', 'width:13px;height:13px')}${esc(it.text)}</div>`;
      case 'notice':
        return `<div class="cnotice ${it.tone}" role="status">${it.html}</div>`;
      case 'turnEnd':
        return `<div class="cturn-end">${ic('check', '', 'color:var(--ok)')}本轮用时 ${it.time} · 改动 ${it.files} 个文件<button class="clink" data-a="sheet" data-v="files">查看改动</button></div>`;
      case 'answered': {
        const open = S.open[it.id];
        return `<div class="crecord"><button data-a="toggleOpen" data-id="${it.id}">${ic('q')}${esc(it.title)}<span class="grow"></span>${ic('chev', open ? 'chev open' : 'chev')}</button>
          ${open ? `<dl>${it.pairs.map(([q, a]) => `<dt>${esc(q)}</dt><dd>${esc(a)}</dd>`).join('')}</dl>` : ''}</div>`;
      }
      case 'shellrun':
        return card(it, 'shell', `你运行了 <span class="mono">${esc(it.cmd)}</span>`, 'ok', '完成 · 退出码 0 · 0.3 秒', `<pre class="cterm"><span class="cmd">$ ${esc(it.cmd)}</span>\n${esc(it.out)}</pre>`, { open: true, tag: '! 命令' });
      default:
        return '';
    }
  }
  P.renderItem = renderItem;

  function working() {
    const S = P.S;
    if (!S.running) return '';
    const name = P.label[S.engine];
    const wait = { question: '等你回答问题', proposal: '等你审阅这处修改', plan: '等你审阅计划', perm: '等你确认', permHigh: '等你确认' }[S.card];
    const fg = S.scenario === 'running' && S.engine === 'claude' && !S.card
      ? card({ id: 'runfg' }, 'shell', '运行命令 <span class="mono">pnpm test</span>', 'run', `运行中 · <span class="js-elapsed" data-start="${S.runStart}">${P.secs(S.runStart)} 秒</span> · 结束后显示输出`, '')
      : '';
    return `${fg}<div class="cworking">${wait ? ic('clock') : '<span class="spin"></span>'}${wait ? `${name} 在${wait}` : `${name} 正在工作`} · <span class="js-elapsed" data-start="${S.runStart}">${P.secs(S.runStart)} 秒</span>${wait ? '' : ' · <kbd>Esc</kbd> 停止'}</div>`;
  }

  P.part('flow', 'cscroll', () => {
    const S = P.S;
    if (S.child) return `<div class="cmessages">${childItems.map(renderItem).join('')}</div>`;
    const items = S.empty ? [] : base[S.engine];
    const all = items.concat(S.extra);
    if (!all.length && !S.running) {
      return `<div style="height:100%;display:grid;place-content:center;justify-items:center;gap:6px;color:var(--muted);text-align:center">
        ${ic(S.engine, '', 'width:24px;height:24px')}<b style="color:var(--text)">${P.label[S.engine]}</b>
        <p style="margin:0;font-size:12.5px;max-width:260px">输入 <kbd>/</kbd> 用命令，<kbd>@</kbd> 引用文件${S.engine === 'opencode' ? '或子代理，<kbd>!</kbd> 直接运行命令' : ''}；可以粘贴或拖入截图。</p></div>`;
    }
    let dim = false;
    const html = all.map(it => {
      if (S.rewound && it.id === S.rewound) dim = true;
      const h = renderItem(it);
      return dim ? `<div class="cmsg dim">${h}</div>` : h;
    }).join('');
    return `<div class="cmessages" role="log">${html}${working()}</div>`;
  });

  // —— 消息操作菜单（复制 / 分叉 / 回退）——
  P.msgMenuHtml = it => {
    const S = P.S;
    const old = S.legacy === 'old' || S.legacy === 'reopen';
    const why = old ? ' disabled title="此对话由旧版本创建，分叉/回退不可用"' : '';
    if (S.rwConfirm) {
      const both = S.rwConfirm === 'both';
      return `<div class="menu cmenu-msg" data-keep><div class="foot" style="color:var(--text);font-size:12px">${both ? '将新开一个对话，并把' : '将把'} 3 个文件恢复到发这条消息之前的样子，当前内容会被覆盖。<br><span class="muted">命令行（Bash）造成的改动不会回退。</span></div>
        <div class="ccard-acts" style="padding:4px 6px 6px"><span class="grow"></span><button class="btn sm" data-a="rwCancel">取消</button><button class="btn sm pri" data-a="rwDo" data-id="${it.id}">确定回退</button></div></div>`;
    }
    const copy = `<button class="mi" data-a="msgCopy"><b>复制</b></button><div class="msep"></div>`;
    if (S.engine === 'claude') {
      return `<div class="menu cmenu-msg" data-keep>${copy}
        <button class="mi" data-a="rw" data-v="fork" data-id="${it.id}"${why}><b>从这里分叉</b><span>新开一个对话，带上这条消息之前的内容；文件保持现在的样子</span></button>
        <button class="mi" data-a="rw" data-v="code" data-id="${it.id}"${why}><b>仅回退代码</b><span>对话不变，把文件恢复到发这条消息之前</span></button>
        <button class="mi" data-a="rw" data-v="both" data-id="${it.id}"${why}><b>分叉并回退代码</b><span>新开对话，同时把文件恢复到发这条消息之前</span></button>
        <div class="foot">${old ? '此对话由旧版本创建，分叉/回退不可用。' : '只回退 Claude 用编辑工具改过的文件；命令行（Bash）造成的改动不会回退。'}</div></div>`;
    }
    return `<div class="menu cmenu-msg" data-keep>${copy}
      <button class="mi" data-a="rw" data-v="ocfork" data-id="${it.id}"${why}><b>从这里分叉</b><span>新建会话，带上这条消息之前的内容；这条消息放回输入框，可改写后再发</span></button>
      <button class="mi" data-a="rw" data-v="revert" data-id="${it.id}"${why}><b>回退到这里</b><span>撤销这条消息及之后的回复和文件改动；下次发送才永久生效，之前可用 /redo 恢复</span></button>
      ${old ? '<div class="foot">此对话由旧版本创建，分叉/回退不可用。</div>' : ''}</div>`;
  };

  P.act.msgMenu = el => {
    const id = el.dataset.id;
    P.S.msgMenu = P.prev.msgMenu === id ? null : id;
    P.S.rwConfirm = null;
    P.render('flow');
  };
  P.act.rwCancel = () => { P.S.rwConfirm = null; P.S.msgMenu = null; P.render('flow'); };
  P.act.msgCopy = () => { P.S.msgMenu = null; P.render('flow'); P.toast('已复制这条消息'); };
  P.act.copyMsg = () => P.toast('已复制这段回复（Markdown 原文）');
  P.act.copyCode = () => P.toast('已复制代码');
  P.act.noop = () => P.toast('演示：在新窗口查看原图');
  P.act.rw = el => {
    const S = P.S;
    const v = el.dataset.v;
    const msg = P.findItem(el.dataset.id);
    if (v === 'code' || v === 'both') { S.rwConfirm = v; P.render('flow'); return; }
    S.msgMenu = null;
    if (v === 'fork') { P.toast('已从这条消息分叉为新对话（演示：历史里多了一条「登录页偶尔白屏 · 分叉」）'); P.addHistory('登录页偶尔白屏 · 分叉'); }
    if (v === 'ocfork') {
      P.toast('已分叉为新会话，原消息已放回输入框');
      P.addHistory('登录页偶尔白屏 · 分叉');
      const ta = document.getElementById('ta'); ta.value = msg ? msg.text : ''; ta.focus(); P.syncComposer();
    }
    if (v === 'revert') {
      S.rewound = el.dataset.id;
      const ta = document.getElementById('ta'); ta.value = msg ? msg.text : ''; P.syncComposer();
    }
    P.render('flow', 'banner');
  };
  P.act.rwDo = () => {
    const S = P.S;
    const both = S.rwConfirm === 'both';
    S.rwConfirm = null; S.msgMenu = null;
    if (both) {
      P.addHistory('登录页偶尔白屏 · 分叉');
      S.extra.push({ k: 'notice', id: 'rw' + Date.now(), tone: 'ok', html: `${ic('check')} 已分叉为新对话，并恢复了 3 个文件。命令行（Bash）造成的改动不会回退。` });
    } else {
      S.extra.push({ k: 'notice', id: 'rw' + Date.now(), tone: 'warn', html: `已把 2 个文件恢复到「登录页偶尔白屏…」之前。<br>1 个文件没能回退：<span class="mono">session.test.ts</span> 之后被其他程序改过。<button class="btn sm" data-a="openDiff" data-path="packages/web/src/auth/session.test.ts">在编辑器查看</button><br><span style="opacity:.85">命令行改动未回退：<span class="mono">pnpm install</span> 改过的 pnpm-lock.yaml 保持原样。</span>` });
    }
    P.render('flow');
    setTimeout(P.scrollBottom, 0);
  };
  P.findItem = id => base[P.S.engine].concat(P.S.extra).find(x => x.id === id);
})();

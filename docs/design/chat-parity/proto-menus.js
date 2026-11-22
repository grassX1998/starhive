/* chat-parity 原型 · 输入区弹出层：/ 命令、@ 引用、模型、模式、上下文详情、发送方式、添加图片 */
(function () {
  const P = window.P;
  const { ic, esc, D } = P;
  const S = () => P.S;
  const ta = () => document.getElementById('ta');

  const fuzzy = (text, q) => {
    if (!q) return true;
    const t = text.toLowerCase();
    const s = q.toLowerCase();
    if (t.includes(s)) return true;
    let i = 0;
    for (const c of t) if (c === s[i]) i += 1;
    return i === s.length;
  };

  // —— 列表型弹出层的数据（键盘上下选择共用）——
  P.popItems = () => {
    const s = S();
    const q = s.popQ || '';
    if (s.pop === 'slash') {
      return D.slash[s.engine].filter(c => fuzzy(c.name, q) || c.desc.includes(q)).map(c => ({
        html: `<span class="nm">/${c.name}</span>${c.arg ? `<span class="faint mono small">${esc(c.arg)}</span>` : ''}<span class="ds">${esc(c.desc)}</span><span class="src">${c.src}</span>`,
        pick: () => pickSlash(c),
      }));
    }
    if (s.pop === 'at') {
      const range = /^(.+?)#(\d*)(?:-(\d*))?$/.exec(q);
      if (s.engine === 'claude' && range) {
        const f = D.files.find(x => x.endsWith(range[1]) || x.includes(range[1])) || range[1];
        const a = range[2] || '?';
        const b = range[3] || a;
        return [{ html: `${ic('code')}<span class="ds" style="color:inherit">引用 <b>${esc(f.split('/').pop())}</b> 第 ${a}–${b} 行</span><span class="src">行范围</span>`, pick: () => insertAt(`${f}#${range[2]}${range[3] ? '-' + range[3] : ''}`) }];
      }
      const out = [];
      if (s.engine === 'opencode') {
        D.ocAgents.filter(a => fuzzy(a.name, q)).forEach(a => out.push({ html: `${ic('agent')}<span class="nm">@${a.name}</span><span class="ds">${esc(a.desc)}</span><span class="src">子代理</span>`, pick: () => insertAt(a.name) }));
        D.ocSkills.filter(a => fuzzy(a.name, q)).forEach(a => out.push({ html: `${ic('puzzle')}<span class="nm">${a.name}</span><span class="ds">${esc(a.desc)}</span><span class="src">Skill</span>`, pick: () => insertAt(a.name) }));
      }
      D.files.filter(f => fuzzy(f, q)).slice(0, 8).forEach(f => {
        const dir = f.endsWith('/');
        const name = dir ? f.slice(0, -1).split('/').pop() + '/' : f.split('/').pop();
        out.push({ html: `${ic(dir ? 'folder' : 'file')}<span class="nm">${esc(name)}</span><span class="ds">${esc(f)}</span><span class="src">${dir ? '目录' : '文件'}</span>`, pick: () => insertAt(f, dir) });
      });
      return out;
    }
    return [];
  };
  P.popPick = i => { const it = P.popItems()[i]; if (it) it.pick(); };
  P.act.popPick = el => P.popPick(Number(el.dataset.i));

  function insertAt(value, keepOpen) {
    const s = S();
    const t = ta();
    const caret = t.selectionStart;
    const before = t.value.slice(0, caret).replace(/@([^\s@]*)$/, '@' + value + (keepOpen ? '' : ' '));
    t.value = before + t.value.slice(caret);
    t.focus(); t.setSelectionRange(before.length, before.length);
    if (keepOpen) { s.popQ = value; s.popSel = 0; }
    else { s.pop = null; s.hintRange = s.engine === 'claude' && !value.includes('#') && !D.ocAgents.some(a => a.name === value); }
    P.render('pop', 'hint');
  }

  function pickSlash(c) {
    const s = S();
    const t = ta();
    s.pop = null;
    if (!c.run) { t.value = '/' + c.name + ' '; t.focus(); P.render('pop'); return; }
    t.value = '';
    const r = c.run;
    if (r === 'compact') {
      s.extra.push({ k: 'compact', id: 'cpm' + Date.now(), text: '已手动压缩（/compact）· 保留摘要，之前的消息仍可回看' });
      P.render('flow', 'pop'); setTimeout(P.scrollBottom, 0); return;
    }
    if (r === 'new') { P.toast('已新建对话（演示）；当前对话保留在历史里'); P.render('pop'); return; }
    if (r === 'ctx' || r === 'model' || r === 'mode') { s.pop = r; P.render('pop'); return; }
    if (r === 'mcp' || r === 'skills') { P.render('pop'); P.set({ sheet: r }, 'sheet'); return; }
    if (r === 'rewind') { s.msgMenu = 'u2'; P.render('pop', 'flow'); P.toast('在要回退的那条消息上选择分叉或回退方式'); return; }
    if (r === 'undo') { s.rewound = 'u2'; t.value = '再加一个刷新失败的重试'; P.render('pop', 'flow', 'banner'); return; }
    if (r === 'redo') { s.rewound = null; P.render('pop', 'flow', 'banner'); P.toast('已恢复撤销的内容'); return; }
    if (r === 'fork') { P.addHistory('登录页偶尔白屏 · 分叉'); P.toast('已从当前位置分叉出新会话'); P.render('pop'); return; }
    if (r === 'export') { P.toast('已导出为 Markdown（演示：浏览器下载 chat-登录页偶尔白屏.md）'); P.render('pop'); return; }
  }

  P.act.pop = el => {
    const v = el.dataset.v;
    S().pop = P.prev.pop === v ? null : v;
    P.render('pop');
  };

  // —— 各弹出层 ——
  function listPop(title, foot) {
    const s = S();
    const items = P.popItems();
    const body = items.length
      ? items.map((it, i) => `<button class="mi${i === s.popSel ? ' on' : ''}" data-a="popPick" data-i="${i}">${it.html}</button>`).join('')
      : `<div class="mg muted" style="padding:8px">${s.pop === 'slash' ? '没有匹配的命令' : '没有匹配的文件'}</div>`;
    return `<div class="mg">${title}</div>${body}<div class="foot"><span><kbd>↑</kbd><kbd>↓</kbd> 选择</span><span><kbd>Enter</kbd> 确认</span><span><kbd>Esc</kbd> 关闭</span><span class="grow"></span><span>${foot}</span></div>`;
  }

  function modelPop() {
    const s = S();
    const cur = P.modelOf();
    const rows = D.models[s.engine].map(m => {
      const caps = [];
      if (m.thinking) caps.push('思考');
      if (m.effort && m.effort.length) caps.push('力度');
      if (m.variants && m.variants.length) caps.push('variant');
      caps.push(m.ctx ? P.k(m.ctx) : '上限未知');
      return `<button class="mi${m.id === cur.id ? ' on' : ''}" data-a="model" data-v="${m.id}">${m.id === cur.id ? ic('check') : '<span style="width:16px"></span>'}
        <span class="nm">${m.name}</span><span class="ds">${esc(m.note)}</span>${caps.map(c => `<span class="ccap">${c}</span>`).join('')}</button>`;
    }).join('');
    let opts = '';
    if (s.engine === 'claude') {
      if (cur.thinking) opts += `<div class="opt"><span class="grow">思考（Thinking）<small>先想清楚再回答，耗时与用量更多</small></span><button class="ctog${s.thinking ? ' on' : ''}" data-a="thinking" aria-label="思考"></button></div>`;
      if (cur.effort.length) opts += `<div class="opt"><span class="grow">力度（Effort）<small>越高越仔细，也越慢</small></span><span class="cseg">${cur.effort.map(e => `<button class="${s.effort === e ? 'on' : ''}" data-a="effort" data-v="${e}">${D.effortLabel[e]}</button>`).join('')}</span></div>`;
      if (!cur.thinking && !cur.effort.length) opts = '<div class="opt muted small">这个模型没有可调的思考或力度。</div>';
    } else {
      opts = cur.variants.length
        ? `<div class="opt"><span class="grow">Variant<small>同一模型的不同推理档位</small></span><span class="cseg">${cur.variants.map(v => `<button class="${s.variant === v ? 'on' : ''}" data-a="variant" data-v="${v}">${v}</button>`).join('')}</span></div>`
        : '<div class="opt muted small">这个模型没有可选 variant。</div>';
    }
    return `<div class="mg">模型 · 来自 hub 模型服务</div>${rows}<div class="msep"></div>${opts}
      <div class="foot"><span>${s.running ? '运行中切换：从下一轮开始生效。' : '只列出 Agent 配置 › 模型服务 › 可选模型目录 里的模型。'}</span></div>`;
  }
  P.act.model = el => {
    const s = S();
    s.model = el.dataset.v;
    const m = P.modelOf();
    if (m.effort && m.effort.length && !m.effort.includes(s.effort)) s.effort = m.effort[m.effort.length - 2] || m.effort[0];
    if (m.variants && !m.variants.includes(s.variant)) s.variant = '默认';
    P.render('pop', 'bar');
  };
  P.act.thinking = () => P.set({ thinking: !S().thinking }, 'pop', 'bar');
  P.act.effort = el => P.set({ effort: el.dataset.v }, 'pop', 'bar');
  P.act.variant = el => P.set({ variant: el.dataset.v }, 'pop', 'bar');

  function modePop() {
    const s = S();
    const list = D.modes[s.engine];
    const row = m => `<button class="mi${m.v === s.mode ? ' on' : ''}" data-a="mode" data-v="${m.v}" style="align-items:flex-start;padding:6px 8px">
      ${m.v === s.mode ? ic('check') : '<span style="width:16px"></span>'}<span class="grow"><b style="${m.tone === 'danger' ? 'color:var(--err)' : ''}">${esc(m.label)}</b><small style="display:block;margin:0;white-space:normal">${esc(m.desc)}</small></span></button>`;
    const builtin = list.filter(m => !m.custom).map(row).join('');
    const custom = list.filter(m => m.custom).map(row).join('');
    return `<div class="mg">${s.engine === 'claude' ? '权限模式' : 'Agent'}</div>${builtin}${custom ? `<div class="mg">自定义 agent</div>${custom}` : ''}
      <div class="foot"><span><kbd>Shift+Tab</kbd> 循环切换</span><span class="grow"></span><span>${s.running ? (s.engine === 'claude' ? '从下一步开始生效' : '下一条消息生效') : ''}</span></div>`;
  }
  P.act.mode = el => { S().mode = el.dataset.v; S().pop = null; P.render('pop', 'bar'); };

  function ctxPop() {
    const s = S();
    const u = D.usage;
    const m = P.modelOf();
    const unknown = s.ctxUnknown || !m.ctx;
    const pct = unknown ? 0 : Math.round((u.used / m.ctx) * 100);
    const col = pct > 80 ? 'var(--err)' : pct >= 50 ? 'var(--warn-dot)' : 'var(--muted)';
    return `<div class="mg">上下文</div>
      <div class="opt"><span class="grow"><b>${unknown ? `已用 ${P.k(u.used)} tokens` : `已用 ${pct}%`}</b><small>${unknown ? '上限：未知（模型目录里没有填写上下文上限）' : `${P.k(u.used)} / ${P.k(m.ctx)} tokens · 接近上限时会自动压缩`}</small></span></div>
      ${unknown ? '' : `<div class="cbigbar"><i style="width:${pct}%;background:${col}"></i></div>`}
      <dl class="cstat"><dt>输入</dt><dd>${P.k(u.input)}</dd><dt>输出</dt><dd>${P.k(u.output)}</dd><dt>思考</dt><dd>${P.k(u.thinking)}</dd>
        <dt>缓存读取</dt><dd>${P.k(u.cacheRead)}</dd><dt>缓存写入</dt><dd>${P.k(u.cacheWrite)}</dd><dt>本对话费用估算</dt><dd>≈ $${u.cost.toFixed(2)}</dd></dl>
      <div class="foot" style="display:block">费用是引擎按公开价自行估算，经 hub 模型服务时可能与实际不符，仅供参考。</div>
      <button class="mi" data-a="popCompact">${ic('layers')}立即压缩上下文（/compact）</button>`;
  }
  P.act.popCompact = () => { pickSlash(D.slash[S().engine].find(c => c.name === 'compact')); };

  function sendPop() {
    const oc = S().engine === 'opencode';
    return `<div class="mg">这一轮还在进行</div>
      <button class="mi" data-a="sendHow" data-v="queue">${ic('clock')}<span class="grow">排队<small style="display:block;margin:0">这一轮结束后发送</small></span><kbd>⏎</kbd></button>
      <button class="mi${oc ? '' : ' danger'}" data-a="sendHow" data-v="now">${ic(oc ? 'send' : 'stop')}<span class="grow">${oc ? '插话' : '立即发送'}<small style="display:block;margin:0">${oc ? '不打断当前这一轮，AI 在下一步就能看到' : '会停止当前这一轮，然后立刻发送'}</small></span><kbd>⌘⏎</kbd></button>`;
  }
  function imgPop() {
    return `<div class="mg">添加图片</div>
      <button class="mi" data-a="imgPick">${ic('folder')}从电脑选择…</button>
      <button class="mi" data-a="imgSample">${ic('image')}添加示例截图（演示）</button>
      <button class="mi" data-a="imgSample" data-fail="1">${ic('alert')}添加一张会上传失败的（演示）</button>
      <div class="foot" style="display:block">也可以直接粘贴（⌘V）或把图片拖进对话列；一条消息最多 8 张。</div>`;
  }

  const LAYOUT = {
    slash: 'left:12px;right:12px', at: 'left:12px;right:12px', model: 'left:12px;right:auto;width:300px', mode: 'left:12px;right:auto;width:280px',
    img: 'left:12px;right:auto;width:260px', ctx: 'left:auto;right:12px;width:270px', send: 'left:auto;right:12px;width:270px',
  };
  P.part('pop', 'cpop', () => {
    const s = S();
    const el = document.getElementById('cpop');
    el.style.cssText = s.pop ? LAYOUT[s.pop] || '' : '';
    switch (s.pop) {
      case 'slash': return listPop('命令', s.engine === 'claude' ? '内置 · 项目命令 · Skills' : '服务端命令 · 客户端命令');
      case 'at': return listPop(s.engine === 'claude' ? '引用文件或目录' : '引用文件、子代理或 Skill', s.engine === 'claude' ? '文件后加 #5-10 引用行范围' : '');
      case 'model': return modelPop();
      case 'mode': return modePop();
      case 'ctx': return ctxPop();
      case 'send': return sendPop();
      case 'img': return imgPop();
      default: return '';
    }
  });
})();

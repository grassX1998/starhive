/* chat-parity 原型 · 核心：图标、状态、渲染调度、事件委托、场景切换 */
(function () {
  const P = (window.P = window.P || {});
  const D = P.D;

  // 图标：前半段照抄 packages/web/src/icons.tsx；「新」标记的需 fixer 新增到 icons.tsx。
  const I = {
    chev: '<path d="M6 4l4 4-4 4"/>', plus: '<path d="M8 3v10M3 8h10"/>', x: '<path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/>',
    more: '<circle cx="3.5" cy="8" r=".6"/><circle cx="8" cy="8" r=".6"/><circle cx="12.5" cy="8" r=".6"/>',
    info: '<circle cx="8" cy="8" r="6"/><path d="M8 7.2v3.6M8 5.2v.1"/>',
    warn: '<path d="M8 2.3l6 10.4H2z"/><path d="M8 6.5v2.8M8 11v.1"/>',
    alert: '<circle cx="8" cy="8" r="6"/><path d="M8 4.8v3.6M8 10.8v.1"/>',
    q: '<circle cx="8" cy="8" r="6"/><path d="M6.3 6.3a1.8 1.8 0 113 1.3c-.7.4-1.3.8-1.3 1.6M8 11.2v.1"/>',
    copy: '<rect x="5" y="5" width="8.5" height="8.5" rx="1.5"/><path d="M11 5V3.8c0-.8-.6-1.3-1.3-1.3H3.8c-.8 0-1.3.6-1.3 1.3v5.9c0 .7.5 1.3 1.3 1.3H5"/>',
    send: '<path d="M2.5 8L13 3.2 9.6 13 7.4 9.2 2.5 8z"/>', code: '<path d="M5.5 5L2.5 8l3 3M10.5 5l3 3-3 3"/>',
    stop: '<rect x="4" y="4" width="8" height="8" rx="1.2"/>', collapse: '<path d="M10 4L6 8l4 4"/>',
    refresh: '<path d="M13 8a5 5 0 11-1.5-3.6M13 2.8v2.6h-2.6"/>', check: '<path d="M3.5 8.5l3 3 6-7"/>',
    image: '<rect x="2" y="3" width="12" height="10" rx="1.8"/><circle cx="5.8" cy="6.5" r="1.2"/><path d="M2.5 12l3.8-3.6 2.6 2.4 2-1.8 2.6 2.4"/>',
    file: '<path d="M4 2.2h5.2L12.5 5.5v8.3H4z"/><path d="M9.2 2.2v3.3h3.3"/>',
    folder: '<path d="M2 4.2c0-.7.6-1.2 1.2-1.2h2.6l1.4 1.6h5.4c.7 0 1.2.5 1.2 1.2v6.4c0 .7-.5 1.2-1.2 1.2H3.2c-.6 0-1.2-.5-1.2-1.2z"/>',
    diff: '<path d="M3 3.5h10M3 8h10M3 12.5h10"/><path d="M5 6.2h.1M8 10.7h.1M11 6.2h.1"/>',
    undo: '<path d="M4 5.5H9a3 3 0 110 6H6M4 5.5l2.2-2.2M4 5.5l2.2 2.2"/>',
    search: '<circle cx="7" cy="7" r="4.2"/><path d="M10.2 10.2L13.5 13.5"/>',
    plug: '<path d="M6 2.5v3M10 2.5v3M4.5 5.5h7v2.5a3.5 3.5 0 01-7 0zM8 11.5v2"/>',
    out: '<path d="M6 3H3.5c-.6 0-1 .4-1 1v8c0 .6.4 1 1 1H6M10 5l3 3-3 3M13 8H6"/>',
    agent: '<rect x="3" y="4.5" width="10" height="8" rx="2.2"/><path d="M8 2v2.5M6 8.2h.1M10 8.2h.1M6.3 10.6h3.4"/>',
    claude: '<path d="M8 2v3.2M8 10.8V14M2 8h3.2M10.8 8H14M3.8 3.8l2.2 2.2M10 10l2.2 2.2M3.8 12.2L6 10M10 6l2.2-2.2"/>',
    opencode: '<path d="M8 2.2l5.2 3v5.6L8 13.8l-5.2-3V5.2z"/><path d="M5.8 6.4L8 8l2.2-1.6M8 8v3.4"/>',
    codex: '<path d="M6 3.5c-1.6 0-2 .8-2 2v.8c0 .9-.5 1.5-1.4 1.7c.9.2 1.4.8 1.4 1.7v.8c0 1.2.4 2 2 2M10 3.5c1.6 0 2 .8 2 2v.8c0 .9.5 1.5 1.4 1.7c-.9.2-1.4.8-1.4 1.7v.8c0 1.2-.4 2-2 2"/>',
    shell: '<rect x="1.8" y="2.8" width="12.4" height="10.4" rx="2"/><path d="M4.5 6.5l2 1.5-2 1.5M8 10h3.5"/>',
    book: '<path d="M3 3.2c1.8-.6 3.5-.4 5 .8 1.5-1.2 3.2-1.4 5-.8v9.6c-1.8-.6-3.5-.4-5 .8-1.5-1.2-3.2-1.4-5-.8zM8 4v9.6"/>',
    trash: '<path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.3c0 .4.4.7.8.7h4.2c.4 0 .8-.3.8-.7l.6-8.3"/>',
    gear: '<circle cx="8" cy="8" r="2.2"/><path d="M8 1.8v1.6M8 12.6v1.6M1.8 8h1.6M12.6 8h1.6M3.6 3.6l1.1 1.1M11.3 11.3l1.1 1.1M3.6 12.4l1.1-1.1M11.3 4.7l1.1-1.1"/>',
    // ↓ 新
    fork: '<circle cx="4.5" cy="3.5" r="1.5"/><circle cx="11.5" cy="3.5" r="1.5"/><circle cx="8" cy="12.5" r="1.5"/><path d="M4.5 5v1.5c0 1 .8 1.8 1.8 1.8h3.4c1 0 1.8-.8 1.8-1.8V5M8 8.3V11"/>',
    clock: '<circle cx="8" cy="8" r="6"/><path d="M8 4.8V8l2.2 1.4"/>',
    globe: '<circle cx="8" cy="8" r="6"/><path d="M2 8h12M8 2c1.8 1.8 2.6 3.8 2.6 6S9.8 12.2 8 14C6.2 12.2 5.4 10.2 5.4 8S6.2 3.8 8 2z"/>',
    puzzle: '<path d="M3 5.5h2.5a1.5 1.5 0 113 0H11v2.5a1.5 1.5 0 110 3V13H3z"/>',
    pencil: '<path d="M10.5 3l2.5 2.5-7 7H3.5V10z"/>',
    archive: '<rect x="2" y="3" width="12" height="3" rx="1"/><path d="M3 6v6.5c0 .5.4.9.9.9h8.2c.5 0 .9-.4.9-.9V6M6.5 8.8h3"/>',
    eye: '<path d="M1.8 8S4 3.8 8 3.8 14.2 8 14.2 8 12 12.2 8 12.2 1.8 8 1.8 8z"/><circle cx="8" cy="8" r="1.8"/>',
    brain: '<path d="M8 3.2v9.6M8 3.2c-1-1-3.6-.7-3.8 1.3-1.6.3-2 2.4-.9 3.3-1 1.1-.4 3 1.1 3.1.4 1.6 2.6 1.9 3.6.9M8 3.2c1-1 3.6-.7 3.8 1.3 1.6.3 2 2.4.9 3.3 1 1.1.4 3-1.1 3.1-.4 1.6-2.6 1.9-3.6.9"/>',
    at: '<circle cx="8" cy="8" r="2.4"/><path d="M10.4 8v1c0 1 .7 1.6 1.5 1.6S13.5 10 13.5 8A5.5 5.5 0 108 13.5c1 0 1.9-.2 2.7-.7"/>',
    slash: '<path d="M10.5 2.5l-5 11"/>',
    clip: '<path d="M11.5 7.5l-4.2 4.2a2.5 2.5 0 01-3.5-3.5l4.6-4.6a1.7 1.7 0 012.4 2.4L6.4 10.4a.8.8 0 01-1.2-1.2l3.9-3.9"/>',
    layers: '<path d="M8 2.5l5.5 3-5.5 3-5.5-3zM2.5 8.5l5.5 3 5.5-3"/>',
    list: '<path d="M5.5 4.5h8M5.5 8h8M5.5 11.5h8M2.5 4.5h.1M2.5 8h.1M2.5 11.5h.1"/>',
    redo: '<path d="M12 5.5H7a3 3 0 100 6h3M12 5.5L9.8 3.3M12 5.5L9.8 7.7"/>',
  };
  P.ic = (name, cls, style) =>
    `<svg class="i${cls ? ' ' + cls : ''}" viewBox="0 0 16 16" aria-hidden="true"${style ? ` style="${style}"` : ''}>${I[name] || I.info}</svg>`;
  P.esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  P.k = n => (n >= 1000 ? (n / 1000).toFixed(n >= 100000 ? 0 : 1) + 'k' : String(n));
  P.label = { claude: 'Claude', opencode: 'OpenCode', codex: 'Codex' };

  function fresh(engine, scenario) {
    return {
      engine, scenario,
      mode: engine === 'claude' ? 'default' : 'build',
      model: 'group/main', thinking: true, effort: 'high', variant: '默认',
      running: false, runStart: 0, queue: [], images: [], ctxOn: true, ctxSel: true,
      pop: null, popSel: 0, popQ: '', shell: false,
      card: null, q: { i: 0, ans: {}, other: {} }, prop: { st: 'pending' },
      plan: { annos: [], st: 'review', exec: 'acceptEdits' }, perm: { st: 'ask' },
      legacy: null, child: false, rewound: null, extra: [], sendErr: null, failNext: false,
      msgMenu: null, rwConfirm: null, sheet: null, hist: false, histQ: '', histTab: 'active', renaming: null,
      open: {}, live: 0, todoOpen: false, ctxUnknown: P.S ? P.S.ctxUnknown : false,
      editorView: 'code', diffPath: null, titles: {}, archived: {}, empty: false,
    };
  }

  P.parts = {};
  P.act = {};
  P.inp = {};
  P.part = (name, el, html) => { P.parts[name] = { el, html }; };
  P.render = (...names) => {
    const list = names.length ? names : Object.keys(P.parts);
    for (const n of list) {
      const p = P.parts[n];
      const el = p && document.getElementById(p.el);
      if (el) el.innerHTML = p.html();
    }
    if (P.afterRender) P.afterRender(list);
  };
  P.set = (patch, ...names) => { Object.assign(P.S, patch); P.render(...names); };
  P.scrollBottom = () => { const el = document.getElementById('cscroll'); if (el) el.scrollTop = el.scrollHeight; };
  P.toast = msg => {
    const box = document.getElementById('toasts');
    const t = document.createElement('div');
    t.className = 'toast'; t.textContent = msg; box.appendChild(t);
    setTimeout(() => t.remove(), 3600);
  };
  P.secs = start => Math.max(1, Math.round((Date.now() - start) / 1000));

  // 场景 → 状态
  function applyScenario(engine, sc) {
    const S = (P.S = fresh(engine, sc));
    const ta = document.getElementById('ta');
    ta.value = '';
    const run = () => { S.running = true; S.runStart = Date.now() - 14000; };
    if (sc === 'empty') S.empty = true;
    if (sc === 'question') { S.card = 'question'; run(); }
    if (sc === 'proposal') { S.card = 'proposal'; run(); }
    if (sc === 'stale') { S.card = 'proposal'; S.prop.st = 'stale'; run(); }
    if (sc === 'plan') { S.card = 'plan'; S.mode = 'plan'; run(); }
    if (sc === 'perm') { S.card = 'perm'; run(); }
    if (sc === 'permHigh') { S.card = 'permHigh'; run(); }
    if (sc === 'running') {
      run();
      S.queue = [{ id: 'q0', text: '顺便把注册页的同类问题也看一下', kind: 'queue' }];
    }
    if (sc === 'sendfail') {
      S.failNext = true;
      ta.value = '把注册页也按同样方式修一下';
      S.images = [{ id: 'img0', name: '注册页截图.png', status: 'ready', hue: 210 }];
    }
    if (sc === 'legacy') S.legacy = 'old';
    if (sc === 'reopen') S.legacy = 'reopen';
    if (sc === 'shell') S.shell = true;
    if (sc === 'child') S.child = true;
    if (sc === 'rewound') S.rewound = 'u2';
    S.ctxUnknown = document.getElementById('ctxUnknown').checked;
    P.render();
    if (P.syncComposer) P.syncComposer();
    if (sc === 'permHigh' || sc === 'perm') setTimeout(() => { const b = document.querySelector('[data-autofocus]'); if (b) b.focus(); }, 30);
    setTimeout(P.scrollBottom, 0);
  }
  P.applyScenario = applyScenario;

  function fillScenarios(engine) {
    const sel = document.getElementById('scenarioSel');
    sel.innerHTML = D.scenarios[engine].map(([v, t]) => `<option value="${v}">${P.esc(t)}</option>`).join('');
  }

  P.act.engine = el => {
    const engine = el.dataset.v;
    document.querySelectorAll('#engineSeg button').forEach(b => b.classList.toggle('on', b.dataset.v === engine));
    fillScenarios(engine);
    applyScenario(engine, 'flow');
  };
  P.act.width = el => {
    document.getElementById('chat').style.width = el.dataset.v + 'px';
    document.querySelectorAll('#widthSeg button').forEach(b => b.classList.toggle('on', b === el));
  };
  P.act.scenario = el => {
    const sel = document.getElementById('scenarioSel');
    if (el.dataset.e && el.dataset.e !== P.S.engine) P.act.engine({ dataset: { v: el.dataset.e } });
    sel.value = el.dataset.v;
    applyScenario(P.S.engine, el.dataset.v);
  };
  P.act.toggleOpen = el => { const id = el.dataset.id; P.S.open[id] = !P.S.open[id]; P.render(el.dataset.part || 'flow'); };

  // 关闭所有浮层；返回关闭前的状态，供「再次点击同一按钮 = 关闭」判断
  P.closeFloating = () => {
    const S = P.S;
    const prev = { pop: S.pop, msgMenu: S.msgMenu, hist: S.hist };
    const dirty = [];
    if (S.pop) { S.pop = null; dirty.push('pop'); }
    if (S.msgMenu) { S.msgMenu = null; S.rwConfirm = null; dirty.push('flow'); }
    if (S.hist) { S.hist = false; S.renaming = null; dirty.push('head'); }
    if (dirty.length) P.render(...dirty);
    return prev;
  };

  function boot() {
    fillScenarios('claude');
    document.getElementById('scenarioSel').addEventListener('change', e => applyScenario(P.S.engine, e.target.value));
    document.getElementById('ctxUnknown').addEventListener('change', e => { P.S.ctxUnknown = e.target.checked; P.render('bar', 'pop'); });
    document.addEventListener('click', e => {
      const t = e.target.closest('[data-a]');
      const inPop = e.target.closest('.cpop,.menu,.canno-box,[data-keep]');
      P.prev = inPop ? { pop: P.S.pop, msgMenu: P.S.msgMenu, hist: P.S.hist } : P.closeFloating();
      if (t && P.act[t.dataset.a]) { e.preventDefault(); P.act[t.dataset.a](t, e); }
    });
    document.addEventListener('input', e => {
      const t = e.target.closest('[data-in]');
      if (t && P.inp[t.dataset.in]) P.inp[t.dataset.in](t, e);
    });
    document.addEventListener('keydown', e => {
      if (e.key !== 'Escape' || e.target.id === 'ta') return;
      if (P.S.sheet) P.set({ sheet: null }, 'sheet');
      else P.closeFloating();
    });
    // 运行计时 / OpenCode 实时输出
    setInterval(() => {
      if (!P.S.running) return;
      document.querySelectorAll('.js-elapsed').forEach(el => { el.textContent = P.secs(Number(el.dataset.start)) + ' 秒'; });
    }, 1000);
    setInterval(() => {
      const S = P.S;
      if (S.engine !== 'opencode' || S.empty || S.child || S.live >= 9) return;
      S.live += 1;
      const out = document.getElementById('live-out');
      if (out && P.liveHtml) out.innerHTML = P.liveHtml();
      const st = document.getElementById('live-st');
      if (st && S.live >= 9) P.render('flow');
    }, 800);
    applyScenario('claude', 'flow');
  }
  P.boot = boot;
})();

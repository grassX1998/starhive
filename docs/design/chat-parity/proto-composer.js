/* chat-parity 原型 · 输入区：文本框键盘语义、图片附件、上下文芯片、排队面板、发送/停止、! 命令模式 */
(function () {
  const P = window.P;
  const { ic, esc, D } = P;
  const S = () => P.S;
  const ta = () => document.getElementById('ta');
  const MAX_IMAGES = 8; // = protocol MAX_CHAT_IMAGES_PER_MESSAGE
  let seq = 1;

  P.modeOf = () => D.modes[S().engine].find(m => m.v === S().mode) || D.modes[S().engine][0];
  P.modelOf = () => D.models[S().engine].find(m => m.id === S().model) || D.models[S().engine][0];

  // —— 图片 ——
  function addImages(list) {
    const s = S();
    const room = MAX_IMAGES - s.images.length;
    if (room <= 0) { P.toast(`一条消息最多附带 ${MAX_IMAGES} 张图片`); return; }
    if (list.length > room) P.toast(`一条消息最多附带 ${MAX_IMAGES} 张图片，多出的没有加入`);
    for (const f of list.slice(0, room)) {
      const img = { id: 'img' + seq++, name: f.name || '粘贴的图片', status: 'uploading', hue: f.hue || 200 + seq * 37, url: f.url };
      s.images.push(img);
      setTimeout(() => {
        if (f.fail && !img.retried) { img.status = 'error'; img.error = '上传失败：连接中断'; }
        else img.status = 'ready';
        P.render('attach', 'bar');
      }, 1200);
    }
    P.render('attach', 'bar');
  }
  P.addImages = addImages;
  const fromFiles = files => Array.from(files).filter(f => /^image\//.test(f.type)).map(f => ({ name: f.name, url: URL.createObjectURL(f) }));
  P.act.imgRemove = el => { const s = S(); s.images = s.images.filter(i => i.id !== el.dataset.id); P.render('attach', 'bar'); };
  P.act.imgRetry = el => {
    const img = S().images.find(i => i.id === el.dataset.id);
    img.status = 'uploading'; img.retried = true; img.error = undefined;
    P.render('attach', 'bar');
    setTimeout(() => { img.status = 'ready'; P.render('attach', 'bar'); }, 1000);
  };
  P.act.imgSample = el => { S().pop = null; P.render('pop'); addImages([{ name: el.dataset.fail ? '会失败的截图.png' : '示例截图.png', fail: !!el.dataset.fail }]); };
  P.act.imgPick = () => {
    S().pop = null; P.render('pop');
    const inp = document.createElement('input');
    inp.type = 'file'; inp.accept = 'image/png,image/jpeg,image/gif,image/webp'; inp.multiple = true;
    inp.onchange = () => addImages(fromFiles(inp.files));
    inp.click();
  };

  P.part('attach', 'cattach', () => {
    const s = S();
    const err = s.sendErr ? `<div class="csenderr" role="alert">${ic('alert')}<span class="grow">${esc(s.sendErr)}</span><button class="btn sm" data-a="retrySend">重试发送</button></div>` : '';
    const imgs = s.images.length ? `<div class="cimages">${s.images.map(i => `<span class="cimage ${i.status}" title="${esc(i.error || (i.status === 'uploading' ? '图片上传中…' : i.name))}">${P.thumb(i)}
      ${i.status === 'uploading' ? '<span class="cimage-state"><span class="spin"></span></span>' : ''}
      ${i.status === 'error' ? `<span class="cimage-state">${ic('alert')}</span><button class="retry" data-a="imgRetry" data-id="${i.id}">重试</button>` : ''}
      <button class="ib x" aria-label="移除图片" data-a="imgRemove" data-id="${i.id}">${ic('x')}</button></span>`).join('')}</div>` : '';
    let chip = '';
    if (s.engine === 'claude' && !s.child) {
      const what = s.ctxSel ? '当前选区 session.ts · L12–30' : '当前文件 session.ts';
      chip = `<div class="cchips"><span class="cchip auto${s.ctxOn ? '' : ' off'}" title="发送时自动附带编辑器里的当前文件或选区">${ic(s.ctxOn ? 'eye' : 'code')}${s.ctxOn ? what : '不附带编辑器内容'}
        <button class="ib" data-a="ctxChip" title="${s.ctxOn ? '这条消息不附带' : '重新附带'}">${ic(s.ctxOn ? 'x' : 'plus')}</button></span></div>`;
    }
    return err + imgs + chip;
  });
  P.act.ctxChip = () => P.set({ ctxOn: !S().ctxOn }, 'attach');

  // —— 排队面板 ——
  const KIND = { queue: '排队', steer: '插话', now: '立即' };
  P.part('queue', 'cqueue', () => {
    const s = S();
    if (!s.queue.length) return '';
    const oc = s.engine === 'opencode';
    const head = s.running ? `排队 ${s.queue.length} 条 · 这一轮结束后按顺序发送` : `已停止 · 排队的 ${s.queue.length} 条不会自动发送`;
    return `<div class="cqueue-h">${ic('clock', '', 'width:13px;height:13px')}<span class="grow">${head}</span>${s.running ? '' : '<button class="btn sm" data-a="flushQueue">现在发送</button>'}</div>
      ${s.queue.map(q => `<div class="cqi"><span class="ckind">${KIND[q.kind]}</span><span class="t" title="${esc(q.text)}">${esc(q.text)}</span>
        ${oc ? `<button class="btn sm ghost" data-a="qKind" data-id="${q.id}" title="${q.kind === 'steer' ? '改回排队：等这一轮结束再发' : '不打断当前这一轮，AI 在下一步就能看到'}">${q.kind === 'steer' ? '改为排队' : '改为插话'}</button>`
          : `<button class="btn sm ghost" data-a="qNow" data-id="${q.id}" title="会停止当前这一轮，然后立刻发送">立即发送</button>`}
        <button class="ib" title="编辑（放回输入框）" data-a="qEdit" data-id="${q.id}">${ic('pencil')}</button>
        <button class="ib" title="移除" data-a="qDel" data-id="${q.id}">${ic('x')}</button></div>`).join('')}`;
  });
  const takeQ = id => { const s = S(); const q = s.queue.find(x => x.id === id); s.queue = s.queue.filter(x => x.id !== id); return q; };
  P.act.qDel = el => { takeQ(el.dataset.id); P.render('queue'); };
  P.act.qEdit = el => { const q = takeQ(el.dataset.id); ta().value = q.text; ta().focus(); P.render('queue'); autosize(); };
  P.act.qKind = el => { const q = S().queue.find(x => x.id === el.dataset.id); q.kind = q.kind === 'steer' ? 'queue' : 'steer'; if (q.kind === 'steer') deliverSteer(q); P.render('queue'); };
  P.act.qNow = el => { const q = takeQ(el.dataset.id); interruptAndSend(q.text, q.imgs); };
  P.act.flushQueue = () => { const s = S(); const q = s.queue.shift(); if (q) startTurn(q.text, q.imgs); P.render('queue'); };

  // —— 发送 / 轮次 ——
  function userItem(text, imgs, tag) {
    const s = S();
    const chips = s.engine === 'claude' && s.ctxOn ? [s.ctxSel ? 'session.ts · L12–30' : 'session.ts'] : [];
    return { k: 'user', id: 'u' + seq++, text, imgs, chips, tag };
  }
  function startTurn(text, imgs) {
    const s = S();
    if (s.rewound) {
      s.extra.push({ k: 'notice', id: 'rv' + seq++, tone: '', html: '已永久提交回退，灰色部分已丢弃。' });
      s.rewound = null; P.render('banner');
    }
    s.extra.push(userItem(text, imgs));
    s.running = true; s.runStart = Date.now();
    P.render('flow', 'bar', 'hint', 'queue'); setTimeout(P.scrollBottom, 0);
  }
  function interruptAndSend(text, imgs) {
    const s = S();
    s.extra.push({ k: 'notice', id: 'in' + seq++, tone: 'warn', html: '已停止当前这一轮，改发你的新消息。' });
    startTurn(text, imgs);
  }
  function deliverSteer(q) {
    setTimeout(() => {
      const s = S();
      if (!s.queue.includes(q) || q.kind !== 'steer' || !s.running) return;
      s.queue = s.queue.filter(x => x !== q);
      s.extra.push(userItem(q.text, q.imgs, '插话 · 已在下一步交给 AI'));
      P.render('flow', 'queue'); setTimeout(P.scrollBottom, 0);
    }, 2200);
  }
  function send(how) {
    const s = S();
    const text = ta().value.trim();
    if (s.images.some(i => i.status === 'uploading')) { P.toast('图片还在上传，稍等再发送'); return; }
    const imgs = s.images.filter(i => i.status === 'ready').map(i => ({ name: i.name, hue: i.hue, url: i.url }));
    if (!text && !imgs.length) return;
    if (s.shell) {
      s.extra.push({ k: 'shellrun', id: 'sh' + seq++, cmd: text, out: text.startsWith('git') ? 'On branch master\nChanges not staged for commit:\n  modified:   packages/web/src/auth/session.ts' : '（演示输出）' });
      ta().value = ''; autosize(); P.render('flow'); setTimeout(P.scrollBottom, 0); return;
    }
    if (s.failNext) {
      s.sendErr = '消息没有发出去：设备连接中断。草稿和图片都还在，恢复后可重试。';
      P.render('attach'); return;
    }
    s.sendErr = null;
    ta().value = ''; autosize();
    s.images = s.images.filter(i => i.status !== 'ready');
    if (s.running) {
      if (how === 'now' && s.engine === 'claude') interruptAndSend(text, imgs);
      else {
        const q = { id: 'q' + seq++, text: text || '（图片）', imgs, kind: how === 'now' ? 'steer' : 'queue' };
        s.queue.push(q);
        if (q.kind === 'steer') deliverSteer(q);
      }
      P.render('queue', 'attach', 'bar');
      return;
    }
    startTurn(text, imgs);
    P.render('attach');
  }
  P.send = send;
  P.act.send = () => send();
  P.act.sendHow = el => { S().pop = null; P.render('pop'); send(el.dataset.v); };
  P.act.retrySend = () => { S().failNext = false; send(); };
  P.act.stop = () => {
    const s = S();
    if (!s.running) return;
    s.running = false; s.card = null;
    s.extra.push({ k: 'notice', id: 'st' + seq++, tone: '', html: '已停止生成' });
    P.render('flow', 'dock', 'bar', 'hint', 'queue');
  };
  P.act.endTurn = () => {
    const s = S();
    if (!s.running) { P.toast('当前没有进行中的一轮'); return; }
    s.running = false; s.card = null;
    s.extra.push({ k: 'md', id: 'r' + seq++, html: '<p>（演示）这一轮完成了。</p>' });
    const next = s.queue.find(q => q.kind === 'queue');
    if (next) { s.queue = s.queue.filter(q => q !== next); P.toast('排队的消息已自动发送'); startTurn(next.text, next.imgs); }
    P.render('flow', 'dock', 'bar', 'hint', 'queue'); setTimeout(P.scrollBottom, 0);
  };

  // —— 模式 ——
  P.cycleMode = () => {
    const s = S();
    const list = D.modes[s.engine];
    const i = list.findIndex(m => m.v === s.mode);
    s.mode = list[(i + 1) % list.length].v;
    P.toast(`模式：${P.modeOf().label}${s.running ? (s.engine === 'claude' ? '（从下一步开始生效）' : '（下一条消息生效）') : ''}`);
    P.render('bar', 'pop');
  };

  // —— 底栏 ——
  function ring() {
    const s = S();
    const m = P.modelOf();
    const used = D.usage.used;
    if (s.ctxUnknown || !m.ctx) return `<button class="cpill" data-a="pop" data-v="ctx" title="上下文上限未知">${P.k(used)} tokens</button>`;
    const pct = Math.round((used / m.ctx) * 100);
    const col = pct > 80 ? 'var(--err)' : pct >= 50 ? 'var(--warn-dot)' : 'var(--faint)';
    const tone = pct > 80 ? 'err' : pct >= 50 ? 'warn' : '';
    return `<button class="cpill" style="padding:0 5px;gap:3px" data-a="pop" data-v="ctx" title="上下文已用 ${pct}%"><span class="cring" style="width:16px;height:16px"><i style="background:conic-gradient(${col} ${pct}%,var(--line) 0)"></i></span>${pct >= 50 ? `<span class="cring-t ${tone}">${pct}%</span>` : ''}</button>`;
  }
  P.part('bar', 'cbar', () => {
    const s = S();
    const mode = P.modeOf();
    const m = P.modelOf();
    const extra = s.engine === 'claude' ? (m.thinking && s.thinking ? ` · 思考${m.effort.length ? ' ' + D.effortLabel[s.effort] : ''}` : '') : m.variants.length && s.variant !== '默认' ? ` · ${s.variant}` : '';
    const uploading = s.images.some(i => i.status === 'uploading');
    const sendBtn = s.running
      ? `<span class="split"><button class="btn sm pri" data-a="send" title="${s.engine === 'claude' ? '排队：这一轮结束后发送' : '排队：这一轮结束后发送'}">${ic('clock')}排队</button><button class="btn sm pri" data-a="pop" data-v="send" title="更多发送方式">${ic('chev', 'chev dn')}</button></span>`
      : `<button class="btn sm pri" data-a="send"${uploading ? ' disabled title="图片还在上传，稍等再发送"' : ''}>${ic(s.shell ? 'run' : 'send')}${s.shell ? '运行' : '发送'}</button>`;
    return `<button class="ib" title="添加图片（也可以直接粘贴或拖进来）" data-a="pop" data-v="img"${s.child ? ' disabled' : ''}>${ic('image')}</button>
      <button class="cpill ${mode.tone || ''}" data-a="pop" data-v="mode" title="${s.engine === 'claude' ? '权限模式' : 'Agent'} · Shift+Tab 切换">${mode.tone === 'danger' ? ic('warn', '', 'width:12px;height:12px') : ''}<span>${esc(mode.label)}</span>${ic('chev', 'chev')}</button>
      <button class="cpill" data-a="pop" data-v="model" title="模型"><span>${esc(m.name + extra)}</span>${ic('chev', 'chev')}</button>
      <span class="grow"></span>${ring()}
      ${s.running ? `<button class="btn sm" data-a="stop" title="停止这一轮（Esc）">${ic('stop')}停止</button>` : ''}${sendBtn}`;
  });
  P.part('hint', 'chint', () => {
    const s = S();
    if (s.child) return '<span>子会话由主会话驱动，这里只能查看；回到主会话继续对话。</span>';
    if (s.shell) return '<span>命令模式：在项目目录直接运行，输出会进入对话 · <kbd>Esc</kbd> 退出</span>';
    if (s.running) return s.engine === 'claude'
      ? '<span><kbd>Enter</kbd> 排队（这一轮结束后发送）</span><span class="chint warn"><kbd>⌘Enter</kbd> 立即发送（会停止当前这一轮）</span>'
      : '<span><kbd>Enter</kbd> 排队</span><span><kbd>⌘Enter</kbd> 插话（不打断，AI 下一步就能看到）</span>';
    if (s.hintRange) return '<span>可接着输入 <kbd>#5-10</kbd> 只引用第 5–10 行</span>';
    return `<span><kbd>/</kbd> 命令</span><span><kbd>@</kbd> 引用</span>${s.engine === 'opencode' ? '<span><kbd>!</kbd> 运行命令</span>' : ''}<span><kbd>Shift+Tab</kbd> 切换模式</span>`;
  });

  function autosize() { const t = ta(); t.style.height = 'auto'; t.style.height = Math.min(t.scrollHeight, 132) + 'px'; }
  P.syncComposer = () => {
    const s = S();
    const t = ta();
    document.getElementById('cinput').classList.toggle('shell', s.shell);
    t.disabled = s.child;
    t.placeholder = s.child ? '子会话只能查看' : s.shell ? '输入命令，例如 git status' : s.running ? '继续输入，会排队到这一轮结束后发送…' : `向 ${P.label[s.engine]} 提问，或描述想修改的内容…`;
    autosize();
    P.render('hint', 'bar', 'attach', 'queue');
  };
  P.afterRender = list => { if (list.includes('bar')) { const t = ta(); if (t && !S().shell) t.placeholder = S().child ? '子会话只能查看' : S().running ? '继续输入，会排队到这一轮结束后发送…' : `向 ${P.label[S().engine]} 提问，或描述想修改的内容…`; } };

  // —— 文本框事件 ——
  function onInput() {
    const s = S();
    const t = ta();
    const v = t.value;
    s.hintRange = false;
    if (s.engine === 'opencode' && !s.shell && v === '!') { t.value = ''; s.shell = true; s.pop = null; P.syncComposer(); P.render('pop'); return; }
    const before = v.slice(0, t.selectionStart);
    let m;
    if (!s.shell && (m = /^\/(\S*)$/.exec(v))) { s.pop = 'slash'; s.popQ = m[1]; s.popSel = 0; }
    else if (!s.shell && (m = /(^|\s)@([^\s@]*)$/.exec(before))) { s.pop = 'at'; s.popQ = m[2]; s.popSel = 0; }
    else if (s.pop === 'slash' || s.pop === 'at') s.pop = null;
    autosize();
    P.render('pop', 'hint');
  }
  function onKey(e) {
    const s = S();
    if (e.isComposing) return;
    const listPop = s.pop === 'slash' || s.pop === 'at';
    if (listPop) {
      const n = P.popItems().length;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); s.popSel = (s.popSel + (e.key === 'ArrowDown' ? 1 : n - 1)) % Math.max(n, 1); P.render('pop'); return; }
      if ((e.key === 'Enter' || e.key === 'Tab') && n && !e.shiftKey) { e.preventDefault(); P.popPick(s.popSel); return; }
      if (e.key === 'Escape') { e.preventDefault(); s.pop = null; P.render('pop'); return; }
    }
    if (e.key === 'Escape') {
      if (s.pop) { s.pop = null; P.render('pop'); return; }
      if (s.shell) { s.shell = false; P.syncComposer(); return; }
      if (s.running) { P.act.stop(); return; }
    }
    if (e.key === 'Tab' && e.shiftKey) { e.preventDefault(); P.cycleMode(); return; }
    if (e.key === 'Backspace' && s.shell && ta().value === '') { s.shell = false; P.syncComposer(); return; }
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(e.metaKey || e.ctrlKey ? 'now' : undefined); }
  }
  document.addEventListener('DOMContentLoaded', () => {
    const t = ta();
    t.addEventListener('input', onInput);
    t.addEventListener('keydown', onKey);
    t.addEventListener('paste', e => {
      const files = fromFiles(e.clipboardData ? e.clipboardData.files : []);
      if (!files.length || (e.clipboardData && e.clipboardData.getData('text/plain'))) return;
      e.preventDefault(); addImages(files);
    });
    const col = document.getElementById('chat');
    const drop = document.getElementById('cdrop');
    let depth = 0;
    const hasFiles = e => e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
    col.addEventListener('dragenter', e => { if (!hasFiles(e)) return; depth += 1; drop.classList.add('on'); });
    col.addEventListener('dragleave', () => { depth = Math.max(0, depth - 1); if (!depth) drop.classList.remove('on'); });
    col.addEventListener('dragover', e => { if (hasFiles(e)) e.preventDefault(); });
    col.addEventListener('drop', e => {
      if (!hasFiles(e)) return;
      e.preventDefault(); depth = 0; drop.classList.remove('on');
      const files = fromFiles(e.dataTransfer.files);
      if (files.length) addImages(files); else P.toast('只能拖入图片（PNG、JPEG、GIF、WebP）');
    });
  });
})();

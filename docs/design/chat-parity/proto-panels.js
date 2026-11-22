/* chat-parity 原型 · 列头与对话历史、横幅（旧对话/回退/子会话）、抽屉（改动文件 / MCP / Skills）、编辑器联动 */
(function () {
  const P = window.P;
  const { ic, esc, D } = P;
  const S = () => P.S;

  const st = document.createElement('style');
  st.textContent = '.cpop .mi.on .ccap{color:inherit;border-color:rgba(255,255,255,.5)}.cpop .mi.on b{color:inherit!important}.cmenu-msg{position:fixed!important}';
  document.head.appendChild(st);

  // 浮层补充：新建菜单也随外部点击关闭；消息菜单按按钮位置固定定位，避免被滚动区裁切
  const baseClose = P.closeFloating;
  P.closeFloating = () => {
    const prev = baseClose();
    prev.newMenu = S().newMenu;
    if (S().newMenu) { S().newMenu = false; P.render('head'); }
    return prev;
  };
  const baseAfter = P.afterRender;
  P.afterRender = list => {
    if (baseAfter) baseAfter(list);
    if (!list.includes('flow') || !S().msgMenu) return;
    const menu = document.querySelector('.cmenu-msg');
    const btn = document.querySelector(`[data-a="msgMenu"][data-id="${S().msgMenu}"]`);
    if (!menu || !btn) return;
    const col = document.getElementById('chat').getBoundingClientRect();
    const r = btn.getBoundingClientRect();
    const w = menu.offsetWidth;
    menu.style.left = Math.max(col.left + 8, Math.min(r.left, col.right - w - 8)) + 'px';
    menu.style.top = Math.min(r.bottom + 4, window.innerHeight - menu.offsetHeight - 8) + 'px';
  };

  P.addHistory = title => {
    D.history.unshift({ id: 'h' + Date.now(), engine: S().engine, title, time: '刚刚', unread: false, pending: 0 });
  };
  const curId = () => (S().engine === 'claude' ? 'c1' : 'c4');
  const titleOf = h => S().titles[h.id] || h.title;

  // —— 列头 + 对话历史 ——
  function histList() {
    const s = S();
    const q = s.histQ.trim();
    const rows = D.history.filter(h => (s.histTab === 'archived') === !!(h.archived || s.archived[h.id]) && (!q || titleOf(h).includes(q)));
    if (!rows.length) return `<div class="mg muted" style="padding:10px 8px">${q ? '没有找到匹配的对话' : '没有已归档的对话'}</div>`;
    return rows.map(h => {
      const cur = h.id === curId();
      if (s.renaming === h.id) return `<div class="chi on">${ic(h.engine)}<input id="renameIn" value="${esc(titleOf(h))}" data-id="${h.id}" aria-label="对话名称"></div>`;
      const marks = h.pending ? '<span class="cbadge">待确认</span>' : h.unread ? '<span class="dot unread" title="有新内容"></span>' : '';
      return `<div class="chi${cur ? ' on' : ''}" data-a="switchChat" data-id="${h.id}" role="button" tabindex="0">${ic(h.engine)}
        <span class="nm">${esc(titleOf(h))}<small>${P.label[h.engine]}${cur ? ' · 当前' : ''}</small></span>${marks}<span class="tm">${h.time}</span>
        <span class="acts"><button class="ib" title="重命名" data-a="rename" data-id="${h.id}">${ic('pencil')}</button>
        <button class="ib" title="${s.histTab === 'archived' ? '取消归档' : '归档：从列表收起，可在「已归档」里找回'}" data-a="archive" data-id="${h.id}">${ic(s.histTab === 'archived' ? 'undo' : 'archive')}</button></span></div>`;
    }).join('');
  }
  P.part('head', 'chead', () => {
    const s = S();
    if (s.child) {
      return `<button class="ib" data-a="childBack" title="返回主会话">${ic('collapse')}</button>
        <span class="grow" style="overflow:hidden;white-space:nowrap;text-overflow:ellipsis"><span class="muted small">主会话 /</span> <b>@explorer</b> <span class="muted small">子会话</span></span>
        <span class="ctool-status">完成 · 21 秒</span>`;
    }
    const cur = D.history.find(h => h.id === curId());
    const attention = D.history.some(h => h.id !== cur.id && !h.archived && (h.unread || h.pending));
    const hist = s.hist ? `<div class="menu chist" data-keep>
      <label class="search">${ic('search')}<input id="histQ" data-in="histQ" placeholder="搜索本项目的对话" value="${esc(s.histQ)}"></label>
      <div style="display:flex;align-items:center;gap:6px;margin-bottom:4px"><span class="cseg"><button class="${s.histTab === 'active' ? 'on' : ''}" data-a="histTab" data-v="active">进行中</button><button class="${s.histTab === 'archived' ? 'on' : ''}" data-a="histTab" data-v="archived">已归档</button></span>
        <span class="grow"></span><span class="faint small">圆点 = 有新内容</span></div>
      <div id="histList">${histList()}</div><div class="msep"></div>
      <button class="mi" data-a="toast" data-msg="演示：二次确认后结束当前对话（沿用现有「结束当前对话」）">${ic('x')}结束当前对话</button>
      <div class="mg">新建对话（在 starhive 中）</div>
      ${['claude', 'codex', 'opencode'].map(e => `<button class="mi" data-a="toast" data-msg="演示：新建 ${P.label[e]} 对话">${ic(e)}${P.label[e]}</button>`).join('')}</div>` : '';
    const newMenu = s.newMenu ? `<div class="menu" style="right:30px;top:36px" data-keep><div class="mg">新建对话（在 starhive 中）</div>
      ${['claude', 'codex', 'opencode'].map(e => `<button class="mi" data-a="toast" data-msg="演示：新建 ${P.label[e]} 对话">${ic(e)}${P.label[e]}</button>`).join('')}</div>` : '';
    return `<button class="csw" data-a="hist" aria-expanded="${s.hist}" title="切换对话 / 搜索历史">${ic(s.engine)}<b>${P.label[s.engine]}</b><span class="t">${esc(titleOf(cur))}</span>
        ${attention ? '<span class="dot unread" title="其他对话有新内容或待确认"></span>' : ''}${ic('chev', s.hist ? 'chev open' : 'chev')}</button>
      ${s.empty ? '' : `<button class="cchg" data-a="sheet" data-v="files" title="本轮改动的文件">${ic('diff', '', 'width:13px;height:13px')}${D.changes.length}</button>`}
      <button class="ib" data-a="newMenu" title="新建对话">${ic('plus')}</button><button class="ib" title="收起对话列" data-a="toast" data-msg="演示：收起为 36px 竖条（沿用现有）">${ic('collapse')}</button>${hist}${newMenu}`;
  });
  P.act.hist = () => { S().hist = !P.prev.hist; S().histQ = ''; P.render('head'); const q = document.getElementById('histQ'); if (q) q.focus(); };
  P.act.newMenu = () => { S().newMenu = !P.prev.newMenu; P.render('head'); };
  P.act.histTab = el => { S().histTab = el.dataset.v; P.render('head'); };
  P.inp.histQ = el => { S().histQ = el.value; document.getElementById('histList').innerHTML = histList(); };
  P.act.rename = el => {
    S().renaming = el.dataset.id; P.render('head');
    const i = document.getElementById('renameIn'); i.focus(); i.select();
  };
  const saveRename = () => {
    const i = document.getElementById('renameIn');
    if (!i) return;
    if (i.value.trim()) S().titles[i.dataset.id] = i.value.trim();
    S().renaming = null; P.render('head');
  };
  document.addEventListener('keydown', e => {
    if (e.target.id === 'renameIn' && e.key === 'Enter') saveRename();
    if (e.target.id === 'renameIn' && e.key === 'Escape') { S().renaming = null; P.render('head'); }
  });
  document.addEventListener('focusout', e => { if (e.target.id === 'renameIn') setTimeout(saveRename, 0); });
  P.act.archive = el => {
    const s = S();
    const h = D.history.find(x => x.id === el.dataset.id);
    if (s.histTab === 'archived') { h.archived = false; s.archived[h.id] = false; P.toast('已取消归档'); }
    else if (h.id === curId()) { P.toast('先结束这个对话再归档：进行中的对话不能直接归档'); return; }
    else { s.archived[h.id] = true; P.toast(`已归档「${titleOf(h)}」，可在「已归档」里找回`); }
    P.render('head');
  };
  P.act.switchChat = el => {
    const h = D.history.find(x => x.id === el.dataset.id);
    h.unread = false;
    S().hist = false;
    if (h.id === curId()) { P.render('head'); return; }
    if (h.engine === 'claude' || h.engine === 'opencode') {
      if (h.engine !== S().engine) { P.act.engine({ dataset: { v: h.engine } }); return; }
    }
    P.toast(`演示：切换到「${titleOf(h)}」`); P.render('head');
  };

  // —— 横幅 ——
  P.part('banner', 'cbanner', () => {
    const s = S();
    if (s.child) return `<div class="cbreak info">${ic('info')}<span class="grow">这是 @explorer 的子会话，由主会话驱动，只能查看。</span><button class="btn sm" data-a="childBack">返回主会话</button></div>`;
    if (s.legacy === 'old') return `<div class="cbreak info">${ic('info')}<span class="grow">此对话由旧版本创建，分叉 / 回退不可用；其他功能照常。</span></div>`;
    if (s.legacy === 'reopen') return `<div class="cbreak warn">${ic('refresh')}<span class="grow">这个对话在设备更新前就开始了，重新打开后才能用排队、问题卡等新功能。对话记录不受影响。</span><button class="btn sm" data-a="reopen">重新打开</button></div>`;
    if (s.rewound) return `<div class="cbreak warn">${ic('undo')}<span class="grow">已回退到这条消息之前，文件也已恢复。继续发送会永久丢弃灰色部分。</span><button class="btn sm" data-a="redo">${ic('redo')}恢复</button></div>`;
    return '';
  });
  P.act.reopen = () => {
    P.toast('正在重新打开…');
    setTimeout(() => {
      const s = S();
      s.legacy = null;
      s.extra.push({ k: 'notice', id: 'ro' + Date.now(), tone: 'ok', html: '已重新打开，新功能可以用了。' });
      P.render('banner', 'flow'); setTimeout(P.scrollBottom, 0);
    }, 900);
  };
  P.act.redo = () => { S().rewound = null; document.getElementById('ta').value = ''; P.syncComposer(); P.render('flow', 'banner'); P.toast('已恢复撤销的内容（/redo）'); };
  P.act.childOpen = () => { S().child = true; P.render(); P.syncComposer(); };
  P.act.childBack = () => { S().child = false; P.render(); P.syncComposer(); setTimeout(P.scrollBottom, 0); };

  // —— 抽屉 ——
  function filesSheet() {
    const s = S();
    const scope = s.fileScope || 'turn';
    return `<div class="cseg" style="justify-self:start"><button class="${scope === 'turn' ? 'on' : ''}" data-a="fileScope" data-v="turn">本轮</button><button class="${scope === 'all' ? 'on' : ''}" data-a="fileScope" data-v="all">整个对话</button></div>
      <div class="ccard-note">对比基准是${scope === 'turn' ? '这一轮开始前' : '对话开始前'}的文件内容，只含 AI 改的部分，不等于 git 的未提交改动。</div>
      ${D.changes.map(c => `<button class="crow" style="text-align:left;width:100%" data-a="openDiff" data-path="${esc(c.path)}">${ic('file')}
        <span class="l"><span class="p">${esc(c.path.split('/').pop())}</span><small>${esc(c.path)}</small></span>${c.created ? '<span class="ckind">新文件</span>' : ''}
        <span class="cdiff-stat"><span class="add">+${c.add}</span><span class="del">-${c.del}</span></span>${ic('chev', 'chev')}</button>`).join('')}
      <div><button class="btn sm" data-a="openDiff" data-path="${esc(D.changes[0].path)}">${ic('out')}全部在编辑器打开</button></div>`;
  }
  function mcpSheet() {
    const tone = { ok: ['dot', '已连接'], fail: ['dot err', '连接失败'], off: ['dot off', '本对话已断开'], wait: ['spin', '连接中'] };
    return D.mcp.map((m, i) => {
      const [cls, label] = tone[m.state];
      const btn = m.state === 'ok' ? `<button class="btn sm" data-a="mcp" data-i="${i}" data-v="off">本对话断开</button>`
        : m.state === 'wait' ? '' : `<button class="btn sm" data-a="mcp" data-i="${i}" data-v="ok">${m.state === 'fail' ? '重试连接' : '重新连接'}</button>`;
      return `<div class="crow">${cls === 'spin' ? '<span class="spin"></span>' : `<span class="${cls}"></span>`}<span class="l"><b>${m.name}</b> <span class="muted small">· ${label}${m.state === 'ok' ? ` · ${m.tools} 个工具` : ''}</span>
        ${m.state === 'fail' ? `<small style="color:var(--err)">${esc(m.note)}</small>` : ''}</span>${btn}</div>`;
    }).join('') + `<div class="ccard-note">断开只影响这个对话，不改配置。添加服务、修改地址或密钥请到 <button class="clink" data-a="toast" data-msg="演示：打开 Agent 配置 › MCP 服务">Agent 配置 › MCP 服务</button>。</div>`;
  }
  function skillsSheet() {
    return D.skills.map(k => `<div class="crow">${ic('puzzle')}<span class="l"><b>${k.name}</b><small>${esc(k.desc)}</small></span><span class="ckind">${k.src}</span></div>`).join('') +
      '<div class="ccard-note">这里只读。新增、停用或按设备覆盖请到 Agent 配置 › Skills。在输入框里输入 <kbd>/</kbd> 也能直接调用。</div>';
  }
  P.part('sheet', 'csheet', () => {
    const s = S();
    if (!s.sheet) return '';
    const title = { files: `本轮改动 · ${D.changes.length} 个文件`, mcp: 'MCP 服务 · 本对话', skills: 'Skills（只读）' }[s.sheet];
    const body = { files: filesSheet, mcp: mcpSheet, skills: skillsSheet }[s.sheet]();
    return `<div class="csheet" role="dialog" aria-label="${title}"><div class="csheet-h">${ic(s.sheet === 'files' ? 'diff' : s.sheet === 'mcp' ? 'plug' : 'puzzle')}<span class="grow">${title}</span>
      <button class="ib" data-a="sheetClose" title="关闭（Esc）">${ic('x')}</button></div><div class="csheet-b">${body}</div></div>`;
  });
  P.act.sheet = el => P.set({ sheet: el.dataset.v }, 'sheet');
  P.act.sheetClose = () => P.set({ sheet: null }, 'sheet');
  P.act.fileScope = el => P.set({ fileScope: el.dataset.v }, 'sheet');
  P.act.mcp = el => {
    const m = D.mcp[Number(el.dataset.i)];
    const to = el.dataset.v;
    if (to === 'off') { m.state = 'off'; P.render('sheet'); return; }
    m.state = 'wait'; P.render('sheet');
    setTimeout(() => { m.state = 'ok'; P.render('sheet'); }, 1000);
  };

  // —— 编辑器联动（右侧，示意）——
  const CODE = D.code.concat(['', '/** 会话剩余有效时间（毫秒）。 */', 'export function remaining(s: Session): number {', '  return Math.max(0, s.expiresAt - Date.now())', '}', '',
    'export function isExpired(s: Session | null): boolean {', '  return s === null || remaining(s) === 0', '}', '', '// 刷新失败时的兜底在 refresh.ts', 'export {}']);
  P.part('tree', 'tree', () => {
    const rows = [['folder', 'packages', ''], ['folder', 'web/src', 'd2'], ['folder', 'auth', 'd3'], ['file', 'session.ts', 'd3', 'M'], ['file', 'refresh.ts', 'd3', 'M'], ['file', 'session.test.ts', 'd3', 'A'], ['folder', 'pages', 'd3'], ['folder', 'docs', ''], ['file', 'AGENTS.md', '']];
    return rows.map(([i, n, d, g]) => `<div class="r ${d}${n === 'session.ts' ? ' on' : ''}">${ic(i, '', 'width:14px;height:14px;color:var(--muted)')}${n}${g ? `<em>${g}</em>` : ''}</div>`).join('');
  });
  P.part('editor', 'editor', () => {
    const s = S();
    const diff = s.editorView === 'diff';
    const name = (s.diffPath || 'session.ts').split('/').pop();
    const tabs = `<div class="ed-tabs"><button class="ed-tab${diff ? '' : ' on'}" data-a="edView" data-v="code">${ic('file', '', 'width:13px;height:13px')}session.ts</button>
      ${s.diffPath ? `<button class="ed-tab${diff ? ' on' : ''}" data-a="edView" data-v="diff">${ic('diff', '', 'width:13px;height:13px')}${esc(name)} · 本轮改动</button>` : ''}</div>`;
    if (diff) {
      return `${tabs}<div class="ed-path">${esc(s.diffPath)}<span class="grow"></span>对比基准：本轮开始前</div><div class="code">${D.proposal.lines.map(l =>
        `<div class="ln ${l[0] === 'add' ? 'add' : l[0] === 'del' ? 'del' : ''}"><i>${l[2] || l[1]}</i>${esc((l[0] === 'add' ? '+ ' : l[0] === 'del' ? '- ' : '  ') + l[3])}</div>`).join('')}</div>`;
    }
    return `${tabs}<div class="ed-path">packages/web/src/auth/session.ts<span class="grow"></span>
      <button class="btn sm" data-a="edSel">${s.ctxSel ? '取消选区' : '选中第 12–30 行'}</button></div>
      <div class="code">${CODE.map((t, i) => `<div class="ln${s.ctxSel && i + 1 >= 12 && i + 1 <= 30 ? ' sel' : ''}"><i>${i + 1}</i>${esc(t) || ' '}</div>`).join('')}</div>`;
  });
  P.act.edView = el => P.set({ editorView: el.dataset.v }, 'editor');
  P.act.edSel = () => P.set({ ctxSel: !S().ctxSel }, 'editor', 'attach');
  P.act.openDiff = el => { P.set({ diffPath: el.dataset.path, editorView: 'diff', sheet: null }, 'editor', 'sheet'); P.toast('已在编辑器打开本轮精确对比'); };
})();

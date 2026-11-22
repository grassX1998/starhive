/* chat-parity 原型 · 停靠区：待办条 + 交互卡（问题 / 提案审阅 / 计划审阅 / 权限） */
(function () {
  const P = window.P;
  const { ic, esc, D } = P;
  const S = () => P.S;

  // —— 待办条 ——
  function todoBar() {
    const s = S();
    if (s.empty || s.child) return '';
    const list = D.todos[s.engine];
    const done = list.filter(t => t.s === 'done').length;
    const now = list.find(t => t.s === 'now');
    return `<div class="ctodo"><button class="ctodo-h" data-a="todo">${ic('list')}<b>待办 ${done}/${list.length}</b>
      <span class="grow muted" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${now ? '正在：' + esc(now.t) : '全部完成'}</span>
      <span class="cprog"><i style="width:${(done / list.length) * 100}%"></i></span>${ic('chev', s.todoOpen ? 'chev open' : 'chev')}</button>
      ${s.todoOpen ? `<ul>${list.map(t => `<li class="${t.s === 'done' ? 'done' : t.s === 'now' ? 'now' : ''}">${t.s === 'done' ? ic('check', '', 'color:var(--ok)') : t.s === 'now' ? '<span class="spin"></span>' : '<span class="dot off"></span>'}${esc(t.t)}</li>`).join('')}</ul>` : ''}</div>`;
  }
  P.act.todo = () => P.set({ todoOpen: !S().todoOpen }, 'dock');

  // —— 问题卡 ——
  const answered = i => {
    const q = S().q;
    const a = q.ans[i];
    return (Array.isArray(a) ? a.length > 0 : !!a) || (q.otherOn && q.otherOn[i] && (q.other[i] || '').trim() !== '');
  };
  function questionCard() {
    const s = S();
    const q = s.q;
    q.otherOn = q.otherOn || {};
    const qs = D.questions;
    const cur = qs[q.i];
    const left = qs.filter((_, i) => !answered(i)).length;
    const sel = lab => (cur.multi ? (q.ans[q.i] || []).includes(lab) : q.ans[q.i] === lab);
    const opts = cur.options.map((o, j) => `<button class="copt${sel(o.label) ? ' on' : ''}" data-a="qPick" data-j="${j}">
      <span class="bx ${cur.multi ? 'c' : 'r'}">${sel(o.label) ? ic('check') : ''}</span><span class="grow"><b>${esc(o.label)}</b><small>${esc(o.desc)}</small></span></button>`).join('');
    const oOn = q.otherOn[q.i];
    const other = `<div class="copt${oOn ? ' on' : ''}" data-a="qOther" role="button" tabindex="0"><span class="bx ${cur.multi ? 'c' : 'r'}">${oOn ? ic('check') : ''}</span>
      <span class="grow"><b>其他</b><small>自己写答案</small>${oOn ? `<input id="qOtherIn" data-in="qOther" value="${esc(q.other[q.i] || '')}" placeholder="写下你的想法">` : ''}</span></div>`;
    const last = q.i === qs.length - 1;
    return `<div class="ccard" role="region" aria-label="问题">
      <div class="ccard-h">${ic('q')}<b>${P.label[s.engine]} 有 ${qs.length} 个问题想确认</b><span class="grow"></span><span class="faint small">${qs.length - left}/${qs.length}</span></div>
      <div class="cqtabs">${qs.map((x, i) => `<button class="cqtab${i === q.i ? ' on' : ''}${answered(i) ? ' done' : ''}" data-a="qTab" data-i="${i}">${answered(i) ? ic('check', '', 'width:12px;height:12px') : i + 1} ${esc(x.header)}</button>`).join('')}</div>
      <div><div class="cq">${esc(cur.q)}</div><div class="ccard-note">${cur.multi ? '可多选' : '选一项'}</div></div>
      <div class="copts">${opts}${other}</div>
      <div class="ccard-acts"><button class="btn sm ghost" data-a="qCancel" title="不回答，让 AI 自己判断">跳过，不回答</button><span class="grow"></span>
        ${q.i > 0 ? '<button class="btn sm" data-a="qStep" data-d="-1">上一题</button>' : ''}
        ${last ? '' : '<button class="btn sm" data-a="qStep" data-d="1">下一题</button>'}
        <button class="btn sm pri" id="qSubmit" data-a="qSubmit"${left ? ' disabled' : ''}>提交回答</button></div>
      <div class="ccard-note" id="qLeft">${left ? `还差 ${left} 题；切换问题不会丢失已选内容` : '都答好了，可以提交'}</div></div>`;
  }
  const refreshQ = () => {
    const left = D.questions.filter((_, i) => !answered(i)).length;
    const b = document.getElementById('qSubmit'); if (b) b.disabled = left > 0;
    const n = document.getElementById('qLeft'); if (n) n.textContent = left ? `还差 ${left} 题；切换问题不会丢失已选内容` : '都答好了，可以提交';
    document.querySelectorAll('.cqtab').forEach((t, i) => t.classList.toggle('done', answered(i)));
  };
  P.act.qTab = el => { S().q.i = Number(el.dataset.i); P.render('dock'); };
  P.act.qStep = el => { S().q.i += Number(el.dataset.d); P.render('dock'); };
  P.act.qPick = el => {
    const q = S().q;
    const cur = D.questions[q.i];
    const lab = cur.options[Number(el.dataset.j)].label;
    if (cur.multi) {
      const a = q.ans[q.i] || [];
      q.ans[q.i] = a.includes(lab) ? a.filter(x => x !== lab) : a.concat(lab);
    } else {
      q.ans[q.i] = lab; q.otherOn[q.i] = false;
      if (q.i < D.questions.length - 1) setTimeout(() => { q.i += 1; P.render('dock'); }, 180);
    }
    P.render('dock');
  };
  P.act.qOther = (el, e) => {
    if (e.target.tagName === 'INPUT') return;
    const q = S().q;
    q.otherOn[q.i] = !q.otherOn[q.i];
    if (q.otherOn[q.i] && !D.questions[q.i].multi) q.ans[q.i] = null;
    P.render('dock');
    const inp = document.getElementById('qOtherIn'); if (inp) inp.focus();
  };
  P.inp.qOther = el => { const q = S().q; q.other[q.i] = el.value; refreshQ(); };
  P.act.qSubmit = () => {
    const s = S();
    const q = s.q;
    const pairs = D.questions.map((x, i) => {
      const a = q.ans[i];
      const parts = (Array.isArray(a) ? a : a ? [a] : []).concat(q.otherOn[i] && q.other[i] ? ['其他：' + q.other[i]] : []);
      return [x.header, parts.join('、')];
    });
    s.extra.push({ k: 'answered', id: 'qa' + Date.now(), title: `你回答了 ${pairs.length} 个问题`, pairs });
    s.extra.push({ k: 'md', id: 'qr' + Date.now(), html: '<p>收到。按你的选择处理：先修登录页和注册页，失败时指数退避重试 3 次。</p>' });
    s.card = null;
    P.render('flow', 'dock'); setTimeout(P.scrollBottom, 0);
  };
  P.act.qCancel = () => {
    const s = S();
    s.extra.push({ k: 'notice', id: 'qc' + Date.now(), tone: '', html: `你跳过了这些问题，${P.label[s.engine]} 会按自己的判断继续。` });
    s.card = null; P.render('flow', 'dock'); setTimeout(P.scrollBottom, 0);
  };

  // —— 执行前提案审阅（Claude「修改前询问」下的 Edit / Write）——
  function proposalCard() {
    const s = S();
    const pr = D.proposal;
    const st = s.prop.st;
    const all = s.open.prop;
    const lines = pr.lines.slice(0, all ? pr.lines.length : 12)
      .map(l => `<div class="cdl ${l[0]}"><i>${l[0] === 'del' ? l[1] : l[2] || l[1]}</i>${esc((l[0] === 'add' ? '+' : l[0] === 'del' ? '-' : ' ') + l[3])}</div>`).join('');
    const rest = pr.lines.length - 12;
    let tail;
    if (st === 'reject') {
      tail = `<textarea id="propWhy" placeholder="告诉 Claude 为什么不行、希望怎么改（可选）"></textarea>
        <div class="ccard-acts"><button class="btn sm" data-a="prop" data-v="pending">返回</button><span class="grow"></span><button class="btn sm" data-a="prop" data-v="rejectOnly">只拒绝</button><button class="btn sm pri" data-a="prop" data-v="rejectSend">拒绝并告诉 Claude</button></div>`;
    } else if (st === 'edit') {
      tail = `<textarea class="mono" style="min-height:120px;font-size:11.5px">${esc(pr.lines.filter(l => l[0] !== 'del' && l[0] !== 'meta').map(l => l[3]).join('\n'))}</textarea>
        <div class="ccard-note">实现时在右侧编辑器打开可编辑的对比视图；保存后按你改过的内容写入，Claude 会收到「用户修改后接受」及最终内容。</div>
        <div class="ccard-acts"><button class="btn sm" data-a="prop" data-v="pending">取消</button><span class="grow"></span><button class="btn sm pri" data-a="prop" data-v="editAccept">保存并接受</button></div>`;
    } else {
      tail = `<div class="ccard-acts"><button class="btn sm pri" data-a="prop" data-v="accept"${st === 'stale' ? ' disabled title="先重新载入对比"' : ''}>${ic('check')}接受</button>
        <button class="btn sm" data-a="prop" data-v="edit"${st === 'stale' ? ' disabled' : ''}>${ic('pencil')}编辑后接受</button>
        <button class="btn sm" data-a="prop" data-v="reject">拒绝…</button><span class="grow"></span>
        <button class="clink" data-a="openDiff" data-path="${esc(pr.path)}">在编辑器对比全文</button></div>`;
    }
    return `<div class="ccard" role="region" aria-label="修改提案">
      <div class="ccard-h">${ic('pencil')}<b>Claude 想修改</b><span class="mono" title="${esc(pr.path)}">${esc(pr.path.split('/').pop())}</span>
        <span class="cdiff-stat"><span class="add">+${pr.add}</span><span class="del">-${pr.del}</span></span><span class="grow"></span><span class="ctagw" style="color:var(--muted)">修改前询问</span></div>
      <div class="ccard-why">目的：${esc(pr.why)}</div>
      ${st === 'stale' ? `<div class="cnotice warn">${ic('warn')} 这个文件在提案生成后被改过（编辑器里第 21 行有未保存的修改）。下面的对比已过期，请重新审阅。<button class="btn sm" data-a="prop" data-v="reload">重新载入对比</button></div>` : ''}
      ${s.prop.reloaded ? '<div class="cnotice ok">已按文件最新内容重新生成对比。</div>' : ''}
      <div class="cdiff"><div class="cdiff-body" style="border-top:0"><pre style="max-height:${all ? 320 : 220}px">${lines}</pre>
        ${rest > 0 ? `<button class="cdiff-more" data-a="propMore">${all ? '收起' : `展开其余 ${rest} 行`}</button>` : ''}
        <button class="cdiff-more" data-a="toast" data-msg="演示：按需加载完整文件对比（大文件不随提案下发，点开才取全文）">完整文件还有 ${pr.more} 处上下文，点此加载</button></div></div>
      ${tail}</div>`;
  }
  P.act.propMore = () => { S().open.prop = !S().open.prop; P.render('dock'); };
  P.act.toast = el => P.toast(el.dataset.msg);
  P.act.prop = el => {
    const s = S();
    const v = el.dataset.v;
    const done = (tone, html) => {
      s.extra.push({ k: 'notice', id: 'pr' + Date.now(), tone, html });
      if (v === 'accept' || v === 'editAccept') s.extra.push({ k: 'diff', id: 'pd' + Date.now(), path: D.proposal.path, add: D.proposal.add, del: D.proposal.del, secs: 0.1 });
      s.card = null; s.prop = { st: 'pending' };
      P.render('flow', 'dock'); setTimeout(P.scrollBottom, 0);
    };
    if (v === 'reload') { s.prop = { st: 'pending', reloaded: true }; P.render('dock'); return; }
    if (v === 'pending' || v === 'reject' || v === 'edit') { s.prop.st = v; P.render('dock'); return; }
    if (v === 'accept') done('ok', '你接受了这处修改。');
    if (v === 'editAccept') done('ok', '你修改后接受了这处修改，Claude 已收到最终内容。');
    const why = (document.getElementById('propWhy') || {}).value || '';
    if (v === 'rejectOnly') done('', '你拒绝了这处修改。');
    if (v === 'rejectSend') done('', `你拒绝了这处修改，并告诉 Claude：${esc(why || '（未填写）')}`);
  };

  // —— 计划审阅（Claude「只做计划」）——
  function planHtml() {
    let html = '';
    let inList = false;
    for (const line of D.plan) {
      const inline = esc(line).replace(/`([^`]+)`/g, '<code>$1</code>');
      const li = /^\d+\. (.*)$/.exec(line);
      if (li && !inList) { html += '<ol>'; inList = true; }
      if (!li && inList) { html += '</ol>'; inList = false; }
      if (line.startsWith('### ')) html += `<h3>${inline.slice(4)}</h3>`;
      else if (li) html += `<li>${inline.replace(/^\d+\. /, '')}</li>`;
      else html += `<p>${inline}</p>`;
    }
    if (inList) html += '</ol>';
    for (const a of S().plan.annos) html = html.replace(esc(a.quote), `<mark title="${esc(a.note)}">${esc(a.quote)}</mark>`);
    return html;
  }
  function planCard() {
    const pl = S().plan;
    const annos = pl.annos.length ? `<div class="cannos">${pl.annos.map((a, i) => `<div class="canno">${ic('pencil', '', 'width:12px;height:12px;margin-top:2px')}<span class="grow"><q>${esc(a.quote)}</q>${esc(a.note)}</span><button class="ib" style="width:18px;height:18px" data-a="annoDel" data-i="${i}" title="删除批注">${ic('x')}</button></div>`).join('')}</div>` : '';
    const fab = pl.sel && !pl.editing ? `<button class="btn sm pri canno-fab" style="top:${pl.sel.y}px;left:${pl.sel.x}px" data-a="annoStart" data-keep>${ic('pencil')}添加批注</button>` : '';
    const box = pl.editing ? `<div class="canno-box" style="top:${pl.sel.y}px;left:${Math.min(pl.sel.x, 80)}px" data-keep><q class="small muted">「${esc(pl.sel.text)}」</q>
      <textarea id="annoTa" class="cinline-ta" placeholder="这里要怎么改？"></textarea><div class="ccard-acts"><span class="grow"></span><button class="btn sm" data-a="annoCancel">取消</button><button class="btn sm pri" data-a="annoSave">保存批注</button></div></div>` : '';
    const execLabel = pl.exec === 'acceptEdits' ? '执行时自动接受编辑' : '执行时逐项询问';
    const menu = pl.menu ? `<div class="menu" style="bottom:34px;left:12px" data-keep>
      <button class="mi${pl.exec === 'acceptEdits' ? ' on' : ''}" data-a="planExec" data-v="acceptEdits">执行时自动接受编辑<small>推荐</small></button>
      <button class="mi${pl.exec === 'default' ? ' on' : ''}" data-a="planExec" data-v="default">执行时逐项询问</button></div>` : '';
    const tail = pl.st === 'revise'
      ? `<textarea id="planWhy" placeholder="还要改什么？"></textarea><div class="ccard-note">${pl.annos.length ? `${pl.annos.length} 条批注会和这段话一起发给 Claude。` : '也可以先在计划里选中文字添加批注。'}</div>
        <div class="ccard-acts"><button class="btn sm" data-a="planSt" data-v="review">返回</button><span class="grow"></span><button class="btn sm pri" data-a="planRevise">发送修改意见</button></div>`
      : `<div class="ccard-acts"><span class="split"><button class="btn sm pri" data-a="planApprove">${ic('check')}批准并执行</button><button class="btn sm pri" data-a="planMenu" title="执行方式">${ic('chev', 'chev dn')}</button></span>
        <span class="small muted">${execLabel}</span><span class="grow"></span><button class="btn sm" data-a="planSt" data-v="revise">要求修改${pl.annos.length ? `（${pl.annos.length} 条批注）` : ''}</button></div>`;
    return `<div class="ccard" role="region" aria-label="计划审阅" id="planCard">
      <div class="ccard-h">${ic('list')}<b>计划待审阅</b><span class="grow"></span><span class="ctagw" style="color:var(--anno)">只做计划</span></div>
      <div class="ccard-note">批准前 Claude 不会修改任何文件。选中计划里的文字可以添加批注。</div>
      <div class="cplan md" id="planBody">${planHtml()}</div>${annos}${tail}${fab}${box}${menu}</div>`;
  }
  document.addEventListener('mouseup', e => {
    const body = e.target.closest && e.target.closest('#planBody');
    if (!body) return;
    const text = String(window.getSelection()).trim();
    if (!text) return;
    const card = document.getElementById('planCard').getBoundingClientRect();
    const r = window.getSelection().getRangeAt(0).getBoundingClientRect();
    S().plan.sel = { text: text.slice(0, 120), x: Math.max(8, r.left - card.left), y: r.bottom - card.top + 4 };
    S().plan.editing = false;
    P.render('dock');
  });
  P.act.annoStart = () => { S().plan.editing = true; P.render('dock'); const t = document.getElementById('annoTa'); if (t) t.focus(); };
  P.act.annoCancel = () => { Object.assign(S().plan, { sel: null, editing: false }); P.render('dock'); };
  P.act.annoSave = () => {
    const pl = S().plan;
    pl.annos.push({ quote: pl.sel.text, note: document.getElementById('annoTa').value || '（未填写说明）' });
    Object.assign(pl, { sel: null, editing: false }); P.render('dock');
  };
  P.act.annoDel = el => { S().plan.annos.splice(Number(el.dataset.i), 1); P.render('dock'); };
  P.act.planMenu = () => { S().plan.menu = !S().plan.menu; P.render('dock'); };
  P.act.planExec = el => { Object.assign(S().plan, { exec: el.dataset.v, menu: false }); P.render('dock'); };
  P.act.planSt = el => { S().plan.st = el.dataset.v; P.render('dock'); };
  P.act.planApprove = () => {
    const s = S();
    s.mode = s.plan.exec;
    s.extra.push({ k: 'notice', id: 'pa' + Date.now(), tone: 'ok', html: `你批准了计划，模式已切到「${s.plan.exec === 'acceptEdits' ? '自动接受编辑' : '修改前询问'}」，Claude 开始执行。` });
    s.card = null; P.render('flow', 'dock', 'bar'); setTimeout(P.scrollBottom, 0);
  };
  P.act.planRevise = () => {
    const s = S();
    const why = document.getElementById('planWhy').value || '（未填写）';
    s.extra.push({ k: 'notice', id: 'pv' + Date.now(), tone: '', html: `你要求修改计划：${esc(why)}${s.plan.annos.length ? `（附 ${s.plan.annos.length} 条批注）` : ''}。Claude 会重新给出计划。` });
    s.card = null; P.render('flow', 'dock'); setTimeout(P.scrollBottom, 0);
  };

  // —— 权限卡 ——
  function permCard(high) {
    const s = S();
    const oc = s.engine === 'opencode';
    const who = P.label[s.engine];
    const modeName = (D.modes[s.engine].find(m => m.v === s.mode) || {}).label;
    const reject = s.perm.st === 'reject'
      ? `<textarea id="permWhy" placeholder="告诉 ${who} 应该怎么做（可选）"></textarea>
        <div class="ccard-acts"><button class="btn sm" data-a="permSt" data-v="ask">返回</button><span class="grow"></span><button class="btn sm pri" data-a="perm" data-v="rejectSend">拒绝并发送说明</button></div>
        ${oc ? '<div class="ccard-note">OpenCode 拒绝后本轮会停止，说明会作为下一条消息发给它。</div>' : ''}`
      : high
        ? `<div class="ccard-acts"><button class="btn sm pri" data-autofocus data-a="perm" data-v="reject">拒绝</button><button class="btn sm" data-a="perm" data-v="once">允许一次</button>
            <button class="clink" data-a="permSt" data-v="reject">拒绝并说明…</button></div><div class="ccard-note">这类请求不提供「本对话都允许」，每次都要单独确认。</div>`
        : `<div class="ccard-acts"><button class="btn sm pri" data-autofocus data-a="perm" data-v="once">允许一次</button>
            <button class="btn sm" data-a="perm" data-v="session">${oc ? '本会话总是允许' : '本对话都允许'} <span class="mono" style="opacity:.75">pnpm test*</span></button>
            <button class="btn sm" data-a="permSt" data-v="reject">拒绝…</button><span class="grow"></span><span class="faint small">+1 个待确认</span></div>`;
    return `<div class="ccard ${high ? 'high' : 'warn'}" role="region" aria-label="需要你的确认">
      <div class="ccard-h">${ic(high ? 'alert' : 'warn')}<b>需要你的确认</b><span class="ctagw">${high ? '高风险' : '运行命令'}</span></div>
      <div>${high ? `${who} 想删除一个项目外的目录` : `${who} 想运行测试，确认修复有效`}</div>
      <div class="ccard-why"><b>为什么要确认：</b>${high ? '命令会删除项目目录之外的文件，删除后无法恢复。无论当前模式如何都会询问。' : `当前模式是「${modeName}」，运行命令前需要你同意。`}</div>
      <pre class="ccard-pre">${high ? 'rm -rf ~/.cache/starhive/build' : 'pnpm test --filter web'}</pre>${reject}</div>`;
  }
  P.act.permSt = el => { S().perm.st = el.dataset.v; P.render('dock'); };
  P.act.perm = el => {
    const s = S();
    const v = el.dataset.v;
    const why = (document.getElementById('permWhy') || {}).value || '';
    const text = { once: '你允许了一次。', session: '你允许了本对话里所有 pnpm test 命令。', reject: '你拒绝了这个操作。', rejectSend: `你拒绝了这个操作，并说明：${esc(why || '（未填写）')}` }[v];
    s.extra.push({ k: 'notice', id: 'pm' + Date.now(), tone: v.startsWith('reject') ? '' : 'ok', html: text });
    if (s.engine === 'opencode' && v.startsWith('reject')) { s.running = false; s.extra.push({ k: 'notice', id: 'pz' + Date.now(), tone: 'warn', html: '已拒绝，本轮已停止' }); }
    s.card = null; s.perm = { st: 'ask' }; P.render('flow', 'dock', 'bar'); setTimeout(P.scrollBottom, 0);
  };

  P.part('dock', 'cdock', () => {
    const s = S();
    const c = s.card;
    const cardHtml = c === 'question' ? questionCard() : c === 'proposal' ? proposalCard() : c === 'plan' ? planCard() : c === 'perm' ? permCard(false) : c === 'permHigh' ? permCard(true) : '';
    return todoBar() + cardHtml;
  });
})();

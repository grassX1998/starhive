/** Scoped styles for the R1-injected topbar and starhive main panel; no CSS loader. */
export const shellStyles = `
.sh-topbar, .sh-panel, .sh-error-card {
  --sh-bg: #f7f8f6; --sh-panel: #ffffff; --sh-soft: #f0f3ef;
  --sh-line: #e0e6df; --sh-text: #25352e; --sh-muted: #68776d;
  --sh-accent: #24634d; --sh-accent-soft: #e7f0e9; --sh-focus: #2b7a5e;
  --sh-amber: #89601c; --sh-amber-soft: #f9f1de;
  color-scheme: light;
  color: var(--sh-text);
  font: 13px/1.55 'Avenir Next', 'PingFang SC', 'Microsoft YaHei', sans-serif;
  text-align: left; -webkit-font-smoothing: antialiased;
}
.sh-topbar *, .sh-topbar *::before, .sh-topbar *::after,
.sh-panel *, .sh-panel *::before, .sh-panel *::after,
.sh-error-card *, .sh-error-card *::before, .sh-error-card *::after { box-sizing: border-box; }
.sh-topbar h1, .sh-topbar h2, .sh-panel h1, .sh-panel h2, .sh-panel p,
.sh-error-card h2, .sh-error-card p { margin: 0; }
.sh-topbar button, .sh-topbar a, .sh-panel button, .sh-error-card button { font: inherit; color: inherit; }
.sh-topbar button, .sh-panel button, .sh-error-card button { cursor: pointer; }
.sh-topbar svg, .sh-panel svg, .sh-error-card svg { flex-shrink: 0; vertical-align: middle; }
.sh-topbar button:focus-visible, .sh-topbar a:focus-visible, .sh-panel button:focus-visible,
.sh-error-card button:focus-visible { outline: 2px solid var(--sh-focus); outline-offset: 3px; }

/* Topbar: the stock shell.overlay layer is absolute/inset:0 with pointer-events:none. */
.sh-topbar {
  position: absolute; inset: 0 0 auto 0; z-index: 30;
  display: flex; align-items: center; gap: 20px;
  height: 48px; padding: 0 18px;
  background: color-mix(in srgb, var(--sh-panel) 94%, transparent);
  border-bottom: 1px solid var(--sh-line);
  backdrop-filter: blur(10px);
}
.sh-brand { display: flex; align-items: center; gap: 9px; text-decoration: none; color: var(--sh-text); font-size: 18px; font-weight: 650; letter-spacing: -.5px; line-height: 1.05; }
.sh-brand-mark { display: grid; place-items: center; width: 30px; height: 32px; background: var(--sh-accent); color: #fff; border-radius: 10px 4px 10px 4px; }
.sh-brand-caption { display: block; font-size: 7px; font-weight: 500; letter-spacing: 2.4px; color: var(--sh-muted); margin-top: 4px; }
.sh-tabs { display: flex; align-self: stretch; gap: 2px; }
.sh-tab { position: relative; display: flex; align-items: center; gap: 6px; padding: 0 12px; border: 0; background: none; white-space: nowrap; color: var(--sh-muted); transition: background .15s, color .15s; }
.sh-tab:hover { background: var(--sh-soft); }
.sh-tab.is-current { color: var(--sh-accent); font-weight: 650; }
.sh-tab.is-current::after { content: ''; position: absolute; left: 12px; right: 12px; bottom: -1px; height: 3px; background: var(--sh-accent); border-radius: 3px 3px 0 0; }
.sh-topbar-status { margin-left: auto; display: inline-flex; align-items: center; gap: 6px; padding: 4px 8px; border: 1px solid var(--sh-line); border-radius: 5px; font-size: 10px; letter-spacing: .8px; color: var(--sh-muted); white-space: nowrap; }
.sh-topbar-status i { width: 5px; height: 5px; border-radius: 50%; background: var(--sh-accent); }
.sh-conv-switch { display: inline-flex; align-self: center; padding: 2px; border: 1px solid var(--sh-line); border-radius: 7px; background: var(--sh-soft); }
.sh-conv-switch button { padding: 4px 10px; border: 0; border-radius: 5px; background: none; color: var(--sh-muted); font-size: 11px; }
.sh-conv-switch button.is-current { background: var(--sh-panel); color: var(--sh-accent); font-weight: 600; box-shadow: 0 1px 2px #20382b14; }

/* Main panel: fills the stock keyed main outlet; top padding clears the overlay strip. */
.sh-panel { display: flex; flex-direction: column; height: 100%; min-height: 0; padding-top: 48px; background: var(--sh-bg); }
.sh-upper { flex: 1 1 65%; min-height: 0; overflow-y: auto; padding: 26px 32px 20px; background: var(--sh-panel); }
.sh-lower { flex: 0 0 35%; min-height: 150px; min-width: 0; overflow: hidden; border-top: 1px solid var(--sh-line); background: #0b1220; }

.sh-placeholder { max-width: 780px; margin: 0 auto; padding: 10px 0 24px; }
.sh-placeholder-eyebrow { color: var(--sh-muted); font-size: 10px; letter-spacing: 1.4px; text-transform: uppercase; }
.sh-placeholder h1 { margin: 8px 0 12px; font-size: 26px; font-weight: 600; letter-spacing: -.4px; }
.sh-placeholder-description { max-width: 640px; color: var(--sh-muted); font-size: 12px; line-height: 1.9; }
.sh-placeholder-list { display: grid; gap: 10px; margin: 26px 0 0; padding: 0; list-style: none; }
.sh-placeholder-item { display: flex; align-items: center; gap: 12px; padding: 14px 16px; border: 1px solid var(--sh-line); border-radius: 9px; background: var(--sh-panel); box-shadow: 0 2px 4px #20382b05; }
.sh-placeholder-icon { display: grid; place-items: center; width: 34px; height: 34px; flex-shrink: 0; border-radius: 9px; color: var(--sh-accent); background: var(--sh-accent-soft); }
.sh-placeholder-copy { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
.sh-placeholder-copy strong { font-size: 12px; font-weight: 550; }
.sh-placeholder-copy small { color: var(--sh-muted); font-size: 10px; }
.sh-placeholder-badge { margin-left: auto; flex-shrink: 0; padding: 2px 7px; border: 1px solid var(--sh-line); border-radius: 4px; color: var(--sh-muted); font-size: 9px; }
.sh-placeholder-note { display: flex; align-items: flex-start; gap: 7px; margin-top: 24px !important; color: var(--sh-muted); font-size: 10px; line-height: 1.8; }

.sh-terminal { height: 100%; padding: 14px 18px; color: #7dd3fc; font: 12px/1.7 ui-monospace, 'SFMono-Regular', Consolas, Menlo, monospace; }
.sh-terminal-line { margin: 0; }
.sh-terminal-prompt { color: #4ade80; margin-right: 6px; }
.sh-terminal-note { margin: 7px 0 0; color: #64748b; font-size: 10px; }

/* M3 web-term: header controls + xterm viewport */
.sh-term { display: flex; flex-direction: column; height: 100%; min-height: 0; color: #cbd5e1; }
.sh-term-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 7px; padding: 7px 10px; border-bottom: 1px solid #1e293b; background: #0f172a; font: 11px/1.4 'Avenir Next', 'PingFang SC', 'Microsoft YaHei', sans-serif; }
.sh-term-field { display: inline-flex; align-items: center; gap: 5px; color: #94a3b8; white-space: nowrap; }
.sh-term-field--grow { flex: 1 1 220px; min-width: 140px; }
.sh-term-field--grow input { flex: 1; min-width: 0; }
.sh-term-bar select, .sh-term-bar input { height: 24px; padding: 0 6px; border: 1px solid #334155; border-radius: 4px; background: #111c2e; color: #e2e8f0; font: inherit; }
.sh-term-bar button { height: 24px; padding: 0 10px; border: 1px solid #334155; border-radius: 4px; background: #1e293b; color: #cbd5e1; font: inherit; }
.sh-term-bar button:hover:not(:disabled) { border-color: #38bdf8; color: #e0f2fe; }
.sh-term-bar button:disabled { opacity: .45; cursor: not-allowed; }
.sh-term-bar button[data-tty-terminate] { border-color: #7f1d1d; color: #fca5a5; }
.sh-term-status { margin-left: auto; color: #64748b; white-space: nowrap; }
.sh-term-status[data-tty-status-text]::before { content: ''; display: inline-block; width: 6px; height: 6px; margin-right: 5px; border-radius: 50%; background: #64748b; }
.sh-term[data-tty-status="attached"] .sh-term-status[data-tty-status-text]::before { background: #22c55e; }
.sh-term[data-tty-status="error"] .sh-term-status[data-tty-status-text]::before { background: #ef4444; }
.sh-term-gap { padding: 2px 7px; border: 1px solid #78350f; border-radius: 4px; background: #451a03; color: #fbbf24; font-size: 10px; }
.sh-term-screen { flex: 1 1 auto; min-height: 0; padding: 6px 8px; overflow: hidden; }
.sh-term-screen .xterm { height: 100%; }
.sh-term-screen .xterm-viewport { overflow-y: auto; background: transparent !important; }
.sh-term-error { margin: 0; padding: 5px 10px; border-top: 1px solid #7f1d1d; background: #1f1013; color: #fca5a5; font: 11px/1.5 ui-monospace, 'SFMono-Regular', Consolas, Menlo, monospace; }

.sh-error-card { position: fixed; z-index: 40; top: 72px; left: 50%; transform: translateX(-50%); width: min(560px, calc(100vw - 32px)); padding: 22px 24px; border: 1px solid var(--sh-line); border-radius: 12px; background: var(--sh-panel); box-shadow: 0 18px 50px #0f172a2e; }
.sh-error-card h2 { margin: 10px 0 8px; font-size: 18px; }
.sh-error-card p { color: var(--sh-muted); font-size: 12px; line-height: 1.8; }
.sh-error-card pre { margin: 12px 0; padding: 10px 12px; overflow-wrap: anywhere; white-space: pre-wrap; border: 1px solid var(--sh-line); border-radius: 6px; background: var(--sh-bg); font-size: 11px; }
.sh-error-card button { padding: 6px 16px; border: 0; border-radius: 6px; background: var(--sh-accent); color: #fff; font-size: 12px; }

/* M1 conversation view */
.sh-conv { display: flex; flex-direction: column; gap: 12px; max-width: 980px; margin: 0 auto; }
.sh-conv-head, .sh-admin-head { display: flex; align-items: flex-end; justify-content: space-between; gap: 16px; }
.sh-conv-head h1, .sh-admin-head h1 { margin: 6px 0 0; font-size: 24px; font-weight: 600; letter-spacing: -.4px; }
.sh-conv-note { margin: -4px 0 0; color: var(--sh-muted); font-size: 10px; line-height: 1.7; }
.sh-field { display: flex; flex-direction: column; gap: 4px; color: var(--sh-muted); font-size: 10px; }
.sh-field-inline { min-width: 300px; }
.sh-field select, .sh-input {
  padding: 6px 9px; border: 1px solid var(--sh-line); border-radius: 6px;
  background: var(--sh-panel); color: var(--sh-text); font: inherit; font-size: 12px;
}
.sh-conv-meta { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; color: var(--sh-muted); font-size: 10px; }
.sh-conv-cursor { padding: 1px 6px; border: 1px solid var(--sh-line); border-radius: 4px; font-family: ui-monospace, monospace; }
.sh-link { padding: 0; border: 0; background: none; color: var(--sh-accent); font-size: 10px; }
.sh-link:disabled { color: var(--sh-muted); cursor: default; }
/* The stock factory owns the transcript; our composer owns control submission. */
.sh-conv-embed { position: relative; min-height: 240px; border: 1px solid var(--sh-line); border-radius: 10px; background: var(--sh-panel); overflow: hidden; }
.sh-conv-embed [data-conversation-region="composer"] { display: none; }
.sh-conv-empty { position: absolute; inset: auto 16px 16px 16px; margin: 0; color: var(--sh-muted); font-size: 10px; pointer-events: none; }
.sh-composer { display: flex; flex-direction: column; gap: 8px; padding: 12px; border: 1px solid var(--sh-line); border-radius: 10px; background: var(--sh-panel); }
.sh-composer-input { width: 100%; resize: vertical; padding: 9px 11px; border: 1px solid var(--sh-line); border-radius: 8px; background: var(--sh-bg); color: var(--sh-text); font: inherit; font-size: 12px; }
.sh-composer-foot { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.sh-composer-hint { color: var(--sh-muted); font-size: 10px; }
.sh-button { display: inline-flex; align-items: center; gap: 5px; padding: 5px 11px; border: 1px solid var(--sh-line); border-radius: 6px; background: var(--sh-panel); color: var(--sh-text); font-size: 11px; }
.sh-button:disabled { opacity: .55; cursor: default; }
.sh-button-primary { border-color: transparent; background: var(--sh-accent); color: #fff; }
.sh-notice { margin: 0; padding: 8px 11px; border-radius: 7px; background: var(--sh-accent-soft); color: var(--sh-accent); font-size: 11px; }
.sh-notice-error { background: var(--sh-amber-soft); color: var(--sh-amber); }

/* M1 admin view */
.sh-admin { display: flex; flex-direction: column; gap: 14px; max-width: 980px; margin: 0 auto; }
.sh-cards { display: grid; gap: 14px; grid-template-columns: repeat(auto-fit, minmax(340px, 1fr)); }
.sh-card { border: 1px solid var(--sh-line); border-radius: 10px; background: var(--sh-panel); padding: 13px 15px; box-shadow: 0 2px 4px #20382b05; }
.sh-card header { display: flex; align-items: center; gap: 8px; margin-bottom: 10px; color: var(--sh-accent); }
.sh-card h2 { font-size: 13px; font-weight: 600; color: var(--sh-text); }
.sh-count { margin-left: auto; padding: 1px 7px; border: 1px solid var(--sh-line); border-radius: 999px; color: var(--sh-muted); font-size: 9px; }
.sh-rows { display: grid; gap: 6px; margin: 0; padding: 0; list-style: none; }
.sh-row { display: flex; align-items: flex-start; gap: 9px; padding: 7px 8px; border-radius: 7px; background: var(--sh-soft); }
.sh-row-task { flex-wrap: wrap; }
.sh-row-main { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1; }
.sh-row-main strong { font-size: 11px; font-weight: 600; }
.sh-row-main small { color: var(--sh-muted); font-size: 9px; overflow-wrap: anywhere; }
.sh-row-main .sh-prompt { font-family: ui-monospace, monospace; color: var(--sh-text); opacity: .8; }
.sh-row-actions { display: flex; gap: 5px; flex-wrap: wrap; }
.sh-dot { width: 7px; height: 7px; margin-top: 5px; border-radius: 50%; background: #9aa7a0; flex-shrink: 0; }
.sh-dot-on { background: #2f9e63; box-shadow: 0 0 0 3px #2f9e6322; }
.sh-badge { padding: 1px 6px; border-radius: 4px; background: var(--sh-soft); color: var(--sh-muted); font-size: 9px; font-weight: 500; }
.sh-badge-ok, .sh-badge-succeeded { background: var(--sh-accent-soft); color: var(--sh-accent); }
.sh-badge-failed, .sh-badge-uncertain { background: var(--sh-amber-soft); color: var(--sh-amber); }
.sh-badge-running { background: #e3edf9; color: #2b5d8e; }
.sh-tag { padding: 0 4px; border: 1px solid var(--sh-line); border-radius: 3px; color: var(--sh-muted); font-size: 8px; font-weight: 500; }
.sh-empty { padding: 10px 4px; color: var(--sh-muted); font-size: 10px; }
.sh-command { display: flex; gap: 6px; margin-bottom: 10px; flex-wrap: wrap; }
.sh-command .sh-input { flex: 1; min-width: 110px; }

/* M4 admin management blocks: review / memory / vault */
.sh-admin-form { display: flex; flex-direction: column; gap: 8px; margin-bottom: 10px; padding: 9px; border: 1px dashed var(--sh-line); border-radius: 8px; background: var(--sh-bg); }
.sh-admin-form-row { display: flex; align-items: flex-end; gap: 8px; flex-wrap: wrap; }
.sh-admin-form-row .sh-field { flex: 1 1 170px; }
.sh-admin-form-row .sh-field .sh-input { width: 100%; }
.sh-admin-subrows { margin-top: 2px; }
.sh-admin-form .sh-button { align-self: flex-start; }

/* M2 todo view: subject groups + status segments + dispatch/task facts */
.sh-todo, .sh-scn { display: flex; flex-direction: column; gap: 14px; max-width: 980px; margin: 0 auto; }
.sh-todo-group { display: flex; flex-direction: column; gap: 8px; }
.sh-todo-segment { display: flex; flex-direction: column; gap: 5px; }
.sh-todo-segment-title { display: flex; align-items: center; gap: 7px; margin: 2px 0 0; color: var(--sh-muted); font-size: 10px; font-weight: 600; letter-spacing: .6px; }
.sh-todo-supplement { width: 100%; }
.sh-dispatch { display: flex; align-items: flex-end; gap: 6px; flex-wrap: wrap; width: 100%; padding: 7px 8px; border: 1px dashed var(--sh-line); border-radius: 7px; background: var(--sh-bg); }
.sh-dispatch .sh-field { flex: 0 1 170px; }
.sh-dispatch .sh-input { flex: 1; min-width: 160px; }
.sh-todo-tasks { width: 100%; margin-top: 3px; padding-top: 7px; border-top: 1px solid var(--sh-line); }
.sh-todo-tasks-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 5px; color: var(--sh-muted); font-size: 10px; }
.sh-task-detail { display: flex; flex-direction: column; gap: 3px; width: 100%; margin-top: 4px; padding: 6px 8px; border-radius: 6px; background: var(--sh-panel); }
.sh-task-detail > small { color: var(--sh-muted); font-size: 9px; font-weight: 600; }
.sh-timeline { display: grid; gap: 2px; margin: 0 0 4px; padding: 0; list-style: none; color: var(--sh-muted); font: 9px/1.6 ui-monospace, 'SFMono-Regular', Consolas, Menlo, monospace; overflow-wrap: anywhere; }
.sh-scn-meta { margin: 0 0 8px; color: var(--sh-muted); font-size: 9px; overflow-wrap: anywhere; }
.sh-badge-todo-proposed { background: #e3edf9; color: #2b5d8e; }
.sh-badge-todo-accepted { background: var(--sh-accent-soft); color: var(--sh-accent); }
.sh-badge-todo-deferred { background: var(--sh-amber-soft); color: var(--sh-amber); }
.sh-badge-todo-rejected, .sh-badge-todo-dismissed { background: var(--sh-soft); color: var(--sh-muted); }

@media (prefers-color-scheme: dark) {
  .sh-badge-running { background: #24354a; color: #9cc7f0; }
  .sh-dot-on { background: #5cc08a; }
}

@media (prefers-color-scheme: dark) {
  .sh-topbar, .sh-panel, .sh-error-card { color-scheme: dark; --sh-bg: #171d1a; --sh-panel: #1d2520; --sh-soft: #252e28; --sh-line: #354139; --sh-text: #e4ece6; --sh-muted: #a0b1a5; --sh-accent: #94c9ab; --sh-accent-soft: #293e31; --sh-focus: #b5e6c8; --sh-amber: #dfc083; --sh-amber-soft: #3b3424; }
  .sh-brand-mark, .sh-error-card button { color: #18251d; }
}

@media (max-width: 900px) {
  .sh-topbar { gap: 12px; padding: 0 12px; }
  .sh-brand { font-size: 16px; }
  .sh-tab { padding: 0 8px; }
  .sh-upper { padding: 22px 20px 16px; }
  .sh-topbar-status { display: none; }
}
@media (max-width: 620px) {
  .sh-brand-caption { display: none; }
  .sh-tab span { display: none; }
  .sh-tab { padding: 0 10px; }
  .sh-placeholder h1 { font-size: 21px; }
}
`

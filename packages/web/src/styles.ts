/** Scoped styles are injected once by the root; no CSS loader or remote fonts. */
export const shellStyles = `
.sh-root {
  --sh-bg: #f7f8f6; --sh-panel: #ffffff; --sh-soft: #f0f3ef;
  --sh-line: #e0e6df; --sh-text: #25352e; --sh-muted: #68776d;
  --sh-accent: #24634d; --sh-accent-soft: #e7f0e9; --sh-focus: #2b7a5e;
  --sh-amber: #89601c; --sh-amber-soft: #f9f1de;
  color-scheme: light;
  display: grid; grid-template-columns: 240px minmax(280px, 1fr) 300px;
  grid-template-rows: auto minmax(0, 1fr); width: 100%; height: 100dvh;
  min-height: 580px; overflow: auto; background: var(--sh-bg); color: var(--sh-text);
  font: 13px/1.55 'Avenir Next', 'PingFang SC', 'Microsoft YaHei', sans-serif;
  text-align: left; -webkit-font-smoothing: antialiased;
}
.sh-root *, .sh-root *::before, .sh-root *::after { box-sizing: border-box; }
.sh-root h1, .sh-root h2, .sh-root h3, .sh-root p { margin: 0; }
.sh-root button, .sh-root a { -webkit-tap-highlight-color: transparent; }
.sh-root button { font: inherit; color: inherit; cursor: pointer; }
.sh-root button:disabled { cursor: not-allowed; }
.sh-root button[aria-disabled="true"] { cursor: default; }
.sh-root button:focus-visible, .sh-root a:focus-visible, .sh-root main:focus-visible { outline: 2px solid var(--sh-focus); outline-offset: 4px; }
.sh-root svg { flex-shrink: 0; vertical-align: middle; }
.sh-topbar { grid-column: 1 / -1; display: flex; align-items: center; gap: 24px; padding: 0 24px; min-height: 82px; background: var(--sh-panel); border-bottom: 1px solid var(--sh-line); }
.sh-brand { width: 192px; flex-shrink: 0; display: flex; align-items: center; gap: 11px; text-decoration: none; color: var(--sh-text); font-size: 23px; font-weight: 650; letter-spacing: -.8px; line-height: 1.1; }
.sh-brand-mark { display: grid; place-items: center; width: 36px; height: 40px; background: var(--sh-accent); color: #fff; border-radius: 12px 4px 12px 4px; }
.sh-brand-caption { display: block; font-size: 8px; font-weight: 500; letter-spacing: 2.8px; color: var(--sh-muted); margin-top: 6px; }
.sh-tabs { display: flex; align-self: stretch; gap: 4px; }
.sh-tab { border: 0; background: none; position: relative; display: flex; align-items: center; gap: 7px; padding: 0 14px; white-space: nowrap; color: var(--sh-muted) !important; transition: background .15s; }
.sh-tab:hover { background: var(--sh-soft); }
.sh-tab.is-current { color: var(--sh-accent) !important; font-weight: 650; }
.sh-tab.is-current::after { content: ''; height: 3px; position: absolute; left: 14px; right: 14px; bottom: -1px; background: var(--sh-accent); border-radius: 3px 3px 0 0; }
.sh-status-group { margin-left: auto; display: flex; gap: 8px; flex-wrap: wrap; justify-content: flex-end; padding: 12px 0; }
.sh-status { display: flex; align-items: center; gap: 5px; padding: 5px 7px; border: 1px solid var(--sh-line); border-radius: 5px; font-size: 10px; white-space: nowrap; color: var(--sh-muted); }
.sh-status strong { font-weight: 500; color: var(--sh-text); margin-left: 3px; }
.sh-left { display: flex; flex-direction: column; min-height: 0; padding: 25px 16px 14px; border-right: 1px solid var(--sh-line); overflow-y: auto; }
.sh-section-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.sh-section-head h2 { display: flex; align-items: center; gap: 8px; font-size: 14px; font-weight: 650; }
.sh-count { font-size: 11px; font-variant-numeric: tabular-nums; color: var(--sh-muted); background: var(--sh-soft); padding: 2px 7px; border: 1px solid var(--sh-line); border-radius: 5px; }
.sh-search { display: flex; align-items: center; gap: 7px; color: var(--sh-muted); border: 1px solid var(--sh-line); background: var(--sh-panel); padding: 9px; border-radius: 7px; margin-top: 23px; font-size: 11px; }
.sh-small-tag { margin-left: auto; font-size: 9px; color: var(--sh-muted); font-weight: 400; }
.sh-new { display: flex; align-items: center; gap: 7px; border: 1px solid var(--sh-line); border-radius: 7px; background: transparent; padding: 10px; margin-top: 9px; font-size: 12px !important; }
.sh-eyebrow { color: var(--sh-muted); font-size: 10px; letter-spacing: 1.4px; }
.sh-list-label { margin: 25px 10px 9px !important; }
.sh-list-row { width: 100%; display: flex; align-items: center; gap: 9px; padding: 11px 9px; margin: 2px 0; text-align: left; border: 1px solid transparent; border-radius: 7px; background: transparent; }
.sh-list-row.is-selected { background: var(--sh-accent-soft); border-color: var(--sh-line); }
.sh-row-icon { display: grid; place-items: center; color: var(--sh-muted); }
.is-selected .sh-row-icon { color: var(--sh-accent); }
.sh-row-copy { min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.sh-row-copy strong { font-size: 12px; font-weight: 550; }
.sh-row-copy small { font-size: 10px; color: var(--sh-muted); }
.sh-selected-dot, .sh-preview-dot { width: 5px; height: 5px; background: var(--sh-accent); border-radius: 50%; flex-shrink: 0; }
.sh-selected-dot { margin-left: auto; }
.sh-left-note { display: flex; align-items: baseline; gap: 9px; margin-top: auto; padding: 40px 10px 24px; font-size: 11px; }
.sh-left-note strong { font-weight: 500; }
.sh-left-note p { margin-top: 6px; color: var(--sh-muted); line-height: 1.8; }
.sh-left-footer { display: flex; justify-content: space-between; border-top: 1px solid var(--sh-line); padding: 13px 6px 0; font-size: 9px; letter-spacing: 1.5px; color: var(--sh-muted); }
.sh-center { min-width: 0; min-height: 0; display: flex; flex-direction: column; background: var(--sh-panel); }
.sh-main-upper { flex: 1; min-height: 280px; display: flex; flex-direction: column; overflow-y: auto; padding: 25px 30px 16px; }
.sh-main-heading { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.sh-main-heading h1 { font-size: 19px; font-weight: 600; margin-top: 6px; letter-spacing: -.3px; }
.sh-preview-badge { border: 1px solid var(--sh-line); border-radius: 20px; padding: 4px 9px; font-size: 10px; color: var(--sh-muted); white-space: nowrap; }
.sh-empty-state { margin: auto; text-align: center; padding: 45px 8px; }
.sh-empty-symbol { width: 76px; height: 76px; display: grid; place-items: center; margin: 0 auto 24px; border: 1px solid var(--sh-line); border-radius: 24px 9px 24px 9px; color: var(--sh-accent); background: radial-gradient(circle at 20% 0%, var(--sh-panel), var(--sh-accent-soft)); box-shadow: 0 6px 20px #20382b06; }
.sh-empty-state h2 { font-size: clamp(21px, 2vw, 28px); letter-spacing: 1px; font-weight: 500; font-family: 'Iowan Old Style', 'Songti SC', 'Noto Serif CJK SC', serif; margin: 12px 0; }
.sh-empty-state > p:not(.sh-eyebrow) { font-size: 12px; color: var(--sh-muted); line-height: 1.9; }
.sh-empty-path { display: flex; align-items: center; justify-content: center; gap: 10px; margin-top: 26px; color: var(--sh-muted); font-size: 10px; }
.sh-empty-path span { display: flex; gap: 5px; align-items: center; }
.sh-empty-path i { width: 25px; height: 1px; background: var(--sh-line); }
.sh-composer { display: flex; align-items: center; justify-content: space-between; flex-shrink: 0; gap: 12px; padding: 13px; border: 1px solid var(--sh-line); border-radius: 10px; background: var(--sh-bg); color: var(--sh-muted); font-size: 12px; }
.sh-composer button { padding: 5px 14px; border: 1px solid var(--sh-line); border-radius: 5px; background: var(--sh-soft); color: var(--sh-muted); font-size: 11px; }
.sh-composer-note { text-align: center; font-size: 9px; margin-top: 9px !important; color: var(--sh-muted); }
.sh-main-lower { flex-shrink: 0; border-top: 1px solid var(--sh-line); background: var(--sh-bg); }
.sh-divider { height: 7px; display: flex; justify-content: center; align-items: center; }
.sh-divider span { height: 2px; width: 30px; background: var(--sh-line); border-radius: 2px; }
.sh-log-toggle { display: flex; justify-content: space-between; width: 100%; gap: 12px; padding: 9px 24px 13px; border: 0; background: transparent; text-align: left; }
.sh-log-title { display: flex; align-items: center; gap: 8px; font-size: 11px; font-weight: 550; }
.sh-log-toggle-end { display: flex; align-items: center; gap: 12px; color: var(--sh-muted); font-size: 9px; }
.sh-chevron-closed { transform: rotate(-90deg); }
.sh-log-content { border-top: 1px solid var(--sh-line); padding: 14px 24px 16px; }
.sh-logs { list-style: none; margin: 0; padding: 0; font: 10px/2.3 'SFMono-Regular', Consolas, 'PingFang SC', monospace; }
.sh-logs li { display: flex; gap: 12px; }
.sh-logs time { color: var(--sh-muted); }
.sh-log-level { color: var(--sh-accent); }
.sh-log-level.is-muted { color: var(--sh-muted); }
.sh-log-note { margin-top: 10px !important; color: var(--sh-muted); font-size: 9px; }
.sh-todo { border-left: 1px solid var(--sh-line); padding: 25px 20px; min-height: 0; overflow-y: auto; }
.sh-panel-description { margin-top: 8px !important; color: var(--sh-muted); font-size: 10px; }
.sh-filters { display: flex; flex-wrap: wrap; gap: 5px; padding: 20px 0; }
.sh-filters button { font-size: 10px; border: 1px solid var(--sh-line); border-radius: 5px; padding: 4px 8px; background: transparent; color: var(--sh-muted); }
.sh-filters .is-active { background: var(--sh-accent); border-color: var(--sh-accent); color: white; }
.sh-todo-list { display: grid; gap: 12px; }
.sh-todo-card { padding: 15px; background: var(--sh-panel); border: 1px solid var(--sh-line); border-radius: 9px; box-shadow: 0 2px 4px #20382b03; }
.sh-card-meta { display: flex; align-items: center; justify-content: space-between; gap: 6px; font-size: 9px; color: var(--sh-muted); }
.sh-card-meta > span:first-child { display: flex; gap: 4px; align-items: center; }
.sh-pending { padding: 2px 5px; color: var(--sh-amber); background: var(--sh-amber-soft); border-radius: 4px; }
.sh-todo-card h3 { font-size: 12px; font-weight: 600; margin-top: 17px; }
.sh-todo-card p { font-size: 11px; color: var(--sh-muted); margin-top: 7px; line-height: 1.85; }
.sh-card-source { display: flex; justify-content: space-between; margin-top: 18px; font-size: 9px; color: var(--sh-muted); }
.sh-decision-actions { display: flex; gap: 5px; margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--sh-line); }
.sh-decision-actions button { flex: 1; padding: 4px 0; background: var(--sh-bg); border: 1px solid var(--sh-line); border-radius: 4px; color: var(--sh-muted); font-size: 10px; }
.sh-decision-actions button:first-child { color: var(--sh-accent); background: var(--sh-accent-soft); }
.sh-todo-note { display: flex; gap: 8px; margin: 22px 4px 0 !important; color: var(--sh-muted); font-size: 10px; line-height: 1.9; }
.sh-error { grid-column: 1 / -1; grid-row: 1 / -1; align-self: center; justify-self: center; max-width: 580px; margin: 24px; padding: 36px; border: 1px solid var(--sh-line); border-radius: 14px; background: var(--sh-panel); }
.sh-error h1 { margin: 16px 0; font-size: 24px; }
.sh-error p { color: var(--sh-muted); }
.sh-error pre { white-space: pre-wrap; overflow-wrap: anywhere; padding: 16px; background: var(--sh-bg); border: 1px solid var(--sh-line); border-radius: 6px; font-size: 12px; }
.sh-error button { border: 0; border-radius: 6px; padding: 9px 22px; background: var(--sh-accent); color: white; }
@media (prefers-color-scheme: dark) {
  .sh-root { color-scheme: dark; --sh-bg: #171d1a; --sh-panel: #1d2520; --sh-soft: #252e28; --sh-line: #354139; --sh-text: #e4ece6; --sh-muted: #a0b1a5; --sh-accent: #94c9ab; --sh-accent-soft: #293e31; --sh-focus: #b5e6c8; --sh-amber: #dfc083; --sh-amber-soft: #3b3424; }
  .sh-brand-mark, .sh-filters .is-active, .sh-error button { color: #18251d; }
}
@media (max-width: 1240px) {
  .sh-topbar { flex-wrap: wrap; gap: 0 16px; padding-top: 14px; }
  .sh-tabs { min-height: 52px; }
  .sh-status-group { width: 100%; justify-content: flex-start; padding: 0 0 12px; }
}
@media (max-width: 1000px) {
  .sh-root { grid-template-columns: 210px minmax(260px, 1fr) 260px; }
  .sh-todo { padding: 22px 12px; }
  .sh-main-upper { padding: 22px 20px 14px; }
  .sh-preview-badge { display: none; }
}
@media (max-width: 760px) {
  .sh-root { height: auto; min-height: 100dvh; grid-template-columns: 180px minmax(0, 1fr); grid-template-rows: auto auto auto; overflow: visible; }
  .sh-topbar { padding: 16px 16px 0; gap: 12px; }
  .sh-brand { width: 100%; }
  .sh-tabs { width: 100%; gap: 0; min-height: 44px; }
  .sh-tab { padding: 0 9px; gap: 5px; flex: 1; justify-content: center; }
  .sh-status-group { gap: 5px; }
  .sh-left { padding: 22px 10px 14px; }
  .sh-left .sh-small-tag { display: none; }
  .sh-center { min-height: 650px; }
  .sh-todo { grid-column: 1 / -1; border-left: 0; border-top: 1px solid var(--sh-line); padding: 22px; }
  .sh-todo-list { grid-template-columns: 1fr 1fr; }
  .sh-log-toggle, .sh-log-content { padding-left: 14px; padding-right: 14px; }
  .sh-log-toggle-end > span { display: none; }
  .sh-logs li { flex-wrap: wrap; gap: 0 8px; margin-bottom: 7px; }
  .sh-logs li > span:last-child { flex-basis: 100%; }
}
@media (max-width: 480px) {
  .sh-root { grid-template-columns: minmax(0, 1fr); }
  .sh-left { border-right: 0; border-bottom: 1px solid var(--sh-line); padding: 18px; }
  .sh-left-note, .sh-left-footer { display: none; }
  .sh-list-label { margin-top: 14px !important; }
  .sh-center { min-height: 640px; }
  .sh-todo-list { grid-template-columns: 1fr; }
  .sh-tab { padding: 0 7px; font-size: 12px !important; }
  .sh-tab > svg { width: 14px; }
}
`;

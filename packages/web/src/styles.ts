/**
 * v3 neutral-grey styles (docs/design/v3-shell/DESIGN.md §2).
 *
 * One scoped stylesheet on document.head: the keyed panel, its rail/chats/
 * workspace, and the stock-slot hiding rules. No CSS loader; the light palette
 * follows #f5f5f6 / #ffffff / #e2e2e6 / #1f1f24 / #6c6c74 (contrast-checked in
 * scripts/v3-web-assert.mjs).
 */
export const shellStyles = `
.sh-shell, .sh-error-card {
  --sh-bg: #f5f5f6; --sh-panel: #fff; --sh-raised: #fff;
  --sh-soft: #f5f5f6; --sh-line: #e2e2e6; --sh-text: #1f1f24;
  --sh-muted: #6c6c74; --sh-active: #ededf0; --sh-active-line: #757580;
  --sh-focus: #3a3a40; --sh-send: #3a3a40; --sh-amber: #806019;
  color: var(--sh-text);
  font: 14px/1.65 system-ui, -apple-system, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif;
  text-align: left; -webkit-font-smoothing: antialiased;
}
.sh-shell *, .sh-shell *::before, .sh-shell *::after,
.sh-error-card *, .sh-error-card *::before, .sh-error-card *::after { box-sizing: border-box; }
.sh-shell h1, .sh-shell h2, .sh-shell h3, .sh-shell p,
.sh-error-card h2, .sh-error-card p { margin: 0; }
.sh-shell :where(button, input, textarea, select):not(:where(.sh-chat-embed *)),
.sh-error-card button { font: inherit; color: inherit; }
.sh-shell :where(button):not(:where(.sh-chat-embed *)),
.sh-error-card button { cursor: pointer; background: none; border: 1px solid transparent; border-radius: 6px; padding: 7px 10px; }
.sh-shell :where(button):not(:where(.sh-chat-embed *)):hover:not(:disabled) { background: #ededf0; }
.sh-shell :where(button, input, textarea, select):not(:where(.sh-chat-embed *)):focus-visible,
.sh-error-card button:focus-visible { outline: 2px solid var(--sh-focus); outline-offset: 3px; }
.sh-shell :where(button):not(:where(.sh-chat-embed *))[aria-pressed="true"],
.sh-shell :where(button):not(:where(.sh-chat-embed *))[aria-current="page"],
.sh-shell :where(button):not(:where(.sh-chat-embed *)).is-current { background: var(--sh-active); border-color: var(--sh-active-line); }
.sh-shell :where(button):not(:where(.sh-chat-embed *)):disabled { opacity: .35; cursor: not-allowed; }
.sh-shell svg, .sh-error-card svg { flex-shrink: 0; vertical-align: middle; }
.sh-shell [hidden] { display: none !important; }

/* Stock slots are hidden, never unregistered (DESIGN.md §6). */
[data-slot="sidebar"], [data-slot="rightbar"], [data-slot="shell.bottom"],
[data-rightbar-col], [data-shell-bottom] { display: none !important; }
[data-shell-overlay] { pointer-events: none; }
/*
 * On Linux the stock layout reserves a 56px collapsed sidebar rail. v3's own
 * rail is the only 56px column, so remove the stock grid track itself. The
 * frame is the first structural child of the layout root; no hashed classes or
 * localized aria-labels are used. Registrations stay untouched.
 */
#root > [data-slot="root"] > div:first-child {
  grid-template-columns: 0px minmax(0, 1fr) minmax(0, 0px) !important;
}

/* ------------------------------------------------------------------ shell */
.sh-shell {
  display: flex; height: 100dvh; min-height: 540px; min-width: 0;
  overflow: hidden; background: var(--sh-bg);
}
.sh-rail {
  position: relative; z-index: 20; width: 56px; flex: 0 0 56px;
  display: flex; flex-direction: column; gap: 6px; padding: 12px 6px;
  background: var(--sh-soft); border-right: 1px solid var(--sh-line);
}
.sh-rail-button { width: 42px; height: 42px; padding: 10px; display: grid; place-items: center; color: var(--sh-text); }
.sh-rail-settings { margin-top: auto; }
.sh-settings-menu {
  position: absolute; z-index: 40; left: 52px; bottom: 12px; width: 220px;
  padding: 10px; background: var(--sh-raised); border: 1px solid var(--sh-line);
  border-radius: 9px; box-shadow: 0 20px 60px #00000014;
}
.sh-settings-title { margin: 2px 4px 8px; color: var(--sh-muted); font-size: 11px; }
.sh-settings-menu button { display: flex; justify-content: space-between; width: 100%; text-align: left; font-size: 12px; }
.sh-settings-menu small { color: var(--sh-muted); font-size: 10px; }
.sh-work {
  flex: 1 1 auto; min-width: 0; min-height: 0; display: grid;
  grid-template-columns: minmax(260px, 25%) minmax(0, 1fr);
}

/* --------------------------------------------------------- chat (25%) */
.sh-chat {
  display: flex; flex-direction: column; min-width: 0; min-height: 0;
  border-right: 1px solid var(--sh-line); background: var(--sh-bg);
}
.sh-chat-head { position: relative; height: 76px; flex: 0 0 76px; padding: 12px; border-bottom: 1px solid var(--sh-line); }
.sh-session-head { display: flex; align-items: center; gap: 4px; }
.sh-session-head .sh-session-picker { flex: 1 1 auto; width: auto; }
.sh-session-picker { width: 100%; display: flex; align-items: center; gap: 10px; text-align: left; border: 0; padding: 4px; }
.sh-session-picker > span { min-width: 0; flex: 1; }
.sh-session-picker strong { display: block; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-weight: 550; }
.sh-session-picker small { display: block; font-size: 11px; color: var(--sh-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.sh-session-rename { flex: 0 0 auto; display: inline-flex; align-items: center; justify-content: center; width: 26px; height: 26px; padding: 0; border: 0; border-radius: 6px; color: var(--sh-muted); }
.sh-session-rename:hover { background: var(--sh-soft); color: var(--sh-text); }
.sh-session-rename-form { position: absolute; z-index: 20; inset: 10px; display: flex; align-items: center; padding: 0 10px; background: var(--sh-raised); border: 1px solid var(--sh-line); border-radius: 8px; }
.sh-session-rename-form input { width: 100%; border: 0; background: none; color: var(--sh-text); font: inherit; font-size: 14px; font-weight: 550; outline: none; }
.sh-session-history {
  position: absolute; z-index: 30; top: 68px; left: 10px; right: 10px;
  max-height: 65vh; overflow: auto; padding: 8px;
  background: var(--sh-raised); border: 1px solid var(--sh-line); border-radius: 9px;
  box-shadow: 0 20px 60px #00000014;
}
.sh-session-history > small { display: block; margin: 2px 4px 6px; color: var(--sh-muted); font-size: 11px; }
.sh-session-option { display: block; width: 100%; text-align: left; padding: 8px 10px; }
.sh-session-option strong { display: block; font-size: 12px; font-weight: 550; }
.sh-session-option small { display: block; color: var(--sh-muted); font-size: 11px; }
.sh-chat-body { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; gap: 10px; overflow: auto; padding: 14px; }
.sh-chat-embed {
  position: relative; flex: 1 1 auto; min-height: 240px;
  border: 1px solid var(--sh-line); border-radius: 10px;
  background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary);
  overflow: hidden;
}
/*
 * Stock tertiary/caption labels are #81858c (3.7:1 on white). Lift them to the
 * v3 muted token inside the embed only, and only for the light stock theme so a
 * future stock dark theme keeps its own values.
 */
body:not([data-ds-dark-theme]) .sh-chat-embed {
  --dsw-alias-label-tertiary: #6c6c74;
  --dsw-alias-label-caption: #6c6c74;
}
.sh-chat-embed [data-conversation-region="composer"] { display: none !important; }
.sh-chat-embed-empty {
  position: absolute; inset: auto 14px 14px 14px; color: var(--sh-muted);
  font-size: 11px; pointer-events: none;
}
.sh-transcript { flex: 0 0 auto; padding: 8px 10px; border: 1px solid var(--sh-line); border-radius: 8px; background: var(--sh-soft); }
.sh-transcript-head { display: flex; justify-content: space-between; gap: 8px; color: var(--sh-muted); font: 10px ui-monospace, 'SFMono-Regular', Consolas, monospace; }
.sh-transcript-events { display: grid; gap: 2px; margin: 5px 0 0; padding: 0; list-style: none; color: var(--sh-muted); font: 10px/1.5 ui-monospace, 'SFMono-Regular', Consolas, monospace; overflow-wrap: anywhere; }
.sh-link { padding: 0; border: 0; background: none; color: var(--sh-muted); font-size: 11px; text-decoration: underline; text-underline-offset: 3px; }
.sh-link:hover:not(:disabled) { background: #ededf0; color: var(--sh-text); }
.sh-link:disabled { color: var(--sh-muted); cursor: default; }

.sh-composer {
  position: relative; flex: 0 0 auto; margin: 0 14px 14px;
  padding: 13px; border: 1px solid var(--sh-line); border-radius: 20px; background: var(--sh-raised);
}
.sh-composer-input {
  display: block; width: 100%; height: 100px; resize: none; padding: 3px;
  border: 0; background: none; color: var(--sh-text); font: inherit; font-size: 13px;
}
.sh-composer-input::placeholder { color: var(--sh-muted); }
.sh-composer-bottom { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 7px; }
.sh-model-pill {
  display: flex; align-items: center; gap: 5px; min-width: 0;
  padding: 6px 9px; border: 1px solid #8a8a92; border-radius: 999px; font-size: 11px;
}
.sh-model-pill span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.sh-model-pill svg { width: 12px; height: 12px; flex-shrink: 0; }
.sh-send {
  width: 34px; height: 34px; flex: 0 0 34px; padding: 6px; border-radius: 50%;
  background: var(--sh-send); color: #fff; display: grid; place-items: center;
}
.sh-send:hover:not(:disabled) { background: #4a4a52; }
.sh-send svg { display: block; stroke-width: 2; }
.sh-model-menu {
  position: absolute; z-index: 30; left: 10px; right: 10px; bottom: 62px;
  padding: 8px; background: var(--sh-raised); border: 1px solid var(--sh-line);
  border-radius: 9px; box-shadow: 0 20px 60px #00000014; font-size: 12px;
}
.sh-model-menu > small { display: block; margin: 2px 4px 6px; color: var(--sh-muted); font-size: 11px; }
.sh-model-menu > button { display: block; width: 100%; text-align: left; }
.sh-chat-last-task, .sh-chat-draft-note { margin: 0 16px 8px; color: var(--sh-muted); font-size: 10px; }
.sh-chat-draft-note { margin-top: auto; margin-bottom: 10px; }
.sh-notice { margin: 0 14px 10px; padding: 8px 11px; border-radius: 7px; background: #eaf3e4; color: #2f6b3d; font-size: 11px; }
.sh-notice-error { background: #fbeee9; color: #8a3b24; }

/* ------------------------------------------------------- workspace */
.sh-domain { display: flex; flex-direction: column; min-width: 0; min-height: 0; background: var(--sh-panel); }
.sh-tabs {
  height: 76px; flex: 0 0 76px; display: flex; align-items: center; gap: 9px;
  padding: 12px 28px; border-bottom: 1px solid var(--sh-line);
}
.sh-tab { display: inline-flex; align-items: center; gap: 6px; border: 1px solid transparent; color: var(--sh-muted); font-size: 13px; }
.sh-tab.is-current { color: var(--sh-text); }
.sh-domain-body { flex: 1 1 auto; min-height: 0; overflow: auto; padding: 28px clamp(20px, 3vw, 46px); }
.sh-eyebrow { margin-bottom: 10px; color: var(--sh-muted); font: 11px ui-monospace, 'SFMono-Regular', Consolas, monospace; letter-spacing: 1px; }

/* ------------------------------------------------------------ ToDo */
.sh-todo { max-width: 980px; display: flex; flex-direction: column; gap: 14px; }
.sh-todo-head { display: flex; align-items: flex-end; justify-content: space-between; gap: 16px; }
.sh-todo h1 { font-size: 24px; font-weight: 550; }
.sh-todo-intro { color: var(--sh-muted); font-size: 13px; }
.sh-todo-groups { display: flex; flex-wrap: wrap; gap: 6px; margin: 4px 0; }
.sh-todo-group-tab, .sh-chip {
  font-size: 12px; border: 1px solid #8a8a92; border-radius: 999px; padding: 4px 10px; color: var(--sh-text);
}
.sh-count { padding: 0 5px; color: #686870; font-size: 10px; }
.sh-todo-group-title { font-size: 14px; font-weight: 600; margin-top: 4px; }
.sh-todo-group { display: flex; flex-direction: column; gap: 8px; }
.sh-todo-filters { padding: 14px 16px; border: 1px solid var(--sh-line); border-radius: 10px; background: var(--sh-soft); }
.sh-filter-row { display: flex; flex-wrap: wrap; align-items: center; gap: 7px; margin: 5px 0; }
.sh-filter-row > span { min-width: 42px; color: var(--sh-muted); font-size: 12px; }
.sh-filter-note { margin-top: 6px !important; color: var(--sh-muted); font-size: 11px; }
.sh-todo-count { color: var(--sh-muted); font-size: 12px; }
.sh-todo-empty { padding: 22px 0 22px 24px; border-left: 2px solid #c9c9cf; color: var(--sh-muted); font-size: 12px; }
.sh-todo-segment { display: flex; flex-direction: column; gap: 5px; margin-top: 10px; }
.sh-todo-segment-title { padding-bottom: 8px; border-bottom: 1px solid var(--sh-line); color: var(--sh-muted); font-size: 11px; font-weight: 600; letter-spacing: .4px; }
.sh-todo-rows, .sh-todo-task-list { list-style: none; margin: 0; padding: 0; }
.sh-todo-row { padding: 16px 0; border-bottom: 1px solid var(--sh-line); }
.sh-todo-row-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 14px; }
.sh-todo-row-head h3 { font-size: 14px; font-weight: 550; }
.sh-badge { display: inline-block; padding: 2px 7px; border: 1px solid var(--sh-line); border-radius: 5px; background: var(--sh-panel); color: #6c6c74; font-size: 11px; white-space: nowrap; }
.sh-badge-running { border-color: #245b8f; color: #245b8f; }
.sh-badge-succeeded { border-color: #2f6b3d; color: #2f6b3d; }
.sh-badge-failed, .sh-badge-uncertain { border-color: #806019; color: #806019; }
.sh-todo-badges { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-top: 8px; }
.sh-todo-badges small { color: var(--sh-muted); font-size: 11px; }
.sh-todo-meta { margin-top: 7px !important; color: var(--sh-muted); font: 10px/1.6 ui-monospace, 'SFMono-Regular', Consolas, monospace; overflow-wrap: anywhere; }
.sh-todo-body { margin-top: 5px !important; color: var(--sh-muted); font-size: 12px; white-space: pre-wrap; }
.sh-todo-actions { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; }
.sh-button { display: inline-flex; align-items: center; gap: 5px; padding: 5px 11px; border: 1px solid #8a8a92; border-radius: 6px; background: var(--sh-panel); color: var(--sh-text); font-size: 12px; }
.sh-button-primary { background: var(--sh-send); border-color: transparent; color: #fff; }
.sh-button-primary:hover:not(:disabled) { background: #4a4a52; }
.sh-input { width: 100%; margin-top: 6px; padding: 8px; border: 1px solid #8a8a92; border-radius: 5px; background: var(--sh-panel); color: var(--sh-text); font: inherit; font-size: 12px; }
.sh-todo-supplement { margin-top: 10px; }
.sh-field { display: flex; flex-direction: column; gap: 4px; color: var(--sh-muted); font-size: 11px; }
.sh-field select { width: 100%; margin-top: 4px; padding: 8px; border: 1px solid #8a8a92; border-radius: 5px; background: var(--sh-panel); color: var(--sh-text); font: inherit; font-size: 12px; }
.sh-dispatch { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; width: 100%; margin-top: 12px; padding: 13px; border: 1px solid var(--sh-line); border-radius: 8px; background: var(--sh-raised); }
.sh-dispatch .sh-input { margin-top: 4px; }
.sh-dispatch button[type="submit"] { justify-self: start; }
.sh-todo-tasks { width: 100%; margin-top: 10px; padding-top: 8px; border-top: 1px solid var(--sh-line); }
.sh-todo-tasks-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 5px; color: var(--sh-muted); font-size: 11px; }
.sh-todo-task { display: flex; flex-direction: column; gap: 3px; padding: 7px 8px; border-radius: 6px; background: var(--sh-raised); }
.sh-todo-task strong { font-size: 11px; font-weight: 600; }
.sh-todo-task small { color: var(--sh-muted); font-size: 10px; overflow-wrap: anywhere; }
.sh-task-detail { display: flex; flex-direction: column; gap: 3px; width: 100%; margin-top: 6px; padding: 6px 8px; border-radius: 6px; background: var(--sh-soft); }
.sh-task-detail > small { color: var(--sh-muted); font-size: 10px; font-weight: 600; }
.sh-timeline { display: grid; gap: 2px; margin: 0 0 4px; padding: 0; list-style: none; color: var(--sh-muted); font: 9px/1.6 ui-monospace, 'SFMono-Regular', Consolas, monospace; overflow-wrap: anywhere; }
.sh-empty { padding: 10px 4px; color: var(--sh-muted); font-size: 11px; }

/* --------------------------------------------------- three empty views */
.sh-domain-empty { display: flex; flex-direction: column; align-items: flex-start; gap: 12px; max-width: 760px; margin-top: 40px; padding-left: 24px; border-left: 2px solid #c9c9cf; }
.sh-domain-empty h1 { font-size: 24px; font-weight: 550; }
.sh-domain-empty-note { color: var(--sh-muted); font-size: 13px; }

/* ------------------------------------------------------------ error */
.sh-error-card { position: fixed; z-index: 40; top: 72px; left: 50%; transform: translateX(-50%); width: min(560px, calc(100vw - 32px)); padding: 22px 24px; border: 1px solid var(--sh-line); border-radius: 12px; background: var(--sh-panel); box-shadow: 0 18px 50px #00000014; }
.sh-error-card h2 { margin: 10px 0 8px; font-size: 18px; }
.sh-error-card p { color: var(--sh-muted); font-size: 12px; line-height: 1.8; }
.sh-error-card pre { margin: 12px 0; padding: 10px 12px; overflow-wrap: anywhere; white-space: pre-wrap; border: 1px solid var(--sh-line); border-radius: 6px; background: var(--sh-bg); font-size: 11px; }
.sh-error-card button { padding: 6px 16px; border: 0; border-radius: 6px; background: var(--sh-send); color: #fff; font-size: 12px; }
.sh-error-card button:hover { background: #4a4a52; }

@media (max-width: 800px) {
  .sh-shell { height: auto; min-height: 100dvh; }
  .sh-rail { position: sticky; top: 0; height: 100dvh; }
  .sh-work { display: flex; flex-direction: column; }
  .sh-chat { height: 68dvh; min-height: 480px; border-right: 0; border-bottom: 1px solid var(--sh-line); }
  .sh-domain { min-height: 550px; }
  .sh-domain-body { max-height: 750px; }
  .sh-tabs { padding: 12px; gap: 4px; }
  .sh-dispatch { grid-template-columns: 1fr; }
}
`

/**
 * v3 neutral-grey styles (docs/design/v3-shell/DESIGN.md §2), restyled to the
 * approved session-management v6 tokens (docs/design/session-mgmt/DESIGN-v6.md):
 * canvas #f7f7f8 / surface #fff / ink #202126 / quiet #74747d / wash #ededf0,
 * with gold reserved for the pinned session star only.
 *
 * One scoped stylesheet on document.head: the keyed panel, its rail/chats/
 * workspace, and the stock-slot hiding rules. No CSS loader.
 */
export const shellStyles = `
.sh-shell, .sh-error-card {
  --sh-bg: #f7f7f8; --sh-panel: #fff; --sh-raised: #fff;
  --sh-soft: #f7f7f8; --sh-rail: #fbfbfc; --sh-hover: #f0f0f2;
  --sh-line: #e3e3e6; --sh-text: #202126;
  --sh-muted: #74747d; --sh-active: #ededf0; --sh-active-line: transparent;
  --sh-focus: #85858e; --sh-send: #3a3a40; --sh-amber: #806019;
  --sh-gold: #e0aa00; --sh-gold-deep: #9a7100;
  --sh-data: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  color: var(--sh-text);
  font: 14px/1.55 system-ui, -apple-system, 'Segoe UI', 'Noto Sans CJK SC', 'PingFang SC', 'Microsoft YaHei', sans-serif;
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
.sh-shell :where(button):not(:where(.sh-chat-embed *)):hover:not(:disabled) { background: var(--sh-hover); }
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
  background: var(--sh-rail); border-right: 1px solid var(--sh-line);
}
.sh-rail-button { width: 42px; height: 40px; padding: 9px; display: grid; place-items: center; color: var(--sh-muted); }
.sh-rail-button:hover:not(:disabled) { color: var(--sh-text); }
.sh-rail-button[aria-pressed="true"] { background: var(--sh-active); color: var(--sh-text); }
.sh-rail-divider { width: 22px; margin: 2px auto; border-top: 1px solid var(--sh-line); }
.sh-rail-settings { margin-top: auto; }
/*
 * 插件中心 / 插件管理：stock main=plugins 在前台时，starhive 面板不在场，
 * 浮动副 rail（shell.overlay）占左侧 56px，网格左列同步让出 56px。
 */
html[data-starhive-plugins] #root > [data-slot="root"] > div:first-child {
  grid-template-columns: 56px minmax(0, 1fr) minmax(0, 0px) !important;
}
.sh-shell.sh-plugins-rail {
  position: fixed; z-index: 30; top: 0; left: 0; bottom: 0;
  width: 56px; height: 100dvh; min-height: 0; pointer-events: auto;
}
.sh-plugins-rail .sh-rail { height: 100%; }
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
  background: var(--sh-bg);
}
.sh-chat-head { position: relative; height: 68px; flex: 0 0 68px; padding: 10px 12px; }
.sh-session-head { display: flex; align-items: center; gap: 2px; }
.sh-session-head .sh-session-picker { flex: 1 1 auto; width: auto; }
.sh-session-picker { width: 100%; display: flex; align-items: center; gap: 8px; text-align: left; border: 0; padding: 4px; }
.sh-session-picker > span { min-width: 0; flex: 1; }
.sh-session-picker strong { display: block; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-weight: 500; line-height: 1.35; }
.sh-session-picker small { display: block; font-size: 11px; color: var(--sh-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.sh-session-tools { display: flex; align-items: center; gap: 1px; flex: 0 0 auto; }
.sh-icon-button { width: 28px; height: 28px; padding: 0; display: grid; place-items: center; border: 0; border-radius: 7px; color: var(--sh-muted); }
.sh-icon-button:hover:not(:disabled) { background: var(--sh-hover); color: var(--sh-text); }
.sh-icon-button svg { width: 16px; height: 16px; }
.sh-star { fill: transparent; stroke: #94949c; stroke-width: 1.5; transition: fill .14s ease, stroke .14s ease; }
.sh-star.on { fill: var(--sh-gold); stroke: var(--sh-gold-deep); }
.sh-session-rename { flex: 0 0 auto; display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; padding: 0; border: 0; border-radius: 7px; color: var(--sh-muted); }
.sh-session-rename:hover { background: var(--sh-hover); color: var(--sh-text); }
.sh-session-rename-form { position: absolute; z-index: 20; inset: 10px; display: flex; align-items: center; padding: 0 10px; background: var(--sh-raised); border: 1px solid var(--sh-line); border-radius: 8px; }
.sh-session-rename-form input { width: 100%; border: 0; background: none; color: var(--sh-text); font: inherit; font-size: 14px; font-weight: 500; outline: none; }
.sh-session-history {
  position: absolute; z-index: 30; top: 64px; left: 8px; right: 8px;
  max-height: 68vh; overflow: auto; padding: 6px;
  background: var(--sh-raised); border: 1px solid var(--sh-line); border-radius: 12px;
  box-shadow: 0 20px 60px #00000014;
}
.sh-list-caption { display: block; margin: 4px 6px 6px; color: var(--sh-muted); font-size: 11px; }
.sh-session-row { position: relative; display: flex; align-items: center; gap: 2px; height: 26px; min-height: 26px; padding: 0 2px; border-radius: 6px; }
.sh-session-row:hover { background: var(--sh-hover); }
.sh-session-open { flex: 1 1 auto; min-width: 0; height: 26px; padding: 0 6px; display: flex; align-items: center; border: 0; border-radius: 6px; text-align: left; }
.sh-session-open strong { display: block; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; font-weight: 400; line-height: 26px; }
.sh-session-row-tools { display: flex; align-items: center; gap: 1px; flex: 0 0 auto; opacity: .5; }
.sh-session-row:hover .sh-session-row-tools, .sh-session-row:focus-within .sh-session-row-tools { opacity: 1; }
.sh-session-row-tools .sh-icon-button { width: 22px; height: 22px; border-radius: 5px; }
.sh-session-row-tools .sh-icon-button svg { width: 15px; height: 15px; }
.sh-time-tag { flex: 0 0 auto; color: var(--sh-muted); font: 10px/20px var(--sh-data); padding: 0 3px; margin-left: 2px; white-space: nowrap; }
.sh-menu { position: absolute; z-index: 50; top: calc(100% - 2px); right: 2px; min-width: 184px; padding: 5px; background: var(--sh-raised); border: 1px solid var(--sh-line); border-radius: 9px; box-shadow: 0 14px 40px #0000001a; }
.sh-menu button { display: block; width: 100%; padding: 8px 10px; border: 0; border-radius: 6px; text-align: left; font-size: 12px; color: var(--sh-text); }
.sh-menu button:disabled { opacity: .42; cursor: not-allowed; }
.sh-chat-body { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; gap: 10px; overflow: hidden; padding: 14px; }
.sh-chat-embed {
  position: relative; flex: 1 1 auto; min-height: 0;
  border: 1px solid var(--sh-line); border-radius: 10px;
  background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary);
  overflow: hidden;
  display: flex; flex-direction: column;
}
/* Stretch the stock embedded body so the conversation fills the column and the
 * composer seat sits at the bottom (stock full-page layout relies on parent
 * flex sizing the same way). */
.sh-chat-embed .wSkVaW_body { flex: 1 1 auto; min-height: 0; }
.sh-chat-embed .wSkVaW_scrollBody { flex: 1 1 auto; min-height: 0; }
.sh-chat-embed .wSkVaW_composerSeat { flex: 0 0 auto; margin-top: auto; }
/*
 * Stock tertiary/caption labels are #81858c (3.7:1 on white). Lift them to the
 * v3 muted token inside the embed only, and only for the light stock theme so a
 * future stock dark theme keeps its own values.
 */
body:not([data-ds-dark-theme]) .sh-chat-embed {
  --dsw-alias-label-tertiary: #6c6c74;
  --dsw-alias-label-caption: #6c6c74;
}
.sh-chat-embed-empty {
  position: absolute; inset: auto 14px 14px 14px; color: var(--sh-muted);
  font-size: 11px; pointer-events: none;
}
/* Archived sessions are read-only: the UI hides the stock composer entirely. */
.sh-chat-embed-archived [data-conversation-region="composer"],
.sh-chat-embed-archived [data-composer-input] { display: none !important; }
.sh-archive-note { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 10px 14px; margin: 0 14px 4px; background: var(--sh-hover); border-radius: 8px; }
.sh-archive-note strong { font-size: 12px; }
.sh-archive-note p { flex: 1 1 200px; margin: 0; color: var(--sh-muted); font-size: 11px; }
.sh-archive-note button { border: 1px solid var(--sh-line); background: var(--sh-panel); font-size: 11px; padding: 4px 10px; }
.sh-archive-foot { padding: 8px 14px 4px; color: var(--sh-muted); font-size: 11px; }
.sh-link { padding: 0; border: 0; background: none; color: var(--sh-muted); font-size: 11px; text-decoration: underline; text-underline-offset: 3px; }
.sh-link:hover:not(:disabled) { background: var(--sh-hover); color: var(--sh-text); }
.sh-link:disabled { color: var(--sh-muted); cursor: default; }

.sh-zone { display: flex; flex-direction: column; min-width: 0; min-height: 0; flex: 1 1 auto; }
.sh-zone-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 68px; flex: 0 0 auto; padding: 12px 16px; }
.sh-zone-head h2 { font-size: 15px; font-weight: 600; letter-spacing: -.01em; }
.sh-zone-head small { color: var(--sh-muted); font-size: 11px; }
.sh-zone-actions { display: flex; align-items: center; gap: 2px; }
.sh-zone-list { flex: 1 1 auto; min-height: 0; overflow: auto; padding: 2px 12px 14px; }
.sh-zone-empty { padding: 24px 8px; color: var(--sh-muted); font-size: 11px; text-align: center; }
.sh-project { position: relative; padding: 4px 2px; border-radius: 8px; }
.sh-project-bar { display: flex; align-items: center; gap: 4px; min-height: 38px; }
.sh-project-toggle { width: 26px; height: 26px; padding: 0; display: grid; place-items: center; border: 0; border-radius: 6px; color: var(--sh-muted); }
.sh-project-toggle svg { width: 15px; height: 15px; transition: transform .14s ease; }
.sh-project-toggle[aria-expanded="true"] svg { transform: rotate(90deg); }
.sh-project-name { flex: 1 1 auto; min-width: 0; display: block; padding: 4px 2px; border: 0; text-align: left; }
.sh-project-name strong { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; font-weight: 400; }
.sh-project-name small { display: block; color: var(--sh-muted); font: 10px/1.6 var(--sh-data); }
.sh-project-members { margin: 2px 0 4px 29px; padding-left: 6px; border-left: 1px solid #dedee2; }
.sh-project > .sh-menu { top: 34px; }
.sh-project-members .sh-session-row { height: 26px; }
.sh-badge-exempt { flex: 0 0 auto; padding: 1px 6px; border-radius: 999px; background: var(--sh-active); color: var(--sh-muted); font-size: 10px; white-space: nowrap; }

.sh-modal-backdrop { position: fixed; inset: 0; z-index: 60; display: flex; align-items: center; justify-content: center; padding: 16px; background: #20202566; }
.sh-modal { width: min(520px, 100%); max-height: 85dvh; overflow: auto; padding: 18px 20px; background: var(--sh-panel); border-radius: 14px; box-shadow: 0 16px 48px #0003; }
.sh-modal h2 { font-size: 16px; margin-bottom: 10px; }
.sh-modal label { display: block; margin: 8px 0 4px; color: var(--sh-muted); font-size: 11px; }
.sh-modal input, .sh-modal select { width: 100%; padding: 8px; border: 1px solid #d4d4d8; border-radius: 7px; background: var(--sh-panel); color: var(--sh-text); font: inherit; font-size: 12px; }
.sh-modal-note { margin-top: 8px; color: var(--sh-muted); font-size: 11px; }
.sh-modal-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 16px; }
.sh-toast { position: fixed; z-index: 70; left: 72px; bottom: 24px; max-width: min(520px, 80vw); padding: 9px 14px; border-radius: 9px; background: #303136; color: #fff; font-size: 12px; box-shadow: 0 12px 32px #0000002e; }

.sh-notice { margin: 0 14px 10px; padding: 8px 11px; border-radius: 7px; background: #eaf3e4; color: #2f6b3d; font-size: 11px; }
.sh-notice p { margin: 0; }
.sh-notice-error { background: #fbeee9; color: #8a3b24; }

/* ------------------------------------------------------- workspace */
.sh-domain { display: flex; flex-direction: column; min-width: 0; min-height: 0; background: var(--sh-panel); }
.sh-tabs {
  height: 68px; flex: 0 0 68px; display: flex; align-items: center; gap: 6px;
  padding: 12px clamp(18px, 2.4vw, 30px); border-bottom: 1px solid var(--sh-line);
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

/* ------------------------------------------------------- device (WP10) */
.sh-domain-body--device { padding: 0; overflow: hidden; display: flex; min-height: 0; }
.sh-device {
  flex: 1 1 auto; min-width: 0; min-height: 0; position: relative;
  display: grid; grid-template-columns: minmax(0, 1fr) 310px;
  background: var(--sh-panel);
}
.sh-device-main { display: flex; flex-direction: column; min-width: 0; min-height: 0; }
.sh-device-workspace { flex: 0 0 auto; padding: 13px 18px 12px; border-bottom: 1px solid var(--sh-line); }
.sh-device-workspace-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.sh-device-workspace-title { display: flex; align-items: center; gap: 7px; min-width: 0; }
.sh-device-workspace-title h1 { font-size: 17px; font-weight: 550; }
.sh-device-truncate { min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.sh-device-path {
  max-width: 100%; margin-top: 8px; display: flex; align-items: center; gap: 7px;
  background: var(--sh-bg); border: 1px solid var(--sh-line); border-radius: 6px;
  padding: 6px 9px; font-size: 12px; text-align: left; color: var(--sh-text);
}
.sh-device-path:disabled { background: var(--sh-bg); color: var(--sh-muted); }
.sh-device-path .sh-device-mono { flex: 1 1 auto; }
.sh-device-body { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; overflow: auto; position: relative; }
.sh-device-banner {
  flex: 0 0 auto; display: flex; align-items: center; justify-content: space-between; gap: 10px;
  margin: 0; padding: 7px 16px; border-top: 1px solid var(--sh-line);
  background: var(--sh-bg); color: var(--sh-muted); font-size: 11px;
}
.sh-device-banner .sh-link { flex: 0 0 auto; }
.sh-device-column {
  min-width: 0; border-left: 1px solid var(--sh-line); background: var(--sh-bg);
  overflow: auto; padding: 14px 10px 16px;
}
.sh-device-column-head {
  display: flex; align-items: center; justify-content: space-between; gap: 5px; margin-bottom: 14px;
}
.sh-device-column-head h2 { font-size: 14px; font-weight: 600; }
.sh-device-column-head h2 small { color: var(--sh-muted); font-size: 11px; font-weight: 400; }
.sh-device-column-head .sh-button { font-size: 11px; padding: 4px 7px; }
.sh-device-caption { display: block; margin: 4px 2px 7px; color: #6c6c74; font-size: 11px; font-weight: 600; }
.sh-device-card {
  border: 1px solid var(--sh-line); border-radius: 8px; background: var(--sh-panel);
  padding: 9px; margin-bottom: 9px;
}
.sh-device-card.is-current { border-color: #85858e; }
.sh-device-pick {
  width: 100%; padding: 3px 2px; display: flex; align-items: center; justify-content: space-between;
  gap: 7px; text-align: left; border: 0;
}
.sh-device-pick strong { font-size: 13px; font-weight: 550; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sh-device-pick span { flex: 0 0 auto; color: #6c6c74; font-size: 11px; }
.sh-device-metrics { display: grid; gap: 6px; margin: 9px 0 6px; }
.sh-device-metric { font: 11px/1.5 var(--sh-data); color: var(--sh-text); }
.sh-device-metric > div:first-child { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px; }
.sh-device-metric span { color: #6c6c74; }
.sh-device-metric strong { font-weight: 550; }
.sh-device-metric small { color: #6c6c74; font-size: 10px; }
.sh-device-bar { height: 3px; margin-top: 3px; background: var(--sh-active); border-radius: 2px; overflow: hidden; }
.sh-device-bar i { display: block; height: 3px; background: #85858e; border-radius: 2px; }
.sh-device-metric-age { color: #6c6c74; font: 10px/1.6 var(--sh-data); }
.sh-device-tools { display: flex; flex-wrap: wrap; gap: 4px 7px; margin-top: 6px; color: #6c6c74; font: 10px/1.7 var(--sh-data); }
.sh-device-tools span { display: inline-flex; align-items: center; gap: 3px; }
.sh-device-foot { margin-top: 6px; color: #6c6c74; font-size: 10px; line-height: 1.6; }
.sh-device-foot-row { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
.sh-device-foot-row .sh-link { font-size: 10px; }
.sh-device-pending-head { display: flex; align-items: center; gap: 6px; margin: 18px 2px 4px; }
.sh-device-pending-head .sh-device-caption { margin: 0; }
.sh-device-pending {
  border: 1px dashed #85858e; border-radius: 8px; background: var(--sh-panel);
  padding: 10px; margin-bottom: 9px;
}
.sh-device-pending strong { font-size: 13px; }
.sh-device-pending p { margin: 4px 0; color: #6c6c74; font-size: 11px; }
.sh-device-fingerprint {
  display: block; overflow: hidden; white-space: nowrap; text-overflow: ellipsis;
  color: var(--sh-text); font: 10px/1.7 var(--sh-data);
}
.sh-device-pending-actions { display: flex; gap: 6px; margin-top: 6px; }
.sh-device-pending-actions .sh-button { font-size: 11px; padding: 4px 8px; }
.sh-device-legend {
  margin-top: 18px; padding-top: 10px; border-top: 1px solid var(--sh-line);
  color: #6c6c74; font-size: 10px; line-height: 1.8;
}
.sh-device-dot {
  display: inline-block; width: 6px; height: 6px; border-radius: 50%;
  background: var(--sh-text); margin-right: 4px; vertical-align: 1px;
}
.sh-device-dot.off { background: transparent; border: 1px solid #6c6c74; }

/* terminal */
.sh-device-terminal {
  flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column;
  position: relative; background: var(--sh-panel); margin-top: 8px;
}
.sh-device-terminal.is-max { position: absolute; inset: 0; z-index: 6; margin: 0; background: var(--sh-panel); }
.sh-device-toolbar {
  flex: 0 0 auto; min-height: 42px; display: flex; align-items: center; gap: 5px;
  border-bottom: 1px solid var(--sh-line); padding: 3px 8px;
}
.sh-device-tabs { flex: 1 1 auto; min-width: 0; display: flex; align-items: stretch; gap: 2px; overflow: auto; }
.sh-device-tab-unit {
  display: flex; align-items: center; flex: 0 0 auto; border: 1px solid transparent;
  border-radius: 6px 6px 0 0;
}
.sh-device-tab-unit.is-current { border-color: var(--sh-line); border-bottom-color: var(--sh-panel); background: var(--sh-panel); }
.sh-device-tab {
  display: flex; align-items: center; gap: 5px; min-height: 31px; padding: 4px 6px;
  border: 0; border-radius: 6px 0 0 0; color: #6c6c74; font-size: 12px; max-width: 230px;
}
.sh-device-tab-unit.is-current .sh-device-tab { color: var(--sh-text); }
.sh-device-tab-name { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; max-width: 110px; }
.sh-device-tab-id { color: #6c6c74; font: 10px/1 var(--sh-data); }
.sh-device-tab-close {
  min-height: 28px; width: 24px; padding: 0; display: grid; place-items: center;
  border: 0; border-radius: 5px; color: #6c6c74;
}
.sh-device-tab-badge { padding: 0 5px 0 2px; color: #6c6c74; font-size: 10px; }
.sh-device-tab-unit.is-external { background: var(--sh-bg); border-radius: 6px; }
.sh-device-new-tab { flex: 0 0 auto; }
.sh-device-tools { flex: 0 0 auto; display: flex; align-items: center; gap: 3px; }
.sh-device-tools .sh-button { font-size: 11px; padding: 4px 8px; min-height: 28px; }
.sh-device-input-state { margin-right: 2px; color: #6c6c74; font-size: 11px; white-space: nowrap; }
.sh-device-menu-host { position: relative; }
.sh-device-session-menu { top: 32px; right: 0; }
.sh-device-ops {
  flex: 0 0 auto; display: flex; flex-direction: column; gap: 4px; padding: 6px 10px;
  border-bottom: 1px solid var(--sh-line); background: var(--sh-bg);
}
.sh-device-op { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; font-size: 11px; }
.sh-device-op strong { font-weight: 550; }
.sh-device-op small { flex: 1 1 200px; color: #6c6c74; font-size: 10px; overflow-wrap: anywhere; }
.sh-device-panel {
  flex: 1 1 auto; min-height: 160px; position: relative; overflow: hidden;
  background: var(--sh-panel);
}
.sh-device-xterm { position: absolute; inset: 0; padding: 7px 9px; }
.sh-device-xterm .xterm { height: 100%; }
.sh-device-xterm .xterm-viewport { background: var(--sh-panel) !important; }
.sh-device-terminal-overlay {
  position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center;
  justify-content: center; gap: 6px; background: #ffffffd9; color: #6c6c74; font-size: 12px; text-align: center;
}
.sh-device-error-text { color: #8a3b24; }
.sh-device-readonly-note {
  position: absolute; left: 8px; right: 8px; bottom: 6px; margin: 0; padding: 5px 8px;
  border-radius: 5px; background: var(--sh-bg); color: #6c6c74; font-size: 10px;
}
.sh-device-splitter {
  flex: 0 0 6px; height: 6px; margin: 0 8px; border-radius: 3px; cursor: ns-resize;
  background: transparent; position: relative;
}
.sh-device-splitter::after {
  content: ''; position: absolute; left: 0; right: 0; top: 2px; height: 2px;
  background: var(--sh-line); border-radius: 2px;
}
.sh-device-splitter:hover::after, .sh-device-splitter:focus-visible::after { background: #85858e; }
.sh-device-info {
  flex: 0 0 auto; min-height: 0; overflow: auto; padding: 8px 14px 10px;
  border-top: 1px solid var(--sh-line); background: var(--sh-bg);
}
.sh-device-info-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.sh-device-info-head strong { font-size: 12px; font-weight: 600; }
.sh-device-info-actions { display: flex; align-items: center; gap: 2px; }
.sh-device-info-actions .sh-link { font-size: 10px; }
.sh-device-facts {
  display: grid; grid-template-columns: 92px minmax(0, 1fr); gap: 2px 10px;
  margin: 4px 0 0; font-size: 11px;
}
.sh-device-facts dt { color: #6c6c74; }
.sh-device-facts dd { margin: 0; overflow-wrap: anywhere; }
.sh-device-mono { font-family: var(--sh-data); }
.sh-device-notice { margin: 5px 0 0; color: #6c6c74; font-size: 10px; line-height: 1.6; }
.sh-device-empty {
  flex: 1 1 auto; min-height: 220px; display: flex; flex-direction: column; align-items: center;
  justify-content: center; gap: 8px; padding: 28px 22px; text-align: center;
}
.sh-device-empty h2 { font-size: 18px; font-weight: 550; }
.sh-device-empty p { color: #6c6c74; font-size: 12px; max-width: 440px; }
.sh-device-empty-line { padding: 10px 2px; color: #6c6c74; font-size: 11px; }
.sh-device-error {
  margin: 8px 0 0; padding: 7px 9px; border-left: 3px solid #8a3b24;
  background: #fbeee9; color: #8a3b24; font-size: 11px; overflow-wrap: anywhere;
}
.sh-device-note { margin: 8px 0 0; color: #6c6c74; font-size: 11px; line-height: 1.7; }

/* dialogs */
.sh-device-modal-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 10px; }
.sh-device-modal-head h2 { font-size: 16px; }
.sh-device-modal-body { min-height: 0; }
.sh-modal--wide { width: min(720px, 100%); }
.sh-device-path-form { display: flex; align-items: flex-end; gap: 6px; }
.sh-device-path-form .sh-field { flex: 1 1 auto; }
.sh-device-roots { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-top: 8px; }
.sh-device-roots .sh-device-caption { margin: 0; }
.sh-device-dir-grid { display: grid; grid-template-columns: 1.25fr 1fr; gap: 16px; margin-top: 12px; }
.sh-device-dir-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
.sh-device-hidden-toggle { display: inline-flex; align-items: center; gap: 4px; color: #6c6c74; font-size: 11px; }
.sh-device-hidden-toggle input { width: auto; }
.sh-device-dir-list {
  border: 1px solid var(--sh-line); border-radius: 6px; padding: 4px; min-height: 190px;
  max-height: 300px; overflow: auto; margin-top: 5px; display: flex; flex-direction: column; gap: 1px;
}
.sh-device-dir-row {
  display: flex; align-items: center; justify-content: space-between; gap: 6px;
  border: 0; border-radius: 5px; padding: 5px 6px; text-align: left; font-size: 12px;
}
.sh-device-recent { display: flex; flex-direction: column; gap: 3px; margin-top: 5px; }
.sh-device-recent-row {
  display: flex; align-items: center; justify-content: space-between; gap: 6px;
  border: 0; border-radius: 5px; padding: 5px 6px; text-align: left; font-size: 10px;
}
.sh-device-recent-row .sh-device-mono { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sh-device-chosen { margin: 10px 0 0; padding: 7px 9px; background: var(--sh-bg); font-size: 11px; overflow-wrap: anywhere; }
.sh-device-steps { list-style: none; padding: 0; margin: 12px 0; display: grid; gap: 7px; }
.sh-device-steps li { display: flex; align-items: center; gap: 9px; font-size: 12px; color: #6c6c74; }
.sh-device-steps li small { margin-left: auto; font-size: 10px; }
.sh-device-step-number {
  width: 20px; height: 20px; flex: 0 0 20px; border: 1px solid #85858e; border-radius: 50%;
  display: grid; place-items: center; font: 10px/1 var(--sh-data);
}
.sh-device-steps li.succeeded, .sh-device-steps li.running { color: var(--sh-text); }
.sh-device-steps li.succeeded .sh-device-step-number,
.sh-device-steps li.running .sh-device-step-number { background: var(--sh-send); border-color: var(--sh-send); color: #fff; }
.sh-device-steps li.running { font-weight: 600; }
.sh-device-steps li.failed { color: #8a3b24; }
.sh-device-steps li.failed .sh-device-step-number { border-color: #8a3b24; }
.sh-device-kind { border: 0; padding: 0; margin: 0 0 8px; display: flex; gap: 14px; }
.sh-device-kind legend { margin-bottom: 7px; color: #6c6c74; font-size: 11px; }
.sh-device-kind label { display: inline-flex; align-items: center; gap: 5px; font-size: 12px; }
.sh-device-kind input { width: auto; }
.sh-device-details { display: grid; grid-template-columns: 120px minmax(0, 1fr); gap: 8px 12px; margin: 0; font-size: 12px; }
.sh-device-details dt { color: #6c6c74; }
.sh-device-details dd { margin: 0; overflow-wrap: anywhere; }
.sh-device-dialog-actions { display: flex; flex-wrap: wrap; gap: 7px; margin-top: 10px; }

/* WP13 gateway / enrollment / lifecycle */
.sh-device-workspace-sample { margin: 8px 0 0; color: #6c6c74; font-size: 11px; }
.sh-device-card-line { margin: 5px 0 0; color: #6c6c74; font-size: 11px; }
.sh-device-pending.is-current { border-color: #85858e; }
.sh-device-join { width: 100%; justify-content: center; margin: 2px 0 0; }
.sh-device-gateway {
  padding: 11px; margin-bottom: 16px; border: 1px solid var(--sh-line);
  border-radius: 8px; background: var(--sh-panel);
}
.sh-device-gateway-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; }
.sh-device-gateway-head strong { display: block; margin-top: 2px; font-size: 13px; font-weight: 550; overflow-wrap: anywhere; }
.sh-device-gateway-facts { grid-template-columns: 88px minmax(0, 1fr); margin-top: 9px; }
.sh-device-gateway-entry {
  margin: 9px 0 0; padding: 6px 8px; border: 1px solid var(--sh-line); border-radius: 5px;
  background: var(--sh-bg); font-size: 10px; line-height: 1.8; overflow-wrap: anywhere;
}
.sh-device-gateway-foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 8px; }
.sh-device-gateway-foot .sh-device-mono { color: #6c6c74; font-size: 10px; }
.sh-device-eyebrow { color: #6c6c74; font: 10px/1.6 var(--sh-data); letter-spacing: .08em; text-transform: uppercase; }
.sh-device-lifecycle-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.sh-device-lifecycle-head h2 { margin-top: 3px; font-size: 15px; font-weight: 550; }
.sh-device-lifecycle-version {
  display: flex; align-items: flex-start; justify-content: space-between; gap: 12px;
  flex-wrap: wrap; margin-top: 12px;
}
.sh-device-lifecycle-version p { margin: 4px 0 0; color: #6c6c74; font-size: 11px; }
.sh-device-grid-note { margin: 10px 0 0; color: #6c6c74; font-size: 11px; line-height: 1.7; }
.sh-device-steps-three { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; margin: 12px 0; }
.sh-device-step-card {
  padding: 10px; border: 1px solid var(--sh-line); border-radius: 6px; background: var(--sh-bg);
}
.sh-device-step-card strong { display: block; margin-top: 4px; font-size: 12px; }
.sh-device-step-card small { display: block; margin-top: 4px; color: #6c6c74; font-size: 10px; line-height: 1.6; }
.sh-device-two-col { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-top: 12px; }
.sh-device-two-col h3 { margin: 0; font-size: 13px; }
.sh-device-identity-card {
  min-width: 0; padding: 12px; border: 1px solid var(--sh-line); border-radius: 8px; background: var(--sh-bg);
}
.sh-device-fingerprint-block { margin-top: 8px; }
.sh-device-fingerprint-block .sh-device-fingerprint { white-space: normal; overflow-wrap: anywhere; }
.sh-device-check { display: flex; align-items: flex-start; gap: 8px; margin: 12px 0 0; font-size: 12px; }
.sh-device-check input { width: auto; margin-top: 3px; }
.sh-device-fact-row { display: contents; }
.sh-device-phase-strip { display: flex; gap: 4px; margin-top: 12px; }
.sh-device-phase-strip span { flex: 1; height: 4px; border-radius: 2px; background: var(--sh-active); }
.sh-device-phase-strip span.done { background: #85858e; }
.sh-device-phase-strip span.now { background: #303036; }
.sh-device-phase-labels { display: flex; justify-content: space-between; gap: 6px; margin: 5px 0 0; color: #6c6c74; font-size: 10px; }
.sh-device-phase-labels .now { color: var(--sh-text); font-weight: 600; }
.sh-device-operation-details { margin-top: 12px; padding-top: 10px; border-top: 1px solid var(--sh-line); }
.sh-device-operation-details summary { cursor: pointer; color: #6c6c74; font-size: 11px; }
.sh-device-revoke-row {
  display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
  margin-top: 14px; padding-top: 12px; border-top: 1px solid var(--sh-line);
}
.sh-device-details-badges { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 12px; }
.sh-device-ticket-row { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin-top: 10px; }
.sh-device-ticket-row h3 { margin: 0; font-size: 13px; }
.sh-device-ticket-countdown { text-align: right; }
.sh-device-ticket-countdown strong { display: block; font-size: 22px; line-height: 1.2; letter-spacing: 1px; }
.sh-device-ticket-countdown span { color: #6c6c74; font-size: 10px; }
.sh-device-ticket-command {
  width: 100%; min-height: 190px; max-height: 340px; resize: vertical; padding: 9px 10px;
  border: 1px solid #8a8a92; border-radius: 7px; background: var(--sh-panel); color: var(--sh-text);
  font: 11px/1.8 var(--sh-data); white-space: pre-wrap; overflow-wrap: anywhere;
}
.sh-device-ticket-list { margin-top: 16px; padding-top: 10px; border-top: 1px solid var(--sh-line); }
.sh-device-ticket-list summary { cursor: pointer; color: #6c6c74; font-size: 11px; }
.sh-device-ticket-rows { list-style: none; margin: 8px 0 0; padding: 0; display: grid; gap: 4px; }
.sh-device-ticket-rows li {
  display: flex; flex-wrap: wrap; justify-content: space-between; gap: 6px;
  padding: 5px 7px; border-radius: 5px; background: var(--sh-bg); font-size: 10px;
}
.sh-device-ticket-rows .sh-device-mono { overflow-wrap: anywhere; }

/* dialogs */
.sh-device-modal-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 10px; }
.sh-device-modal-head h2 { font-size: 16px; }
.sh-device-modal-body { min-height: 0; }
.sh-modal--wide { width: min(720px, 100%); }
.sh-device-path-form { display: flex; align-items: flex-end; gap: 6px; }
.sh-device-path-form .sh-field { flex: 1 1 auto; }
.sh-device-roots { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-top: 8px; }
.sh-device-roots .sh-device-caption { margin: 0; }
.sh-device-dir-grid { display: grid; grid-template-columns: 1.25fr 1fr; gap: 16px; margin-top: 12px; }
.sh-device-dir-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
.sh-device-hidden-toggle { display: inline-flex; align-items: center; gap: 4px; color: #6c6c74; font-size: 11px; }
.sh-device-hidden-toggle input { width: auto; }
.sh-device-dir-list {
  border: 1px solid var(--sh-line); border-radius: 6px; padding: 4px; min-height: 190px;
  max-height: 300px; overflow: auto; margin-top: 5px; display: flex; flex-direction: column; gap: 1px;
}
.sh-device-dir-row {
  display: flex; align-items: center; justify-content: space-between; gap: 6px;
  border: 0; border-radius: 5px; padding: 5px 6px; text-align: left; font-size: 12px;
}
.sh-device-recent { display: flex; flex-direction: column; gap: 3px; margin-top: 5px; }
.sh-device-recent-row {
  display: flex; align-items: center; justify-content: space-between; gap: 6px;
  border: 0; border-radius: 5px; padding: 5px 6px; text-align: left; font-size: 10px;
}
.sh-device-recent-row .sh-device-mono { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sh-device-chosen { margin: 10px 0 0; padding: 7px 9px; background: var(--sh-bg); font-size: 11px; overflow-wrap: anywhere; }
.sh-device-steps { list-style: none; padding: 0; margin: 12px 0; display: grid; gap: 7px; }
.sh-device-steps li { display: flex; align-items: center; gap: 9px; font-size: 12px; color: #6c6c74; }
.sh-device-steps li small { margin-left: auto; font-size: 10px; }
.sh-device-step-number {
  width: 20px; height: 20px; flex: 0 0 20px; border: 1px solid #85858e; border-radius: 50%;
  display: grid; place-items: center; font: 10px/1 var(--sh-data);
}
.sh-device-steps li.succeeded, .sh-device-steps li.running { color: var(--sh-text); }
.sh-device-steps li.succeeded .sh-device-step-number,
.sh-device-steps li.running .sh-device-step-number { background: var(--sh-send); border-color: var(--sh-send); color: #fff; }
.sh-device-steps li.running { font-weight: 600; }
.sh-device-steps li.failed { color: #8a3b24; }
.sh-device-steps li.failed .sh-device-step-number { border-color: #8a3b24; }
.sh-device-kind { border: 0; padding: 0; margin: 0 0 8px; display: flex; gap: 14px; }
.sh-device-kind legend { margin-bottom: 7px; color: #6c6c74; font-size: 11px; }
.sh-device-kind label { display: inline-flex; align-items: center; gap: 5px; font-size: 12px; }
.sh-device-kind input { width: auto; }
.sh-device-details { display: grid; grid-template-columns: 120px minmax(0, 1fr); gap: 8px 12px; margin: 0; font-size: 12px; }
.sh-device-details dt { color: #6c6c74; }
.sh-device-details dd { margin: 0; overflow-wrap: anywhere; }
.sh-device-dialog-actions { display: flex; flex-wrap: wrap; gap: 7px; margin-top: 10px; }
.sh-device-field { display: flex; flex-direction: column; gap: 5px; margin-top: 12px; }
.sh-device-field label { color: var(--sh-text); font-size: 12px; }
.sh-device-field input, .sh-device-field select, .sh-device-field textarea { width: 100%; padding: 9px 10px; border: 1px solid #8a8a92; border-radius: 7px; background: var(--sh-panel); color: var(--sh-text); font: inherit; font-size: 13px; }
.sh-device-field input[aria-invalid='true'] { padding: 8px 9px; border: 2px solid var(--sh-text); }
.sh-device-field input:disabled, .sh-device-field select:disabled { background: var(--sh-bg); color: var(--sh-text); opacity: 1; }
.sh-device-field input:disabled::placeholder { color: #6c6c74; }
.sh-device-hint { color: #6c6c74; font-size: 11px; }
.sh-device-validation { color: var(--sh-text); font-size: 11px; font-weight: 600; }
.sh-device-validation:empty { display: none; }
.sh-device-errorbox { margin-top: 14px; padding: 12px 14px; border-left: 3px solid var(--sh-text); border-radius: 0 6px 6px 0; background: var(--sh-bg); }
.sh-device-errorbox strong { display: block; font-size: 13px; }
.sh-device-errorbox p { margin: 4px 0 0; color: var(--sh-text); font-size: 12px; line-height: 1.7; }
.sh-device-errorbox code { display: block; margin-top: 6px; color: #6c6c74; font-size: 11px; }
.sh-sr-only {
  position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap;
}

@media (min-width: 1400px) {
  .sh-device { grid-template-columns: minmax(0, 1fr) 330px; }
}
@media (max-width: 1100px) {
  .sh-device { grid-template-columns: minmax(0, 1fr) 280px; }
  .sh-device-input-state { display: none; }
}
@media (max-width: 650px) {
  .sh-device { grid-template-columns: minmax(0, 1fr); }
  .sh-device-column { border-left: 0; border-top: 1px solid var(--sh-line); max-height: 420px; }
  .sh-device-dir-grid { grid-template-columns: 1fr; }
  .sh-device-facts { grid-template-columns: 80px minmax(0, 1fr); }
  .sh-device-tab-id { display: none; }
  .sh-device-details { grid-template-columns: 96px minmax(0, 1fr); }
  .sh-device-two-col { grid-template-columns: 1fr; }
  .sh-device-steps-three { grid-template-columns: 1fr; }
}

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

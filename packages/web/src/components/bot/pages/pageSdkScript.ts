import type { ResolvedScheme } from '../../../state/persistence'

function escapeScriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/<\//g, '<\\/')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}

export interface SdkBootstrapOptions {
  /** 移动端启用沙箱内右滑返回宿主轨道手势桥接；桌面端为 false 零开销。 */
  enableSwipeBack?: boolean
}

function buildSwipeBackBridgeBlock(): string {
  return `
  (function installSwipeBackBridge() {
    const SLOP_PX = 6;
    const MAX_LOCK_ANCHOR_PX = 30;
    const VERTICAL_RATIO = 1.15;
    const TA_BLOCK_RE = /(?:^|[\\s,])(?:none|pan-x|pan-left|pan-right)(?:$|[\\s,])/;
    let active = false;
    let locked = false;
    let startX = 0;
    let startY = 0;
    let lockX = 0;
    let lastDx = 0;
    let scrollAncestors = [];
    let rafId = null;
    let pendingDx = null;

    function readX(t) {
      return t.screenX === 0 && t.clientX !== 0 ? t.clientX : t.screenX;
    }

    function readY(t) {
      return t.screenY === 0 && t.clientY !== 0 ? t.clientY : t.screenY;
    }

    function clearPendingRaf() {
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
      }
      rafId = null;
      pendingDx = null;
    }

    function reset() {
      clearPendingRaf();
      active = false;
      locked = false;
      scrollAncestors = [];
      lastDx = 0;
    }

    function cancelSwipe() {
      const wasLocked = locked;
      reset();
      if (wasLocked) postToHost({ type: 'starhive:swipe', phase: 'cancel' });
    }

    function flushMove() {
      rafId = null;
      const dx = pendingDx;
      pendingDx = null;
      if (dx !== null && locked) {
        postToHost({ type: 'starhive:swipe', phase: 'move', dx });
      }
    }

    function scheduleMove(dx) {
      pendingDx = dx;
      if (rafId !== null) return;
      if (typeof requestAnimationFrame !== 'function') {
        flushMove();
        return;
      }
      let sync = false;
      const id = requestAnimationFrame(() => { sync = true; flushMove(); });
      if (!sync) rafId = id;
    }

    function inspectTarget(target) {
      const ancestors = [];
      let el = target && target.nodeType === 1 ? target : (target && target.parentElement ? target.parentElement : null);
      while (el) {
        const noSwipe = el.getAttribute && el.getAttribute('data-starhive-no-swipe');
        if (noSwipe !== null && noSwipe !== 'false') return null;
        if (el.getAttribute && el.getAttribute('data-swipe-ignore') === 'true') return null;
        const tag = el.tagName;
        if (tag === 'CANVAS') return null;
        if (tag === 'INPUT' && String(el.getAttribute('type') || '').toLowerCase() === 'range') return null;
        if (el.getAttribute && el.getAttribute('role') === 'slider') return null;
        if (el.isContentEditable || (el.getAttribute && el.getAttribute('contenteditable') === 'true')) return null;
        const cs = typeof window.getComputedStyle === 'function' ? window.getComputedStyle(el) : null;
        if (cs) {
          const ta = String(cs.touchAction || '').toLowerCase();
          if (ta && TA_BLOCK_RE.test(ta)) return null;
          if (
            el.scrollWidth > el.clientWidth + 1 &&
            (cs.overflowX === 'auto' || cs.overflowX === 'scroll' || cs.overflowX === 'overlay')
          ) {
            if (el.scrollLeft > 1) return null;
            ancestors.push(el);
          }
        }
        el = el.parentElement;
      }
      return ancestors;
    }

    document.addEventListener('touchstart', (e) => {
      if (!e.touches || e.touches.length !== 1) {
        if (locked) cancelSwipe();
        else reset();
        return;
      }
      if (typeof window.getSelection === 'function') {
        const sel = window.getSelection();
        if (sel && String(sel.toString() || '').trim().length > 0) { reset(); return; }
      }
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) { reset(); return; }
      const ancestors = inspectTarget(e.target);
      if (ancestors === null) { reset(); return; }
      const t = e.touches[0];
      reset();
      active = true;
      startX = readX(t);
      startY = readY(t);
      lockX = startX;
      scrollAncestors = ancestors;
    }, { capture: true, passive: true });

    document.addEventListener('touchstart', (e) => {
      if (active && e.defaultPrevented) reset();
    }, { capture: false, passive: true });

    document.addEventListener('touchmove', (e) => {
      if (!active) return;
      if (!e.touches || e.touches.length !== 1) { cancelSwipe(); return; }
      if (e.defaultPrevented) { cancelSwipe(); return; }
      const t = e.touches[0];
      const curX = readX(t);
      const curY = readY(t);
      const rawDx = curX - startX;
      const rawDy = curY - startY;

      if (!locked) {
        const absX = Math.abs(rawDx);
        const absY = Math.abs(rawDy);
        if (absX < SLOP_PX && absY < SLOP_PX) return;
        if (rawDx >= SLOP_PX && rawDx >= absY) {
          for (let i = 0; i < scrollAncestors.length; i += 1) {
            if (scrollAncestors[i].scrollLeft > 1) { reset(); return; }
          }
          locked = true;
          lockX = startX + Math.min(rawDx, MAX_LOCK_ANCHOR_PX);
          postToHost({ type: 'starhive:swipe', phase: 'start' });
          if (e.cancelable) e.preventDefault();
          const dx = curX - lockX;
          lastDx = dx;
          if (dx !== 0) scheduleMove(dx);
          return;
        }
        if ((absY >= SLOP_PX && absY > absX * VERTICAL_RATIO) || (rawDx <= -SLOP_PX && absX >= absY)) {
          reset();
        }
        return;
      }

      if (e.cancelable) e.preventDefault();
      const dx = curX - lockX;
      lastDx = dx;
      scheduleMove(dx);
    }, { capture: false, passive: false });

    function handleEnd(e) {
      if (!active) return;
      if (!locked) { reset(); return; }
      if (e.type === 'touchcancel') {
        cancelSwipe();
        return;
      }
      const t = e.changedTouches && e.changedTouches[0];
      const endDx = t ? readX(t) - lockX : lastDx;
      if (pendingDx !== null) {
        clearPendingRaf();
        postToHost({ type: 'starhive:swipe', phase: 'move', dx: endDx });
      }
      reset();
      postToHost({ type: 'starhive:swipe', phase: 'end', dx: endDx });
    }

    document.addEventListener('touchend', handleEnd, { capture: true, passive: true });
    document.addEventListener('touchcancel', handleEnd, { capture: true, passive: true });
  })();`
}

/** 生成注入沙箱 `<head>` 的令牌化 `window.starhive` SDK 胶水脚本。 */
export function buildSdkBootstrapScript(
  channelToken: string,
  scheme: ResolvedScheme,
  options?: SdkBootstrapOptions,
): string {
  const tokenJson = escapeScriptJson(channelToken)
  const schemeJson = escapeScriptJson(scheme)
  const swipeBlock = options?.enableSwipeBack === true ? buildSwipeBackBridgeBlock() : ''
  return `<script>
(() => {
  'use strict';
  const TOKEN = ${tokenJson};
  const pending = new Map();
  const stateListeners = new Set();
  const dataListeners = new Map();
  let seq = 0;
  let readySent = false;
  let cachedHostState = null;

  document.documentElement.dataset.scheme = ${schemeJson};

  function postToHost(payload) {
    if (window.parent && window.parent !== window) {
      window.parent.postMessage(Object.assign({}, payload, { channelToken: TOKEN }), '*');
    }
  }

  function callHost(method, params) {
    const reqId = 'r_' + (++seq);
    return new Promise((resolve, reject) => {
      pending.set(reqId, { resolve, reject });
      postToHost({ type: 'starhive:rpc', reqId, method, params: params || {} });
    });
  }

  function sendReady() {
    if (readySent) return;
    readySent = true;
    postToHost({ type: 'starhive:ready' });
  }

  function reportError(message, stack, extra) {
    postToHost(Object.assign({
      type: 'starhive:error',
      message: String(message || 'Unknown runtime error'),
      stack: typeof stack === 'string' ? stack : undefined,
    }, extra || {}));
  }

  window.addEventListener('error', (event) => {
    const target = event && event.target;
    if (target && target !== window && target.tagName === 'SCRIPT') {
      const src = target.getAttribute('data-source') || target.getAttribute('src') || 'inline module';
      reportError('Failed to load script: ' + src, undefined, { filename: String(src) });
      return;
    }
    const err = event && event.error;
    reportError(
      (err && err.message) || (event && event.message) || 'Script error',
      err && err.stack,
      {
        filename: event && event.filename ? String(event.filename) : undefined,
        lineno: event && typeof event.lineno === 'number' ? event.lineno : undefined,
        colno: event && typeof event.colno === 'number' ? event.colno : undefined,
      },
    );
  }, true);

  window.addEventListener('unhandledrejection', (event) => {
    const reason = event && event.reason;
    const message = reason instanceof Error ? reason.message : String(reason || 'Unhandled promise rejection');
    const stack = reason instanceof Error ? reason.stack : undefined;
    reportError(message, stack);
  });

  window.addEventListener('message', (event) => {
    if (event.source !== window.parent) return;
    const msg = event.data;
    if (!msg || typeof msg !== 'object' || msg.channelToken !== TOKEN) return;

    if (msg.type === 'starhive:response' && typeof msg.reqId === 'string') {
      const entry = pending.get(msg.reqId);
      if (!entry) return;
      pending.delete(msg.reqId);
      if (msg.ok) entry.resolve(msg.result);
      else entry.reject(new Error(typeof msg.error === 'string' ? msg.error : 'Bridge RPC failed'));
      return;
    }

    if (msg.type === 'starhive:theme') {
      const root = document.documentElement;
      if (msg.scheme === 'dark' || msg.scheme === 'light') {
        root.dataset.scheme = msg.scheme;
        root.style.colorScheme = msg.scheme;
      }
      if (msg.cssVars && typeof msg.cssVars === 'object') {
        for (const [key, value] of Object.entries(msg.cssVars)) {
          if (typeof value === 'string') root.style.setProperty(key, value);
        }
      }
      return;
    }

    if (msg.type === 'starhive:hostState') {
      cachedHostState = msg.state;
      for (const cb of stateListeners) {
        try { cb(msg.state); } catch (err) { reportError(err && err.message, err && err.stack); }
      }
      return;
    }

    if (msg.type === 'starhive:data' && typeof msg.key === 'string') {
      const set = dataListeners.get(msg.key);
      if (!set) return;
      for (const cb of set) {
        try { cb(msg.data); } catch (err) { reportError(err && err.message, err && err.stack); }
      }
    }
  });

  const api = Object.freeze({
    ready: sendReady,
    host: Object.freeze({
      getState: () => callHost('host.getState').then((state) => {
        cachedHostState = state;
        return state;
      }),
      onStateChange: (cb) => {
        if (typeof cb !== 'function') return () => {};
        stateListeners.add(cb);
        if (cachedHostState !== null) {
          queueMicrotask(() => {
            if (stateListeners.has(cb) && cachedHostState !== null) cb(cachedHostState);
          });
        }
        return () => { stateListeners.delete(cb); };
      },
    }),
    data: Object.freeze({
      read: (key) => callHost('data.read', { key }),
      onChange: (key, cb) => {
        if (typeof key !== 'string' || typeof cb !== 'function') return () => {};
        let set = dataListeners.get(key);
        if (!set) {
          set = new Set();
          dataListeners.set(key, set);
        }
        set.add(cb);
        return () => {
          const cur = dataListeners.get(key);
          if (!cur) return;
          cur.delete(cb);
          if (cur.size === 0) dataListeners.delete(key);
        };
      },
      listProjectFiles: (projectPath, relDir) =>
        callHost('data.listProjectFiles', relDir !== undefined ? { projectPath, relDir } : { projectPath }),
      readProjectFile: (projectPath, relPath) =>
        callHost('data.readProjectFile', { projectPath, relPath }),
    }),
    ui: Object.freeze({
      prefillChat: (text) => callHost('ui.prefillChat', { text }),
      openTab: (tabId) => callHost('ui.openTab', { tabId }),
      openTask: (chatId) => callHost('ui.openTask', { chatId }),
      requestRunFlow: (flowId) => callHost('ui.requestRunFlow', { flowId }),
      openExternal: (url) => callHost('ui.openExternal', { url }),
      openAsset: (path, options) => {
        const payload = { path };
        if (options && typeof options === 'object') {
          if (options.mode === 'preview' || options.mode === 'download') {
            payload.mode = options.mode;
          }
          if (typeof options.filename === 'string' && options.filename.trim().length > 0) {
            payload.filename = options.filename;
          }
        }
        return callHost('ui.openAsset', payload);
      },
      downloadAsset: (path, filename) => {
        const payload = { path, mode: 'download' };
        if (typeof filename === 'string' && filename.trim().length > 0) {
          payload.filename = filename;
        }
        return callHost('ui.openAsset', payload);
      },
    }),
  });

  document.addEventListener('click', (event) => {
    if (!event || event.defaultPrevented) return;
    if (typeof event.button === 'number' && event.button !== 0) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const target = event.target;
    const el = target && target.nodeType === 1 ? target : (target && target.parentElement ? target.parentElement : null);
    const anchor = el && typeof el.closest === 'function' ? el.closest('a[href]') : null;
    if (!anchor) return;
    const rawHref = (anchor.getAttribute('href') || '').trim();
    if (!rawHref || rawHref.startsWith('#') || rawHref.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(rawHref)) {
      return;
    }
    event.preventDefault();
    const isDownload = anchor.hasAttribute('download');
    const downloadAttr = isDownload ? (anchor.getAttribute('download') || '').trim() : '';
    const payload = { path: rawHref, mode: isDownload ? 'download' : 'preview' };
    if (downloadAttr.length > 0) payload.filename = downloadAttr;
    callHost('ui.openAsset', payload).catch((err) => {
      reportError(err && err.message ? err.message : 'Failed to open asset', err && err.stack);
    });
  }, true);

  Object.defineProperty(window, 'starhive', {
    value: api,
    writable: false,
    configurable: false,
    enumerable: true,
  });

  function maybeAutoReady() {
    const manualMeta = document.querySelector('meta[name="starhive-manual-ready"][content="true"]');
    if (window.__STARHIVE_MANUAL_READY__ === true || manualMeta !== null) return;
    setTimeout(sendReady, 0);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', maybeAutoReady, { once: true });
  } else {
    maybeAutoReady();
  }${swipeBlock}
})();
</script>`
}

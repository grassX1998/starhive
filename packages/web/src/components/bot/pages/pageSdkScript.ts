import type { ResolvedScheme } from '../../../state/persistence'

function escapeScriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/<\//g, '<\\/')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}

/** 生成注入沙箱 `<head>` 的令牌化 `window.starhive` SDK 胶水脚本。 */
export function buildSdkBootstrapScript(channelToken: string, scheme: ResolvedScheme): string {
  const tokenJson = escapeScriptJson(channelToken)
  const schemeJson = escapeScriptJson(scheme)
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
    }),
  });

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
  }
})();
</script>`
}

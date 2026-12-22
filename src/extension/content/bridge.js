/**
 * content/bridge.js —— 扩展隔离世界（ISOLATED world）
 *
 * 独立世界拿不到页面的 window._webmsxyw，但能拿到 chrome.* API。
 * 这一层只做三件事：转发调用请求、回收调用结果、中转被动抓到的数据。
 */
(() => {
  // 允许被 chrome.scripting 重复注入，这里做幂等
  if (window.__xhsBridgeInjected) return;
  window.__xhsBridgeInjected = true;

  const CALL_KEY = '__XHS_CALL__';
  const RESULT_KEY = '__XHS_CALL_RESULT__';
  const CAPTURE_KEY = '__XHS_PASSIVE__';

  const pending = new Map();
  let seq = 0;

  window.addEventListener('message', (ev) => {
    if (ev.source !== window) return;
    const d = ev.data;
    if (!d) return;

    if (d[RESULT_KEY] === true) {
      const p = pending.get(d.id);
      if (!p) return;
      pending.delete(d.id);
      clearTimeout(p.timer);
      if (d.ok) p.resolve(d.data);
      else p.reject(new Error(d.error || '调用失败'));
      return;
    }

    if (d[CAPTURE_KEY] === true) {
      try {
        chrome.runtime.sendMessage({ type: 'PASSIVE_CAPTURE', path: d.path, data: d.data });
      } catch (e) {
        /* 扩展已重载，忽略 */
      }
      return;
    }

    if (d.__XHS_SIGN_READY__ === true) {
      try {
        chrome.runtime.sendMessage({ type: 'SIGN_STATUS', ready: !!d.ready });
      } catch (e) {
        /* 忽略 */
      }
    }
  });

  function callInPage(path, method, body, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('调用超时：页面可能未就绪，请刷新小红书页面后重试'));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      window.postMessage({ [CALL_KEY]: true, id, path, method, body }, '*');
    });
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.type !== 'XHS_API') return undefined;

    callInPage(msg.path, msg.method || 'GET', msg.body)
      .then((data) => sendResponse({ ok: true, data }))
      .catch((err) => sendResponse({ ok: false, error: String((err && err.message) || err) }));

    return true;
  });
})();

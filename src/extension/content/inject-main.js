/**
 * content/inject-main.js —— 页面主世界（MAIN world）
 *
 * 两件事：
 * 1. 主动调用：用页面自己的签名函数 window._webmsxyw 生成 X-s / X-t，
 *    在页面上下文里发请求，借用户的登录 cookie 访问 edith.xiaohongshu.com。
 * 2. 被动兜底：旁路监听页面自己发出的「关注 / 粉丝」请求，
 *    万一主动调用被拦，用户在主页手动点一下 Tab 也能把数据收上来。
 */
(() => {
  const CALL_KEY = '__XHS_CALL__';
  const RESULT_KEY = '__XHS_CALL_RESULT__';
  const CAPTURE_KEY = '__XHS_PASSIVE__';
  const API_ORIGIN = 'https://edith.xiaohongshu.com';

  const PASSIVE_PATHS = ['/api/sns/web/v1/user/followings/self', '/api/sns/web/v1/user/followers'];

  if (window.__xhsHelperInjected) return;
  window.__xhsHelperInjected = true;

  /* ---------------- 签名直调 ---------------- */

  function sign(path, method, body) {
    const fn = window._webmsxyw;
    if (typeof fn !== 'function') {
      throw new Error('签名函数不可用：请在 www.xiaohongshu.com 已登录状态下刷新页面后重试');
    }
    let signed;
    try {
      signed = method === 'GET' ? fn(path, undefined) : fn(path, body || {});
    } catch (e) {
      // 个别版本对 GET 传 undefined 会抛错，退回空对象
      signed = fn(path, {});
    }
    if (!signed || !signed['X-s'] || !signed['X-t']) {
      throw new Error('签名生成失败（返回结构异常）');
    }
    return signed;
  }

  async function callApi(path, method = 'GET', body) {
    const fullPath = path.startsWith('/') ? path : '/' + path;
    const signed = sign(fullPath, method, body);

    const headers = {
      Accept: 'application/json, text/plain, */*',
      'Content-Type': 'application/json;charset=UTF-8'
    };
    // 签名对象一般返回 X-s / X-t，个别版本还会带 X-s-common，统一透传
    for (const key of Object.keys(signed)) {
      if (/^x-/i.test(key)) headers[key] = signed[key];
    }
    if (!headers['X-s'] || !headers['X-t']) {
      throw new Error('签名头缺失，请在已登录的小红书页面刷新后重试');
    }

    const res = await fetch(API_ORIGIN + fullPath, {
      method,
      headers,
      body: method === 'GET' ? undefined : JSON.stringify(body || {}),
      credentials: 'include'
    });

    if (res.status === 461 || res.status === 471 || res.status === 403) {
      throw new Error(`触发平台风控校验（HTTP ${res.status}），请暂停 10 分钟后再试`);
    }
    if (!res.ok) {
      throw new Error(`请求失败 HTTP ${res.status}`);
    }

    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch (e) {
      throw new Error('响应不是 JSON，可能被风控页面拦截');
    }
    if (json && (json.success === false || (json.code !== undefined && json.code !== 0 && json.code !== 200))) {
      throw new Error(json.msg || `接口返回异常 code=${json.code}`);
    }
    return json;
  }

  window.addEventListener('message', async (ev) => {
    if (ev.source !== window) return;
    const d = ev.data;
    if (!d || d[CALL_KEY] !== true) return;

    try {
      const data = await callApi(d.path, d.method || 'GET', d.body);
      window.postMessage({ [RESULT_KEY]: true, id: d.id, ok: true, data }, '*');
    } catch (err) {
      window.postMessage({ [RESULT_KEY]: true, id: d.id, ok: false, error: String((err && err.message) || err) }, '*');
    }
  });

  /* ---------------- 被动兜底抓取 ---------------- */

  function keepPassive(url, respText) {
    const path = url.replace(API_ORIGIN, '').split('?')[0];
    const hit = PASSIVE_PATHS.find((p) => path.endsWith(p));
    if (!hit) return;
    let json;
    try {
      json = JSON.parse(respText);
    } catch (e) {
      return;
    }
    try {
      window.postMessage({ [CAPTURE_KEY]: true, path: hit, data: json }, '*');
    } catch (e) {
      /* 忽略 */
    }
  }

  const rawFetch = window.fetch;
  if (typeof rawFetch === 'function') {
    window.fetch = function (...args) {
      const input = args[0];
      const url = typeof input === 'string' ? input : input && input.url ? input.url : '';
      const promise = rawFetch.apply(this, args);
      if (url && PASSIVE_PATHS.some((p) => url.split('?')[0].endsWith(p))) {
        promise
          .then((res) => {
            res
              .clone()
              .text()
              .then((t) => keepPassive(url, t))
              .catch(() => {});
          })
          .catch(() => {});
      }
      return promise;
    };
  }

  /* ---------------- 签名可用性探测 ---------------- */

  let ticks = 0;
  const timer = setInterval(() => {
    ticks += 1;
    if (typeof window._webmsxyw === 'function') {
      clearInterval(timer);
      window.postMessage({ __XHS_SIGN_READY__: true, ready: true }, '*');
      return;
    }
    if (ticks >= 25) {
      clearInterval(timer);
      window.postMessage({ __XHS_SIGN_READY__: true, ready: false }, '*');
    }
  }, 600);
})();

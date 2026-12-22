/**
 * offscreen/ocr.js —— 本地 OCR 服务
 *
 * 为什么必须放在 offscreen 文档里：
 *   MV3 的 Service Worker 不能 new Worker，也没有 DOM；
 *   而内容脚本跑在小红书页面的 CSP 下，加载扩展内的 wasm 会被拦。
 *   chrome.offscreen 是官方给出的唯一稳妥落点。
 */
(() => {
  let workerPromise = null;

  function getWorker() {
    if (workerPromise) return workerPromise;
    workerPromise = Tesseract.createWorker('chi_sim', 1, {
      workerPath: chrome.runtime.getURL('vendor/tesseract/worker.min.js'),
      corePath: chrome.runtime.getURL('vendor/tesseract/tesseract-core-simd.wasm.js'),
      langPath: chrome.runtime.getURL('vendor/tesseract/lang'),
      logger: () => {}
    }).catch((err) => {
      workerPromise = null;
      throw err;
    });
    return workerPromise;
  }

  async function run(url) {
    const worker = await getWorker();

    // 在扩展上下文里下载图片：host_permissions 已包含 xhscdn，不受 CORS 限制
    const res = await fetch(url, { credentials: 'omit' });
    if (!res.ok) throw new Error(`图片下载失败 HTTP ${res.status}`);
    const blob = await res.blob();
    if (!blob.size) throw new Error('图片为空');

    const { data } = await worker.recognize(blob);
    return {
      text: String(data.text || ''),
      confidence: Math.round(data.confidence || 0)
    };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.type !== 'OCR_RUN') return undefined;

    run(msg.url)
      .then((r) => sendResponse(Object.assign({ ok: true }, r)))
      .catch((err) => sendResponse({ ok: false, error: String((err && err.message) || err) }));

    return true;
  });

  // 预热：offscreen 文档一创建就把 worker 建好，省掉第一张图的等待
  getWorker().catch(() => {});
})();

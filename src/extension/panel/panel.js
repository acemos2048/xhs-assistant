/**
 * panel.js —— 侧边栏面板（编排 + UI）
 *
 * 三条链路：
 *   1. 关注对账：关注全量 − 粉丝中 fstatus==='both' ⇒ 单向关注
 *   2. 群消息扫描：群历史消息 → 文本关键词 / 图片 OCR / 人群筛选 ⇒ 候选人群
 *   3. 扫描结果：候选人群 − 我已关注 ⇒ 按人展示需要我去关注的人
 */
(() => {
  const API = {
    me: '/api/sns/web/v2/user/me',
    selfinfo: '/api/sns/web/v1/user/selfinfo',
    following: '/api/sns/web/v1/user/followings/self',
    followers: '/api/sns/web/v1/user/followers',
    groups: '/api/im/web/chats/group',
    members: '/api/im/web/v2/group/members',
    history: '/api/im/web/red/group/messages/history'
  };

  const STORE_KEY = 'xhs_panel_state_v2';
  const DELAY_MIN = 900;
  const DELAY_MAX = 1800;
  const MAX_PAGES = 200;
  const RENDER_CHUNK = 80;
  const OCR_CACHE_LIMIT = 4000;
  const DEFAULT_START_MIN = 30; // 默认只看最近 30 分钟的消息
  const MAX_SCANS = 10; // 最多保留多少条扫描结果

  const $ = (id) => document.getElementById(id);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const rand = (a, b) => Math.floor(a + Math.random() * (b - a));

  const S = {
    tabId: null,
    me: null,
    following: [],
    fans: [],
    ignored: [],
    lastSyncAt: 0,
    complete: false,
    running: false,
    stop: false,

    groups: [],
    selectedGroups: new Set(),
    scans: [],
    activeScanId: '',
    ignoredHits: [],
    expandedHits: new Set(),
    keywords: (window.XhsMsg && window.XhsMsg.DEFAULT_KEYWORDS) || ['互关'],
    audience: 'all',
    limitPerGroup: 500,
    startBeforeMin: DEFAULT_START_MIN,
    ocrCache: {},
    scanning: false,
    scanStop: false,

    activeTab: 'all',
    search: '',
    filterNotFollowingMe: false,
    renderLimit: RENDER_CHUNK,
    followingBy: new Map(),
    fanBy: new Map(),
    hitBy: new Map()
  };

  /* ---------------- 小工具 ---------------- */

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  let toastTimer = null;
  function toast(text) {
    const el = $('toast');
    el.textContent = text;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2200);
  }

  function setProgress(text, isError) {
    const el = $('progress');
    el.textContent = text || '';
    el.classList.toggle('err', !!isError);
  }

  function setScanProgress(text, isError) {
    const el = $('scanProgress');
    el.textContent = text || '';
    el.classList.toggle('err', !!isError);
  }

  function fmtTime(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    const now = new Date();
    const sameDay = d.toDateString() === now.toDateString();
    return sameDay
      ? d.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' })
      : d.toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' });
  }

  /* ---------------- 归一 ---------------- */

  function normFollowing(raw) {
    return {
      user_id: raw.user_id,
      nickname: raw.nickname || '',
      avatar: raw.image || raw.images || '',
      desc: raw.desc || '',
      fanCount: raw.fan_count,
      xsec_token: raw.xsec_token || '',
      follow_status: raw.follow_status
    };
  }

  function normFan(raw) {
    return {
      user_id: raw.user_id,
      nickname: raw.nickname || '',
      avatar: raw.images || raw.image || '',
      desc: raw.desc || '',
      fanCount: raw.fans,
      xsec_token: raw.xsec_token || '',
      fstatus: raw.fstatus || ''
    };
  }

  function dedupe(list) {
    const seen = new Set();
    const out = [];
    for (const item of list) {
      if (!item || !item.user_id || seen.has(item.user_id)) continue;
      seen.add(item.user_id);
      out.push(item);
    }
    return out;
  }

  /* ---------------- 关系计算 ---------------- */

  /**
   * 小红书关注列表接口每一条都带 follow_status：
   * 这个字段就是关注页上那个「互相关注 / 已关注」按钮的来源，最可靠。
   *
   * 它只有 1 和 2 两个值，但不保证版本间语义稳定，所以这里做自动校准：
   * 拿粉丝列表做参照，出现在粉丝里比例更高的那个值 = 互相关注。
   */
  let derivedCache = null;

  function fanIdSet() {
    return new Set(S.fans.map((f) => f.user_id));
  }

  function detectMutualStatus(fans) {
    const inFans = { 1: 0, 2: 0 };
    const notInFans = { 1: 0, 2: 0 };
    for (const u of S.following) {
      const k = String(u.follow_status);
      if (k !== '1' && k !== '2') continue;
      if (fans.has(u.user_id)) inFans[k] += 1;
      else notInFans[k] += 1;
    }
    const r1 = inFans[1] + notInFans[1] ? inFans[1] / (inFans[1] + notInFans[1]) : 0;
    const r2 = inFans[2] + notInFans[2] ? inFans[2] / (inFans[2] + notInFans[2]) : 0;
    if (!inFans[1] && !inFans[2]) return '1'; // 没有粉丝数据可参照时按实测默认
    return r1 >= r2 ? '1' : '2';
  }

  function derived() {
    const stamp = `${S.lastSyncAt}|${S.following.length}|${S.fans.length}`;
    if (derivedCache && derivedCache.stamp === stamp) return derivedCache;
    const fans = fanIdSet();
    derivedCache = { stamp, fans, mutual: detectMutualStatus(fans) };
    return derivedCache;
  }

  function followingIdSet() {
    return new Set(S.following.map((u) => u.user_id));
  }

  /** 判断某个关注对象是否互关：优先看 follow_status，缺失时退回粉丝列表 */
  function isMutualUser(u, d) {
    const fs = String(u.follow_status);
    if (fs === '1' || fs === '2') return fs === d.mutual;
    return d.fans.has(u.user_id);
  }

  function mutualList() {
    const d = derived();
    return S.following.filter((u) => isMutualUser(u, d));
  }

  function oneWayList() {
    const d = derived();
    const ign = new Set(S.ignored);
    return S.following.filter((u) => !ign.has(u.user_id) && !isMutualUser(u, d));
  }

  /**
   * 无效粉丝：关注列表标着「互相关注」，但粉丝列表接口里查无此人。
   * 通常是对方已经取关、而关注列表的状态还没刷新，或者粉丝接口本身不返回。
   */
  function staleMutualList() {
    const d = derived();
    const ign = new Set(S.ignored);
    return S.following.filter((u) => !ign.has(u.user_id) && isMutualUser(u, d) && !d.fans.has(u.user_id));
  }

  /** 某份扫描结果里「我还没关注、也没忽略」的人，按时间倒序 */
  function pendingOf(hits) {
    const fol = followingIdSet();
    const ign = new Set(S.ignoredHits);
    return (hits || [])
      .filter((h) => h.userId && !fol.has(h.userId) && !ign.has(h.userId))
      .sort((a, b) => (b.at || 0) - (a.at || 0));
  }

  /** 当前查看的扫描结果（找不到则退回最新的那条） */
  function activeScan() {
    if (!S.scans.length) return null;
    return S.scans.find((s) => s.id === S.activeScanId) || S.scans[0];
  }

  function hitList() {
    const s = activeScan();
    return s ? pendingOf(s.hits) : [];
  }

  /* ---------------- 持久化 ---------------- */

  async function save() {
    const payload = {
      me: S.me,
      following: S.following,
      fans: S.fans,
      ignored: S.ignored,
      lastSyncAt: S.lastSyncAt,
      complete: S.complete,
      scans: S.scans,
      activeScanId: S.activeScanId,
      ignoredHits: S.ignoredHits,
      keywords: S.keywords,
      audience: S.audience,
      limitPerGroup: S.limitPerGroup,
      startBeforeMin: S.startBeforeMin,
      ocrCache: S.ocrCache
    };
    await chrome.storage.local.set({ [STORE_KEY]: payload });
  }

  let saveTimer = null;
  function saveDebounced(ms = 800) {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => save().catch(() => {}), ms);
  }

  async function load() {
    const got = await chrome.storage.local.get(STORE_KEY);
    const d = got[STORE_KEY];
    if (!d) return;
    S.me = d.me || null;
    S.following = d.following || [];
    S.fans = d.fans || [];
    S.ignored = d.ignored || [];
    S.lastSyncAt = d.lastSyncAt || 0;
    S.complete = !!d.complete;
    S.scans = Array.isArray(d.scans) ? d.scans : [];
    S.activeScanId = d.activeScanId || '';
    // 兼容旧版本：把以前单份的 hits 迁移成一条扫描结果
    if (!S.scans.length && Array.isArray(d.hits) && d.hits.length) {
      S.scans = [
        {
          id: 'legacy',
          at: d.lastSyncAt || Date.now(),
          groups: [],
          totalMsgs: 0,
          ocrCount: 0,
          hits: d.hits
        }
      ];
      S.activeScanId = 'legacy';
    }
    if (S.scans.length && !S.scans.find((s) => s.id === S.activeScanId)) {
      S.activeScanId = S.scans[0].id;
    }
    S.ignoredHits = d.ignoredHits || [];
    if (Array.isArray(d.keywords)) S.keywords = d.keywords;
    S.audience = d.audience === 'stranger' ? 'nonfan' : d.audience || 'all';
    S.limitPerGroup = d.limitPerGroup === undefined ? 500 : d.limitPerGroup;
    S.startBeforeMin = d.startBeforeMin === undefined ? DEFAULT_START_MIN : Number(d.startBeforeMin) || 0;
    S.ocrCache = d.ocrCache || {};
  }

  /* ---------------- 与页面通信 ---------------- */

  async function findXhsTab() {
    const tabs = await chrome.tabs.query({});
    const ok = tabs.filter((t) => t.url && /^https:\/\/[^/]*xiaohongshu\.com\//.test(t.url));
    return ok.find((t) => t.url.includes('://www.xiaohongshu.com/')) || ok[0] || null;
  }

  async function waitTabReady(tabId, timeoutMs = 25000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (tab && tab.status === 'complete') {
        await sleep(900);
        return true;
      }
      await sleep(400);
    }
    return false;
  }

  async function ensureTab() {
    const existing = await findXhsTab();
    if (existing) {
      S.tabId = existing.id;
      return existing.id;
    }
    const tab = await chrome.tabs.create({ url: 'https://www.xiaohongshu.com/explore', active: true });
    await waitTabReady(tab.id);
    S.tabId = tab.id;
    return tab.id;
  }

  /**
   * 扩展安装/重载之前就打开的页面不会自动注入内容脚本，
   * 这里用 chrome.scripting 手动补一次，省得用户去刷新。
   */
  async function injectContentScripts(tabId) {
    if (!tabId || !chrome.scripting) return;
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ['content/inject-main.js'],
        world: 'MAIN'
      });
    } catch (e) {
      /* 主世界注入失败不致命，可能是页面权限限制 */
    }
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ['content/bridge.js'],
        world: 'ISOLATED'
      });
    } catch (e) {
      /* 忽略 */
    }
  }

  async function api(path, method = 'GET', body, retry = 2) {
    if (!S.tabId) await ensureTab();
    try {
      const res = await chrome.tabs.sendMessage(S.tabId, { type: 'XHS_API', path, method, body });
      if (!res) throw new Error('页面无响应');
      if (!res.ok) throw new Error(res.error || '调用失败');
      return res.data;
    } catch (err) {
      const msg = String((err && err.message) || err);
      if (retry > 0 && /Receiving end|Could not establish|页面无响应/.test(msg)) {
        await injectContentScripts(S.tabId);
        await sleep(600);
        const tab = await chrome.tabs.get(S.tabId).catch(() => null);
        if (!tab) S.tabId = null;
        return api(path, method, body, retry - 1);
      }
      throw err;
    }
  }

  /* ---------------- OCR ---------------- */

  let offscreenPromise = null;
  async function ensureOffscreen() {
    if (offscreenPromise) return offscreenPromise;
    offscreenPromise = (async () => {
      if (chrome.offscreen.hasDocument && (await chrome.offscreen.hasDocument())) return;
      await chrome.offscreen.createDocument({
        url: 'offscreen/offscreen.html',
        reasons: ['WORKERS'],
        justification: '本地中文 OCR 需要 Web Worker 与 WASM'
      });
    })().catch((e) => {
      offscreenPromise = null;
      throw e;
    });
    return offscreenPromise;
  }

  async function ocr(url) {
    if (S.ocrCache[url]) return { text: S.ocrCache[url], cached: true };
    await ensureOffscreen();
    const res = await chrome.runtime.sendMessage({ type: 'OCR_RUN', url });
    if (!res || !res.ok) throw new Error((res && res.error) || 'OCR 失败');
    S.ocrCache[url] = res.text;
    const keys = Object.keys(S.ocrCache);
    if (keys.length > OCR_CACHE_LIMIT) delete S.ocrCache[keys[0]];
    saveDebounced();
    return res;
  }

  /* ---------------- 关注同步 ---------------- */

  async function fetchPages({ label, makeUrl, pickList, pickCursor, pickHasMore, onTick }) {
    const all = [];
    let cursor = '';
    let page = 0;

    while (page < MAX_PAGES) {
      if (S.stop) break;
      await sleep(rand(DELAY_MIN, DELAY_MAX));

      const res = await api(makeUrl(cursor));
      const d = (res && res.data) || {};
      const list = pickList(d) || [];
      all.push(...list);
      page += 1;
      if (onTick) onTick(`${label} 第 ${page} 页 · 累计 ${all.length} 人`);

      const more = pickHasMore(d);
      const next = pickCursor(d);
      if (!more || !next || !list.length || next === cursor) break;
      cursor = next;
    }
    return all;
  }

  async function sync() {
    S.running = true;
    S.stop = false;
    $('btnSync').textContent = '停止';
    $('btnSync').classList.remove('primary');
    $('btnSync').classList.add('danger');
    setProgress('正在连接小红书页面…');

    try {
      await ensureTab();

      const meRes = await api(API.me);
      const me = (meRes && meRes.data) || {};
      if (!me.user_id) throw new Error('未能获取账号信息，请确认已登录');
      S.me = {
        user_id: me.user_id,
        nickname: me.nickname || '',
        red_id: me.red_id || '',
        avatar: me.imageb || me.images || ''
      };
      renderHeader();

      // 先拿官方显示的关注/粉丝总数，用于判断粉丝是否抓全
      let official = null;
      try {
        const info = await api(API.selfinfo);
        const arr = (info && info.data && info.data.interactions) || [];
        const f1 = arr.find((x) => x.type === 'follows');
        const f2 = arr.find((x) => x.type === 'fans');
        official = {
          follows: f1 ? Number(f1.count) : null,
          fans: f2 ? Number(f2.count) : null
        };
      } catch (e) {
        /* 拿不到就按不限量抓 */
      }

      const followingRaw = await fetchPages({
        label: '关注',
        makeUrl: (cursor) =>
          `${API.following}?user_id=${S.me.user_id}&cursor=${encodeURIComponent(cursor)}&order=2&tab_type=all&source=user_profile`,
        pickList: (d) => d.user_list,
        pickCursor: (d) => d.cursor,
        pickHasMore: (d) => !!d.has_more,
        onTick: (t) => setProgress(t)
      });
      if (S.stop) {
        setProgress('已停止，本次未写入数据');
        return;
      }

      const fansRaw = await fetchAllFans(S.me.user_id, official ? official.fans : null);
      if (S.stop) {
        setProgress('已停止，本次未写入数据');
        return;
      }

      S.following = dedupe(followingRaw.map(normFollowing));
      S.fans = dedupe(fansRaw.map(normFan));
      S.complete = true;
      S.lastSyncAt = Date.now();
      await save();

      S.renderLimit = RENDER_CHUNK;
      render();
      const tail = official
        ? ` · 官方显示 关注 ${official.follows} / 粉丝 ${official.fans}${
            official.fans != null && official.fans !== S.fans.length ? '（粉丝未抓全）' : ''
          }`
        : '';
      setProgress(`同步完成 · 关注 ${S.following.length} 人 · 粉丝 ${S.fans.length} 人${tail}`);
      toast('同步完成');
    } catch (err) {
      const msg = String((err && err.message) || err);
      let text = msg;
      if (/Receiving end|Could not establish/.test(msg)) {
        text = '连不上页面里的脚本，请刷新一下小红书页面再点同步';
      } else if (/签名|风控|HTTP 4\d\d|非 JSON|超时/.test(msg)) {
        text = `${msg}（也可在自己主页手动点「关注」「粉丝」滚动，插件会自动收集）`;
      }
      setProgress(text, true);
      toast(text);
    } finally {
      S.running = false;
      S.stop = false;
      $('btnSync').textContent = '同步账户信息';
      $('btnSync').classList.remove('danger');
      $('btnSync').classList.add('primary');
    }
  }

  /**
   * 抓全粉丝列表。
   * 小红书粉丝接口在不同 order 参数下返回的集合可能不一致，
   * 所以先用 order=0 抓；如果比官方显示的粉丝数少，再换 order=1 / order=2 补，取并集。
   */
  async function fetchAllFans(userId, officialCount) {
    const map = new Map();

    async function crawl(query) {
      let cursor = '';
      let page = 0;
      while (page < 60) {
        if (S.stop) break;
        await sleep(rand(DELAY_MIN, DELAY_MAX));
        const res = await api(
          `${API.followers}?user_id=${userId}&cursor=${encodeURIComponent(cursor)}&${query}`
        );
        const d = (res && res.data) || {};
        const list = d.users || [];
        if (!list.length) break;

        for (const raw of list) {
          const u = normFan(raw);
          if (!u.user_id) continue;
          const prev = map.get(u.user_id);
          if (!prev) map.set(u.user_id, u);
          else if (prev.fstatus !== 'both' && u.fstatus === 'both') map.set(u.user_id, u);
        }

        page += 1;
        setProgress(`粉丝 第 ${page} 页 · 累计 ${map.size} 人`);

        const next = d.cursor;
        if (!d.has_more || !next || next === cursor) break;
        cursor = next;
      }
    }

    await crawl('order=0&source=user_profile');
    if (officialCount != null && map.size < officialCount) {
      await crawl('order=1&source=user_profile');
    }
    if (officialCount != null && map.size < officialCount) {
      await crawl('order=2&source=user_profile');
    }

    return Array.from(map.values());
  }

  /** 只重新拉粉丝列表：用于快速核对「未回关」是否因粉丝数据过期而偏多 */
  async function refreshFansOnly() {
    if (S.running) {
      toast('正在同步中，请稍候');
      return;
    }
    if (!S.me || !S.me.user_id) {
      toast('请先点「同步账户信息」');
      return;
    }

    S.running = true;
    S.stop = false;
    $('btnSync').textContent = '停止';
    $('btnSync').classList.remove('primary');
    $('btnSync').classList.add('danger');
    setProgress('正在重新拉取粉丝列表…');

    try {
      await ensureTab();

      // 先拿官方粉丝数，抓不全会自动换参数补
      let official = null;
      try {
        const info = await api(API.selfinfo);
        const arr = (info && info.data && info.data.interactions) || [];
        const f = arr.find((x) => x.type === 'fans');
        if (f) official = Number(f.count) || 0;
      } catch (e) {
        /* 拿不到就算了 */
      }

      const raw = await fetchAllFans(S.me.user_id, official);
      S.fans = dedupe(raw);
      S.lastSyncAt = Date.now();
      await save();
      render();

      const cmp =
        official == null
          ? ''
          : official === S.fans.length
            ? `（账号显示 ${official} 人，已抓全）`
            : `（账号显示 ${official} 人，仍差 ${official - S.fans.length} 人）`;
      setProgress(`粉丝已刷新 · ${S.fans.length} 人${cmp} · 未回关 ${oneWayList().length} 人`);
      toast('粉丝已刷新');
    } catch (err) {
      setProgress(String((err && err.message) || err), true);
    } finally {
      S.running = false;
      S.stop = false;
      $('btnSync').textContent = '同步账户信息';
      $('btnSync').classList.remove('danger');
      $('btnSync').classList.add('primary');
    }
  }

  /** 生成一份数据自检报告，复制给开发者定位问题 */
  async function selfCheck() {
    const fans = new Set(S.fans.map((f) => f.user_id));
    const bump = (obj, key) => {
      obj[key] = (obj[key] || 0) + 1;
    };
    const allDist = {};
    const mutualDist = {};
    const oneWayDist = {};
    for (const u of S.following) {
      const k = String(u.follow_status);
      bump(allDist, k);
      if (fans.has(u.user_id)) bump(mutualDist, k);
      else bump(oneWayDist, k);
    }
    const fanStatusDist = {};
    for (const f of S.fans) bump(fanStatusDist, String(f.fstatus || '(空)'));

    let official = null;
    try {
      const info = await api('/api/sns/web/v1/user/selfinfo');
      const arr = (info && info.data && info.data.interactions) || [];
      official = {
        follows: (arr.find((x) => x.type === 'follows') || {}).count || null,
        fans: (arr.find((x) => x.type === 'fans') || {}).count || null
      };
    } catch (e) {
      official = { error: String((e && e.message) || e) };
    }

    const report = {
      时间: new Date().toLocaleString('zh-CN', { hour12: false }),
      关注_抓到: S.following.length,
      粉丝_抓到: S.fans.length,
      官方计数: official,
      判定为互关的follow_status值: derived().mutual,
      互关数: mutualList().length,
      未回关数: oneWayList().length,
      follow_status分布_全部关注: allDist,
      follow_status分布_其中在粉丝列表: mutualDist,
      follow_status分布_其中不在粉丝列表: oneWayDist,
      粉丝列表fstatus分布: fanStatusDist,
      未回关前5个样本: oneWayList()
        .slice(0, 5)
        .map((u) => `${u.nickname}|${u.user_id}|fs=${u.follow_status}`)
    };

    const text = JSON.stringify(report, null, 2);
    try {
      await navigator.clipboard.writeText(text);
      toast('自检报告已复制，发给开发者即可');
    } catch (e) {
      console.log(text);
      toast('复制失败，报告已打印到控制台');
    }
    return report;
  }

  /* ---------------- 群扫描 ---------------- */

  async function loadGroups() {
    $('btnLoadGroups').disabled = true;
    $('groupHint').textContent = '加载中…';
    try {
      await ensureTab();
      const res = await api(`${API.groups}?limit=100&complete=true&page=0&source=pc`);
      const chats = (res && res.data && res.data.chats) || [];
      const prev = S.selectedGroups;
      S.groups = chats
        .map((c) => ({
          groupId: c.group_id,
          name: (c.info && c.info.group_name) || c.group_id,
          userNum: (c.info && c.info.user_num) || 0,
          maxStoreId: c.max_store_id || 0
        }))
        .filter((g) => g.groupId);

      // 默认全选
      const ids = S.groups.map((g) => g.groupId);
      const keep = Array.from(prev).filter((id) => ids.indexOf(id) > -1);
      const sel = keep.length ? keep : ids;
      S.selectedGroups = new Set(sel);

      renderGroups();
    } catch (err) {
      $('groupHint').textContent = '加载失败';
      toast(String((err && err.message) || err));
    } finally {
      $('btnLoadGroups').disabled = false;
    }
  }

  function renderGroups() {
    const box = $('groupList');
    if (!S.groups.length) {
      box.innerHTML = '';
      $('groupHint').textContent = '未加载';
      return;
    }
    box.innerHTML = S.groups
      .map(
        (g) => `
      <label class="gitem">
        <input type="checkbox" data-gid="${esc(g.groupId)}" ${S.selectedGroups.has(g.groupId) ? 'checked' : ''} />
        <span class="gn">${esc(g.name)}</span>
        <span class="gc">${g.userNum || ''}</span>
      </label>`
      )
      .join('');
    $('groupHint').textContent = `共 ${S.groups.length} 个群 · 已选 ${S.selectedGroups.size}`;
  }

  async function fetchMembers(groupId) {
    const map = new Map();
    let page = 0;
    while (page < 40) {
      if (S.scanStop) break;
      await sleep(rand(700, 1300));
      const res = await api(`${API.members}?group_id=${groupId}&limit=100&page=${page}`);
      const d = (res && res.data) || {};
      const list = d.user_infos || [];
      for (const u of list) {
        if (!u.user_id) continue;
        map.set(u.user_id, {
          nickname: u.nickname || '',
          avatar: u.image || '',
          xsec_token: u.xsec_token || ''
        });
      }
      page += 1;
      if (!list.length || page * 100 >= (d.total || 0)) break;
    }
    return map;
  }

  /**
   * 群消息历史接口只支持按 store_id 往回翻，没有时间参数。
   * 所以这里自己按 created_at 过滤，并且一旦某页最早的消息早于开始时间就停止翻页，
   * 既筛对了数据，也少发一半请求。
   */
  async function fetchMessages(group, maxCount, startTs, onTick) {
    const out = [];
    const seen = new Set();
    let cursor = group.maxStoreId || 0;
    let guard = 0;
    const unlimited = !Number.isFinite(maxCount);

    while ((unlimited || out.length < maxCount) && guard < 400) {
      guard += 1;
      if (S.scanStop) break;
      await sleep(rand(DELAY_MIN, DELAY_MAX));

      const res = await api(
        `${API.history}?group_id=${group.groupId}&last_id=${cursor}&start_id=0&limit=30`
      );
      const list = (res && res.data && res.data.out_message_list) || [];
      if (!list.length) break;

      let minStore = Number.MAX_SAFE_INTEGER;
      let oldest = Number.MAX_SAFE_INTEGER;
      let added = 0;
      for (const m of list) {
        const sid = m.store_id || 0;
        if (sid) minStore = Math.min(minStore, sid);
        const ts = m.created_at || 0;
        if (ts) oldest = Math.min(oldest, ts);

        const key = m.id || String(sid);
        if (seen.has(key)) continue;
        seen.add(key);

        if (startTs && ts && ts < startTs) continue;
        out.push(m);
        added += 1;
      }
      if (onTick) onTick(out.length);
      if (!unlimited && out.length >= maxCount) break;

      // 本页最早的消息已经早于开始时间，说明已经翻过头了
      if (startTs && oldest < startTs) break;

      const next = added ? minStore : minStore - 1;
      if (!Number.isFinite(next) || next <= 0) break;
      if (next === cursor) break;
      cursor = next;
    }
    return unlimited ? out : out.slice(0, maxCount);
  }

  function groupEntries(h) {
    if (Array.isArray(h.groups) && h.groups.length) return h.groups;
    if (h.groupId) return [{ id: h.groupId, name: h.groupName || h.groupId, at: h.at }];
    return [];
  }

  /** 把本次扫描逐条收集的消息，按人归并成「一个人 + 他在各群发过的消息」 */
  function mergeInto(entries) {
    const map = new Map();

    for (const e of entries) {
      if (!e.userId) continue;
      let h = map.get(e.userId);
      if (!h) {
        h = {
          userId: e.userId,
          nickname: '',
          avatar: '',
          xsec_token: '',
          redId: '',
          at: 0,
          evidence: '',
          snippet: '',
          groupName: '',
          groups: [],
          messages: []
        };
        map.set(e.userId, h);
      }
      if (!h.nickname && e.nickname) h.nickname = e.nickname;
      if (!h.avatar && e.avatar) h.avatar = e.avatar;
      if (!h.xsec_token && e.xsec_token) h.xsec_token = e.xsec_token;
      if (!h.redId && e.redId) h.redId = e.redId;

      h.messages.push({
        groupId: e.groupId,
        groupName: e.groupName,
        at: e.at,
        evidence: e.evidence,
        snippet: e.snippet
      });
      if (!h.groups.some((g) => g.id === e.groupId)) {
        h.groups.push({ id: e.groupId, name: e.groupName, at: e.at });
      }
    }

    // 每条记录的消息按时间倒序，取最新一条作为默认展示
    for (const h of map.values()) {
      h.messages.sort((a, b) => (b.at || 0) - (a.at || 0));
      const latest = h.messages[0] || {};
      h.at = latest.at || 0;
      h.evidence = latest.evidence || '';
      h.snippet = latest.snippet || '';
      h.groupName = latest.groupName || '';
    }
    return Array.from(map.values());
  }

  async function scan() {
    if (S.scanning) return;
    if (!S.selectedGroups.size) {
      toast('请先选择要分析的群');
      return;
    }

    S.scanning = true;
    S.scanStop = false;
    $('btnScan').textContent = '停止';
    $('btnScan').classList.remove('primary');
    $('btnScan').classList.add('danger');

    const rawLimit = $('selLimit').value;
    const limit = rawLimit === '0' ? Infinity : Number(rawLimit) || 500;
    const keywords = S.keywords;
    const hasKeywords = keywords.length > 0;
    // 相对时间：以「点击筛选消息这一刻」往前推，避免扫到一半时间漂移
    const startTs = S.startBeforeMin ? Date.now() - S.startBeforeMin * 60000 : 0;
    const audience = S.audience || 'all';
    const fanSet = fanIdSet();
    const passAudience = (uid) => {
      if (audience === 'fans') return fanSet.has(uid);
      if (audience === 'nonfan') return !fanSet.has(uid);
      return true;
    };
    const collected = [];
    let totalMsgs = 0;
    let ocrCount = 0;
    let ocrFail = 0;

    try {
      await ensureTab();
      const gids = Array.from(S.selectedGroups);
      let gi = 0;

      for (const gid of gids) {
        if (S.scanStop) break;
        gi += 1;
        const g = S.groups.find((x) => x.groupId === gid) || { groupId: gid, name: gid, maxStoreId: 0 };
        const tag = `[${gi}/${gids.length}] ${g.name}`;

        setScanProgress(`${tag} · 拉取成员…`);
        let members = new Map();
        try {
          members = await fetchMembers(gid);
        } catch (e) {
          /* 成员拉取失败不影响主流程，只是缺头像 */
        }

        setScanProgress(`${tag} · 拉取消息…`);
        const raws = await fetchMessages(g, limit, startTs, (n) =>
          setScanProgress(`${tag} · 已拉取 ${n} 条`)
        );
        totalMsgs += raws.length;

        for (const raw of raws) {
          if (S.scanStop) break;
          const msg = window.XhsMsg.parse(raw, gid);
          if (!msg) continue;
          if (msg.kind !== 'text' && msg.kind !== 'image') continue;

          let evidence = '';
          let snippet = '';
          let targetId = msg.senderId;

          if (msg.kind === 'text') {
            if (hasKeywords && !window.XhsMsg.matchKeywords(msg.text, keywords)) continue;
            evidence = 'text';
            snippet = msg.text.replace(/\s+/g, ' ').slice(0, 90) || '（空消息）';
          } else if (msg.kind === 'image') {
            if (!msg.imageUrl) continue;
            if (!hasKeywords) {
              // 没设关键词时不做判定，图片消息直接计入，省掉 OCR 的时间
              evidence = 'image';
              snippet = '（未设关键词，图片消息直接计入）';
            } else {
              setScanProgress(`${tag} · OCR 第 ${ocrCount + 1} 张…`);
              let text = '';
              try {
                const r = await ocr(msg.imageUrl);
                text = (r && r.text) || '';
              } catch (e) {
                ocrFail += 1;
              }
              ocrCount += 1;
              if (!window.XhsMsg.matchKeywords(text, keywords)) continue;
              evidence = 'image';
              snippet = text.replace(/\s+/g, ' ').slice(0, 90);
            }
          } else {
            continue;
          }

          // 人群筛选：全部 / 我的粉丝 / 非粉丝（不在我的粉丝列表里）
          if (!passAudience(targetId)) continue;

          const m = members.get(targetId) || {};
          collected.push({
            userId: targetId,
            nickname: msg.nickname || m.nickname || '',
            avatar: m.avatar || '',
            xsec_token: m.xsec_token || '',
            redId: '',
            groupId: gid,
            groupName: g.name,
            at: msg.createdAt,
            evidence,
            snippet
          });
        }
      }

      // 每次扫描生成一条独立的扫描结果；本次内多群做去重 + 证据优先级合并
      // 例外：刚开始就点了停止、一条都没扫到时，不生成空结果，保留上一次
      const replaced = !(S.scanStop && collected.length === 0);
      if (replaced) {
        const rec = {
          id: 's' + Date.now(),
          at: Date.now(),
          groups: gids.map((gid) => {
            const g = S.groups.find((x) => x.groupId === gid);
            return { id: gid, name: (g && g.name) || gid };
          }),
          totalMsgs,
          ocrCount,
          hits: mergeInto(collected)
        };
        S.scans.unshift(rec);
        if (S.scans.length > MAX_SCANS) S.scans.length = MAX_SCANS;
        S.activeScanId = rec.id;
      }
      await save();
      render();
      renderScanResult();
      showScanResult();

      setScanProgress(
        replaced
          ? `扫描完成 · 消息 ${totalMsgs} 条 · OCR ${ocrCount} 张${ocrFail ? `（失败 ${ocrFail}）` : ''} · 人数 ${hitList().length}${
              S.complete ? '' : ' · 未同步关注列表，结果可能偏多'
            }`
          : '已停止：本次没有扫到任何数据，已保留上一次结果'
      );
      toast('扫描完成');
    } catch (err) {
      const msg = String((err && err.message) || err);
      setScanProgress(msg, true);
      toast(msg);
    } finally {
      S.scanning = false;
      S.scanStop = false;
      $('btnScan').textContent = '筛选消息';
      $('btnScan').classList.remove('danger');
      $('btnScan').classList.add('primary');
    }
  }

  /* ---------------- 渲染 ---------------- */

  function avatarHtml(url, name) {
    if (url) return `<img src="${esc(url)}" alt="" loading="lazy" />`;
    const ch = (name || '?').trim().slice(0, 1) || '?';
    return `<div class="ava-ph">${esc(ch)}</div>`;
  }

  function renderHeader() {
    const me = S.me;
    if (me && me.avatar) $('avatar').src = me.avatar;
    else $('avatar').removeAttribute('src');

    $('nick').textContent = me ? me.nickname || '未知用户' : '未连接';
    $('redid').textContent = me ? `小红书号 ${me.red_id || '-'}` : '请先打开小红书并登录';

    const stale = S.following.length ? staleMutualList().length : 0;

    $('nFollowing').textContent = S.following.length || '-';
    $('nFans').textContent = S.fans.length || '-';
    $('nStale').textContent = stale;

    $('cAll').textContent = S.following.length;
    $('cFans').textContent = S.fans.length;
    $('cStale').textContent = stale;

    const nIgnored = S.ignored.length + S.ignoredHits.length;
    $('nIgnored').textContent = nIgnored;
    $('linkIgnored').hidden = nIgnored === 0;

    $('lastSync').textContent = S.lastSyncAt
      ? `上次同步 ${new Date(S.lastSyncAt).toLocaleString('zh-CN', { hour12: false })}${
          S.following.length && !S.complete ? '（数据不完整）' : ''
        }`
      : '尚未同步';
  }

  function currentList() {
    if (S.activeTab === 'fans') return S.fans;
    if (S.activeTab === 'stale') return staleMutualList();
    if (S.activeTab === 'all') {
      if (!S.filterNotFollowingMe) return S.following;
      const fans = fanIdSet();
      return S.following.filter((u) => !fans.has(u.user_id));
    }
    return S.following;
  }

  function matchSearch(item) {
    if (!S.search) return true;
    const name = item.nickname || '';
    return name.toLowerCase().includes(S.search);
  }

  const EVIDENCE_LABEL = { card: '卡片', text: '文字', image: '图片' };

  function followingRowHtml(u) {
    const descParts = [];
    if (u.desc) descParts.push(u.desc);
    if (u.fanCount != null && u.fanCount !== '') descParts.push(`粉丝 ${u.fanCount}`);
    const ops =
      S.activeTab === 'fans'
        ? '<button class="mini" data-open>主页</button>'
        : '<button class="mini" data-open>主页</button><button class="mini ghost" data-ignore>忽略</button>';
    return `
      <div class="row" data-id="${esc(u.user_id)}">
        ${avatarHtml(u.avatar, u.nickname)}
        <div class="info">
          <div class="n">${esc(u.nickname || u.user_id)}</div>
          <div class="d">${esc(descParts.join(' · '))}</div>
        </div>
        <div class="ops">${ops}</div>
      </div>`;
  }

  /** 取这个人各群发过的消息（新数据有 messages；老数据退化成一条） */
  function hitMessages(h) {
    if (Array.isArray(h.messages) && h.messages.length) {
      return h.messages.slice().sort((a, b) => (b.at || 0) - (a.at || 0));
    }
    const gs = groupEntries(h);
    if (gs.length) return gs.map((g) => ({ groupName: g.name, at: g.at, evidence: h.evidence, snippet: h.snippet }));
    return [{ groupName: h.groupName, at: h.at, evidence: h.evidence, snippet: h.snippet }];
  }

  function hitRowHtml(h) {
    const msgs = hitMessages(h);
    const latest = msgs[0] || {};
    const expanded = S.expandedHits.has(h.userId);
    const multi = msgs.length > 1;
    const sub = [latest.groupName, EVIDENCE_LABEL[latest.evidence] || '', h.redId ? `小红书号 ${h.redId}` : '', fmtTime(latest.at)]
      .filter(Boolean)
      .join(' · ');

    const toggle = multi
      ? `<a class="expand-link" data-expand>${expanded ? '收起' : `展开 ${msgs.length} 条`}</a>`
      : '';
    const msgsHtml =
      expanded && multi
        ? `<div class="msgs">${msgs
            .map(
              (m) => `
          <div class="msg">
            <div class="msg-head"><span class="mg">${esc(m.groupName || '')}</span><span class="mt">${esc(fmtTime(m.at))}</span></div>
            <div class="ms">${esc(m.snippet || '')}</div>
          </div>`
            )
            .join('')}</div>`
        : '';

    return `
      <div class="row hit-row${expanded ? ' expanded' : ''}" data-id="${esc(h.userId)}">
        ${avatarHtml(h.avatar, h.nickname)}
        <div class="info">
          <div class="n">${esc(h.nickname || h.userId)}</div>
          <div class="d">${esc(sub)}</div>
          ${!expanded && latest.snippet ? `<div class="s">${esc(latest.snippet)}</div>` : ''}
          ${toggle}
          ${msgsHtml}
        </div>
        <div class="ops">
          <button class="mini" data-open>主页</button>
          <button class="mini ghost" data-ignore>忽略</button>
        </div>
      </div>`;
  }

  function renderList() {
    const el = $('list');
    const render = followingRowHtml;
    const matched = currentList().filter(matchSearch);
    const all = matched;

    if (!all.length) {
      let emptyText = '没有匹配的人';
      const tab = S.activeTab;
      if (tab === 'fans') {
        emptyText = S.fans.length ? '没有匹配的粉丝' : '还没有粉丝数据<br />点上方「同步账户信息」拉取';
      } else if (tab === 'stale') {
        emptyText = S.following.length
          ? '没有发现无效粉丝<br />关注列表与粉丝数据是一致的'
          : '还没有数据<br />点上方「同步账户信息」拉取你的关注与粉丝';
      } else if (!S.following.length) {
        emptyText = '还没有数据<br />点上方「同步账户信息」拉取你的关注与粉丝';
      } else if (S.filterNotFollowingMe) {
        emptyText = '你关注的人里都关注了你<br />（没有「没关注我」的人）';
      } else {
        emptyText = '这里没有需要处理的人';
      }
      el.innerHTML = `<div class="empty">${emptyText}</div>`;
      return;
    }

    const shown = all.slice(0, S.renderLimit);
    let html = shown.map(render).join('');

    if (all.length > shown.length) {
      html += `<button class="more" id="btnMore">加载更多（还有 ${all.length - shown.length} 人）</button>`;
    }

    if (S.activeTab === 'stale') {
      html += `<div class="rate-tip" style="padding:4px 12px 14px">「无效粉丝」指关注列表显示互相关注、但粉丝数据里没有返回的人。<br />常见原因是对方已经取关、平台状态没刷新，或粉丝接口本身不完整。<br />打开主页确认后，再决定要不要取关。</div>`;
    }

    el.innerHTML = html;
  }

  function render() {
    S.followingBy = new Map(S.following.map((u) => [u.user_id, u]));
    S.fanBy = new Map(S.fans.map((u) => [u.user_id, u]));
    S.hitBy = new Map(hitList().map((h) => [h.userId, h]));
    renderHeader();
    renderList();
  }

  function syncTabButtons() {
    document.querySelectorAll('.tab').forEach((b) => {
      b.classList.toggle('active', b.dataset.tab === S.activeTab);
    });
  }

  /* ---------------- 扫描结果 ---------------- */

  function showScanSetup() {
    $('drawer').hidden = false;
    $('scanSetupView').hidden = false;
    $('scanResultView').hidden = true;
    $('btnViewResult').hidden = !S.scans.length;
    $('btnDrawerClose').textContent = '关闭';
  }

  function showScanResult() {
    $('drawer').hidden = false;
    $('scanSetupView').hidden = true;
    $('scanResultView').hidden = false;
    $('btnDrawerClose').textContent = '关闭';
  }

  function fmtScanAt(at) {
    return new Date(at).toLocaleString('zh-CN', {
      hour12: false,
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit'
    });
  }

  function renderScanResult() {
    const summary = $('scanSummary');
    const hist = $('scanHistory');
    const list = $('scanResultList');
    const rec = activeScan();

    if (!rec) {
      summary.textContent = '还没有扫描结果';
      hist.innerHTML = '';
      $('btnDeleteScan').hidden = true;
      list.innerHTML = '<div class="empty">还没有扫描过群消息<br />点「重新扫描」开始</div>';
      return;
    }

    const pending = pendingOf(rec.hits);
    summary.innerHTML = `本次扫描 · ${esc(fmtScanAt(rec.at))}<br />扫描 ${rec.groups.length} 个群 · 消息 ${rec.totalMsgs} 条 · OCR ${rec.ocrCount} 张 · 人数 <b>${pending.length}</b>`;

    hist.innerHTML = S.scans
      .map((s) => {
        const n = pendingOf(s.hits).length;
        const cls = s.id === rec.id ? 'scan-chip active' : 'scan-chip';
        return `<button class="${cls}" data-scan="${esc(s.id)}">${esc(fmtScanAt(s.at))} · 人数 ${n}</button>`;
      })
      .join('');

    $('btnDeleteScan').hidden = false;
    list.innerHTML = pending.length
      ? pending.map(hitRowHtml).join('')
      : '<div class="empty">本次扫描没有符合条件的人<br />（都已关注或已忽略）</div>';
  }

  /* ---------------- 交互 ---------------- */

  function userInfo(userId) {
    return S.followingBy.get(userId) || S.fanBy.get(userId) || S.hitBy.get(userId) || {};
  }

  function openProfile(userId) {
    const u = userInfo(userId);
    const token = u && u.xsec_token ? `?xsec_token=${encodeURIComponent(u.xsec_token)}&xsec_source=pc_user` : '';
    chrome.tabs.create({ url: `https://www.xiaohongshu.com/user/profile/${userId}${token}` });
  }

  async function ignoreFollowing(userId) {
    if (!userId) return;
    if (!S.ignored.includes(userId)) S.ignored.push(userId);
    await save();
    render();
    toast('已忽略，可在底部恢复');
  }

  async function ignoreHit(userId) {
    if (!userId) return;
    if (!S.ignoredHits.includes(userId)) S.ignoredHits.push(userId);
    await save();
    renderScanResult();
    toast('已忽略，可在底部恢复');
  }

  $('list').addEventListener('click', (e) => {
    if (e.target.closest('#btnRefreshFans')) {
      refreshFansOnly();
      return;
    }
    if (e.target.closest('#btnSelfCheck')) {
      selfCheck();
      return;
    }
    if (e.target.closest('#btnMore')) {
      S.renderLimit += RENDER_CHUNK;
      renderList();
      return;
    }
    const row = e.target.closest('.row');
    if (!row) return;
    const userId = row.dataset.id;
    if (e.target.closest('[data-open]')) openProfile(userId);
    else if (e.target.closest('[data-ignore]')) ignoreFollowing(userId);
  });

  // 扫描结果列表：展开某人的各群消息 / 主页 / 忽略
  $('scanResultList').addEventListener('click', (e) => {
    const row = e.target.closest('.row');
    if (!row) return;
    const userId = row.dataset.id;
    if (e.target.closest('[data-expand]')) {
      if (S.expandedHits.has(userId)) S.expandedHits.delete(userId);
      else S.expandedHits.add(userId);
      renderScanResult();
      return;
    }
    if (e.target.closest('[data-open]')) openProfile(userId);
    else if (e.target.closest('[data-ignore]')) ignoreHit(userId);
  });

  document.querySelectorAll('.tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      S.activeTab = btn.dataset.tab;
      S.renderLimit = RENDER_CHUNK;
      syncTabButtons();
      updateNotFollowingFilter();
      renderList();
    });
  });

  /** 「没关注我」筛选只在我的关注页显示 */
  function updateNotFollowingFilter() {
    const show = S.activeTab === 'all';
    $('lblNotFollowingMe').hidden = !show;
    $('chkNotFollowingMe').checked = show && S.filterNotFollowingMe;
  }

  $('chkNotFollowingMe').addEventListener('change', (e) => {
    S.filterNotFollowingMe = e.target.checked;
    S.renderLimit = RENDER_CHUNK;
    renderList();
  });

  $('search').addEventListener('input', (e) => {
    S.search = e.target.value.trim().toLowerCase();
    S.renderLimit = RENDER_CHUNK;
    renderList();
  });

  $('btnSync').addEventListener('click', () => {
    if (S.running) {
      S.stop = true;
      setProgress('正在停止…');
      return;
    }
    sync();
  });

  $('btnLoadGroups').addEventListener('click', () => {
    loadGroups();
  });

  $('btnScanOpen').addEventListener('click', () => {
    showScanSetup();
    if (!S.groups.length) {
      loadGroups();
    }
  });

  $('btnDrawerClose').addEventListener('click', () => {
    $('drawer').hidden = true;
  });

  $('btnMoreTools').addEventListener('click', () => {
    chrome.tabs.create({ url: chrome.runtime.getURL('panel/about.html') });
  });

  $('btnViewResult').addEventListener('click', () => {
    renderScanResult();
    showScanResult();
  });

  $('btnRescan').addEventListener('click', () => {
    showScanSetup();
  });

  $('btnDeleteScan').addEventListener('click', async () => {
    const rec = activeScan();
    if (!rec) return;
    if (!confirm('确定删除这条扫描结果？')) return;
    S.scans = S.scans.filter((s) => s.id !== rec.id);
    S.activeScanId = S.scans.length ? S.scans[0].id : '';
    await save();
    renderScanResult();
    render();
    toast('已删除该扫描结果');
  });

  $('scanHistory').addEventListener('click', (e) => {
    const chip = e.target.closest('[data-scan]');
    if (!chip) return;
    S.activeScanId = chip.dataset.scan;
    save();
    renderScanResult();
  });

  $('btnSelectAll').addEventListener('click', () => {
    if (!S.groups.length) return;
    if (S.selectedGroups.size === S.groups.length) S.selectedGroups.clear();
    else S.selectedGroups = new Set(S.groups.map((g) => g.groupId));
    renderGroups();
  });

  $('groupList').addEventListener('change', (e) => {
    const cb = e.target.closest('input[data-gid]');
    if (!cb) return;
    if (cb.checked) {
      S.selectedGroups.add(cb.dataset.gid);
    } else {
      S.selectedGroups.delete(cb.dataset.gid);
    }
    $('groupHint').textContent = `共 ${S.groups.length} 个群 · 已选 ${S.selectedGroups.size}`;
  });

  $('selStart').addEventListener('change', (e) => {
    S.startBeforeMin = Number(e.target.value) || 0;
    saveDebounced();
  });

  $('btnScan').addEventListener('click', () => {
    if (S.scanning) {
      S.scanStop = true;
      setScanProgress('正在停止…');
      return;
    }
    scan();
  });

  $('selLimit').addEventListener('change', (e) => {
    S.limitPerGroup = e.target.value === '0' ? 0 : Number(e.target.value) || 500;
    saveDebounced();
  });

  $('selAudience').addEventListener('change', (e) => {
    S.audience = e.target.value || 'all';
    saveDebounced();
  });

  $('inputKeywords').addEventListener('change', (e) => {
    const list = e.target.value
      .split(/[,，\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    S.keywords = list;
    saveDebounced();
    toast(list.length ? `关键词 ${list.length} 个` : '已设为不限关键词，所有发过消息的人都列出');
  });

  $('linkIgnored').addEventListener('click', async () => {
    S.ignored = [];
    S.ignoredHits = [];
    await save();
    render();
    if (!$('scanResultView').hidden) renderScanResult();
    toast('已恢复全部忽略');
  });

  $('btnExport').addEventListener('click', () => {
    const data = {
      exportedAt: new Date().toISOString(),
      me: S.me,
      lastSyncAt: S.lastSyncAt,
      hits: hitList(),
      oneWay: oneWayList(),
      mutual: mutualList(),
      staleMutual: staleMutualList(),
      following: S.following,
      fans: S.fans
    };
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `xhs-follow-check-${Date.now()}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 6000);
  });

  /* ---------------- 被动兜底 ---------------- */

  function handlePassive(path, payload) {
    const d = (payload && payload.data) || {};
    let added = 0;

    if (path.endsWith('/followings/self') && Array.isArray(d.user_list)) {
      const have = followingIdSet();
      for (const raw of d.user_list) {
        const u = normFollowing(raw);
        if (!u.user_id || have.has(u.user_id)) continue;
        have.add(u.user_id);
        S.following.push(u);
        added += 1;
      }
    } else if (path.endsWith('/followers') && Array.isArray(d.users)) {
      for (const raw of d.users) {
        const u = normFan(raw);
        if (!u.user_id) continue;
        const idx = S.fans.findIndex((x) => x.user_id === u.user_id);
        if (idx >= 0) S.fans[idx] = u;
        else {
          S.fans.push(u);
          added += 1;
        }
      }
    }

    if (added > 0) {
      S.lastSyncAt = Date.now();
      save();
      render();
      toast(`被动收集到 ${added} 条新数据`);
    }
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg) return;
    if (msg.type === 'PASSIVE_CAPTURE') handlePassive(msg.path, msg.data);
    else if (msg.type === 'SIGN_STATUS' && !msg.ready) setProgress('页面签名函数未就绪，请刷新小红书页面再同步', true);
  });

  /* ---------------- 启动 ---------------- */

  (async () => {
    await load();
    $('inputKeywords').value = S.keywords.join(' ');
    $('selAudience').value = S.audience || 'all';
    $('selLimit').value = String(S.limitPerGroup);
    $('selStart').value = String(S.startBeforeMin || 0);
    updateNotFollowingFilter();
    render();
    const tab = await findXhsTab().catch(() => null);
    if (tab) {
      S.tabId = tab.id;
      // 面板一打开就补注入一次，避免"扩展装了但页面没刷新"的坑
      injectContentScripts(tab.id).catch(() => {});
    }
  })();
})();

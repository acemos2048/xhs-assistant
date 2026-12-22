/**
 * lib/messages.js —— 群消息解析
 *
 * 实测结构（详见 docs/05）：
 *   content 是字符串，parse 一次得到 { content, nickname, content_type, front_chain }
 *   再按 content_type 二次解析 content
 *
 * content_type:
 *   0  系统/匿名（sender_id === group_id）
 *   1  纯文本
 *   3  个人主页卡片（内含 user_id / 小红书号）
 *   16 图片或表情（imageDataMap => 真图片；smileId => 表情）
 */
(() => {
  const DEFAULT_KEYWORDS = ['互关', '回关', '互赞', '互粉', '关注我', '求关注', '已关', '回访', '关我'];

  function safeParse(text) {
    if (!text || typeof text !== 'string') return null;
    try {
      return JSON.parse(text);
    } catch (e) {
      return null;
    }
  }

  function pickImageUrl(payload) {
    if (!payload || typeof payload !== 'object') return '';
    const map = payload.imageDataMap;
    if (map && typeof map === 'object') {
      // 优先大图，其次预览图
      const order = ['IM_ORIGIN', 'IM_PRV', 'IM_THUMB'];
      for (const key of order) {
        if (map[key] && map[key].url) return map[key].url;
      }
      for (const key of Object.keys(map)) {
        if (map[key] && map[key].url) return map[key].url;
      }
    }
    if (typeof payload.url === 'string' && payload.url) return payload.url;
    return '';
  }

  function parse(raw, groupId) {
    if (!raw || typeof raw !== 'object') return null;

    const senderId = raw.sender_id || '';
    const outer = safeParse(raw.content) || {};
    const type = outer.content_type;
    const nickname = outer.nickname || '';

    const base = {
      id: raw.id || raw.uuid || String(raw.store_id),
      groupId: groupId || raw.receiver_id || '',
      senderId,
      nickname,
      createdAt: raw.created_at || 0,
      storeId: raw.store_id || 0,
      frontChain: outer.front_chain || '',
      kind: 'unknown',
      text: '',
      imageUrl: '',
      card: null
    };

    // 系统消息 / 匿名消息
    if (type === 0 || !senderId || senderId === base.groupId) {
      return Object.assign(base, { kind: 'system' });
    }

    if (type === 1) {
      return Object.assign(base, { kind: 'text', text: String(outer.content || '') });
    }

    if (type === 3) {
      const payload = safeParse(outer.content) || {};
      return Object.assign(base, {
        kind: 'card',
        card: {
          userId: payload.id || '',
          redId: payload.redNumber || '',
          nickname: payload.title || nickname,
          avatar: payload.image || '',
          desc: payload.desc || '',
          fans: payload.fans || ''
        }
      });
    }

    if (type === 16) {
      const payload = safeParse(outer.content) || {};
      if (payload.smileId) {
        return Object.assign(base, { kind: 'emoji' });
      }
      const url = pickImageUrl(payload);
      if (url) {
        return Object.assign(base, { kind: 'image', imageUrl: url });
      }
      return Object.assign(base, { kind: 'emoji' });
    }

    return base;
  }

  function normalizeText(text) {
    return String(text || '').replace(/\s+/g, '');
  }

  /** 返回命中的关键词，未命中返回 '' */
  function matchKeywords(text, keywords) {
    const hay = normalizeText(text);
    if (!hay) return '';
    for (const k of keywords || DEFAULT_KEYWORDS) {
      if (hay.includes(normalizeText(k))) return k;
    }
    return '';
  }

  window.XhsMsg = { parse, matchKeywords, DEFAULT_KEYWORDS };
})();

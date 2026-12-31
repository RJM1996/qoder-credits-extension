/**
 * ============================================================
 * tokenhub-content.js — TokenHub 同源接口请求桥（按需注入）
 * ============================================================
 *
 * 由 background 通过 chrome.scripting.executeScript 按需注入到
 * https://token-hub.alibaba-inc.com/* 页面主框架的隔离世界。
 *
 * 只处理 background 发来的 tokenhub-page-fetch 消息，且严格限制请求地址、
 * 方法与请求体大小；不读取页面数据，也不暴露任何可被网页调用的接口。
 * 请求在页面的同源上下文中执行，credentials:'include' 可正常携带页面
 * 登录态 Cookie（包括扩展后台上下文拿不到的会话/分区 Cookie）。
 * ============================================================
 */

(() => {
  const ALLOWED_URLS = new Set([
    'https://token-hub.alibaba-inc.com/bridge/api/user/usage/analysis/details/query',
    'https://token-hub.alibaba-inc.com/bridge/api/user/usage/credits/quota-summary'
  ]);
  const MAX_BODY_LENGTH = 65536;
  const CONTENT_FETCH_TIMEOUT_MS = 8000;
  const HANDLER_KEY = '__qoderTokenhubPageBridgeHandler';
  const TOKENHUB_ORIGIN_PREFIX = 'https://token-hub.alibaba-inc.com/';

  function currentPageUrl() {
    try {
      return (typeof location !== 'undefined' && location && typeof location.href === 'string')
        ? location.href
        : '';
    } catch (_) {
      return '';
    }
  }

  // 注入完成后主动告知后台「监听器已就绪」，后台可立即握手而不必轮询等待
  function notifyPageReady() {
    try {
      if (!chrome.runtime || typeof chrome.runtime.sendMessage !== 'function') return;
      chrome.runtime.sendMessage({ type: 'tokenhub-page-ready', url: currentPageUrl() }, () => {
        // 读取 lastError，避免后台无监听时在页面控制台留下未检查的运行时错误
        void (chrome.runtime && chrome.runtime.lastError);
      });
    } catch (_) {}
  }

  // 重复注入时替换旧监听器，避免开发重载后多个 listener 同时抢答或旧代码不响应
  if (self[HANDLER_KEY]) {
    try { chrome.runtime.onMessage.removeListener(self[HANDLER_KEY]); } catch (_) {}
  }

  const handler = (message, sender, sendResponse) => {
    if (!message || typeof message !== 'object') return false;
    if (message.type === 'tokenhub-page-ping') {
      // 回传当前文档 URL：后台据此拒绝 about:blank 等非 TokenHub 文档上的假就绪
      if (!sender || sender.id === chrome.runtime.id) sendResponse({ ok: true, url: currentPageUrl() });
      return false;
    }
    if (message.type !== 'tokenhub-page-fetch') return false;
    if (sender && sender.id && sender.id !== chrome.runtime.id) return false;

    if (message.method !== 'POST' || !ALLOWED_URLS.has(message.url) ||
        typeof message.body !== 'string' || message.body.length > MAX_BODY_LENGTH) {
      sendResponse({ ok: false, error: { name: 'Error', message: '非法的 TokenHub 桥接请求' } });
      return false;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CONTENT_FETCH_TIMEOUT_MS);

    fetch(message.url, {
      method: 'POST',
      credentials: 'include',
      redirect: 'manual',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'Accept-Language': 'zh-CN,zh;q=0.9'
      },
      body: message.body,
      signal: controller.signal
    })
      .then(async resp => {
        const text = await resp.text();
        return {
          status: resp.status,
          type: resp.type,
          redirected: resp.redirected,
          contentType: (resp.headers && resp.headers.get('Content-Type')) || '',
          text
        };
      })
      .then(response => {
        clearTimeout(timer);
        sendResponse({ ok: true, response });
      })
      .catch(err => {
        clearTimeout(timer);
        sendResponse({
          ok: false,
          error: {
            name: (err && err.name) || 'Error',
            message: (err && err.message) || 'TokenHub 页面请求失败'
          }
        });
      });

    return true;
  };

  self[HANDLER_KEY] = handler;
  chrome.runtime.onMessage.addListener(handler);
  if (currentPageUrl().indexOf(TOKENHUB_ORIGIN_PREFIX) === 0) notifyPageReady();
})();

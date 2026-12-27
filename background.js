/**
 * ============================================================
 * background.js — Background Service Worker（TokenHub 跨域请求代理）
 * ============================================================
 *
 * 背景（根因）：
 *   popup 页面 origin 为 chrome-extension://<id>，跨域 POST +
 *   Content-Type: application/json 触发 CORS preflight；同时实测在
 *   background service worker 直接 fetch 时，浏览器跨站 Cookie 策略可能
 *   不携带 TokenHub 会话 Cookie（chrome.cookies 也读不到），导致已登录
 *   仍被 302 到 SSO 并误报「登录已过期」。
 *
 *   因此 popup 仍通过 chrome.runtime.sendMessage 交给本 worker 统一编排，
 *   底层 HTTP fetch 由 tokenhub-bridge.js 桥接到 TokenHub 同源页面上下文执行
 *   （复用已打开的 TokenHub 标签页；没有则临时打开非激活标签页并在空闲后关闭）。
 *
 * 职责：
 *   1. importScripts 加载 tokenhub-api.js（worker 中挂 self.TokenHubAPI）
 *   2. 监听消息：
 *      - {type:'tokenhub-usage'} → fetchTokenHubUsage（cursor 分页循环）
 *      - {type:'tokenhub-quota'} → fetchTokenHubQuota（额度摘要）
 *   3. 错误对象不可跨 message channel 序列化（Error → {}），
 *      统一转为 {ok:false, error:{message, status}} 普通对象
 *   4. 成功返回 {ok:true, data:...}
 *
 * 取消机制说明：
 *   AbortSignal 无法跨 message channel 传递。background 侧保留 15s 超时；
 *   popup 侧通过 requestId 比对忽略过期响应（视图/时间范围切换竞态）。
 *
 * Qoder 视图请求保持现状（popup 直接 fetch，其工作正常）。
 * ============================================================
 */

// 加载 TokenHub API 与页面桥接模块（worker 中挂载 self.TokenHubAPI / TokenHubPageBridge）
importScripts('tokenhub-api.js', 'tokenhub-bridge.js');

// background 内的 TokenHub 接口请求统一走同源页面桥接，避免跨站上下文丢 Cookie
const tokenhubPageBridge = self.TokenHubPageBridge.create();
self.TokenHubFetch = tokenhubPageBridge.fetch;

/**
 * 将 Error 转为可序列化的普通对象
 *
 * @param {Error} err - 错误对象
 * @returns {{message: string, status?: number, loginExpired?: boolean}} 可序列化错误
 */
function serializeError(err) {
  const out = { message: (err && err.message) || '未知错误' };
  if (err && err.status !== undefined && err.status !== null) {
    out.status = err.status;
  }
  // 登录过期标记透传（SSO 重定向识别，供 popup 侧判断）
  if (err && err.loginExpired) {
    out.loginExpired = true;
  }
  return out;
}

/**
 * 消息监听：分发 TokenHub 请求
 *
 * 消息格式：
 *   {type:'tokenhub-usage'}                       → 用量明细（周期全量，cursor 分页）
 *   {type:'tokenhub-usage', date:'YYYY-MM-DD'}    → 用量明细（只查当天，按需加载）
 *   {type:'tokenhub-quota'}                       → 额度摘要
 *
 * 响应格式（sendMessage 的 resolve 值）：
 *   成功：{ok:true, data:{items, dayTotals, totalRows, actualWorkNo, isComplete}}
 *         或 {ok:true, data:{cycle, productivity}}
 *   失败：{ok:false, error:{message, status?}}
 */
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== 'object') return false;

  if (message.type === 'tokenhub-usage') {
    // date 参数透传：null/undefined → 周期全量；'YYYY-MM-DD' → 只查当天
    const queryDate = (typeof message.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(message.date))
      ? message.date
      : null;
    // 异步执行，返回 true 保持 message channel 开放
    self.TokenHubAPI.fetchTokenHubUsage(null, null, queryDate)
      .then(data => {
        sendResponse({ ok: true, data });
      })
      .catch(err => {
        sendResponse({ ok: false, error: serializeError(err) });
      });
    return true; // 异步 sendResponse
  }

  if (message.type === 'tokenhub-quota') {
    self.TokenHubAPI.fetchTokenHubQuota()
      .then(data => {
        sendResponse({ ok: true, data });
      })
      .catch(err => {
        sendResponse({ ok: false, error: serializeError(err) });
      });
    return true; // 异步 sendResponse
  }

  // 未识别的消息类型，不处理
  return false;
});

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
 *   3. in-flight Promise 去重：同 type + date 的并发请求共享一次底层请求
 *   4. 短 TTL 内存缓存：只缓存成功结果（默认 10s），错误 / 认证错误不缓存
 *   5. 错误对象不可跨 message channel 序列化（Error → {}），
 *      统一转为 {ok:false, error:{message, status}} 普通对象
 *   6. 成功返回 {ok:true, data:...}
 *
 * 缓存 / 去重说明：
 *   - 缓存 key 包含请求参数（usage: `usage:<date|cycle>`，quota: `quota`），
 *     参数变化天然隔离，不会互相污染
 *   - 消息可携带 force:true 绕过缓存与 in-flight 去重（手动刷新 / 登录恢复），
 *     成功后回写最新结果
 *   - 缓存只存在于 service worker 内存：MV3 SW 空闲约 30s 被回收后自动清空，
 *     TTL 10s 小于 SW 回收阈值，不跨 SW 生命周期残留
 *   - 跨账号保护：认证错误（401/403/loginExpired）立即清空缓存；usage 响应
 *     actualWorkNo 变化时同样清空全部缓存，避免切换账号后命中旧账号数据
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

/** 短 TTL 缓存默认时长（毫秒）：仅缓存成功结果，认证 / 网络 / 服务端错误不缓存 */
const TOKENHUB_SHORT_CACHE_TTL_MS = 10 * 1000;

/**
 * background 请求层运行时状态
 *   - config：TTL 与时钟（生产使用默认值，测试可注入）
 *   - inflight：key → 正在进行的 Promise（合并并发同类请求）
 *   - cache：key → { data, expiresAt }（只含成功结果）
 *   - epoch：缓存代际，认证错误 / 账号切换时递增，旧代际在途结果不再写回缓存
 *   - lastActualWorkNo：最近一次 usage 响应的账号标识，用于检测账号切换
 */
const tokenhubBackgroundState = {
  config: {
    usageCacheTtlMs: TOKENHUB_SHORT_CACHE_TTL_MS,
    quotaCacheTtlMs: TOKENHUB_SHORT_CACHE_TTL_MS,
    now: () => Date.now()
  },
  inflight: new Map(),
  cache: new Map(),
  epoch: 0,
  lastActualWorkNo: null
};

/**
 * 判断错误是否为认证类错误（登录过期 / 未授权 / 禁止）
 *
 * @param {Error} err - 错误对象
 * @returns {boolean} true 表示认证类错误（不缓存，并清空缓存）
 */
function tokenhubIsAuthError(err) {
  if (!err) return false;
  if (err.loginExpired) return true;
  const status = Number(err.status);
  return status === 401 || status === 403;
}

/**
 * 清除已过期的缓存条目（惰性清理，缓存 key 数量很少）
 *
 * @param {object} state - background 状态对象
 */
function tokenhubPruneExpiredCache(state) {
  const now = state.config.now();
  state.cache.forEach((entry, key) => {
    if (!entry || !(entry.expiresAt > now)) {
      state.cache.delete(key);
    }
  });
}

/**
 * 清空短 TTL 缓存与 in-flight 去重表，并递增缓存代际
 *
 * 用于认证错误、账号切换：旧代际的在途请求仍会正常返回给原始调用方，
 * 但不会把结果写回缓存。
 */
function invalidateTokenHubCache() {
  const state = tokenhubBackgroundState;
  state.epoch++;
  state.cache.clear();
  state.inflight.clear();
}

/**
 * 带并发去重与短 TTL 缓存的请求执行器
 *
 * 行为：
 *   - force=true：跳过缓存与 in-flight 去重，直接发起新请求（成功后回写缓存）
 *   - 非 force：命中未过期缓存直接返回；命中在途 Promise 则共享同一 Promise；
 *     否则发起新请求
 *   - 失败不写缓存（Promise 拒绝后 in-flight 立即移除，下次请求可重试）
 *   - 认证错误：清空全部缓存与 in-flight 表
 *
 * @param {string} key - 缓存 / 去重 key（包含全部请求参数）
 * @param {boolean} force - 是否强制绕过缓存与去重
 * @param {string} ttlConfigKey - config 中的 TTL 字段名
 * @param {function(): Promise<object>} fetcher - 底层请求函数
 * @param {function(object, object, number): boolean} [onSuccess] - 成功回调：
 *   返回 true 表示已清理缓存（账号切换），本次结果应以新代际写入缓存
 * @returns {Promise<object>} 请求结果
 */
function tokenhubRequestWithCache(key, force, ttlConfigKey, fetcher, onSuccess) {
  const state = tokenhubBackgroundState;
  const ttl = Math.max(0, Number(state.config[ttlConfigKey]) || 0);

  if (!force) {
    tokenhubPruneExpiredCache(state);
    const cached = state.cache.get(key);
    if (cached) {
      return Promise.resolve(cached.data);
    }
    const inflight = state.inflight.get(key);
    if (inflight) {
      return inflight;
    }
  }

  let epoch = state.epoch;
  const promise = Promise.resolve()
    .then(fetcher)
    .then(data => {
      if (typeof onSuccess === 'function' && onSuccess(state, data, epoch) === true) {
        // 账号切换触发清理：以新代际继续写缓存，避免旧账号数据残留
        epoch = state.epoch;
      }
      if (epoch === state.epoch && ttl > 0) {
        state.cache.set(key, { data, expiresAt: state.config.now() + ttl });
      }
      return data;
    })
    .catch(err => {
      if (tokenhubIsAuthError(err)) {
        invalidateTokenHubCache();
      }
      throw err;
    });

  state.inflight.set(key, promise);
  const cleanup = () => {
    if (state.inflight.get(key) === promise) {
      state.inflight.delete(key);
    }
  };
  promise.then(cleanup, cleanup);
  return promise;
}

/**
 * usage 响应成功回调：检测账号切换（actualWorkNo 变化）
 *
 * 账号切换后清空全部缓存（含 quota），避免新账号命中旧账号数据。
 *
 * @param {object} state - background 状态
 * @param {object} data - usage 响应数据
 * @returns {boolean} true 表示发生了账号切换并已清空缓存
 */
function tokenhubHandleUsageSuccess(state, data) {
  const workNo = data && data.actualWorkNo ? String(data.actualWorkNo) : null;
  if (!workNo) return false;
  const prev = state.lastActualWorkNo;
  state.lastActualWorkNo = workNo;
  if (prev && prev !== workNo) {
    invalidateTokenHubCache();
    return true;
  }
  return false;
}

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
 * 处理 TokenHub 消息并返回数据 Promise
 *
 * 消息格式：
 *   {type:'tokenhub-usage'}                            → 用量明细（周期全量，cursor 分页）
 *   {type:'tokenhub-usage', date:'YYYY-MM-DD'}         → 用量明细（只查当天，按需加载）
 *   {type:'tokenhub-quota'}                            → 额度摘要
 *   {..., force:true}                                  → 跳过短 TTL 缓存与并发去重
 *
 * @param {object} message - 消息对象
 * @returns {Promise<object>|null} 非 TokenHub 消息返回 null
 */
function handleTokenHubMessage(message) {
  if (!message || typeof message !== 'object') return null;
  const force = message.force === true;

  if (message.type === 'tokenhub-usage') {
    // date 参数透传：null/undefined → 周期全量；'YYYY-MM-DD' → 只查当天
    const queryDate = (typeof message.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(message.date))
      ? message.date
      : null;
    // key 包含 date 参数，不同日期 / 周期互不污染
    const key = `usage:${queryDate || 'cycle'}`;
    return tokenhubRequestWithCache(
      key,
      force,
      'usageCacheTtlMs',
      () => self.TokenHubAPI.fetchTokenHubUsage(null, null, queryDate),
      tokenhubHandleUsageSuccess
    );
  }

  if (message.type === 'tokenhub-quota') {
    return tokenhubRequestWithCache(
      'quota',
      force,
      'quotaCacheTtlMs',
      () => self.TokenHubAPI.fetchTokenHubQuota()
    );
  }

  return null;
}

/**
 * 消息监听：分发 TokenHub 请求
 *
 * 响应格式（sendMessage 的 resolve 值）：
 *   成功：{ok:true, data:{items, dayTotals, totalRows, actualWorkNo, isComplete}}
 *         或 {ok:true, data:{cycle, productivity}}
 *   失败：{ok:false, error:{message, status?, loginExpired?}}
 */
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const task = handleTokenHubMessage(message);
  if (!task) return false; // 未识别的消息类型，不处理

  // 异步执行，返回 true 保持 message channel 开放
  task.then(data => {
    sendResponse({ ok: true, data });
  }).catch(err => {
    sendResponse({ ok: false, error: serializeError(err) });
  });
  return true;
});

// 暴露给测试：消息处理、缓存失效与配置（不影响消息监听行为）
self.TokenHubBackground = {
  handleMessage: handleTokenHubMessage,
  invalidateCache: invalidateTokenHubCache,
  config: tokenhubBackgroundState.config,
  state: tokenhubBackgroundState,
  getCacheSize: () => tokenhubBackgroundState.cache.size,
  getInflightSize: () => tokenhubBackgroundState.inflight.size
};

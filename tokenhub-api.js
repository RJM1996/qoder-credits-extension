/**
 * ============================================================
 * tokenhub-api.js — TokenHub 用量 API 请求与分页模块
 * ============================================================
 *
 * 职责：
 *   1. POST 调用 TokenHub 用量明细查询接口（携带登录态 cookie；
 *      background 环境下由 TokenHubFetch 桥接到 TokenHub 页面同源上下文执行）
 *   2. 处理 cursor 游标分页：data.hasMore / data.nextCursor，循环拉全量
 *   3. 15s 超时保护（AbortController）
 *   4. 最大页数限制（防止无限分页）
 *   4.1 单页瞬时失败（网络错误 / 5xx）最多重试 1 次；登录过期 / 4xx 不重试
 *   5. 登录过期（HTTP 401/403 或 errorCode 非 0）抛出带 status 标记的错误
 *   6. POST 调用 TokenHub 额度查询接口（quota-summary）
 *
 * 环境兼容：
 *   本模块同时运行于 popup 页面与 background service worker：
 *   - popup：window.TokenHubAPI
 *   - worker：self.TokenHubAPI（worker 中无 window，通过
 *     typeof window 判断选择挂载目标）
 *
 * 接口：
 *   POST https://token-hub.alibaba-inc.com/bridge/api/user/usage/analysis/details/query
 *   请求体：{ period:"cycle", targetWorkNo:null, packCode:null, appName:null,
 *            modeCode:null, date:null, pageSize:20, cursor:null,
 *            groupPacks:true, groupModes:true }
 *   响应：data.{ actualWorkNo, totalRows, dayTotals[], items[], hasMore, nextCursor }
 *
 * 关键约束：
 *   - credentials: 'include' 携带 token-hub.alibaba-inc.com 登录态 cookie
 *   - background 中优先使用 self.TokenHubFetch（页面桥接请求函数），
 *     避免扩展后台跨站请求上下文缺失 TokenHub 会话 Cookie 导致误判登录过期
 *   - 每页 pageSize 提升到 100 以减少请求轮次
 *   - 未确认服务端单页上限前不继续抬高 pageSize（保持 100），避免服务端
 *     截断 / 拒绝导致数据不完整或报错
 *   - 请求头补齐 Accept-Language，贴近真实浏览器请求，降低网关/WAF 拦截概率
 * ============================================================
 */

/** TokenHub 用量明细查询接口 */
const TOKENHUB_API_URL = 'https://token-hub.alibaba-inc.com/bridge/api/user/usage/analysis/details/query';

/** TokenHub 额度查询接口（配额摘要：周期 + productivity 配额 + 模型名映射） */
const TOKENHUB_QUOTA_API_URL = 'https://token-hub.alibaba-inc.com/bridge/api/user/usage/credits/quota-summary';

/** TokenHub 登录/用量分析页（登录过期跳转目标） */
const TOKENHUB_LOGIN_URL = 'https://token-hub.alibaba-inc.com/bridge/usage/credits';

/** 每页条数（接口默认 20，提升到 100 减少轮次） */
const TOKENHUB_PAGE_SIZE = 100;

/**
 * 单页请求瞬时失败（网络错误 / 5xx）时的最大重试次数
 * 登录过期、4xx、超时取消不重试，避免放大鉴权错误或拖长超时。
 */
const TOKENHUB_PAGE_RETRY_LIMIT = 1;

/** 单页瞬时失败重试前的退避时间（毫秒） */
const TOKENHUB_PAGE_RETRY_DELAY_MS = 300;

/** 最大分页数限制 */
const TOKENHUB_MAX_PAGES = 50;

/** 请求超时时间（毫秒） */
const TOKENHUB_REQUEST_TIMEOUT_MS = 15000;

/**
 * 发起 TokenHub HTTP 请求
 *
 * background service worker 中默认的全局 fetch 处于扩展跨站上下文，部分
 * 浏览器/Cookie 分区策略下不会附带 TokenHub 会话 Cookie（页面已登录但接口
 * 302 跳 SSO）。background 会注入 TokenHubFetch 走同源页面桥接；popup 等
 * 未注入环境保持原生 fetch 行为。
 *
 * @param {string} url - 请求地址
 * @param {object} options - fetch 参数
 * @returns {Promise<Response|object>} 与 fetch Response 兼容的响应对象
 */
function tokenhubHttpFetch(url, options) {
  if (TOKENHUB_GLOBAL && typeof TOKENHUB_GLOBAL.TokenHubFetch === 'function') {
    return TOKENHUB_GLOBAL.TokenHubFetch(url, options);
  }
  return fetch(url, options);
}

/**
 * 将 HTTP 状态码映射为用户友好的错误消息（TokenHub 语境）
 *
 * @param {number} status - HTTP 状态码
 * @returns {string} 友好错误消息
 */
function tokenhubMapHttpError(status) {
  switch (status) {
    case 401:
    case 403:
      return '未登录或登录已过期，请在 TokenHub 重新登录后重试';
    case 429:
      return '请求过于频繁，请稍后重试';
    case 500:
    case 502:
    case 503:
    case 504:
      return 'TokenHub 服务器错误，请稍后重试';
    default:
      return `TokenHub API 请求失败: ${status}`;
  }
}

/**
 * 检测响应是否为 SSO 登录重定向（登录态失效的根因识别）
 *
 * 场景：TokenHub cookie 过期时，服务端把 API 请求 302 重定向到
 * login.alibaba-inc.com SSO 登录页。该域不在 host_permissions 中，
 * worker fetch follow 重定向会被 CORS 拦截（抛 TypeError，被误判为
 * 「网络连接失败」）；且 SSO 页响应无 CORS 头，Chrome 会把该错误记录
 * 到 Service Worker 错误面板（扩展页显示「错误」红点）。
 *
 * 修复：fetch 加 redirect: 'manual'（不 follow 重定向，请求不触达 SSO 域，
 * CORS 错误与 SW 错误红点随之消失），重定向响应 type 为 'opaqueredirect'。
 *
 * @param {Response} resp - fetch 响应
 * @param {string} contentType - 响应 Content-Type 头
 * @returns {boolean} true 表示被重定向到登录页（登录态失效）
 */
function tokenhubIsLoginRedirect(resp, contentType) {
  // manual 模式下 302 重定向 → opaqueredirect（status 0）
  if (resp.type === 'opaqueredirect') return true;
  // 兜底：follow 模式下已发生重定向（resp.redirected）
  if (resp.redirected) return true;
  // 兜底：响应是 HTML（SSO 登录页直出，正常接口应返回 JSON）
  if (contentType && contentType.indexOf('text/html') !== -1) return true;
  return false;
}

/**
 * 构造「登录已过期」错误（带 status 401，供 isAuthError 识别显示登录按钮）
 *
 * @returns {Error} 带 status=401 与 loginExpired 标记的错误
 */
function tokenhubLoginExpiredError() {
  const err = new Error('TokenHub 登录已过期，请点击「登录」重新登录后重试');
  err.status = 401;
  err.loginExpired = true;
  return err;
}

/**
 * 发起单页请求
 *
 * @param {string|null} cursor - 游标（首页传 null）
 * @param {AbortSignal} signal - AbortController 信号
 * @param {string|null} [date=null] - 查询日期（'YYYY-MM-DD'）：
 *   null → period:'cycle' 查询当前周期全量明细（原行为，供近7天/近30天与
 *   预估数据补全使用）；传具体日期 → 只返回当天明细（按时间范围按需加载，
 *   单日数据量小，无 50 页截断问题）
 * @returns {Promise<object>} 响应 JSON（data 字段）
 * @throws {Error} 请求失败时抛出带友好消息与 status 属性的错误
 */
async function tokenhubFetchPage(cursor, signal, date) {
  const body = {
    // date 传具体日期时按天查询；否则按周期全量（period 保持 'cycle'，
    // 接口在 date 非空时优先按 date 过滤，实测 date: "2026-12-22" 只返回当天明细）
    period: 'cycle',
    targetWorkNo: null,
    packCode: null,
    appName: null,
    modeCode: null,
    date: date || null,
    pageSize: TOKENHUB_PAGE_SIZE,
    cursor: cursor || null,
    groupPacks: true,
    groupModes: true
  };

  let resp;
  try {
    resp = await tokenhubHttpFetch(TOKENHUB_API_URL, {
      method: 'POST',
      credentials: 'include', // 携带 token-hub.alibaba-inc.com 登录态 cookie
      // 不 follow 重定向：登录态失效时服务端 302 到 SSO 登录页（未授权域），
      // follow 会触发 CORS 拦截（TypeError → 误判「网络连接失败」）并污染
      // SW 错误面板；manual 模式返回 opaqueredirect，由下方统一识别为登录过期
      redirect: 'manual',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        // 补齐语言头，贴近真实浏览器请求，降低网关/WAF 拦截概率
        'Accept-Language': 'zh-CN,zh;q=0.9'
      },
      body: JSON.stringify(body),
      signal: signal
    });
  } catch (err) {
    if (err.name === 'AbortError') {
      throw new Error('请求超时或已取消，请重试');
    }
    if (err instanceof TypeError) {
      const netErr = new Error('网络连接失败，请检查网络后重试');
      // 标记为可重试（瞬时网络抖动），由 tokenhubFetchPageWithRetry 统一处理
      netErr.retryable = true;
      throw netErr;
    }
    throw err;
  }

  // SSO 登录重定向识别（登录态失效根因，替代误导性的网络错误文案）
  const contentType = resp.headers ? resp.headers.get('Content-Type') : '';
  if (tokenhubIsLoginRedirect(resp, contentType)) {
    throw tokenhubLoginExpiredError();
  }

  if (!resp.ok) {
    const err = new Error(tokenhubMapHttpError(resp.status));
    // 标记状态码，供 popup 判断是否显示"去登录"按钮
    err.status = resp.status;
    // 仅 5xx 视为瞬时服务端错误可重试；401/403/429 等直接抛出
    err.retryable = resp.status >= 500;
    throw err;
  }

  let json;
  try {
    json = await resp.json();
  } catch (err) {
    throw new Error('TokenHub 响应数据格式异常');
  }

  // 业务层错误码校验（登录过期等业务错误常以 errorCode 非 0 返回）
  if (json && json.errorCode !== undefined && json.errorCode !== 0) {
    const err = new Error(json.errorMessage || json.errorMsg || `TokenHub 接口返回错误（errorCode: ${json.errorCode}）`);
    // 常见登录态失效业务码按 401 处理，触发"去登录"按钮
    err.status = (json.errorCode === 401 || json.errorCode === 403) ? json.errorCode : undefined;
    throw err;
  }

  // 校验响应结构
  if (!json || typeof json !== 'object' || !json.data || !Array.isArray(json.data.items)) {
    throw new Error('TokenHub 响应数据格式异常');
  }

  return json.data;
}

/**
 * 判断单页请求错误是否值得重试（仅瞬时网络错误与 5xx）
 *
 * 登录过期（loginExpired / 401 / 403）、限流（429）、超时取消等一律不重试。
 *
 * @param {Error} err - 单页请求抛出的错误
 * @returns {boolean} true 表示可重试
 */
function tokenhubIsRetryablePageError(err) {
  if (!err || err.loginExpired) return false;
  if (err.retryable === true) return true;
  const status = Number(err.status);
  return !isNaN(status) && status >= 500;
}

/**
 * 可被 AbortSignal 中断的延迟（重试退避）
 *
 * @param {number} ms - 延迟毫秒数
 * @param {AbortSignal} signal - 取消信号
 * @returns {Promise<void>}
 */
function tokenhubDelay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(new Error('请求超时或已取消，请重试'));
      return;
    }
    let timer = null;
    function onAbort() {
      if (timer) clearTimeout(timer);
      reject(new Error('请求超时或已取消，请重试'));
    }
    timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * 拉取单页（带瞬时失败重试）
 *
 * 仅对网络错误 / 5xx 重试，最多 TOKENHUB_PAGE_RETRY_LIMIT 次；
 * 重试复用同一页的 15s 超时预算（由调用方计时），超时/取消后不再重试。
 *
 * @param {string|null} cursor - 游标
 * @param {AbortSignal} signal - 取消信号
 * @param {string|null} date - 查询日期
 * @returns {Promise<object>} 响应 JSON 的 data 字段
 */
async function tokenhubFetchPageWithRetry(cursor, signal, date) {
  let attempt = 0;
  for (;;) {
    try {
      return await tokenhubFetchPage(cursor, signal, date);
    } catch (err) {
      const canRetry = attempt < TOKENHUB_PAGE_RETRY_LIMIT
        && !(signal && signal.aborted)
        && tokenhubIsRetryablePageError(err);
      if (!canRetry) throw err;
      attempt++;
      await tokenhubDelay(TOKENHUB_PAGE_RETRY_DELAY_MS, signal);
    }
  }
}

/**
 * 拉取 TokenHub 用量明细（自动 cursor 分页）
 *
 * 核心逻辑：
 *   1. 首页 cursor = null
 *   2. 检查 data.hasMore 与 data.nextCursor，为 true 且非空则继续请求
 *   3. 合并所有页的 items 数组
 *   4. 最大 TOKENHUB_MAX_PAGES 页限制，超出时停止并标记不完整
 *
 * 查询范围（按时间范围按需加载优化）：
 *   - date = null：查询当前周期全量明细（原行为；近7天/近30天视图与
 *     预估数据补全使用）
 *   - date = 'YYYY-MM-DD'：只查询当天明细（「今天」「昨天」视图使用，
 *     单日数据量小，通常 1 页即完成，无 50 页截断问题）
 *
 * @param {function} [onProgress] - 进度回调 (loadedCount, page) => void
 * @param {AbortSignal} [externalSignal] - 外部 AbortSignal（用户切换时取消）
 * @param {string|null} [date=null] - 查询日期（null = 周期全量）
 * @returns {Promise<{items: Array, dayTotals: Array, totalRows: number, isComplete: boolean}>}
 * @throws {Error} 请求失败时抛出
 */
async function fetchTokenHubUsage(onProgress, externalSignal, date) {
  // 创建内部 AbortController，同时监听外部 signal
  const internalController = new AbortController();
  let timeoutHandle = null;

  if (externalSignal) {
    if (externalSignal.aborted) {
      internalController.abort();
    } else {
      externalSignal.addEventListener('abort', () => {
        internalController.abort();
      }, { once: true });
    }
  }

  const allItems = [];
  let dayTotals = [];
  let totalRows = 0;
  let actualWorkNo = null;
  let isComplete = true;
  let page = 1;

  try {
    let cursor = null;
    let hasMore = true;

    while (hasMore) {
      // 每页请求前设置超时
      timeoutHandle = setTimeout(() => {
        internalController.abort();
      }, TOKENHUB_REQUEST_TIMEOUT_MS);

      const data = await tokenhubFetchPageWithRetry(cursor, internalController.signal, date);

      clearTimeout(timeoutHandle);
      timeoutHandle = null;

      // 合并本页数据
      const pageItems = data.items || [];
      allItems.push(...pageItems);

      // 首页时记录汇总信息（后续页通常一致，取首页即可）
      if (page === 1) {
        dayTotals = Array.isArray(data.dayTotals) ? data.dayTotals : [];
        totalRows = Number(data.totalRows) || 0;
        actualWorkNo = data.actualWorkNo || null;
      }

      // 进度回调
      if (typeof onProgress === 'function') {
        onProgress(allItems.length, page);
      }

      // 游标分页：hasMore && nextCursor 才继续
      hasMore = !!(data.hasMore && data.nextCursor);
      cursor = data.nextCursor || null;

      if (hasMore) {
        page++;
        if (page > TOKENHUB_MAX_PAGES) {
          isComplete = false;
          break;
        }
      }
    }

    return { items: allItems, dayTotals, totalRows, actualWorkNo, isComplete };
  } finally {
    if (timeoutHandle) {
      clearTimeout(timeoutHandle);
    }
    if (!internalController.signal.aborted) {
      internalController.abort();
    }
  }
}

/**
 * 拉取 TokenHub 额度摘要（配额 + 周期 + 模型名映射，不缓存）
 *
 * 接口：
 *   POST https://token-hub.alibaba-inc.com/bridge/api/user/usage/credits/quota-summary
 *   请求体：{"language":"zh"}
 *   响应：data.{ cycle, productivity, exclusive }
 *     - cycle: { dateFrom, dateTo, zoneId, startDay }（周期信息，每月 startDay 号重置）
 *     - productivity: { used, total, remaining, percent, modes, apps, breakdown }
 *       modes: [{ key, name, iconUrl }]（模型 key → 名称映射）
 *
 * @param {AbortSignal} [externalSignal] - 外部 AbortSignal（用户切换视图时取消）
 * @returns {Promise<{cycle: object, productivity: object}>} 额度摘要
 * @throws {Error} 请求失败时抛出；401/403 时抛出带 status 属性的登录过期错误
 */
async function fetchTokenHubQuota(externalSignal) {
  const controller = new AbortController();
  const timeoutHandle = setTimeout(() => controller.abort(), TOKENHUB_REQUEST_TIMEOUT_MS);

  // 转发外部取消信号
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener('abort', () => {
        controller.abort();
      }, { once: true });
    }
  }

  try {
    let resp;
    try {
      resp = await tokenhubHttpFetch(TOKENHUB_QUOTA_API_URL, {
        method: 'POST',
        credentials: 'include', // 携带 token-hub.alibaba-inc.com 登录态 cookie
        // 不 follow 重定向：登录态失效时 302 到 SSO 登录页（未授权域），
        // follow 会触发 CORS 拦截并污染 SW 错误面板；manual 模式统一识别为登录过期
        redirect: 'manual',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json',
          // 补齐语言头，贴近真实浏览器请求，降低网关/WAF 拦截概率
          'Accept-Language': 'zh-CN,zh;q=0.9'
        },
        body: JSON.stringify({ language: 'zh' }),
        signal: controller.signal
      });
    } catch (err) {
      if (err.name === 'AbortError') {
        throw new Error('请求超时或已取消，请重试');
      }
      if (err instanceof TypeError) {
        throw new Error('网络连接失败，请检查网络后重试');
      }
      throw err;
    }

    // SSO 登录重定向识别（登录态失效根因，替代误导性的网络错误文案）
    const contentType = resp.headers ? resp.headers.get('Content-Type') : '';
    if (tokenhubIsLoginRedirect(resp, contentType)) {
      throw tokenhubLoginExpiredError();
    }

    if (!resp.ok) {
      const err = new Error(tokenhubMapHttpError(resp.status));
      // 标记状态码，供 popup 判断是否显示"去登录"按钮
      err.status = resp.status;
      throw err;
    }

    let json;
    try {
      json = await resp.json();
    } catch (err) {
      throw new Error('TokenHub 额度响应数据格式异常');
    }

    // 业务层错误码校验（登录过期等业务错误常以 errorCode 非 0 返回）
    if (json && json.errorCode !== undefined && json.errorCode !== 0) {
      const err = new Error(json.errorMessage || json.errorMsg || `TokenHub 额度接口返回错误（errorCode: ${json.errorCode}）`);
      // 常见登录态失效业务码按 401 处理，触发"去登录"按钮
      err.status = (json.errorCode === 401 || json.errorCode === 403) ? json.errorCode : undefined;
      throw err;
    }

    // 校验响应结构（productivity 为主要数据源）
    if (!json || typeof json !== 'object' || !json.data || !json.data.productivity) {
      throw new Error('TokenHub 额度响应数据格式异常');
    }

    return {
      cycle: json.data.cycle || null,
      productivity: json.data.productivity
    };
  } finally {
    clearTimeout(timeoutHandle);
  }
}

// 暴露到全局（popup 环境挂 window，background service worker 环境挂 self）
const TOKENHUB_GLOBAL = (typeof window !== 'undefined') ? window : self;
TOKENHUB_GLOBAL.TokenHubAPI = {
  fetchTokenHubUsage,
  fetchTokenHubQuota,
  tokenhubIsLoginRedirect,
  tokenhubLoginExpiredError,
  TOKENHUB_LOGIN_URL,
  TOKENHUB_PAGE_SIZE,
  TOKENHUB_MAX_PAGES,
  TOKENHUB_PAGE_RETRY_LIMIT,
  TOKENHUB_PAGE_RETRY_DELAY_MS,
  TOKENHUB_REQUEST_TIMEOUT_MS
};

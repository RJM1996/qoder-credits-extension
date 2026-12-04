/**
 * ============================================================
 * tokenhub-api.js — TokenHub 用量 API 请求与分页模块
 * ============================================================
 *
 * 职责：
 *   1. POST 调用 TokenHub 用量明细查询接口（携带登录态 cookie）
 *   2. 处理 cursor 游标分页：data.hasMore / data.nextCursor，循环拉全量
 *   3. 15s 超时保护（AbortController）
 *   4. 最大页数限制（防止无限分页）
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
 *   - 每页 pageSize 提升到 100 以减少请求轮次
 *   - 请求头补齐 Accept-Language，贴近真实浏览器请求，降低网关/WAF 拦截概率
 * ============================================================
 */

/** TokenHub 用量明细查询接口 */
const TOKENHUB_API_URL = 'https://token-hub.alibaba-inc.com/bridge/api/user/usage/analysis/details/query';

/** TokenHub 额度查询接口（配额摘要：周期 + productivity 配额 + 模型名映射） */
const TOKENHUB_QUOTA_API_URL = 'https://token-hub.alibaba-inc.com/bridge/api/user/usage/credits/quota-summary';

/** TokenHub 登录/用量分析页（登录过期跳转目标） */
const TOKENHUB_LOGIN_URL = 'https://token-hub.alibaba-inc.com/bridge/usage/analytics';

/** 每页条数（接口默认 20，提升到 100 减少轮次） */
const TOKENHUB_PAGE_SIZE = 100;

/** 最大分页数限制 */
const TOKENHUB_MAX_PAGES = 50;

/** 请求超时时间（毫秒） */
const TOKENHUB_REQUEST_TIMEOUT_MS = 15000;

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
 * 发起单页请求
 *
 * @param {string|null} cursor - 游标（首页传 null）
 * @param {AbortSignal} signal - AbortController 信号
 * @returns {Promise<object>} 响应 JSON（data 字段）
 * @throws {Error} 请求失败时抛出带友好消息与 status 属性的错误
 */
async function tokenhubFetchPage(cursor, signal) {
  const body = {
    period: 'cycle',
    targetWorkNo: null,
    packCode: null,
    appName: null,
    modeCode: null,
    date: null,
    pageSize: TOKENHUB_PAGE_SIZE,
    cursor: cursor || null,
    groupPacks: true,
    groupModes: true
  };

  let resp;
  try {
    resp = await fetch(TOKENHUB_API_URL, {
      method: 'POST',
      credentials: 'include', // 携带 token-hub.alibaba-inc.com 登录态 cookie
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
      throw new Error('网络连接失败，请检查网络后重试');
    }
    throw err;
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
 * 拉取 TokenHub 当前周期全部用量明细（自动 cursor 分页）
 *
 * 核心逻辑：
 *   1. 首页 cursor = null
 *   2. 检查 data.hasMore 与 data.nextCursor，为 true 且非空则继续请求
 *   3. 合并所有页的 items 数组
 *   4. 最大 TOKENHUB_MAX_PAGES 页限制，超出时停止并标记不完整
 *
 * @param {function} [onProgress] - 进度回调 (loadedCount, page) => void
 * @param {AbortSignal} [externalSignal] - 外部 AbortSignal（用户切换时取消）
 * @returns {Promise<{items: Array, dayTotals: Array, totalRows: number, isComplete: boolean}>}
 * @throws {Error} 请求失败时抛出
 */
async function fetchTokenHubUsage(onProgress, externalSignal) {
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

      const data = await tokenhubFetchPage(cursor, internalController.signal);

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
      resp = await fetch(TOKENHUB_QUOTA_API_URL, {
        method: 'POST',
        credentials: 'include', // 携带 token-hub.alibaba-inc.com 登录态 cookie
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
  TOKENHUB_LOGIN_URL,
  TOKENHUB_MAX_PAGES,
  TOKENHUB_REQUEST_TIMEOUT_MS
};

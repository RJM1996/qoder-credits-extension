/**
 * ============================================================
 * popup.js — 入口控制器
 * ============================================================
 *
 * 职责：
 *   1. 顶部 TokenHub | Qoder | 模型 视图切换（默认 TokenHub 余量驾驶舱）
 *   2. DOMContentLoaded 时 TokenHub 默认加载「近7天」驾驶舱（周期全量 + 额度并行拉取）
 *   3. TokenHub 近7天/近14天/本周期在本地切换零额外请求；Qoder 沿用原有时间范围按钮
 *   4. 加载中显示 loading 状态，加载完成隐藏
 *   5. 加载失败显示错误信息和重试按钮
 *   6. Qoder 视图：api.js 获取 → aggregator.js 聚合 → renderer.js 渲染
 *      TokenHub 视图：tokenhub-api.js 获取 → tokenhub-aggregator.js 聚合
 *      → tokenhub-renderer.js 渲染（本地按 chargedAt 过滤时间范围）
 *   7. Qoder 视图加载配额卡片；TokenHub 视图渲染 dayTotals 汇总卡片
 *   8. 登录过期（401/403）时显示"去登录"按钮，按视图跳转对应登录页
 *
 * 关键约束：
 *   - 用户快速切换时间范围/视图时取消上一个请求（AbortController）
 *   - "今天"面板每次都重新请求，其他面板数据缓存一天
 *   - 配额数据不缓存，每次打开 popup 都重新请求
 *   - TokenHub 驾驶舱拉一次周期全量明细 + 额度摘要，本地按 chargedAt 过滤范围
 * ============================================================
 */

/** 当前视图：'qoder' | 'tokenhub'（默认 TokenHub，tab 顺序 TokenHub | Qoder） */
let currentView = 'tokenhub';

/** 当前选中的时间范围 */
let currentRange = 'today';

/** 当前请求的 AbortController（用于取消上一个请求） */
let currentAbortController = null;

/**
 * TokenHub 请求经 background service worker 代理（CORS 修复）
 *
 * 根因：popup origin（chrome-extension://<id>）跨域 POST + JSON 触发 CORS
 * preflight，TokenHub 服务端未放行 chrome-extension origin，浏览器直接
 * 拦截 fetch（TypeError: Failed to fetch）。MV3 中 host_permissions 授权
 * 的 background worker fetch 不受页面 CORS 限制，故 TokenHub 请求全部
 * 移到 background 执行，popup 通过 chrome.runtime.sendMessage 通信。
 *
 * Qoder 视图请求保持 popup 直接 fetch（工作正常）。
 */

/**
 * TokenHub 加载代数（generation）计数器
 *
 * 竞态保护设计（第四轮修复）：
 *   递增只发生在 loadTokenHubDashboard 入口（用户切换视图/刷新触发新的
 *   加载），渲染前比对此代数判断结果是否过期。
 *
 *   早期 requestId 方案的缺陷：所有 background 请求（主 usage / quota /
 *   30 天日均）都递增同一个全局序号。'today' 面板下配额规划内部的
 *   30 天日均请求会先 await getCache 让出事件循环，之后才发起 usage
 *   请求，把序号推进到比主流程更大的值，导致主流程响应被误判为过期、
 *   静默丢弃、loading 永不结束。
 *
 *   generation 方案下，loadTokenHubQuota / getTokenHub30DaysDailyAvg 内部
 *   的请求不再影响主流程的有效性判断。
 */
let tokenhubGeneration = 0;

/** TokenHub 驾驶舱独立时间范围（'7days' | '14days' | 'cycle'），不影响 Qoder 的 currentRange */
let tokenhubRange = '7days';

/** TokenHub 驾驶舱最近一次成功快照（用于缓存恢复与范围本地切换） */
let tokenhubDashboardSnapshot = null;
let tokenhubDashboardInFlight = null;
let tokenhubDashboardInFlightForced = false;
let tokenhubDashboardInFlightGeneration = 0;

/**
 * TokenHub 驾驶舱跨 popup 打开的快照缓存（chrome.storage.local）
 *
 * 背景：popup 每次打开都是全新 JS 上下文，内存快照会丢失，首屏必须等待
 * tokenhub-usage 周期全量 + quota-summary 网络返回（数秒）。
 *
 * 策略（stale-while-revalidate）：
 *   - 成功快照写入版本化 key（含 receivedAt），重新打开 popup 时优先读取并
 *     立即渲染，同时照常发起后台刷新；刷新成功后更新快照与存储。
 *   - 强制刷新（刷新按钮 / 重试）绕过缓存读取，直接用最新网络结果并写缓存。
 *   - 后台刷新失败沿用 TokenHubCockpit.showError(err, cachedSnapshot) 语义：
 *     保留缓存展示，401/403 仍提示登录失效。
 *   - 持久化只保存紧凑字段：明细压缩为 [chargedAt, credits, modeCode, appName,
 *     packCode] 元组，配额只保留 cycle 与 productivity 展示必需字段，避免原始
 *     大对象导致缓存写入失败或重开读取过慢；极端超大时再降级为仅存日汇总。
 *   - 写入配额满时仅清理旧版本 dashboard key 后重试一次；持久化失败不阻断
 *     当前页面展示。
 *   - 不触碰 Qoder 的 cache_qoder_* 与现有 cache_tokenhub_* 聚合缓存。
 */
const TOKENHUB_DASHBOARD_CACHE_KEY = 'cache_tokenhub_dashboard_v1';
const TOKENHUB_DASHBOARD_CACHE_VERSION = 1;
const TOKENHUB_DASHBOARD_CACHE_MAX_BYTES = 4 * 1024 * 1024;

/** dashboard 缓存写入序号：用于丢弃已被更新写入取代的旧写入 */
let tokenhubCacheWriteSeq = 0;

/**
 * 调用 background 执行 TokenHub 请求
 *
 * 错误对象不可跨 message channel 序列化，background 返回
 * {ok:false, error:{message, status}}，此处还原为带 status 的 Error。
 *
 * @param {string} type - 'tokenhub-usage' | 'tokenhub-quota'
 * @param {string|null} [date=null] - 'tokenhub-usage' 专用：查询日期
 *   （'YYYY-MM-DD'，只返回当天明细）；null 查询周期全量
 * @param {boolean} [force=false] - true 时要求 background 跳过其短 TTL 缓存
 * @returns {Promise<object>} 成功时 resolve 数据；失败时 reject Error（含 status）
 */
function callTokenHubBackground(type, date, force) {
  return new Promise((resolve, reject) => {
    const message = { type };
    if (type === 'tokenhub-usage' && date) {
      message.date = date;
    }
    if (force) {
      // 手动刷新 / 登录恢复：要求 service worker 跳过 10s 短 TTL 缓存与在途复用
      message.force = true;
    }
    chrome.runtime.sendMessage(message, response => {
      if (chrome.runtime.lastError) {
        reject(new Error('后台服务通信失败，请重新加载插件后重试'));
        return;
      }
      if (!response || typeof response !== 'object') {
        reject(new Error('后台服务响应异常'));
        return;
      }
      if (response.ok) {
        resolve(response.data);
      } else {
        // 还原错误（含 status 标记，供 isAuthError 判断显示"去登录"按钮；
        // loginExpired 为 SSO 重定向识别的登录过期标记）
        const err = new Error((response.error && response.error.message) || '未知错误');
        if (response.error && response.error.status !== undefined) {
          err.status = response.error.status;
        }
        if (response.error && response.error.loginExpired) {
          err.loginExpired = true;
        }
        reject(err);
      }
    });
  });
}

/**
 * 发起 TokenHub 请求（纯代理，不递增任何计数器）
 *
 * 竞态保护由调用方（loadTokenHubData）通过 generation 比对实现，
 * 见 tokenhubGeneration 注释。
 *
 * @param {string} type - 'tokenhub-usage' | 'tokenhub-quota'
 * @param {string|null} [date=null] - 'tokenhub-usage' 专用：查询日期
 * @param {boolean} [force=false] - true 时强制绕过 background 短 TTL 缓存
 * @returns {Promise<object>} background 返回的数据
 */
async function requestTokenHub(type, date, force) {
  return callTokenHubBackground(type, date, force);
}

/** 当前 generation 是否仍为最新（过期响应应被忽略） */
function isLatestTokenHubGeneration(generation) {
  return generation === tokenhubGeneration;
}

/**
 * TokenHub 会话级缓存（popup 生命周期内，切换时间范围/视图零网络请求）
 *
 * 背景：原实现「今天」tab 也拉取周期全量明细（本地过滤），数据量超过 50 页
 * 被截断且加载慢（用户反馈）。按时间范围按需加载优化后：
 *   - 「今天」「昨天」：明细接口 date 参数只拉当天数据（单次请求、数据量小）
 *   - 「近7天」「近30天」：仍拉周期全量（一次请求覆盖多天，配合 storage 缓存）
 *
 * 策略（保持原有缓存语义，仅按时间范围分 key）：
 *   - usage 按时间范围分 key 缓存请求 Promise（today/yesterday/7days/30days
 *     各自独立；并发去重：多个调用方共享同一请求）
 *   - quota 单独缓存（不分范围，quota-summary 与时间范围无关）
 *   - 时效 5 分钟（popup 生命周期内自动过期重新请求，平衡数据新鲜度与速度）
 *   - 失效时机：手动点「重试」/ 登录过期错误（invalidateTokenHubSessionCache）
 *   - 会话缓存本身不做后台刷新；跨 popup 打开的 stale-while-revalidate 由
 *     loadTokenHubDashboard 的持久化快照缓存（cache_tokenhub_dashboard_v1）负责
 *
 * 注意：与会话缓存互补——storage 持久化快照解决「重新打开 popup」的冷启动首屏，
 * 会话缓存解决「popup 内切换」的零请求复用。
 */
const TOKENHUB_SESSION_CACHE_TTL_MS = 5 * 60 * 1000;

const tokenhubSessionCache = {
  // 按时间范围分 key 的 usage 缓存：range → {promise, time}
  // today/yesterday → date 参数单日查询；7days/30days → 周期全量查询
  usageByRange: {},
  quotaPromise: null, // Promise<quotaData> | null
  quotaTime: 0
};

/**
 * 会话缓存是否过期（TTL 5 分钟）
 *
 * @param {number} time - 缓存写入时间戳
 * @returns {boolean} true 表示已过期
 */
function isTokenHubSessionCacheExpired(time) {
  return !time || (Date.now() - time) > TOKENHUB_SESSION_CACHE_TTL_MS;
}

/**
 * 获取（或发起并缓存）TokenHub usage 请求（会话级，按时间范围分 key，并发去重）
 *
 * 查询范围映射（按时间范围按需加载）：
 *   - today → date = 今天（YYYY-MM-DD，本地时区）
 *   - yesterday → date = 昨天
 *   - 7days / 30days → date = null（周期全量，本地过滤）
 *
 * @param {string} range - 时间范围（'today' | 'yesterday' | '7days' | '30days'）
 * @param {boolean} [forceRefresh=false] - true 时强制重新请求（重试/登录恢复）
 * @returns {Promise<{items: Array, dayTotals: Array, isComplete: boolean}>}
 */
function getSessionTokenHubUsage(range, forceRefresh) {
  const entry = tokenhubSessionCache.usageByRange[range];
  if (!forceRefresh && entry && entry.promise && !isTokenHubSessionCacheExpired(entry.time)) {
    return entry.promise;
  }
  // 按时间范围映射查询日期：today/yesterday 传具体日期（单日查询），
  // 7days/30days 传 null（周期全量）
  const queryDate = (range === 'today') ? getTodayStr()
    : (range === 'yesterday') ? getYesterdayStr()
    : null;
  const promise = requestTokenHub('tokenhub-usage', queryDate, forceRefresh);
  tokenhubSessionCache.usageByRange[range] = { promise, time: Date.now() };
  // 失败时清除缓存（下次调用重新请求，避免缓存 rejected Promise）
  promise.catch(() => {
    const cur = tokenhubSessionCache.usageByRange[range];
    if (cur && cur.promise === promise) {
      delete tokenhubSessionCache.usageByRange[range];
    }
  });
  return promise;
}

/**
 * 获取（或发起并缓存）TokenHub quota 请求（会话级，并发去重）
 *
 * @param {boolean} [forceRefresh=false] - true 时强制重新请求
 * @returns {Promise<object>} quotaData（{cycle, productivity}）
 */
function getSessionTokenHubQuota(forceRefresh) {
  if (!forceRefresh && tokenhubSessionCache.quotaPromise && !isTokenHubSessionCacheExpired(tokenhubSessionCache.quotaTime)) {
    return tokenhubSessionCache.quotaPromise;
  }
  const promise = requestTokenHub('tokenhub-quota', null, forceRefresh);
  tokenhubSessionCache.quotaPromise = promise;
  tokenhubSessionCache.quotaTime = Date.now();
  promise.catch(() => {
    if (tokenhubSessionCache.quotaPromise === promise) {
      tokenhubSessionCache.quotaPromise = null;
      tokenhubSessionCache.quotaTime = 0;
    }
  });
  return promise;
}

/**
 * 失效 TokenHub 会话缓存（手动重试 / 登录过期恢复后强制刷新）
 */
function invalidateTokenHubSessionCache() {
  tokenhubSessionCache.usageByRange = {};
  tokenhubSessionCache.quotaPromise = null;
  tokenhubSessionCache.quotaTime = 0;
}

/**
 * 判断 key 是否属于 TokenHub 驾驶舱缓存（含旧版本 / 无版本旧 key）
 * 仅用于清理旧版 dashboard 缓存，不匹配 cache_tokenhub_<range>_* 聚合缓存
 *
 * @param {string} key
 * @returns {boolean}
 */
function isTokenHubDashboardCacheKey(key) {
  return typeof key === 'string' && /^cache_tokenhub_dashboard(?:_v\d+)?$/.test(key);
}

/**
 * 估算 JSON 序列化后的 UTF-8 字节数（用于 4MB 持久化上限判断）
 *
 * @param {*} value
 * @returns {number} 字节数；无法序列化时返回 Infinity
 */
function jsonByteLength(value) {
  let json;
  try {
    json = JSON.stringify(value);
  } catch (_) {
    return Infinity;
  }
  if (typeof json !== 'string') return Infinity;
  let bytes = 0;
  for (let i = 0; i < json.length; i++) {
    const code = json.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xD800 && code <= 0xDBFF) {
      bytes += 4;
      i++; // 代理对（如 emoji）按 4 字节计
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/**
 * 精简 quotaData：驾驶舱 / 预算规划 / 模型列表只依赖以下字段，原始响应中的
 * apps、breakdown 等大数组无需持久化（这也是历史缓存可能超过 4MB 的主因）。
 *
 * @param {object|null} quotaData
 * @returns {object|null}
 */
function slimTokenHubQuotaData(quotaData) {
  if (!quotaData || typeof quotaData !== 'object') return null;
  const cycle = quotaData.cycle && typeof quotaData.cycle === 'object' ? quotaData.cycle : {};
  const p = quotaData.productivity && typeof quotaData.productivity === 'object'
    ? quotaData.productivity
    : {};
  const slimModes = Array.isArray(p.modes)
    ? p.modes.map(mode => {
      if (!mode || typeof mode !== 'object') return mode;
      const copy = {};
      // modes 数量很少，保留标量/简单字段，供模型列表与 modeCode→名称映射使用
      Object.keys(mode).forEach(key => {
        const value = mode[key];
        if (value === null || typeof value !== 'object') copy[key] = value;
      });
      return copy;
    })
    : [];
  return {
    cycle: {
      dateFrom: cycle.dateFrom,
      dateTo: cycle.dateTo,
      zoneId: cycle.zoneId,
      startDay: cycle.startDay
    },
    productivity: {
      used: p.used,
      total: p.total,
      remaining: p.remaining,
      percent: p.percent,
      modes: slimModes
    }
  };
}

/**
 * 将原始明细压缩为元组：[chargedAt, consumeCredits, modeCode, appName, packCode]
 * cockpit buildContext 只依赖这五个字段；相比原始对象可减少一个数量级体积。
 *
 * @param {Array} items
 * @returns {Array}
 */
function compactTokenHubItems(items) {
  if (!Array.isArray(items)) return [];
  return items.map(item => {
    if (!item || typeof item !== 'object') return item;
    return [
      item.chargedAt,
      item.consumeCredits,
      item.modeCode == null ? null : item.modeCode,
      item.appName == null ? null : item.appName,
      item.packCode == null ? null : item.packCode
    ];
  });
}

/**
 * 将紧凑元组还原为 cockpit 期望的明细对象
 *
 * @param {Array} compactItems
 * @returns {Array}
 */
function expandTokenHubItems(compactItems) {
  if (!Array.isArray(compactItems)) return [];
  return compactItems.map(item => {
    if (!Array.isArray(item)) return item;
    return {
      chargedAt: item[0],
      consumeCredits: item[1],
      modeCode: item[2] == null ? undefined : item[2],
      appName: item[3] == null ? undefined : item[3],
      packCode: item[4] == null ? undefined : item[4]
    };
  });
}

/**
 * 序列化驾驶舱快照为可持久化结构
 *
 * 注意：modeMap 是 Map，chrome.storage 序列化后会丢失，必须显式转为
 * [key, name] 数组，读取时再还原为 Map（避免模型名全部退化回 appName）。
 *
 * @param {object} snapshot - 驾驶舱快照
 * @param {{light?: boolean}} [options] - light=true 时丢弃明细 items（降级轻量字段）
 * @returns {object}
 */
function serializeTokenHubDashboardSnapshot(snapshot, options) {
  const light = !!(options && options.light);
  const snap = snapshot || {};
  let modeMapEntries = [];
  if (snap.modeMap && typeof snap.modeMap.forEach === 'function') {
    snap.modeMap.forEach((value, key) => {
      if (key !== undefined && key !== null && value !== undefined && value !== null) {
        modeMapEntries.push([String(key), String(value)]);
      }
    });
  } else if (Array.isArray(snap.modeMapEntries)) {
    modeMapEntries = snap.modeMapEntries;
  }
  const receivedAt = Number(snap.receivedAt) || Date.now();
  const items = light ? [] : (Array.isArray(snap.items) ? snap.items : []);
  return {
    version: TOKENHUB_DASHBOARD_CACHE_VERSION,
    receivedAt,
    savedAt: Date.now(),
    snapshot: {
      // items 保留空数组兼容旧解析逻辑；真实明细写到 compactItems，避免原始大对象
      items: [],
      compactItems: compactTokenHubItems(items),
      dayTotals: Array.isArray(snap.dayTotals) ? snap.dayTotals : [],
      isComplete: snap.isComplete !== false,
      quotaData: slimTokenHubQuotaData(snap.quotaData),
      modeMapEntries,
      receivedAt,
      lightweight: light || undefined
    }
  };
}

/**
 * 反序列化并校验持久化驾驶舱缓存
 *
 * @param {*} raw - chrome.storage.local 读出的值
 * @returns {object|null} 合法快照返回对象，否则 null（按无缓存处理）
 */
function parseTokenHubDashboardCache(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.version !== TOKENHUB_DASHBOARD_CACHE_VERSION) return null;
  const snap = raw.snapshot;
  if (!snap || typeof snap !== 'object') return null;
  if (!Array.isArray(snap.items) || !Array.isArray(snap.dayTotals)) return null;
  if (!snap.quotaData || typeof snap.quotaData !== 'object') return null;

  const modeMap = new Map();
  const entries = Array.isArray(snap.modeMapEntries) ? snap.modeMapEntries : [];
  for (const entry of entries) {
    if (Array.isArray(entry) && entry.length >= 2 && entry[0] !== undefined && entry[1] !== undefined) {
      modeMap.set(String(entry[0]), String(entry[1]));
    }
  }

  const items = Array.isArray(snap.compactItems) && snap.compactItems.length
    ? expandTokenHubItems(snap.compactItems)
    : snap.items;

  return {
    items,
    dayTotals: snap.dayTotals,
    isComplete: snap.isComplete !== false,
    quotaData: snap.quotaData,
    modeMap,
    receivedAt: Number(raw.receivedAt) || Number(snap.receivedAt) || Number(raw.savedAt) || 0
  };
}

/**
 * 读取持久化驾驶舱缓存（任何异常都按无缓存降级，不阻断加载）
 *
 * @returns {Promise<object|null>}
 */
function readTokenHubDashboardCache() {
  return new Promise(resolve => {
    try {
      if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local ||
          typeof chrome.storage.local.get !== 'function') {
        resolve(null);
        return;
      }
      chrome.storage.local.get(TOKENHUB_DASHBOARD_CACHE_KEY, result => {
        try {
          if (chrome.runtime && chrome.runtime.lastError) {
            resolve(null);
            return;
          }
          const raw = result && typeof result === 'object' ? result[TOKENHUB_DASHBOARD_CACHE_KEY] : null;
          resolve(parseTokenHubDashboardCache(raw));
        } catch (_) {
          resolve(null);
        }
      });
    } catch (_) {
      resolve(null);
    }
  });
}

/**
 * 清理旧版本 / 无版本 TokenHub dashboard 缓存 key
 * 绝不删除当前版本 key、Qoder 缓存或 TokenHub 聚合缓存。
 *
 * @returns {Promise<boolean>} 是否执行了删除
 */
function cleanupLegacyDashboardCacheKeys() {
  return new Promise(resolve => {
    try {
      if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local ||
          typeof chrome.storage.local.get !== 'function' || typeof chrome.storage.local.remove !== 'function') {
        resolve(false);
        return;
      }
      chrome.storage.local.get(null, all => {
        try {
          if (chrome.runtime && chrome.runtime.lastError) {
            resolve(false);
            return;
          }
          const keys = Object.keys(all || {}).filter(k =>
            isTokenHubDashboardCacheKey(k) && k !== TOKENHUB_DASHBOARD_CACHE_KEY);
          if (!keys.length) {
            resolve(false);
            return;
          }
          chrome.storage.local.remove(keys, () => resolve(true));
        } catch (_) {
          resolve(false);
        }
      });
    } catch (_) {
      resolve(false);
    }
  });
}

/**
 * 写 storage.local：首次失败（常见为配额满）时清理旧版本 dashboard 缓存后重试一次
 *
 * @param {object} obj
 * @returns {Promise<boolean>} 最终是否写入成功
 */
function setStorageLocalWithDashboardQuotaRetry(obj, canWrite) {
  const allowed = typeof canWrite === 'function' ? canWrite : () => true;
  const attempt = () => new Promise(resolve => {
    if (!allowed()) {
      resolve(false);
      return;
    }
    try {
      chrome.storage.local.set(obj, () => {
        resolve(!(chrome.runtime && chrome.runtime.lastError));
      });
    } catch (_) {
      resolve(false);
    }
  });
  return attempt().then(ok => {
    if (ok) return true;
    return cleanupLegacyDashboardCacheKeys().then(() => attempt());
  });
}

/**
 * 持久化驾驶舱快照（紧凑字段通常只有几十~几百 KB；>4MB 时降级为仅日汇总；
 * 始终尝试落盘，任何失败不抛错）
 *
 * @param {object} snapshot
 * @param {number} [generation] - 快照所属加载代数，过期写入直接丢弃
 * @returns {Promise<boolean>}
 */
function persistTokenHubDashboardSnapshot(snapshot, generation) {
  if (!snapshot) return Promise.resolve(false);
  const writeSeq = ++tokenhubCacheWriteSeq;
  const stillCurrent = () =>
    writeSeq === tokenhubCacheWriteSeq &&
    (generation === undefined || isLatestTokenHubGeneration(generation));

  const run = async () => {
    try {
      if (!stillCurrent()) return false;
      let payload = serializeTokenHubDashboardSnapshot(snapshot, { light: false });
      if (!(jsonByteLength(payload) <= TOKENHUB_DASHBOARD_CACHE_MAX_BYTES)) {
        // 超大缓存降级为轻量字段（去掉明细 items，保留日汇总、配额与模型映射）
        payload = serializeTokenHubDashboardSnapshot(snapshot, { light: true });
      }
      if (!stillCurrent()) return false;
      const obj = {};
      obj[TOKENHUB_DASHBOARD_CACHE_KEY] = payload;
      return await setStorageLocalWithDashboardQuotaRetry(obj, stillCurrent);
    } catch (_) {
      return false;
    }
  };
  return run();
}

/** DOM 元素引用 */
let rangeButtons = [];

/** 视图切换 tab 按钮 */
let viewTabButtons = [];

/**
 * 缓存管理
 *
 * 缓存策略：
 *   - "今天"不缓存，每次都重新请求
 *   - 其他面板（昨天/近7天/近30天）缓存到 chrome.storage.local
 *   - 缓存 key 格式：cache_<view>_<range>_<YYYY-MM-DD>（视图间隔离）
 *   - 缓存含数据 + isComplete + 聚合结果，当天有效
 */

/**
 * 获取今天的日期字符串（YYYY-MM-DD，本地时区）
 *
 * @returns {string}
 */
function getTodayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * 获取昨天的日期字符串（YYYY-MM-DD，本地时区）
 *
 * 「昨天」面板按需加载用：明细接口 date 参数传昨天日期，只拉当天明细。
 *
 * @returns {string}
 */
function getYesterdayStr() {
  const d = new Date(Date.now() - 24 * 60 * 60 * 1000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * 生成缓存 key（含视图前缀，两视图缓存隔离）
 *
 * @param {string} view - 视图（'qoder' | 'tokenhub'）
 * @param {string} range - 时间范围
 * @returns {string}
 */
function getCacheKey(view, range) {
  return `cache_${view}_${range}_${getTodayStr()}`;
}

/**
 * 从缓存读取数据
 *
 * @param {string} view - 视图
 * @param {string} range - 时间范围
 * @returns {Promise<object|null>} 缓存数据或 null
 */
async function getCache(view, range) {
  return new Promise(resolve => {
    chrome.storage.local.get(getCacheKey(view, range), result => {
      if (chrome.runtime.lastError) {
        resolve(null);
        return;
      }
      resolve(result[getCacheKey(view, range)] || null);
    });
  });
}

/**
 * 写入缓存
 *
 * @param {string} view - 视图
 * @param {string} range - 时间范围
 * @param {object} data - 缓存数据
 */
async function setCache(view, range, data) {
  const key = getCacheKey(view, range);
  const obj = {};
  obj[key] = data;
  return new Promise(resolve => {
    chrome.storage.local.set(obj, () => {
      const err = chrome.runtime.lastError;
      if (!err) {
        resolve(true);
        return;
      }
      // 配额满时清理旧版 TokenHub storage 大缓存后重试一次
      // 保留当前版本驾驶舱持久化缓存（旧版本 dashboard key 仍可被清理），
      // 不触碰 Qoder 的 cache_qoder_* 缓存
      chrome.storage.local.get(null, all => {
        const keys = Object.keys(all || {});
        const staleKeys = keys.filter(k =>
          k.indexOf('cache_tokenhub_') === 0 && k !== key && k !== TOKENHUB_DASHBOARD_CACHE_KEY);
        if (!staleKeys.length) {
          resolve(false);
          return;
        }
        chrome.storage.local.remove(staleKeys, () => {
          if (chrome.runtime.lastError) {
            resolve(false);
            return;
          }
          chrome.storage.local.set(obj, () => {
            resolve(!chrome.runtime.lastError);
          });
        });
      });
    });
  });
}

/**
 * 设置时间范围按钮的 active 状态
 *
 * @param {string} range - 'yesterday' | 'today' | '7days' | '30days'
 */
function setActiveButton(range) {
  rangeButtons.forEach(btn => {
    if (btn.dataset.range === range) {
      btn.classList.add('range-btn--active');
    } else {
      btn.classList.remove('range-btn--active');
    }
  });
}

/**
 * 设置时间范围按钮的禁用状态
 *
 * @param {boolean} disabled - 是否禁用
 */
function setButtonsDisabled(disabled) {
  rangeButtons.forEach(btn => {
    btn.disabled = disabled;
  });
}

/**
 * 判断错误是否为登录过期（401/403）
 *
 * @param {Error} err - 错误对象（api 层会挂 status 属性）
 * @returns {boolean}
 */
function isAuthError(err) {
  return !!(err && (err.status === 401 || err.status === 403));
}

/**
 * 打开登录/用量页面（按当前视图跳转）
 *
 * Qoder → qoder.com/account/usage
 * TokenHub/模型 → token-hub.alibaba-inc.com/bridge/usage/credits（credits 页，
 *   含登录入口；请求失败与登录过期统一跳此页，避免两套跳转地址）
 * popup 中使用 chrome.tabs.create，打开后 popup 自动关闭属正常行为。
 */
function openLoginPage() {
  const url = currentView === 'tokenhub' || currentView === 'models'
    ? window.TokenHubAPI.TOKENHUB_LOGIN_URL
    : 'https://qoder.com/account/usage';
  if (typeof chrome !== 'undefined' && chrome.tabs && chrome.tabs.create) {
    chrome.tabs.create({ url, active: true });
  } else {
    window.open(url, '_blank');
  }
}

/**
 * 切换视图（Qoder / TokenHub / 模型）
 *
 * 处理内容：
 *   1. 更新 tab 按钮 active 状态与 aria-selected
 *   2. body 加/移除 view--tokenhub 类（CSS 控制花费列/汇总项隐藏）
 *   3. 切换卡片区域：Qoder 显示配额卡片，TokenHub 显示 dayTotals 汇总卡片，
 *      模型视图显示独立的模型列表页（隐藏配额卡片/时间筛选/汇总/表格）
 *   4. 触发当前时间范围的数据加载（模型视图不加载明细）
 *
 * @param {string} view - 'qoder' | 'tokenhub' | 'models'
 */
function switchView(view) {
  if (view === currentView) return; // 已选中，不重复处理

  currentView = view;

  // 更新 tab 按钮
  viewTabButtons.forEach(btn => {
    const isActive = btn.dataset.view === view;
    btn.classList.toggle('view-tab--active', isActive);
    btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
  });

  // body 类切换（CSS 隐藏 TokenHub 视图的花费列与花费汇总项；
  // 模型视图隐藏时间筛选/汇总行/明细表格）
  document.body.classList.toggle('view--tokenhub', view === 'tokenhub');
  document.body.classList.toggle('view--qoder', view === 'qoder');
  document.body.classList.toggle('view--models', view === 'models');

  // 切换卡片区域
  const quotaCard = document.getElementById('quotaCard');
  const tokenhubCard = document.getElementById('tokenhubCard');
  const modelView = document.getElementById('modelView');
  if (view === 'tokenhub') {
    if (quotaCard) quotaCard.style.display = 'none';
    if (tokenhubCard) tokenhubCard.style.display = 'none';
    if (modelView) modelView.style.display = 'none';
    loadTokenHubDashboard(false);
    return; // TokenHub 使用独立余量驾驶舱，不加载旧表格或 Qoder 配额卡
  } else if (view === 'models') {
    // 模型视图：隐藏两个配额卡片，显示模型视图容器（内容由 loadModelView 填充）
    if (quotaCard) quotaCard.style.display = 'none';
    if (tokenhubCard) tokenhubCard.style.display = 'none';
    if (modelView) modelView.style.display = 'block';
    loadModelView();
    return; // 模型视图不加载明细/配额卡片
  } else {
    if (tokenhubCard) tokenhubCard.style.display = 'none';
    if (modelView) modelView.style.display = 'none';
    // 配额卡片由 loadQuota 重新渲染显示
  }

  // 触发当前时间范围的数据加载
  loadData(currentRange);

  // 重新加载配额卡片（按视图分发，TokenHub 视图渲染 productivity 配额卡片）
  loadQuota();
}

/**
 * 模型视图加载状态（避免重复请求：配额数据已含 modes 时直接复用）
 */
const modelViewState = {
  loaded: false,      // 是否已成功渲染过模型列表
  loading: false,     // 是否正在加载（防重复触发）
  lastError: null     // 最近一次错误（含 status，登录过期判断用）
};

/**
 * 加载模型视图（第三个 tab：可用模型列表）
 *
 * 数据来源：quota-summary 接口的 productivity.modes（与配额卡片同一接口）。
 * 加载策略：
 *   1. 已成功加载过 → 直接显示（popup 生命周期内数据不变，避免重复请求）
 *   2. 未加载 → 经 background 请求 tokenhub-quota，成功后渲染模型列表
 *   3. 失败 → 显示错误提示；登录过期（401/403）显示「去登录」按钮
 *   （跳转 TokenHub 登录页，复用 openLoginPage 逻辑）
 */
async function loadModelView(forceReload) {
  const listEl = document.getElementById('tokenhubModelList');
  const loadingEl = document.getElementById('modelLoadingState');
  const errorEl = document.getElementById('modelErrorState');
  const errorTextEl = document.getElementById('modelErrorText');
  const loginBtn = document.getElementById('modelLoginBtn');
  const retryBtn = document.getElementById('modelRetryBtn');

  if (forceReload) {
    modelViewState.loaded = false;
    modelViewState.lastError = null;
  }

  // 已成功加载：直接显示列表（隐藏空态）
  if (modelViewState.loaded) {
    if (listEl) listEl.style.display = 'block';
    if (loadingEl) loadingEl.style.display = 'none';
    if (errorEl) errorEl.style.display = 'none';
    return;
  }

  // 加载中：显示 loading（防重复触发）
  if (modelViewState.loading) return;
  modelViewState.loading = true;

  if (listEl) listEl.style.display = 'none';
  if (errorEl) errorEl.style.display = 'none';
  if (loginBtn) loginBtn.style.display = 'none';
  if (loadingEl) loadingEl.style.display = 'flex';

  try {
    const quotaData = await getSessionTokenHubQuota(!!forceReload); // 会话缓存复用（切模型 tab 零请求）
    const modes = (quotaData && quotaData.productivity && quotaData.productivity.modes) || [];
    window.TokenHubRenderer.renderTokenHubModelList(modes);

    // 空列表：显示提示（接口正常但无可用模型）
    if (modes.length === 0) {
      if (errorTextEl) errorTextEl.textContent = '暂无可用模型数据';
      if (loginBtn) loginBtn.style.display = 'none';
      if (retryBtn) retryBtn.style.display = 'inline-flex';
      if (errorEl) errorEl.style.display = 'flex';
    } else {
      modelViewState.loaded = true;
    }
  } catch (err) {
    // 加载失败：显示错误提示 + 「登录」按钮（不区分失败类型——失败常为
    // 登录态问题，credits 页有登录入口，统一给跳转出口）
    modelViewState.lastError = err;
    // 登录过期时失效会话缓存（重新登录后强制刷新）
    if (isAuthError(err) || err.loginExpired) {
      invalidateTokenHubSessionCache();
    }
    if (errorTextEl) errorTextEl.textContent = err.message || '加载失败，请重试';
    if (retryBtn) retryBtn.style.display = 'inline-flex';
    if (loginBtn) loginBtn.style.display = 'inline-flex'; // 与 CSS .btn-login 的 display 一致（inline-block 会覆盖 inline-flex 导致图标文字换行堆叠）
    if (errorEl) errorEl.style.display = 'flex';
  } finally {
    modelViewState.loading = false;
    if (loadingEl) loadingEl.style.display = 'none';
  }
}

/**
 * 获取近 30 天日均积分与日内消耗曲线（用于配额规划与今日剩余预估）
 *
 * 优先复用 30days 面板缓存；未命中时单独拉取近 30 天数据计算。
 * 拉取失败或无数据时返回 null（规划与预估降级）。
 *
 * 返回结构（相对旧版增量扩展，旧调用方只取 dailyAvg 字段不受影响）：
 *   { dailyAvg: number, hourCurve: {curve: number[24], sampleDays: number}, sampleDays: number }
 *   hourCurve 由 records 按本地小时聚合而来（aggregateHourly）；
 *   缓存命中但缓存中无 hourCurve 字段（旧缓存）时，从 cached.records 现场重算。
 *
 * @returns {Promise<{dailyAvg: number, hourCurve: object}|null>} 日均+小时曲线，无数据/失败返回 null
 */
async function get30DaysDailyAvg() {
  try {
    // 先查 30days 面板缓存（当天有效，Qoder 视图）
    const cached = await getCache('qoder', '30days');
    if (cached && cached.aggregated && cached.aggregated.summary) {
      if (cached.aggregated.summary.dayCount > 0) {
        // 旧缓存无 hourCurve 时从 records 现场重算（缓存结构增量兼容）
        const hourCurve = cached.hourCurve
          || (Array.isArray(cached.records)
            ? window.QoderAggregator.aggregateHourly(cached.records)
            : null);
        return { dailyAvg: cached.aggregated.summary.dailyAvgCredits, hourCurve };
      }
      return null; // 缓存存在但无记录
    }

    // 缓存未命中，单独拉取近 30 天数据
    const { startTime, endTime } = window.QoderAPI.getTimeRange('30days');
    const { records } = await window.QoderAPI.fetchAllRecords(startTime, endTime);
    const aggregated = window.QoderAggregator.aggregate(records);
    const hourCurve = window.QoderAggregator.aggregateHourly(records);

    // 回写缓存，供 30days 面板复用（增量写入 hourCurve 字段）
    await setCache('qoder', '30days', { records, isComplete: true, aggregated, hourCurve });

    if (aggregated.summary.dayCount > 0) {
      return { dailyAvg: aggregated.summary.dailyAvgCredits, hourCurve };
    }
    return null;
  } catch (err) {
    // 日均获取失败不阻塞配额卡片，规划降级
    return null;
  }
}

/**
 * 获取 TokenHub 近 30 天日均积分与日内消耗曲线（用于配额规划与今日剩余预估）
 *
 * 按时间范围按需加载优化后的数据来源优先级（方案 B+C 混合）：
 *   1. 30days 面板 storage 缓存（当天有效，含旧数据现场重算 hourCurve 机制）
 *   2. 调用方传入的 usageResultPromise（仅 7days/30days 主流程的全量明细，
 *      复用去重；「今天」单日数据不适用——30 天日均需要多天样本）
 *   3. 均未命中 → 返回 null（预估降级显示「—」），同时后台异步拉取周期
 *      全量补全 30days 缓存（下次打开 popup 即有预估数据，不阻塞本次首屏）
 *
 * 拉取失败或无数据时返回 null（规划与预估降级）。
 *
 * 返回结构（增量扩展，旧调用方只取 dailyAvg 字段不受影响）：
 *   { dailyAvg: number, hourCurve: {curve: number[24], sampleDays: number} }
 *   hourCurve 由近 30 天 items 按本地小时聚合（tokenhubAggregateHourly）；
 *   缓存命中但无 hourCurve 字段（旧缓存）时，从 cached.items 现场重算。
 *
 * @param {Promise<object>} [usageResultPromise] - 主流程的 usage 结果 Promise
 *   （{items, dayTotals, isComplete}，resolve 后复用，避免重复请求；
 *   仅在主流程拉的是周期全量数据时传入）
 * @returns {Promise<{dailyAvg: number, hourCurve: object}|null>} 日均+小时曲线，无数据/失败返回 null
 */
async function getTokenHub30DaysDailyAvg(usageResultPromise) {
  try {
    // 1. 先查 30days 面板缓存（当天有效，TokenHub 视图）
    const cached = await getCache('tokenhub', '30days');
    if (cached && cached.aggregated && cached.aggregated.summary) {
      if (cached.aggregated.summary.dayCount > 0) {
        // 旧缓存无 hourCurve 时从 items 现场重算（缓存结构增量兼容）
        const hourCurve = cached.hourCurve
          || (Array.isArray(cached.items)
            ? window.TokenHubAggregator.tokenhubAggregateHourly(
                window.TokenHubAggregator.tokenhubFilterByRange(cached.items, '30days')
              )
            : null);
        return { dailyAvg: cached.aggregated.summary.dailyAvgCredits, hourCurve };
      }
      return null; // 缓存存在但无记录
    }

    // 2. 复用主流程已发起的全量 usage 请求结果（仅 7days/30days 主流程传入）
    if (usageResultPromise) {
      const result = await usageResultPromise;
      const filtered = window.TokenHubAggregator.tokenhubFilterByRange(result.items, '30days');
      const aggregated = window.TokenHubAggregator.tokenhubAggregate(filtered);
      const hourCurve = window.TokenHubAggregator.tokenhubAggregateHourly(filtered);

      // 回写 30days 缓存，供 30days 面板复用（保持缓存回写逻辑，增量写入 hourCurve）
      await setCache('tokenhub', '30days', {
        items: result.items,
        dayTotals: result.dayTotals,
        isComplete: result.isComplete,
        aggregated,
        hourCurve
      });

      if (aggregated.summary.dayCount > 0) {
        return { dailyAvg: aggregated.summary.dailyAvgCredits, hourCurve };
      }
      return null;
    }

    // 3. 缓存未命中且无全量数据可复用（「今天」/「昨天」首开场景）：
    //    本次预估降级返回 null（UI 显示「—」），后台异步拉取周期全量补全
    //    30days 缓存——不阻塞首屏渲染，下次打开 popup 预估即恢复
    prefetchTokenHub30DaysForEstimate();
    return null;
  } catch (err) {
    // 日均获取失败不阻塞配额卡片，规划降级
    return null;
  }
}

/**
 * 后台异步补全 30days 缓存（预估数据链路，方案 B 的异步补全部分）
 *
 * 触发场景：「今天」/「昨天」tab 首开且 30days storage 缓存未命中时，
 * 预估数据（dailyAvg30/hourCurve）暂缺（UI 降级「—」）。此函数异步拉取
 * 周期全量明细并回写 30days 缓存，不 await、不阻塞任何渲染流程；
 * 失败静默（下次打开 popup 重试）。
 *
 * 注意：与 30days 会话缓存共用同一 Promise（getSessionTokenHubUsage('30days')
 * 并发去重）——用户随后切到「近30天」tab 时直接复用本次请求，零额外请求。
 */
function prefetchTokenHub30DaysForEstimate() {
  // 防重入：popup 生命周期内只补全一次
  if (prefetchTokenHub30DaysForEstimate._started) return;
  prefetchTokenHub30DaysForEstimate._started = true;

  getSessionTokenHubUsage('30days')
    .then(result => {
      const filtered = window.TokenHubAggregator.tokenhubFilterByRange(result.items, '30days');
      const aggregated = window.TokenHubAggregator.tokenhubAggregate(filtered);
      const hourCurve = window.TokenHubAggregator.tokenhubAggregateHourly(filtered);
      return setCache('tokenhub', '30days', {
        items: result.items,
        dayTotals: result.dayTotals,
        isComplete: result.isComplete,
        aggregated,
        hourCurve
      });
    })
    .catch(() => {
      // 失败静默：重置标记，下次调用可重试
      prefetchTokenHub30DaysForEstimate._started = false;
    });
}

/**
 * 加载 TokenHub 配额卡片（每次打开 popup / 切换到 TokenHub 视图都重新请求，不缓存）
 *
 * 流程：
 *   1. 并行拉取额度接口（quota-summary）与近 30 天日均
 *      （若传入 usageResultPromise 则复用主流程数据，避免重复请求；
 *      「今天」/「昨天」单日数据不传入——30 天日均走 storage 缓存/后台补全）
 *   2. tokenhub-quota.js buildTokenHubPlan 计算每日可用规划
 *   3. tokenhub-renderer.js renderTokenHubQuotaCard 渲染（含 dayTotals 周期汇总）
 *   4. 登录过期（401/403）时显示"去登录"按钮
 *   5. 同时返回 modeMap（modeCode → 模型名映射），供明细表格聚合使用
 *
 * @param {Promise<object>} [usageResultPromise] - 主流程的 usage 结果 Promise
 *   （可选复用；仅周期全量数据适用，单日数据传 null）
 * @returns {Promise<Map<string, string>|null>} modeMap（额度接口失败时返回 null）
 */
async function loadTokenHubQuota(usageResultPromise, forceRefresh) {
  try {
    // 并行拉取：额度（经 background 代理，会话缓存复用）+ 近 30 天日均（日均失败不阻塞）
    const quotaPromise = getSessionTokenHubQuota(forceRefresh);
    const avgPromise = getTokenHub30DaysDailyAvg(usageResultPromise);

    const quotaData = await quotaPromise;
    const avgResult = await avgPromise;

    // 计算规划并渲染（dayTotals 周期汇总由 loadTokenHubData 单独渲染，
    // 此处先渲染配额部分，dayTotals 子行在明细数据到达后填充）
    const dailyAvg = avgResult ? avgResult.dailyAvg : null;
    const plan = window.TokenHubQuota.buildTokenHubPlan(quotaData, dailyAvg);

    // 今日剩余预估（增量功能：dailyAvg/hourCurve 缺失时 estimate 为 null，UI 降级显示「—」）
    const productivity = (quotaData && quotaData.productivity) || {};
    const estimate = window.TokenHubQuota.buildTokenHubTodayEstimate({
      remaining: Number(productivity.remaining) || 0,
      daysLeft: window.TokenHubQuota.thGetDaysLeft(quotaData && quotaData.cycle),
      todayUsed: todayDailyCache.tokenhub.today, // 今日数据可能未到（null → 视为 0，到达后回放更新）
      dailyAvg30: dailyAvg,
      hourCurve: avgResult ? avgResult.hourCurve : null
    });
    window.TokenHubRenderer.renderTokenHubQuotaCard(quotaData, plan, estimate);

    // 缓存今日预估并回放今日数字（补警示色，处理 plan 晚于今日数据到达的时序）
    cacheDailyAvailableForView('tokenhub', estimate ? estimate.todayRemaining : null, estimate ? estimate.todayBudget : null);

    // 模型列表已迁移到独立「模型」tab：此处仅缓存 modes 数据，
    // 供 loadModelView 复用（避免模型视图重复请求 quota-summary）
    if (productivity.modes && Array.isArray(productivity.modes) && productivity.modes.length > 0) {
      modelViewState.loaded = true;
      window.TokenHubRenderer.renderTokenHubModelList(productivity.modes);
    }

    // 返回 modeMap 供明细聚合解析模型名
    return window.TokenHubQuota.buildModeNameMap(quotaData);
  } catch (err) {
    // 登录过期：显示提示 + "去登录"按钮
    if (isAuthError(err)) {
      window.QoderRenderer.showError('登录已过期', true);
      return null;
    }
    // 其他错误：配额卡片保持隐藏，不打断主表格流程
    return null;
  }
}

/**
 * 今日/预估数字对的时序协调缓存
 *
 * 背景：今日已用数据（loadXxxData）与今日剩余预估（loadXxxQuota）
 * 并行加载、到达顺序不定。警示色需要两边都就绪才能计算。
 *
 * 方案：popup.js 缓存两侧最新值（按视图隔离），任一侧到达时都尝试回放更新：
 *   - 今日数据到达 → updateXxxTodayValue(today, cachedEstimate)
 *   - 预估到达 → 缓存 todayRemaining/todayBudget 后，若今日值已就绪则重新调用 updateXxxTodayValue
 *
 * 字段语义（今日剩余预估功能上线后的变更）：
 *   today   - 今日已用积分（不变）
 *   daily   - 今日预计还能用（todayRemaining，原为「剩余日均可用」）
 *   budget  - 今日总预算（estimate.todayBudget，警示色比较基准）
 */
const todayDailyCache = {
  qoder: { today: null, daily: null, budget: null, todayReady: false },
  tokenhub: { today: null, daily: null, budget: null, todayReady: false }
};

/**
 * 更新今日数字（带时序协调）
 *
 * 今日数据到达时调用：缓存今日值并渲染（传入缓存的今日预估）。
 * 今日数据晚于预估到达时，今日已用变化不重算预估（预估按打开 popup 时刻的
 * 剩余量计算，属快照语义；重算收益低且需要重新拉配额，保持简单）。
 *
 * @param {string} view - 'qoder' | 'tokenhub'
 * @param {number|null} todayCredits - 今日已用积分
 */
function updateTodayValueForView(view, todayCredits) {
  const cache = todayDailyCache[view];
  if (!cache) return;
  cache.today = todayCredits;
  cache.todayReady = true;
  if (view === 'tokenhub') {
    window.TokenHubRenderer.updateTokenHubTodayValue(todayCredits, cache.daily, cache.budget);
  } else {
    window.QoderRenderer.updateQuotaTodayValue(todayCredits, cache.daily, cache.budget);
  }
}

/**
 * 今日预估到达时缓存 todayRemaining/todayBudget 并回放今日数字
 *
 * @param {string} view - 'qoder' | 'tokenhub'
 * @param {number|null} todayRemaining - 今日预计还能用积分原始值
 * @param {number|null} [todayBudget] - 今日总预算原始值（警示色比较基准）
 */
function cacheDailyAvailableForView(view, todayRemaining, todayBudget) {
  const cache = todayDailyCache[view];
  if (!cache) return;
  cache.daily = (todayRemaining === null || todayRemaining === undefined || isNaN(Number(todayRemaining)))
    ? null
    : Number(todayRemaining);
  cache.budget = (todayBudget === null || todayBudget === undefined || isNaN(Number(todayBudget)))
    ? null
    : Number(todayBudget);
  // 今日值已就绪则回放（补上警示色）
  if (cache.todayReady) {
    if (view === 'tokenhub') {
      window.TokenHubRenderer.updateTokenHubTodayValue(cache.today, cache.daily, cache.budget);
    } else {
      window.QoderRenderer.updateQuotaTodayValue(cache.today, cache.daily, cache.budget);
    }
  }
}

/**
 * 从 TokenHub dayTotals 中提取今日（本地时区）已用积分
 *
 * @param {Array} dayTotals - 按天汇总 [{date, credits, rowCount}]
 * @returns {number|null} 今日积分（无当天记录返回 0，无数据返回 null）
 */
function getTokenHubTodayCredits(dayTotals) {
  if (!Array.isArray(dayTotals) || dayTotals.length === 0) return null;
  const todayStr = getTodayStr();
  for (const d of dayTotals) {
    if (d.date === todayStr) {
      return Number(d.credits) || 0;
    }
  }
  return 0; // 有数据但今天无记录 → 今日已用 0
}

/**
 * 从 Qoder 聚合结果中提取今日已用积分
 *
 * @param {object} aggregated - 聚合数据（days 数组含 date）
 * @returns {number|null} 今日积分（无当天记录返回 0，无数据返回 null）
 */
function getQoderTodayCredits(aggregated) {
  if (!aggregated || !Array.isArray(aggregated.days) || aggregated.days.length === 0) return null;
  const todayStr = getTodayStr();
  for (const day of aggregated.days) {
    if (day.date === todayStr) {
      return Number(day.totalCredits) || 0;
    }
  }
  return 0; // 有数据但今天无记录 → 今日已用 0
}

/**
 * 加载配额卡片（按当前视图分发）
 *
 * Qoder 视图：qoder.com 配额接口 + 近 30 天日均 → quota.js 规划 → 渲染
 * TokenHub 视图：quota-summary 接口 + 近 30 天日均 → tokenhub-quota.js 规划 → 渲染
 */
async function loadQuota() {
  if (currentView === 'tokenhub') {
    return loadTokenHubDashboard(false);
  }
  return loadQoderQuota();
}

/**
 * Qoder 视图配额卡片加载（原有逻辑）
 */
async function loadQoderQuota() {
  try {
    // 并行拉取：配额 + 近 30 天日均（日均失败不阻塞）
    const quotaPromise = window.QoderAPI.fetchQuota();
    const avgPromise = get30DaysDailyAvg();

    const quotaSummary = await quotaPromise;
    const avgResult = await avgPromise;

    // 计算规划并渲染
    const dailyAvg = avgResult ? avgResult.dailyAvg : null;
    const plan = window.QoderQuota.buildPlan(quotaSummary, dailyAvg);

    // 今日剩余预估（增量功能：dailyAvg/hourCurve 缺失时 estimate 为 null，UI 降级显示「—」）
    const estimate = window.QoderQuota.buildTodayEstimate({
      remaining: Number(quotaSummary && quotaSummary.remaining_value) || 0,
      daysLeft: window.QoderQuota.getDaysLeft(),
      todayUsed: todayDailyCache.qoder.today, // 今日数据可能未到（null → 视为 0，到达后回放更新）
      dailyAvg30: dailyAvg,
      hourCurve: avgResult ? avgResult.hourCurve : null
    });
    window.QoderRenderer.renderQuotaCard(quotaSummary, plan, estimate);

    // 缓存今日预估并回放今日数字（补警示色，处理 plan 晚于今日数据到达的时序）
    cacheDailyAvailableForView('qoder', estimate ? estimate.todayRemaining : null, estimate ? estimate.todayBudget : null);
  } catch (err) {
    // 登录过期：显示提示 + "去登录"按钮
    if (isAuthError(err)) {
      window.QoderRenderer.showError('登录已过期', true);
      return;
    }
    // 其他错误：配额卡片保持隐藏，不打断主表格流程
    if (dom_quotaCardSafe()) {
      // 静默失败即可，主流程错误由 loadData 处理
    }
  }
}

/** 配额卡片元素安全访问（卡片可能不存在于旧 DOM） */
function dom_quotaCardSafe() {
  const card = document.getElementById('quotaCard');
  return card ? true : false;
}

/**
 * 打开 qoder.com 登录/用量页面（保留旧函数名兼容，实际按视图跳转：
 * Qoder → qoder.com/account/usage；TokenHub/模型 → TokenHub credits 页）
 * popup 中使用 chrome.tabs.create，打开后 popup 自动关闭属正常行为。
 */
function openLoginPage() {
  const url = currentView === 'tokenhub' || currentView === 'models'
    ? window.TokenHubAPI.TOKENHUB_LOGIN_URL
    : 'https://qoder.com/account/usage';
  if (typeof chrome !== 'undefined' && chrome.tabs && chrome.tabs.create) {
    chrome.tabs.create({ url, active: true });
  } else {
    window.open(url, '_blank');
  }
}

/**
 * 加载数据主流程（按当前视图分发）
 *
 * Qoder 视图流程：
 *   1. 取消上一个请求 → 显示 loading
 *   2. "今天"每次请求；其他面板先查缓存，命中直接渲染
 *   3. api.js 拉取 → aggregator.js 聚合 → renderer.js 渲染
 *
 * TokenHub 视图流程：
 *   1. 接口按周期返回全量明细，本地按时间范围（chargedAt）过滤
 *   2. "今天"每次请求；其他面板缓存全量数据，过滤与聚合在本地完成
 *   3. tokenhub-api.js 拉取 → 本地过滤 → tokenhub-aggregator.js 聚合
 *      → tokenhub-renderer.js 渲染 + dayTotals 汇总卡片
 *
 * @param {string} range - 时间范围预设
 */
async function loadData(range, forceRefresh) {
  if (currentView === 'tokenhub') {
    return loadTokenHubDashboard(!!forceRefresh);
  }
  return loadQoderData(range);
}

/**
 * Qoder 视图数据加载
 *
 * @param {string} range - 时间范围预设
 */
async function loadQoderData(range) {
  // 取消上一个请求
  if (currentAbortController) {
    currentAbortController.abort();
  }

  // 创建新的 AbortController
  currentAbortController = new AbortController();

  // 更新当前选中
  currentRange = range;
  setActiveButton(range);

  // 显示 loading
  window.QoderRenderer.showLoading('加载中…');
  setButtonsDisabled(true);

  try {
    // "今天"不缓存，其他面板先查缓存
    if (range !== 'today') {
      const cached = await getCache('qoder', range);
      if (cached && cached.aggregated) {
        // 缓存命中，直接渲染
        window.QoderRenderer.renderTable(cached.aggregated, cached.isComplete, range);
        // 更新配额卡片右上角「今日已用」（缓存数据中含今天时生效，带缓存的日均做警示色）
        updateTodayValueForView('qoder', getQoderTodayCredits(cached.aggregated));
        return;
      }
    }

    // 计算时间范围
    const { startTime, endTime } = window.QoderAPI.getTimeRange(range);

    // 拉取数据（带进度回调）
    const { records, isComplete } = await window.QoderAPI.fetchAllRecords(
      startTime,
      endTime,
      (loadedCount, page) => {
        // 更新 loading 文字，显示进度
        window.QoderRenderer.showLoading('加载中…', loadedCount);
      },
      currentAbortController.signal
    );

    // 如果请求已被取消（用户切换了时间范围），不渲染
    if (currentAbortController.signal.aborted) {
      return;
    }

    // 聚合数据
    const aggregated = window.QoderAggregator.aggregate(records);

    // 渲染表格
    window.QoderRenderer.renderTable(aggregated, isComplete, range);

    // 更新配额卡片右上角「今日已用」（range 含今天时聚合结果含当天数据，带缓存的日均做警示色）
    updateTodayValueForView('qoder', getQoderTodayCredits(aggregated));

    // 写入缓存（"今天"不缓存）
    if (range !== 'today') {
      await setCache('qoder', range, { records, isComplete, aggregated });
    }

  } catch (err) {
    // 如果是 AbortError（用户主动取消），不显示错误
    if (err.message && (err.message.includes('取消') || err.name === 'AbortError')) {
      return;
    }

    // 显示错误（登录过期时附带"去登录"按钮）
    window.QoderRenderer.showError(err.message || '未知错误', isAuthError(err));
  } finally {
    setButtonsDisabled(false);
  }
}

/**
 * 由网络结果构造驾驶舱快照
 *
 * @param {{items?: Array, dayTotals?: Array, isComplete?: boolean}} result - usage 数据
 * @param {object} quotaData - quota-summary 数据
 * @returns {object}
 */
function buildTokenHubDashboardSnapshot(result, quotaData) {
  return {
    items: Array.isArray(result && result.items) ? result.items : [],
    dayTotals: Array.isArray(result && result.dayTotals) ? result.dayTotals : [],
    isComplete: !result || result.isComplete !== false,
    quotaData: quotaData || null,
    modeMap: window.TokenHubQuota.buildModeNameMap(quotaData),
    receivedAt: Date.now()
  };
}

/**
 * TokenHub 驾驶舱加载（stale-while-revalidate）
 *
 * 流程：
 *   1. 入口递增 generation（作废旧加载/旧缓存读的渲染资格）
 *   2. 非强制刷新：立即并行发起网络刷新（usage 周期全量 + quota-summary），
 *      同时读取 chrome.storage.local 持久化快照；命中则立即 renderDashboard
 *      并 setLoading(false)，首屏不等待网络（有缓存时不显示 loading）
 *   3. 强制刷新（刷新按钮/重试）：绕过缓存读取，清空会话缓存重新请求
 *   4. 网络成功：更新内存快照、渲染界面（当前视图为 TokenHub 时）并写回
 *      版本化缓存（>4MB 降级轻量字段或跳过；写失败不影响功能）
 *   5. 网络失败：若仍有快照（内存或刚恢复的缓存）则调用
 *      TokenHubCockpit.showError(err, cachedSnapshot) 保留展示；401/403 仍提示登录
 *
 * 竞态处理：generation 比对忽略过期响应（见 tokenhubGeneration 注释）。
 * 缓存读返回时 generation 已变（被强制刷新/新加载取代）或已有更新快照则丢弃；
 * 强制刷新会取代在途普通刷新，但连续强制刷新复用同一在途请求避免并发重复请求。
 *
 * @param {boolean} [forceRefresh=false] - true 时强制刷新（重试按钮），
 *   绕过持久化缓存与失效会话缓存重新请求
 * @returns {Promise<object|null>} 最新内存快照（失败或被取代返回 null）
 */
async function loadTokenHubDashboard(forceRefresh) {
  // 非强制刷新：已有刷新在途直接复用（并发去重）；内存快照直接渲染（切换视图零请求）
  if (!forceRefresh) {
    if (tokenhubDashboardInFlight) return tokenhubDashboardInFlight;
    if (tokenhubDashboardSnapshot) {
      window.TokenHubCockpit.renderDashboard(tokenhubDashboardSnapshot, tokenhubRange);
      window.TokenHubCockpit.setLoading(false);
      return tokenhubDashboardSnapshot;
    }
  } else if (tokenhubDashboardInFlight && tokenhubDashboardInFlightForced &&
             tokenhubDashboardInFlightGeneration === tokenhubGeneration) {
    // 已有进行中的强制刷新：复用该次请求，避免双击刷新产生并发请求
    return tokenhubDashboardInFlight;
  }

  const generation = ++tokenhubGeneration;
  const task = (async () => {
    // 强制刷新：进入加载态（有快照时仅刷新按钮转圈；无快照时显示 loading），
    // 并绕过持久化缓存读取，直接用最新网络结果
    if (forceRefresh) {
      window.TokenHubCockpit.setLoading(true);
    }
    if (forceRefresh) invalidateTokenHubSessionCache();

    // 立即发起后台刷新（不等待缓存读取，保证有缓存时首屏不被网络阻塞）
    // 驾驶舱默认拉一次周期全量明细（近7天/近14天/本周期本地过滤，零重复请求）
    // 并行拉取 quota-summary 获取配额、周期日期与模型名映射
    const usagePromise = getSessionTokenHubUsage('7days', forceRefresh);
    const quotaPromise = getSessionTokenHubQuota(forceRefresh);
    const networkPromise = Promise.all([usagePromise, quotaPromise]).then(([result, quotaData]) => {
      if (!isLatestTokenHubGeneration(generation)) return null;
      return buildTokenHubDashboardSnapshot(result, quotaData);
    });

    if (!forceRefresh) {
      // 优先读取持久化缓存：命中立即渲染并隐藏 loading（stale-while-revalidate），
      // 网络请求已并行发出，不阻塞首屏
      const cacheReadPromise = readTokenHubDashboardCache().then(cached => {
        // 缓存读返回时已被强制刷新 / 新加载取代，或已有更新快照：丢弃旧缓存
        if (!isLatestTokenHubGeneration(generation)) return;
        if (!cached || tokenhubDashboardSnapshot) return;
        tokenhubDashboardSnapshot = cached;
        if (currentView === 'tokenhub') {
          window.TokenHubCockpit.renderDashboard(cached, tokenhubRange);
          window.TokenHubCockpit.setLoading(false);
        }
      });
      // 仅等待本地缓存读取（通常亚毫秒级）来决定是否展示 loading；网络结果仍异步到达
      await cacheReadPromise;
      if (!isLatestTokenHubGeneration(generation)) return null;
    }

    // 无缓存可展示（或强制刷新）时显示 loading；有缓存已渲染则不显示
    if (!tokenhubDashboardSnapshot && currentView === 'tokenhub') {
      window.TokenHubCockpit.setLoading(true);
    }

    try {
      const snapshot = await networkPromise;
      if (!isLatestTokenHubGeneration(generation) || !snapshot) return null;

      tokenhubDashboardSnapshot = snapshot;
      // 先发起持久化写入（紧凑序列化很快），让缓存在本次渲染期间即可落盘；
      // 不等它完成才展示，避免拖慢首屏。
      const persistPromise = persistTokenHubDashboardSnapshot(snapshot, generation);

      // 同步预热「模型」tab 数据，切过去可直接显示
      const modes = (snapshot.quotaData && snapshot.quotaData.productivity &&
        Array.isArray(snapshot.quotaData.productivity.modes))
        ? snapshot.quotaData.productivity.modes
        : [];
      if (modes.length > 0) {
        modelViewState.loaded = true;
        window.TokenHubRenderer.renderTokenHubModelList(modes);
      }

      if (currentView === 'tokenhub') {
        window.TokenHubCockpit.renderDashboard(snapshot, tokenhubRange);
        window.TokenHubCockpit.setLoading(false);
      }

      // 后台刷新成功：更新持久化缓存（失败不破坏功能；过期代数写入会被丢弃）
      await persistPromise;
      return snapshot;
    } catch (err) {
      if (isAuthError(err) || err.loginExpired) invalidateTokenHubSessionCache();
      if (isLatestTokenHubGeneration(generation) && currentView === 'tokenhub') {
        // 保留缓存快照展示（401/403 由 showError 提示登录失效）
        window.TokenHubCockpit.showError(err, tokenhubDashboardSnapshot);
      }
      return null;
    } finally {
      if (isLatestTokenHubGeneration(generation)) {
        window.TokenHubCockpit.setLoading(false);
      }
    }
  })();

  tokenhubDashboardInFlight = task;
  tokenhubDashboardInFlightForced = !!forceRefresh;
  tokenhubDashboardInFlightGeneration = generation;
  task.then(() => {
    if (tokenhubDashboardInFlight === task) {
      tokenhubDashboardInFlight = null;
      tokenhubDashboardInFlightForced = false;
      tokenhubDashboardInFlightGeneration = 0;
    }
  }, () => {
    if (tokenhubDashboardInFlight === task) {
      tokenhubDashboardInFlight = null;
      tokenhubDashboardInFlightForced = false;
      tokenhubDashboardInFlightGeneration = 0;
    }
  });
  return task;
}

/**
 * 初始化 popup
 *
 * 在 DOMContentLoaded 时调用：
 *   1. 初始化 renderer 的 DOM 引用
 *   2. 获取所有时间范围按钮
 *   3. 为每个按钮绑定点击事件
 *   4. 绑定重试按钮点击事件
 *   5. 绑定"去登录"按钮点击事件
 *   6. 默认选中"今天"并触发数据加载
 *   7. 并行加载配额卡片（不缓存，每次刷新）
 */
function initPopup() {
  // 同步三视图互斥 body 类（view--tokenhub / view--qoder / view--models）
  document.body.classList.toggle('view--tokenhub', currentView === 'tokenhub');
  document.body.classList.toggle('view--qoder', currentView === 'qoder');
  document.body.classList.toggle('view--models', currentView === 'models');

  // 初始化 renderer
  window.QoderRenderer.initRenderer();
  window.TokenHubRenderer.initTokenHubRenderer();
  window.TokenHubCockpit.init({
    onRangeChange(range) {
      tokenhubRange = range;
    },
    onRefresh() {
      loadTokenHubDashboard(true);
    },
    onRetry() {
      loadTokenHubDashboard(true);
    },
    onLogin: openLoginPage
  });

  // 获取所有时间范围按钮
  rangeButtons = Array.from(document.querySelectorAll('.range-btn'));

  // 绑定时间范围按钮点击事件
  rangeButtons.forEach(btn => {
    btn.addEventListener('click', () => {
      const range = btn.dataset.range;
      if (range === currentRange) return; // 已选中，不重复加载
      loadData(range);
    });
  });

  // 获取并绑定视图切换 tab 按钮（Qoder | TokenHub）
  viewTabButtons = Array.from(document.querySelectorAll('.view-tab'));
  viewTabButtons.forEach(btn => {
    btn.addEventListener('click', () => {
      switchView(btn.dataset.view);
    });
  });

  // 绑定重试按钮
  const retryBtn = document.getElementById('retryBtn');
  if (retryBtn) {
    retryBtn.addEventListener('click', () => {
      // 强制刷新：失效 TokenHub 会话缓存重新请求（Qoder 视图无会话缓存，行为不变）
      loadData(currentRange, true);
    });
  }

  // 绑定"去登录"按钮（登录过期时显示，按视图跳转）
  const loginBtn = document.getElementById('loginBtn');
  if (loginBtn) {
    loginBtn.addEventListener('click', openLoginPage);
  }

  // 绑定模型视图的"登录"按钮（模型 tab 下请求失败时显示，跳转 TokenHub credits 页）
  const modelLoginBtn = document.getElementById('modelLoginBtn');
  if (modelLoginBtn) {
    modelLoginBtn.addEventListener('click', () => {
      // 模型视图数据来自 TokenHub quota-summary，固定跳 TokenHub credits 页
      if (typeof chrome !== 'undefined' && chrome.tabs && chrome.tabs.create) {
        chrome.tabs.create({ url: window.TokenHubAPI.TOKENHUB_LOGIN_URL, active: true });
      } else {
        window.open(window.TokenHubAPI.TOKENHUB_LOGIN_URL, '_blank');
      }
    });
  }

  // 模型视图错误/空态「重试」按钮：强制重新拉取 quota-summary
  const modelRetryBtn = document.getElementById('modelRetryBtn');
  if (modelRetryBtn) {
    modelRetryBtn.addEventListener('click', () => {
      invalidateTokenHubSessionCache();
      loadModelView(true);
    });
  }

  // 默认 TokenHub 余量驾驶舱（近7天趋势）；Qoder 视图保持原默认加载逻辑
  if (currentView === 'tokenhub') {
    loadTokenHubDashboard(false);
  } else {
    loadData(currentRange);
    loadQuota();
  }
}

// DOMContentLoaded → 初始化
document.addEventListener('DOMContentLoaded', initPopup);

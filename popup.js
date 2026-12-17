/**
 * ============================================================
 * popup.js — 入口控制器
 * ============================================================
 *
 * 职责：
 *   1. 顶部 TokenHub | Qoder 视图切换（tab，默认 TokenHub），两视图共用时间筛选与表格布局
 *   2. DOMContentLoaded 时默认选中"今天"并触发数据加载
 *   3. 监听时间范围按钮点击，切换 active 状态并重新加载数据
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
 *   - TokenHub 接口按周期返回全量明细，本地按时间范围过滤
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
 *   递增只发生在 loadTokenHubData 入口（用户切换时间范围/视图触发新的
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

/**
 * 调用 background 执行 TokenHub 请求
 *
 * 错误对象不可跨 message channel 序列化，background 返回
 * {ok:false, error:{message, status}}，此处还原为带 status 的 Error。
 *
 * @param {string} type - 'tokenhub-usage' | 'tokenhub-quota'
 * @returns {Promise<object>} 成功时 resolve 数据；失败时 reject Error（含 status）
 */
function callTokenHubBackground(type) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({ type }, response => {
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
 * @returns {Promise<object>} background 返回的数据
 */
async function requestTokenHub(type) {
  return callTokenHubBackground(type);
}

/** 当前 generation 是否仍为最新（过期响应应被忽略） */
function isLatestTokenHubGeneration(generation) {
  return generation === tokenhubGeneration;
}

/**
 * TokenHub 会话级缓存（popup 生命周期内，切换时间范围/视图零网络请求）
 *
 * 背景：TokenHub 明细接口按周期（cycle）返回全量数据，时间范围在本地
 * 过滤——同一周期内切换时间范围理论上无需重新请求；切换视图（TokenHub↔
 * Qoder↔模型）同理。原实现每次切换都重新请求 usage + quota，导致 spinner
 * 长时间显示（用户反馈慢）。
 *
 * 策略：
 *   - usage / quota 各缓存请求 Promise（并发去重：多个调用方共享同一请求）
 *   - 时效 5 分钟（popup 生命周期内自动过期重新请求，平衡数据新鲜度与速度）
 *   - 失效时机：手动点「重试」/ 登录过期错误（invalidateTokenHubSessionCache）
 *   - 纯缓存不后台刷新（stale-while-revalidate 会引入渲染竞态，简单可靠优先；
 *     重新打开 popup 即全量刷新）
 *
 * 注意：与 chrome.storage.local 缓存（跨 popup 打开、按 range 隔离）互补——
 * storage 缓存解决「重新打开 popup」的冷启动，会话缓存解决「popup 内切换」。
 */
const TOKENHUB_SESSION_CACHE_TTL_MS = 5 * 60 * 1000;

const tokenhubSessionCache = {
  usagePromise: null, // Promise<{items, dayTotals, isComplete}> | null
  usageTime: 0,       // 缓存写入时间戳（毫秒）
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
 * 获取（或发起并缓存）TokenHub usage 请求（会话级，并发去重）
 *
 * @param {boolean} [forceRefresh=false] - true 时强制重新请求（重试/登录恢复）
 * @returns {Promise<{items: Array, dayTotals: Array, isComplete: boolean}>}
 */
function getSessionTokenHubUsage(forceRefresh) {
  if (!forceRefresh && tokenhubSessionCache.usagePromise && !isTokenHubSessionCacheExpired(tokenhubSessionCache.usageTime)) {
    return tokenhubSessionCache.usagePromise;
  }
  const promise = requestTokenHub('tokenhub-usage');
  tokenhubSessionCache.usagePromise = promise;
  tokenhubSessionCache.usageTime = Date.now();
  // 失败时清除缓存（下次调用重新请求，避免缓存 rejected Promise）
  promise.catch(() => {
    if (tokenhubSessionCache.usagePromise === promise) {
      tokenhubSessionCache.usagePromise = null;
      tokenhubSessionCache.usageTime = 0;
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
  const promise = requestTokenHub('tokenhub-quota');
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
  tokenhubSessionCache.usagePromise = null;
  tokenhubSessionCache.usageTime = 0;
  tokenhubSessionCache.quotaPromise = null;
  tokenhubSessionCache.quotaTime = 0;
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
    chrome.storage.local.set(obj, resolve);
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
  document.body.classList.toggle('view--models', view === 'models');

  // 切换卡片区域
  const quotaCard = document.getElementById('quotaCard');
  const tokenhubCard = document.getElementById('tokenhubCard');
  const modelView = document.getElementById('modelView');
  if (view === 'tokenhub') {
    if (quotaCard) quotaCard.style.display = 'none';
    if (tokenhubCard) tokenhubCard.style.display = 'none'; // 数据加载后由 renderTokenHubCard 显示
    if (modelView) modelView.style.display = 'none';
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
async function loadModelView() {
  const listEl = document.getElementById('tokenhubModelList');
  const loadingEl = document.getElementById('modelLoadingState');
  const errorEl = document.getElementById('modelErrorState');
  const errorTextEl = document.getElementById('modelErrorText');
  const loginBtn = document.getElementById('modelLoginBtn');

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
  if (loadingEl) loadingEl.style.display = 'flex';

  try {
    const quotaData = await getSessionTokenHubQuota(); // 会话缓存复用（切模型 tab 零请求）
    const modes = (quotaData && quotaData.productivity && quotaData.productivity.modes) || [];
    window.TokenHubRenderer.renderTokenHubModelList(modes);

    // 空列表：显示提示（接口正常但无可用模型）
    if (modes.length === 0) {
      if (errorTextEl) errorTextEl.textContent = '暂无可用模型数据';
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
 * 数据来源优先级：
 *   1. 调用方传入的 usageResultPromise（主流程已拉取的全量明细，复用去重）
 *   2. 30days 面板缓存（当天有效）
 *   3. 经 background 单独拉取全量明细
 * 拉取失败或无数据时返回 null（规划与预估降级）。
 *
 * 返回结构（增量扩展，旧调用方只取 dailyAvg 字段不受影响）：
 *   { dailyAvg: number, hourCurve: {curve: number[24], sampleDays: number} }
 *   hourCurve 由近 30 天 items 按本地小时聚合（tokenhubAggregateHourly）；
 *   缓存命中但无 hourCurve 字段（旧缓存）时，从 cached.items 现场重算。
 *
 * @param {Promise<object>} [usageResultPromise] - 主流程的 usage 结果 Promise
 *   （{items, dayTotals, isComplete}，resolve 后复用，避免重复请求）
 * @returns {Promise<{dailyAvg: number, hourCurve: object}|null>} 日均+小时曲线，无数据/失败返回 null
 */
async function getTokenHub30DaysDailyAvg(usageResultPromise) {
  try {
    // 优先复用主流程已发起的 usage 请求结果（避免重复全量拉取）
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

    // 先查 30days 面板缓存（当天有效，TokenHub 视图）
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

    // 缓存未命中，经 background 拉取当前周期全量明细后本地过滤近 30 天
    const result = await requestTokenHub('tokenhub-usage');
    const filtered = window.TokenHubAggregator.tokenhubFilterByRange(result.items, '30days');
    const aggregated = window.TokenHubAggregator.tokenhubAggregate(filtered);
    const hourCurve = window.TokenHubAggregator.tokenhubAggregateHourly(filtered);

    // 回写缓存，供 30days 面板复用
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
  } catch (err) {
    // 日均获取失败不阻塞配额卡片，规划降级
    return null;
  }
}

/**
 * 加载 TokenHub 配额卡片（每次打开 popup / 切换到 TokenHub 视图都重新请求，不缓存）
 *
 * 流程：
 *   1. 并行拉取额度接口（quota-summary）与近 30 天日均
 *      （若传入 usageResultPromise 则复用主流程数据，避免重复请求）
 *   2. tokenhub-quota.js buildTokenHubPlan 计算每日可用规划
 *   3. tokenhub-renderer.js renderTokenHubQuotaCard 渲染（含 dayTotals 周期汇总）
 *   4. 登录过期（401/403）时显示"去登录"按钮
 *   5. 同时返回 modeMap（modeCode → 模型名映射），供明细表格聚合使用
 *
 * @param {Promise<object>} [usageResultPromise] - 主流程的 usage 结果 Promise（可选复用）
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
    // 传入会话缓存的 usage Promise：日均/小时曲线复用同一份数据，
    // 避免切视图时 loadQuota 单独再发 usage 请求
    return loadTokenHubQuota(getSessionTokenHubUsage());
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
    return loadTokenHubData(range, forceRefresh);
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
 * TokenHub 视图数据加载
 *
 * 流程：
 *   1. 入口递增 generation（作废旧加载的渲染资格）→ 显示 loading
 *   2. "今天"每次请求；其他面板先查缓存（缓存全量明细 + dayTotals）
 *   3. 经 background 拉取当前周期全量明细（cursor 分页循环在 worker 内执行）
 *   4. 并行拉取额度接口（不缓存，获取配额 + modeMap 模型名映射），
 *      并把主流程的 usage 结果 Promise 传给配额规划复用（避免重复全量请求）
 *   5. 本地按 chargedAt 过滤时间范围 → 聚合（modeMap 解析模型名）→ 渲染表格
 *   6. 渲染配额卡片（productivity 配额 + 每日可用规划 + dayTotals 周期汇总）
 *
 * 竞态处理：generation 比对忽略过期响应（见 tokenhubGeneration 注释）。
 * generation 只在本函数入口递增，配额规划内部的请求不影响主流程有效性。
 *
 * @param {string} range - 时间范围预设
 */
/**
 * TokenHub 视图数据加载
 *
 * @param {string} range - 时间范围预设
 * @param {boolean} [forceRefresh=false] - true 时强制刷新（重试按钮），
 *   失效会话缓存重新请求
 */
async function loadTokenHubData(range, forceRefresh) {
  // 入口递增 generation：作废所有旧加载的渲染资格
  const generation = ++tokenhubGeneration;

  // 更新当前选中
  currentRange = range;
  setActiveButton(range);

  // dayTotals 周期统计行显隐：「今天」整行隐藏（周期统计对单日无意义），其他恢复
  window.TokenHubRenderer.setTokenHubDayTotalsVisible(range);

  // 会话缓存命中时跳过 loading（数据已就绪，直接渲染零等待）；
  // 未命中（首次/过期/强制刷新）显示 loading
  if (forceRefresh || !tokenhubSessionCache.usagePromise || isTokenHubSessionCacheExpired(tokenhubSessionCache.usageTime)) {
    window.QoderRenderer.showLoading('加载中…');
    setButtonsDisabled(true);
  }

  try {
    let items, dayTotals, isComplete;

    // 会话缓存优先（popup 生命周期内，切换时间范围/视图零网络请求；
    // 「今天」也复用——明细按周期全量返回，本地过滤即可）。
    // storage 缓存（跨 popup 打开）作为兜底：会话缓存为空时先查 storage。
    const sessionUsage = getSessionTokenHubUsage(forceRefresh);

    // 并行拉取额度接口（配额卡片 + modeMap 模型名映射，会话缓存复用），
    // 并把 usage 结果 Promise 传给配额规划复用（避免重复全量请求）
    const modeMapPromise = loadTokenHubQuota(sessionUsage, forceRefresh);

    const result = await sessionUsage;

    // 竞态保护：响应返回时若 generation 已推进（用户切换了时间范围/视图），
    // 静默丢弃本次结果（AbortSignal 无法跨 channel 传递，用 generation 替代）
    if (!isLatestTokenHubGeneration(generation)) {
      return;
    }

    items = result.items;
    dayTotals = result.dayTotals;
    isComplete = result.isComplete;

    // 等待额度接口返回 modeMap（配额卡片已由 loadTokenHubQuota 渲染）
    const modeMap = await modeMapPromise;

    // 本地按时间范围过滤（chargedAt）
    const filteredItems = window.TokenHubAggregator.tokenhubFilterByRange(items, range);
    const filteredDayTotals = window.TokenHubAggregator.tokenhubFilterDayTotals(dayTotals, range);

    // 聚合数据（modeMap 解析模型名：modeCode 命中映射用具体模型名，未命中回退 appName）
    const aggregated = window.TokenHubAggregator.tokenhubAggregate(filteredItems, modeMap);

    // 渲染 dayTotals 周期汇总子行（配额卡片下方）+ 表格
    window.TokenHubRenderer.renderTokenHubDayTotals(filteredDayTotals);
    window.TokenHubRenderer.renderTokenHubTable(aggregated, isComplete, range);

    // 更新配额卡片右上角「今日已用」（dayTotals 含当天数据，带缓存的日均做警示色）
    updateTodayValueForView('tokenhub', getTokenHubTodayCredits(dayTotals));

    // 写入 storage 缓存（供重新打开 popup 时冷启动复用；「今天」不写）
    if (range !== 'today') {
      await setCache('tokenhub', range, { items, dayTotals, isComplete, aggregated });
    }

  } catch (err) {
    // 如果是 AbortError（用户主动取消），不显示错误
    if (err.message && (err.message.includes('取消') || err.name === 'AbortError')) {
      return;
    }

    // 竞态保护：错误返回时若 generation 已推进，静默丢弃（新加载会接管 UI）
    if (!isLatestTokenHubGeneration(generation)) {
      return;
    }

    // 登录过期时失效会话缓存（用户重新登录后下次加载强制刷新，
    // 避免缓存住登录过期前的旧数据）
    if (isAuthError(err) || err.loginExpired) {
      invalidateTokenHubSessionCache();
    }

    // 显示错误（TokenHub 视图：请求失败不区分类型均显示「登录」按钮，
    // 跳转 TokenHub credits 页——失败常为登录态问题，统一给跳转出口）
    window.QoderRenderer.showError(err.message || '未知错误', isAuthError(err), true);
  } finally {
    // 仅当本次加载仍是最新时才恢复按钮（旧加载不覆盖新加载的禁用状态）
    if (isLatestTokenHubGeneration(generation)) {
      setButtonsDisabled(false);
    }
  }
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
  // 初始化 renderer
  window.QoderRenderer.initRenderer();
  window.TokenHubRenderer.initTokenHubRenderer();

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

  // 默认加载"今天"数据（默认 TokenHub 视图，body 初始类 view--tokenhub
  // 与 tab 初始 active 态已在 popup.html 中静态设置，与 currentView 一致）
  loadData('today');

  // 并行加载配额卡片（不阻塞主表格，按默认视图分发）
  loadQuota();
}

// DOMContentLoaded → 初始化
document.addEventListener('DOMContentLoaded', initPopup);

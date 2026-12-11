/**
 * ============================================================
 * tokenhub-renderer.js — TokenHub 视图渲染模块
 * ============================================================
 *
 * 职责：
 *   1. 渲染 TokenHub 汇总行（总积分、总调用；无花费项）
 *   2. 按天渲染表格行，每天内按模型类别（modes 映射名或 appName）分组
 *   3. 每天末尾显示该天小计行
 *   4. 渲染顶部配额卡片（productivity 已用/总量/剩余/使用率 + 进度条
 *      + 每日可用规划 + dayTotals 周期汇总子行），结构与 Qoder 配额卡片一致
 *   5. 复用 renderer.js 的 loading / error / empty 状态展示
 *
 * 渲染规则：
 *   - 表格列结构与 Qoder 视图一致（6 列），花费两列通过 CSS 类
 *     body.view--tokenhub 隐藏（TokenHub 无美元花费字段）
 *   - 积分保留 2 位小数（TokenHub 积分是小数，如 4.29）
 *   - 日期降序，每天末尾小计行
 * ============================================================
 */

/** TokenHub 视图 DOM 元素引用（在 init 时获取） */
let thDom = null;

/**
 * 初始化 TokenHub 视图 DOM 引用
 * 在 popup.js DOMContentLoaded 后调用
 */
function initTokenHubRenderer() {
  thDom = {
    // 配额卡片（productivity 配额 + dayTotals 周期汇总）
    tokenhubCard: document.getElementById('tokenhubCard'),
    tokenhubQuotaUsed: document.getElementById('tokenhubQuotaUsed'),
    tokenhubQuotaLimit: document.getElementById('tokenhubQuotaLimit'),
    tokenhubQuotaRemaining: document.getElementById('tokenhubQuotaRemaining'),
    tokenhubQuotaPercentage: document.getElementById('tokenhubQuotaPercentage'),
    tokenhubQuotaProgressBar: document.getElementById('tokenhubQuotaProgressBar'),
    tokenhubQuotaPlan: document.getElementById('tokenhubQuotaPlan'),
    // 右上角：今日已用 / 剩余日均可用
    tokenhubQuotaDaily: document.getElementById('tokenhubQuotaDaily'),
    tokenhubTodayValue: document.getElementById('tokenhubTodayValue'),
    tokenhubQuotaDailyValue: document.getElementById('tokenhubQuotaDailyValue'),
    // dayTotals 周期汇总子行（「今天」时间范围下整行隐藏，见 setTokenHubDayTotalsVisible）
    tokenhubDayTotalsRow: document.getElementById('tokenhubDayTotalsRow'),
    tokenhubCycleCredits: document.getElementById('tokenhubCycleCredits'),
    tokenhubCycleCalls: document.getElementById('tokenhubCycleCalls'),
    tokenhubCycleDays: document.getElementById('tokenhubCycleDays'),
    tokenhubCyclePeak: document.getElementById('tokenhubCyclePeak'),
    // 可用模型列表（productivity.modes）
    tokenhubModelList: document.getElementById('tokenhubModelList'),
    tokenhubModelItems: document.getElementById('tokenhubModelItems'),
    tokenhubModelCount: document.getElementById('tokenhubModelCount'),
    tokenhubModelToggle: document.getElementById('tokenhubModelToggle'),
    // 汇总行
    thTotalCredits: document.getElementById('totalCredits'),
    thTotalCalls: document.getElementById('totalCalls'),
    thDailyAvgCredits: document.getElementById('dailyAvgCredits'),
    thDailyAvgCalls: document.getElementById('dailyAvgCalls'),
    // 表格
    tableBody: document.getElementById('tableBody'),
    tableWrap: document.getElementById('tableWrap')
  };

  // 绑定模型列表展开/收起按钮（一次性，DOM 引用就绪后）
  bindTokenHubModelToggle();
}

/**
 * 格式化 TokenHub 积分（保留 2 位小数，千分位）
 *
 * TokenHub 积分是小数（如 0.108、4.29），与 Qoder 取整不同。
 *
 * @param {number} value - 积分
 * @returns {string} 格式化后的积分字符串
 */
function formatThCredits(value) {
  const v = Number(value) || 0;
  return v.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
}

/**
 * 创建 TokenHub 表格行 <tr>
 *
 * 列结构与 Qoder 视图一致（6 列），花费两列填 "-"，
 * 由外层 body--no-cost 类整体隐藏。
 *
 * @param {string} date - 日期
 * @param {string} modelCategory - 模型类别（appName）
 * @param {number} credits - 积分
 * @param {number} calls - 调用次数
 * @returns {HTMLTableRowElement} 表格行元素
 */
function createThRow(date, modelCategory, credits, calls) {
  const tr = document.createElement('tr');
  tr.innerHTML = `
    <td class="col-date">${date}</td>
    <td class="col-model">${modelCategory}</td>
    <td class="col-credits">${formatThCredits(credits)}</td>
    <td class="col-cost">-</td>
    <td class="col-cost-cny">-</td>
    <td class="col-calls">${calls}</td>
  `;
  return tr;
}

/**
 * 创建 TokenHub 小计行
 *
 * @param {string} date - 日期
 * @param {number} credits - 当天总积分
 * @param {number} calls - 当天总调用
 * @returns {HTMLTableRowElement} 小计行元素
 */
function createThSubtotalRow(date, credits, calls) {
  const tr = document.createElement('tr');
  tr.className = 'row-subtotal';
  tr.innerHTML = `
    <td class="col-date">${date}</td>
    <td class="col-model" style="font-style:italic;">小计</td>
    <td class="col-credits">${formatThCredits(credits)}</td>
    <td class="col-cost">-</td>
    <td class="col-cost-cny">-</td>
    <td class="col-calls">${calls}</td>
  `;
  return tr;
}

/**
 * 渲染 TokenHub 完整表格
 *
 * 渲染流程：
 *   1. 清空表格 body
 *   2. 更新汇总行（总积分、总调用；花费项隐藏）
 *   3. 遍历 days，渲染每天每个 appName 分组行
 *   4. 每天末尾添加小计行
 *   5. 表格 body 加 no-cost 类隐藏花费两列
 *
 * @param {object} aggregatedData - 聚合后的数据（来自 tokenhub-aggregator.js）
 * @param {boolean} isComplete - 数据是否完整（false = 分页被截断）
 * @param {string} [range] - 当前时间范围（'today'/'yesterday' 时隐藏日均行）
 */
function renderTokenHubTable(aggregatedData, isComplete, range) {
  if (!thDom) return;

  const { summary, days } = aggregatedData;

  // 空数据
  if (!days || days.length === 0) {
    window.QoderRenderer.showEmpty();
    return;
  }

  // 清空表格
  thDom.tableBody.innerHTML = '';

  // 更新汇总行（无花费项，由外层控制隐藏）
  const showDailyAvg = range !== 'today' && range !== 'yesterday';
  thDom.thTotalCredits.textContent = formatThCredits(summary.totalCredits);
  thDom.thTotalCalls.textContent = summary.totalCalls;
  if (showDailyAvg) {
    thDom.thDailyAvgCredits.textContent = formatThCredits(summary.dailyAvgCredits);
    thDom.thDailyAvgCalls.textContent = summary.dailyAvgCalls;
  }
  const dailyAvgRow = document.getElementById('dailyAvgRow');
  if (dailyAvgRow) {
    dailyAvgRow.style.display = showDailyAvg ? 'flex' : 'none';
  }

  // 遍历每天数据，渲染各 appName 分组
  for (const day of days) {
    for (const cat of day.categories) {
      thDom.tableBody.appendChild(createThRow(
        day.date,
        cat.modelCategory,
        cat.credits,
        cat.recordCount
      ));
    }

    // 每天末尾小计行
    thDom.tableBody.appendChild(createThSubtotalRow(day.date, day.totalCredits, day.totalCalls));
  }

  // 数据不完整提示行
  if (!isComplete) {
    const warnTr = document.createElement('tr');
    warnTr.style.cssText = 'background:#fff3cd;';
    warnTr.innerHTML = `
      <td colspan="6" style="color:#856404;font-style:italic;text-align:center;padding:6px;">
        ⚠ 数据量过大（超过 ${window.TokenHubAPI.TOKENHUB_MAX_PAGES} 页），仅显示部分数据，建议缩小时间范围
      </td>
    `;
    thDom.tableBody.appendChild(warnTr);
  }

  // 显示表格（复用 QoderRenderer 的状态管理）
  window.QoderRenderer.hideAllStates();
  thDom.tableWrap.style.display = 'block';
}

/**
 * 渲染 TokenHub 配额卡片（productivity 配额 + 每日可用规划 + dayTotals 周期汇总）
 *
 * 渲染内容（结构与 Qoder 配额卡片一致）：
 *   1. 已用 X / 总量 Y、剩余 Z、使用百分比 + 进度条（使用率 ≥80% 转警示橙）
 *   2. 每日可用规划文案（来自 tokenhub-quota.js buildTokenHubPlan 的 message）
 *   3. 右上角大号显示剩余日均可用积分（按级别配色）
 *   4. 下方 dayTotals 周期汇总子行（周期总积分/总调用/活跃天数/单日峰值）
 *
 * @param {object} quotaData - { cycle, productivity }（来自 fetchTokenHubQuota）
 * @param {object} plan - 每日可用规划（来自 tokenhub-quota.js buildTokenHubPlan）
 * @param {Array} [dayTotals] - 按天汇总 [{date, credits, rowCount}]（可选，展示周期汇总）
 */
function renderTokenHubQuotaCard(quotaData, plan, estimate, dayTotals) {
  if (!thDom || !thDom.tokenhubCard) return;

  const productivity = (quotaData && quotaData.productivity) || {};
  const used = Number(productivity.used) || 0;
  const total = Number(productivity.total) || 0;
  const remaining = Number(productivity.remaining) || 0;
  // percent 接口为小数（如 0.22%），兜底用 used/total 计算
  let percentage = Number(productivity.percent) || 0;
  if (!percentage && total > 0) {
    percentage = used / total * 100;
  }

  thDom.tokenhubQuotaUsed.textContent = formatThCredits(used);
  thDom.tokenhubQuotaLimit.textContent = formatThCredits(total);
  thDom.tokenhubQuotaRemaining.textContent = formatThCredits(remaining);
  thDom.tokenhubQuotaPercentage.textContent = `${percentage.toFixed(1)}%`;

  // 进度条宽度（0-100，超限封顶 100）
  const barWidth = Math.min(100, Math.max(0, percentage));
  thDom.tokenhubQuotaProgressBar.style.width = `${barWidth}%`;
  // 使用率超过 80% 时进度条转为警示色
  thDom.tokenhubQuotaProgressBar.classList.toggle('quota-progress__bar--warn', percentage >= 80);

  // 每日可用规划文案（"剩余日均可用 X 积分"加粗高亮，按级别配色）
  // + 今日剩余预估依据行（estimate 存在时追加）
  if (thDom.tokenhubQuotaPlan) {
    if (plan && plan.message) {
      // 每日可用量分级 class：<300 红 / 300-700 橙 / >700 绿
      const levelClass = plan.dailyAvailableLevel === 'high'
        ? 'quota-plan__value--high'
        : (plan.dailyAvailableLevel === 'mid' ? 'quota-plan__value--mid' : 'quota-plan__value--low');
      // 将文案中"剩余日均可用 X 积分"替换为加粗高亮版本（X 支持小数）
      const highlighted = plan.message.replace(
        /剩余日均可用 ([\d.]+) 积分/,
        `剩余日均可用 <strong class="${levelClass}">$1</strong> 积分`
      );
      let planHtml = highlighted === plan.message ? plan.message : highlighted;

      // 追加今日剩余预估行（置信度低时标注仅供参考）
      if (estimate && estimate.message) {
        const estLevelClass = estimate.level === 'high'
          ? 'quota-plan__value--high'
          : (estimate.level === 'mid' ? 'quota-plan__value--mid' : 'quota-plan__value--low');
        const estHighlighted = estimate.message.replace(
          /今日预计还能用 ([\d.]+) 积分/,
          `今日预计还能用 <strong class="${estLevelClass}">$1</strong> 积分`
        );
        planHtml += `<br>${estHighlighted === estimate.message ? estimate.message : estHighlighted}`;
      }

      thDom.tokenhubQuotaPlan.innerHTML = planHtml;
    } else if (estimate && estimate.message) {
      thDom.tokenhubQuotaPlan.textContent = estimate.message;
    } else {
      thDom.tokenhubQuotaPlan.textContent = '';
    }
  }

  // 右上角大号显示「今日已用 / 今日预计还能用」（今日已用中性黑，预估按级别配色；
  // estimate 缺失时回退旧版「剩余日均可用」，向后兼容）
  if (thDom.tokenhubQuotaDaily && thDom.tokenhubQuotaDailyValue) {
    if (estimate) {
      thDom.tokenhubQuotaDailyValue.textContent = Math.round(Number(estimate.todayRemaining) || 0).toLocaleString('en-US');
      thDom.tokenhubQuotaDaily.classList.remove('quota-card__daily--low', 'quota-card__daily--mid', 'quota-card__daily--high');
      thDom.tokenhubQuotaDaily.classList.add(`quota-card__daily--${estimate.level || 'low'}`);
    } else if (plan) {
      thDom.tokenhubQuotaDailyValue.textContent = Math.round(Number(plan.dailyAvailable) || 0).toLocaleString('en-US');
      thDom.tokenhubQuotaDaily.classList.remove('quota-card__daily--low', 'quota-card__daily--mid', 'quota-card__daily--high');
      thDom.tokenhubQuotaDaily.classList.add(`quota-card__daily--${plan.dailyAvailableLevel || 'low'}`);
    }
  }

  // dayTotals 周期汇总子行（保留原有信息）
  renderTokenHubDayTotals(dayTotals);

  // 显示卡片
  thDom.tokenhubCard.style.display = 'block';
}

/**
 * 渲染 dayTotals 周期汇总子行（配额卡片下方）
 *
 * 显隐规则：「今天」时间范围下整行隐藏（周期维度统计对单日无意义，
 * 含周期总积分/周期总调用/活跃天数/单日峰值四项，属周期统计语义，
 * 单独隐藏两项会留下残缺行，故整行隐藏）；其他时间范围恢复显示。
 * 显隐由 popup.js 调用 setTokenHubDayTotalsVisible(range) 控制，
 * 本函数只负责数值渲染。
 *
 * @param {Array} dayTotals - 按天汇总 [{date, credits, rowCount}]
 */
function renderTokenHubDayTotals(dayTotals) {
  if (!thDom || !thDom.tokenhubCycleCredits) return;

  const list = Array.isArray(dayTotals) ? dayTotals : [];

  let totalCredits = 0;
  let totalCalls = 0;
  let peakCredits = 0;
  let peakDate = '—';
  for (const d of list) {
    const credits = Number(d.credits) || 0;
    totalCredits += credits;
    totalCalls += Number(d.rowCount) || 0;
    if (credits > peakCredits) {
      peakCredits = credits;
      peakDate = d.date;
    }
  }

  thDom.tokenhubCycleCredits.textContent = formatThCredits(totalCredits);
  thDom.tokenhubCycleCalls.textContent = totalCalls;
  thDom.tokenhubCycleDays.textContent = list.length;
  thDom.tokenhubCyclePeak.textContent = list.length > 0
    ? `${formatThCredits(peakCredits)}（${peakDate}）`
    : '—';
}

/**
 * 设置 dayTotals 周期统计行的显隐（按当前时间范围）
 *
 * 规则：range === 'today' → 隐藏整行；其他（yesterday/7days/30days）→ 显示。
 * 由 popup.js 在 loadTokenHubData 入口（含缓存命中分支）调用。
 *
 * @param {string} range - 当前时间范围（'today' | 'yesterday' | '7days' | '30days'）
 */
function setTokenHubDayTotalsVisible(range) {
  if (!thDom || !thDom.tokenhubDayTotalsRow) return;
  thDom.tokenhubDayTotalsRow.style.display = (range === 'today') ? 'none' : 'flex';
}

/**
 * 渲染 TokenHub dayTotals 汇总（兼容旧入口：无配额数据时仅渲染周期汇总）
 *
 * @param {Array} dayTotals - 按天汇总 [{date, credits, rowCount}]
 */
function renderTokenHubCard(dayTotals) {
  if (!thDom || !thDom.tokenhubCard) return;
  renderTokenHubDayTotals(dayTotals);
  thDom.tokenhubCard.style.display = 'block';
}

/**
 * 更新配额卡片右上角「今日已用」数字（TokenHub 视图）
 *
 * 数据来源：dayTotals 中当天（本地时区）的 credits 合计。
 * 数据未就绪时显示 "—"，由 popup.js 在今日数据到达后调用更新。
 * 数值四舍五入取整展示（如 155.95 → 156），不显示小数。
 *
 * 警示配色（用原始数值比较，不用取整后的）：
 *   - 今日已用 > 剩余日均 → 砖红警示（quota-card__daily-today--red）
 *   - 今日已用 > 剩余日均 × 70%（且 ≤ 剩余日均）→ 赭石警示（quota-card__daily-today--orange）
 *   - 其他情况（含 dailyAvailable 为 null/undefined 的规划降级）→ 中性黑
 *
 * @param {number|null} todayCredits - 今日已用积分（null/undefined 显示 "—"）
 * @param {number|null} [dailyAvailable] - 剩余日均可用积分原始值（null 时不加警示色）
 */
function updateTokenHubTodayValue(todayCredits, todayRemaining, todayBudget) {
  if (!thDom || !thDom.tokenhubTodayValue) return;
  thDom.tokenhubTodayValue.textContent = (todayCredits === null || todayCredits === undefined)
    ? '—'
    : Math.round(Number(todayCredits) || 0).toLocaleString('en-US');

  // 警示色：今日已用 vs 今日总预算（原始数值比较，共用 QoderRenderer 的判定逻辑）
  window.QoderRenderer.applyTodayWarnClass(thDom.tokenhubTodayValue, todayCredits, todayBudget);
}

/**
 * 隐藏 TokenHub 配额卡片
 */
function hideTokenHubCard() {
  if (thDom && thDom.tokenhubCard) {
    thDom.tokenhubCard.style.display = 'none';
  }
}

/**
 * 模型列表展开状态（模块级，收起/展开切换用；每次打开 popup 默认收起）
 */
let modelListExpanded = false;

/** 收起态默认显示的模型行数 */
const MODEL_LIST_COLLAPSED_COUNT = 5;

/**
 * 模型分组规则（按名称关键词归类，接口无档位字段）
 *
 * 匹配顺序即优先级：厂商系（DeepSeek/Qwen/GLM/Kimi/MiniMax，英文关键词
 * 大小写不敏感）优先于英文档位词——因为具体模型名常含 Pro/Max/Flash 等
 * 档位词（如 DeepSeek-V4-Pro、Kimi-K3.1-Pro），若档位优先会误吞厂商组。
 * 档位组只匹配纯档位名（中文关键词 + 括号内英文，如「旗舰（Ultra）」），
 * 未命中归「其他」。规则只做关键词匹配，不硬编码具体模型名单。
 */
const MODEL_GROUP_RULES = [
  { key: 'tier',      label: '档位',     pattern: /旗舰|高级|基础|机密|（Ultra）|（Pro）|（Standard）|（Confidential）/i },
  { key: 'deepseek',  label: 'DeepSeek', pattern: /deepseek/i },
  { key: 'qwen',      label: 'Qwen',     pattern: /qwen|通义/i },
  { key: 'glm',       label: 'GLM',      pattern: /glm|智谱/i },
  { key: 'kimi',      label: 'Kimi',     pattern: /kimi/i },
  { key: 'minimax',   label: 'MiniMax',  pattern: /minimax/i }
];

/** 兜底分组（未命中任何关键词） */
const MODEL_GROUP_FALLBACK = { key: 'other', label: '其他' };

/**
 * 按名称关键词将模型归类到分组
 *
 * @param {Array} list - 模型数组（[{key, name, iconUrl}]）
 * @returns {Array<{key: string, label: string, modes: Array}>} 分组数组（保持规则定义顺序，空组不输出）
 */
function groupModels(list) {
  const groups = [];
  const groupIndex = new Map();

  // 初始化分组容器（按规则顺序 + 兜底组）
  const allRules = MODEL_GROUP_RULES.concat([MODEL_GROUP_FALLBACK]);
  for (const rule of allRules) {
    const group = { key: rule.key, label: rule.label, modes: [] };
    groups.push(group);
    groupIndex.set(rule.key, group);
  }

  // 逐个归类（首个命中的规则生效）
  for (const mode of list) {
    const name = String(mode.name || '');
    let matched = null;
    for (const rule of MODEL_GROUP_RULES) {
      if (rule.pattern.test(name)) {
        matched = rule;
        break;
      }
    }
    const group = groupIndex.get(matched ? matched.key : MODEL_GROUP_FALLBACK.key);
    group.modes.push(mode);
  }

  // 过滤空组
  return groups.filter(g => g.modes.length > 0);
}

/**
 * 渲染可用模型列表（productivity.modes，来自 quota-summary 接口）
 *
 * 位置：独立「模型」tab 视图（#modelView 内，从配额卡片迁移而来）。
 * 布局：按名称关键词分组（档位/DeepSeek/Qwen/GLM/Kimi/MiniMax/其他），
 *   分组容器双列网格（CSS grid，利用 600px 宽度消除右侧空白）；
 *   组内模型行保持单列（图标+名称+ellipsis）。
 *   - 默认收起：每组显示前 5 个 + 「展开全部 N 个 ▾」按钮
 *   - 展开态：整体滚动容器（max-height，CSS 控制）
 *   - 图标 onerror 首字母占位兜底
 *   - modes 为空/缺失时整个区块隐藏（空态提示由 popup.js loadModelView 处理）
 *
 * @param {Array|null} modes - productivity.modes 数组（[{key, name, iconUrl}]）
 */
function renderTokenHubModelList(modes) {
  if (!thDom || !thDom.tokenhubModelList || !thDom.tokenhubModelItems) return;

  const list = Array.isArray(modes) ? modes.filter(m => m && m.name) : [];

  // 空数据：整个区块隐藏（B5 验收项）
  if (list.length === 0) {
    thDom.tokenhubModelList.style.display = 'none';
    thDom.tokenhubModelItems.innerHTML = '';
    return;
  }

  // 重置为收起态（每次渲染默认收起）
  modelListExpanded = false;
  thDom.tokenhubModelList.classList.remove('model-list--expanded');
  thDom.tokenhubModelItems.scrollTop = 0;

  // 按名称关键词分组
  const groups = groupModels(list);

  // 生成分组 DOM（DocumentFragment 一次性插入，避免多次回流）
  const frag = document.createDocumentFragment();
  for (const group of groups) {
    const groupEl = document.createElement('div');
    groupEl.className = 'model-group';
    groupEl.dataset.groupKey = group.key;

    // 分组标题（小号灰字 + 组内数量）
    const titleEl = document.createElement('div');
    titleEl.className = 'model-group__title';
    titleEl.textContent = `${group.label}（${group.modes.length}）`;
    groupEl.appendChild(titleEl);

    // 组内模型行容器
    const itemsEl = document.createElement('div');
    itemsEl.className = 'model-group__items';
    for (const mode of group.modes) {
      itemsEl.appendChild(createModelRow(mode));
    }
    groupEl.appendChild(itemsEl);

    frag.appendChild(groupEl);
  }
  thDom.tokenhubModelItems.innerHTML = '';
  thDom.tokenhubModelItems.appendChild(frag);

  // 计数与展开按钮文案
  if (thDom.tokenhubModelCount) {
    thDom.tokenhubModelCount.textContent = `（${list.length}）`;
  }
  updateModelToggleLabel(list.length);

  // 显示区块
  thDom.tokenhubModelList.style.display = 'block';
}

/**
 * 创建单个模型行（图标 + 名称，含加载失败兜底）
 *
 * @param {object} mode - 模型对象（{key, name, iconUrl}）
 * @returns {HTMLElement} .model-list__item 行元素
 */
function createModelRow(mode) {
  const name = String(mode.name);
  const row = document.createElement('div');
  row.className = 'model-list__item';
  row.title = name; // 悬停显示完整名称（B4 验收项）

  // 图标：iconUrl 有效时用 img（onerror 换首字母占位），否则直接占位
  const icon = document.createElement('span');
  icon.className = 'model-list__icon';
  const iconUrl = mode.iconUrl && String(mode.iconUrl).trim();
  if (iconUrl) {
    const img = document.createElement('img');
    img.src = iconUrl;
    img.alt = '';
    img.width = 20;
    img.height = 20;
    img.loading = 'lazy';
    // 加载失败兜底：替换为首字母占位块（B3 验收项）
    img.addEventListener('error', () => {
      renderModelIconFallback(icon, name);
    });
    icon.appendChild(img);
  } else {
    renderModelIconFallback(icon, name);
  }
  row.appendChild(icon);

  // 名称（CSS ellipsis 截断，title 已在行上）
  const nameEl = document.createElement('span');
  nameEl.className = 'model-list__name';
  nameEl.textContent = name;
  row.appendChild(nameEl);

  return row;
}

/**
 * 生成图标加载失败的首字母占位块
 *
 * @param {HTMLElement} iconEl - 图标容器（.model-list__icon）
 * @param {string} name - 模型名称（取首字符大写作占位字母）
 */
function renderModelIconFallback(iconEl, name) {
  if (!iconEl) return;
  iconEl.innerHTML = '';
  const fallback = document.createElement('span');
  fallback.className = 'model-list__icon-fallback';
  fallback.textContent = (name && name.trim()) ? name.trim().charAt(0).toUpperCase() : '?';
  iconEl.appendChild(fallback);
}

/**
 * 更新展开/收起按钮文案与 aria 状态
 *
 * @param {number} totalCount - 模型总数
 */
function updateModelToggleLabel(totalCount) {
  if (!thDom || !thDom.tokenhubModelToggle) return;
  if (modelListExpanded) {
    thDom.tokenhubModelToggle.textContent = '收起 ▴';
    thDom.tokenhubModelToggle.setAttribute('aria-expanded', 'true');
  } else {
    thDom.tokenhubModelToggle.textContent = `展开全部 ${totalCount} 个 ▾`;
    thDom.tokenhubModelToggle.setAttribute('aria-expanded', 'false');
  }
}

/**
 * 绑定模型列表展开/收起按钮（initTokenHubRenderer 时调用一次）
 *
 * 交互：点击切换 model-list--expanded class（CSS 控制显隐与滚动容器高度），
 * 收起时滚动位置重置 scrollTop = 0。
 */
function bindTokenHubModelToggle() {
  if (!thDom || !thDom.tokenhubModelToggle || !thDom.tokenhubModelItems) return;
  thDom.tokenhubModelToggle.addEventListener('click', () => {
    modelListExpanded = !modelListExpanded;
    if (thDom.tokenhubModelList) {
      thDom.tokenhubModelList.classList.toggle('model-list--expanded', modelListExpanded);
    }
    if (!modelListExpanded) {
      thDom.tokenhubModelItems.scrollTop = 0; // 收起时滚动位置归零
    }
    // 按钮文案需要模型总数（从计数元素读取，渲染时已写入）
    const countText = thDom.tokenhubModelCount ? thDom.tokenhubModelCount.textContent : '';
    const match = countText.match(/\d+/);
    updateModelToggleLabel(match ? Number(match[0]) : 0);
  });
}

// 暴露到全局
window.TokenHubRenderer = {
  initTokenHubRenderer,
  renderTokenHubTable,
  renderTokenHubQuotaCard,
  renderTokenHubCard,
  renderTokenHubDayTotals,
  setTokenHubDayTotalsVisible,
  renderTokenHubModelList,
  groupModels,
  updateTokenHubTodayValue,
  hideTokenHubCard,
  formatThCredits
};

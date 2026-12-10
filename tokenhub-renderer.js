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
    // dayTotals 周期汇总子行
    tokenhubCycleCredits: document.getElementById('tokenhubCycleCredits'),
    tokenhubCycleCalls: document.getElementById('tokenhubCycleCalls'),
    tokenhubCycleDays: document.getElementById('tokenhubCycleDays'),
    tokenhubCyclePeak: document.getElementById('tokenhubCyclePeak'),
    // 汇总行
    thTotalCredits: document.getElementById('totalCredits'),
    thTotalCalls: document.getElementById('totalCalls'),
    thDailyAvgCredits: document.getElementById('dailyAvgCredits'),
    thDailyAvgCalls: document.getElementById('dailyAvgCalls'),
    // 表格
    tableBody: document.getElementById('tableBody'),
    tableWrap: document.getElementById('tableWrap')
  };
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
function renderTokenHubQuotaCard(quotaData, plan, dayTotals) {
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
      thDom.tokenhubQuotaPlan.innerHTML = highlighted === plan.message
        ? plan.message
        : highlighted;
    } else {
      thDom.tokenhubQuotaPlan.textContent = '';
    }
  }

  // 右上角大号显示「今日已用 / 剩余日均可用」（今日已用中性黑，剩余日均按级别配色；
  // 分级用原始数值判断，展示取整 + 千分位）
  if (thDom.tokenhubQuotaDaily && thDom.tokenhubQuotaDailyValue && plan) {
    thDom.tokenhubQuotaDailyValue.textContent = Math.round(Number(plan.dailyAvailable) || 0).toLocaleString('en-US');
    thDom.tokenhubQuotaDaily.classList.remove('quota-card__daily--low', 'quota-card__daily--mid', 'quota-card__daily--high');
    thDom.tokenhubQuotaDaily.classList.add(`quota-card__daily--${plan.dailyAvailableLevel || 'low'}`);
  }

  // dayTotals 周期汇总子行（保留原有信息）
  renderTokenHubDayTotals(dayTotals);

  // 显示卡片
  thDom.tokenhubCard.style.display = 'block';
}

/**
 * 渲染 dayTotals 周期汇总子行（配额卡片下方）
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
function updateTokenHubTodayValue(todayCredits, dailyAvailable) {
  if (!thDom || !thDom.tokenhubTodayValue) return;
  thDom.tokenhubTodayValue.textContent = (todayCredits === null || todayCredits === undefined)
    ? '—'
    : Math.round(Number(todayCredits) || 0).toLocaleString('en-US');

  // 警示色：今日已用 vs 剩余日均（原始数值比较，共用 QoderRenderer 的判定逻辑）
  window.QoderRenderer.applyTodayWarnClass(thDom.tokenhubTodayValue, todayCredits, dailyAvailable);
}

/**
 * 隐藏 TokenHub 配额卡片
 */
function hideTokenHubCard() {
  if (thDom && thDom.tokenhubCard) {
    thDom.tokenhubCard.style.display = 'none';
  }
}

// 暴露到全局
window.TokenHubRenderer = {
  initTokenHubRenderer,
  renderTokenHubTable,
  renderTokenHubQuotaCard,
  renderTokenHubCard,
  renderTokenHubDayTotals,
  updateTokenHubTodayValue,
  hideTokenHubCard,
  formatThCredits
};

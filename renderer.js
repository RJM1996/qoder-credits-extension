/**
 * ============================================================
 * renderer.js — 表格渲染模块
 * ============================================================
 *
 * 职责：
 *   1. 渲染汇总行（总积分、总花费）
 *   2. 渲染日均统计行
 *   3. 按天渲染表格行，每天内按 model_category 分组
 *   4. 用分区标题区分 Charged / Not Charged
 *   5. 渲染 loading 状态和错误状态
 *   6. 渲染顶部配额卡片（已用/总量/剩余/百分比/进度条/每日可用规划）
 *   7. 登录过期（401/403）时显示"去登录"按钮
 *
 * 渲染规则：
 *   - 表格列：日期 | 模型类别 | 积分 | 花费 | 原始花费 | 折扣因子
 *   - Charged 和 Not Charged 分两个区域展示，各有小标题
 *   - 每天末尾显示该天小计行
 *   - 金额保留两位小数，积分取整
 * ============================================================
 */

/** DOM 元素引用（在 init 时获取） */
let dom = null;

/**
 * 初始化 DOM 引用
 * 在 popup.js DOMContentLoaded 后调用
 */
function initRenderer() {
  dom = {
    summaryBar: document.getElementById('summaryBar'),
    totalCredits: document.getElementById('totalCredits'),
    totalCost: document.getElementById('totalCost'),
    totalCalls: document.getElementById('totalCalls'),
    dailyAvgCredits: document.getElementById('dailyAvgCredits'),
    dailyAvgCost: document.getElementById('dailyAvgCost'),
    dailyAvgCalls: document.getElementById('dailyAvgCalls'),
    content: document.getElementById('content'),
    loadingState: document.getElementById('loadingState'),
    loadingText: document.getElementById('loadingText'),
    errorState: document.getElementById('errorState'),
    errorText: document.getElementById('errorText'),
    emptyState: document.getElementById('emptyState'),
    tableWrap: document.getElementById('tableWrap'),
    tableBody: document.getElementById('tableBody'),
    // 配额卡片
    quotaCard: document.getElementById('quotaCard'),
    quotaUsed: document.getElementById('quotaUsed'),
    quotaLimit: document.getElementById('quotaLimit'),
    quotaRemaining: document.getElementById('quotaRemaining'),
    quotaPercentage: document.getElementById('quotaPercentage'),
    quotaProgressBar: document.getElementById('quotaProgressBar'),
    quotaUnit: document.getElementById('quotaUnit'),
    quotaPlan: document.getElementById('quotaPlan'),
    // 右上角：今日已用 / 剩余日均可用
    quotaDaily: document.getElementById('quotaDaily'),
    quotaTodayValue: document.getElementById('quotaTodayValue'),
    quotaDailyValue: document.getElementById('quotaDailyValue'),
    // 登录过期按钮
    loginBtn: document.getElementById('loginBtn')
  };
}

/**
 * 隐藏所有状态视图
 */
function hideAllStates() {
  if (!dom) return;
  dom.loadingState.style.display = 'none';
  dom.errorState.style.display = 'none';
  dom.emptyState.style.display = 'none';
  dom.tableWrap.style.display = 'none';
}

/**
 * 显示 loading 状态
 *
 * 同时重置汇总统计行与表格区域，避免切换时间范围/视图时残留
 * 上一面板的数据（loading 中仍显示旧汇总的问题）。
 *
 * @param {string} [text='加载中…'] - loading 提示文字
 * @param {number} [loadedCount] - 已加载条数（可选，用于进度提示）
 */
function showLoading(text, loadedCount) {
  if (!dom) return;
  hideAllStates();
  dom.loadingState.style.display = 'flex';
  if (text) {
    dom.loadingText.textContent = loadedCount ? `${text}（已加载 ${loadedCount} 条）` : text;
  } else {
    dom.loadingText.textContent = loadedCount ? `加载中…（已加载 ${loadedCount} 条）` : '加载中…';
  }

  // 重置汇总统计行（总积分/总花费/总调用/日均），避免残留上一面板数据
  dom.totalCredits.textContent = '—';
  dom.totalCost.textContent = '—';
  dom.totalCalls.textContent = '—';
  dom.dailyAvgCredits.textContent = '—';
  dom.dailyAvgCost.textContent = '—';
  dom.dailyAvgCalls.textContent = '—';

  // 清空表格内容（表格容器已由 hideAllStates 隐藏）
  dom.tableBody.innerHTML = '';
}

/**
 * 显示错误状态
 *
 * @param {string} message - 错误消息
 * @param {boolean} [isAuthError] - 是否为登录过期（401/403），true 时显示"去登录"按钮
 */
function showError(message, isAuthError, showLoginAlways) {
  if (!dom) return;
  hideAllStates();
  dom.errorState.style.display = 'flex';
  dom.errorText.textContent = message || '未知错误';
  // 登录按钮显示规则：
  //   - TokenHub 视图（showLoginAlways=true）：请求失败不区分类型均显示
  //     （失败可能是登录态问题，credits 页有登录入口，统一给跳转出口）
  //   - Qoder 视图（默认）：仅登录过期（isAuthError）时显示
  if (dom.loginBtn) {
    const show = showLoginAlways || isAuthError;
    // inline-flex 与 CSS .btn-login 的 display 一致（inline-block 会覆盖
    // inline-flex，导致按钮内 SVG 图标与文字垂直换行堆叠）
    dom.loginBtn.style.display = show ? 'inline-flex' : 'none';
  }
}

/**
 * 显示空数据状态
 */
function showEmpty() {
  if (!dom) return;
  hideAllStates();
  dom.emptyState.style.display = 'flex';
}

/**
 * 格式化金额（保留两位小数，带 $ 前缀）
 *
 * @param {number} value - 金额
 * @returns {string} 格式化后的金额字符串
 */
function formatCost(value) {
  return '$' + (Number(value) || 0).toFixed(2);
}

/**
 * 格式化人民币金额（美元 * 7.2，保留两位小数，带 ¥ 前缀）
 *
 * @param {number} value - 美元金额
 * @returns {string} 格式化后的人民币金额字符串
 */
function formatCostCNY(value) {
  const cny = (Number(value) || 0) * 7.2;
  return '¥' + cny.toFixed(2);
}

/**
 * 格式化积分（取整，千分位）
 *
 * @param {number} value - 积分
 * @returns {string} 格式化后的积分字符串
 */
function formatCredits(value) {
  return Math.round(Number(value) || 0).toLocaleString('en-US');
}

/**
 * 将规划/预估说明文案中的积分数字四舍五入取整（不改动计算字段本身）
 */
function roundCreditsInPlanText(text) {
  return String(text || '')
    .replace(/日均 (\d+(?:\.\d+)?)/g, (_, n) => `日均 ${Math.round(Number(n))}`)
    .replace(/(\d+(?:\.\d+)?)(?=\s*积分)/g, n => String(Math.round(Number(n))));
}

/**
 * 格式化折扣因子（保留4位小数）
 *
 * @param {number} value - 折扣因子
 * @returns {string} 格式化后的折扣因子字符串
 */
function formatDiscount(value) {
  const v = Number(value) || 1;
  // 如果是整数 1，显示 "1.0"
  if (v === 1) return '1.0';
  return v.toFixed(4);
}

/**
 * 创建一个表格行 <tr>
 *
 * @param {string} date - 日期
 * @param {string} modelCategory - 模型类别
 * @param {number} credits - 积分
 * @param {number} cost - 花费（美元）
 * @param {number} calls - 调用次数
 * @param {string} [rowClass] - 额外的行 class
 * @returns {HTMLTableRowElement} 表格行元素
 */
function createRow(date, modelCategory, credits, cost, calls, rowClass) {
  const tr = document.createElement('tr');
  if (rowClass) {
    tr.className = rowClass;
  }

  tr.innerHTML = `
    <td class="col-date">${date}</td>
    <td class="col-model">${modelCategory}</td>
    <td class="col-credits">${formatCredits(credits)}</td>
    <td class="col-cost">${formatCost(cost)}</td>
    <td class="col-cost-cny">${formatCostCNY(cost)}</td>
    <td class="col-calls">${calls}</td>
  `;

  return tr;
}

/**
 * 创建分区标题行（Charged / Not Charged）
 *
 * @param {string} title - 分区标题
 * @param {boolean} isCharged - 是否为 Charged 分区
 * @returns {HTMLTableRowElement} 分区标题行
 */
function createSectionRow(title, isCharged) {
  const tr = document.createElement('tr');
  tr.className = isCharged ? 'row-section row-section--charged' : 'row-section row-section--not-charged';
  tr.innerHTML = `<td colspan="6">${title}</td>`;
  return tr;
}

/**
 * 创建小计行
 *
 * @param {string} date - 日期
 * @param {number} credits - 当天总积分
 * @param {number} cost - 当天总花费
 * @returns {HTMLTableRowElement} 小计行
 */
function createSubtotalRow(date, credits, cost, calls) {
  const tr = document.createElement('tr');
  tr.className = 'row-subtotal';
  tr.innerHTML = `
    <td class="col-date">${date}</td>
    <td class="col-model" style="font-style:italic;">小计</td>
    <td class="col-credits">${formatCredits(credits)}</td>
    <td class="col-cost">${formatCost(cost)}</td>
    <td class="col-cost-cny">${formatCostCNY(cost)}</td>
    <td class="col-calls">${calls}</td>
  `;
  return tr;
}

/**
 * 渲染完整表格
 *
 * 渲染流程：
 *   1. 清空表格 body 和 foot
 *   2. 更新汇总行（含日均）
 *   3. 遍历 days，只渲染 Charged 分区
 *   4. 每天末尾添加小计行
 *
 * @param {object} aggregatedData - 聚合后的数据（来自 aggregator.js）
 * @param {boolean} isComplete - 数据是否完整（false = 分页被截断）
 * @param {string} [range] - 当前时间范围（'today'/'yesterday' 时隐藏日均行，因日均与总数相同）
 */
function renderTable(aggregatedData, isComplete, range) {
  if (!dom) return;

  const { summary, days } = aggregatedData;

  // 空数据
  if (!days || days.length === 0) {
    showEmpty();
    return;
  }

  // 清空表格
  dom.tableBody.innerHTML = '';

  // 更新汇总行（含日均，花费显示人民币）
  // "今天"/"昨天"单日面板：日均与总数相同，隐藏日均行避免重复
  const showDailyAvg = range !== 'today' && range !== 'yesterday';
  dom.totalCredits.textContent = formatCredits(summary.totalCredits);
  dom.totalCost.textContent = formatCostCNY(summary.totalCost);
  dom.totalCalls.textContent = summary.totalCalls;
  if (showDailyAvg) {
    dom.dailyAvgCredits.textContent = formatCredits(summary.dailyAvgCredits);
    dom.dailyAvgCost.textContent = formatCostCNY(summary.dailyAvgCost);
    dom.dailyAvgCalls.textContent = summary.dailyAvgCalls;
  }
  const dailyAvgRow = document.getElementById('dailyAvgRow');
  if (dailyAvgRow) {
    dailyAvgRow.style.display = showDailyAvg ? 'flex' : 'none';
  }

  // 遍历每天数据，渲染 Charged 和 Not Charged
  for (const day of days) {
    const chargedCats = day.categories.filter(c => c.isCharged);
    const notChargedCats = day.categories.filter(c => !c.isCharged);

    // 渲染 Charged 分区
    if (chargedCats.length > 0) {
      dom.tableBody.appendChild(createSectionRow('Charged', true));
      for (const cat of chargedCats) {
        dom.tableBody.appendChild(createRow(
          day.date,
          cat.modelCategory,
          cat.credits,
          cat.cost,
          cat.recordCount
        ));
      }
    }

    // 渲染 Not Charged 分区
    if (notChargedCats.length > 0) {
      dom.tableBody.appendChild(createSectionRow('Not Charged', false));
      for (const cat of notChargedCats) {
        dom.tableBody.appendChild(createRow(
          day.date,
          cat.modelCategory,
          cat.credits,
          cat.cost,
          cat.recordCount
        ));
      }
    }

    // 每天末尾小计行（当天所有调用次数）
    let dayCalls = 0;
    for (const cat of day.categories) {
      dayCalls += cat.recordCount;
    }
    dom.tableBody.appendChild(createSubtotalRow(day.date, day.totalCredits, day.totalCost, dayCalls));
  }

  // 如果数据不完整，添加提示行
  if (!isComplete) {
    const warnTr = document.createElement('tr');
    warnTr.style.cssText = 'background:#fff3cd;';
    warnTr.innerHTML = `
      <td colspan="6" style="color:#856404;font-style:italic;text-align:center;padding:6px;">
        ⚠ 数据量过大（超过 ${window.QoderAPI.MAX_PAGES} 页），仅显示部分数据，建议缩小时间范围
      </td>
    `;
    dom.tableBody.appendChild(warnTr);
  }

  // 显示表格
  hideAllStates();
  dom.tableWrap.style.display = 'block';
}

/**
 * 渲染配额卡片（当前周期使用量与余量 + 每日可用规划 + 今日剩余预估）
 *
 * 渲染内容：
 *   1. 已用 X / 总量 Y、剩余 Z、使用百分比 + 进度条
 *   2. 每日可用规划文案（来自 quota.js buildPlan 的 message）
 *   3. 今日剩余预估（来自 quota.js buildTodayEstimate，可选参数）：
 *      - 右上角第二数字换为「今日预计还能用」（estimate 缺失时回退 plan.dailyAvailable）
 *      - quotaPlan 文案后追加预估依据行
 *
 * @param {object} quotaSummary - 配额摘要（remaining_value / used_value / limit_value / usage_percentage / unit）
 * @param {object} plan - 每日可用规划（来自 quota.js buildPlan）
 * @param {object|null} [estimate] - 今日剩余预估（来自 quota.js buildTodayEstimate，null/undefined 时行为与旧版一致）
 */
function renderQuotaCard(quotaSummary, plan, estimate) {
  if (!dom || !dom.quotaCard) return;

  const used = Number(quotaSummary.used_value) || 0;
  const limit = Number(quotaSummary.limit_value) || 0;
  const remaining = Number(quotaSummary.remaining_value) || 0;
  const percentage = Number(quotaSummary.usage_percentage) || 0;
  const unit = quotaSummary.unit || '';

  dom.quotaUsed.textContent = formatCredits(used);
  dom.quotaLimit.textContent = formatCredits(limit);
  dom.quotaRemaining.textContent = formatCredits(remaining);
  dom.quotaPercentage.textContent = `${percentage.toFixed(1)}%`;
  dom.quotaUnit.textContent = unit ? `（单位：${unit}）` : '';

  // 进度条宽度（0-100，超限封顶 100）
  const barWidth = Math.min(100, Math.max(0, percentage));
  dom.quotaProgressBar.style.width = `${barWidth}%`;
  // 使用率超过 80% 时进度条转为警示色
  dom.quotaProgressBar.classList.toggle('quota-progress__bar--warn', percentage >= 80);

  // 每日可用规划文案（"剩余日均可用 X 积分"加粗高亮，按级别配色）
  // + 今日剩余预估依据行（estimate 存在时追加）
  if (dom.quotaPlan) {
    if (plan && plan.message) {
      // 每日可用量分级 class：<300 红 / 300-700 橙 / >700 绿
      const levelClass = plan.dailyAvailableLevel === 'high'
        ? 'quota-plan__value--high'
        : (plan.dailyAvailableLevel === 'mid' ? 'quota-plan__value--mid' : 'quota-plan__value--low');
      // 将文案中"剩余日均可用 X 积分"替换为加粗高亮版本
      const roundedPlanMessage = roundCreditsInPlanText(plan.message);
      const highlighted = roundedPlanMessage.replace(
        /剩余日均可用 (\d+) 积分/,
        `剩余日均可用 <strong class="${levelClass}">$1</strong> 积分`
      );
      let planHtml = highlighted === roundedPlanMessage ? roundedPlanMessage : highlighted;

      // 追加今日剩余预估行（置信度低时标注仅供参考）
      if (estimate && estimate.message) {
        const estLevelClass = estimate.level === 'high'
          ? 'quota-plan__value--high'
          : (estimate.level === 'mid' ? 'quota-plan__value--mid' : 'quota-plan__value--low');
        const roundedEstMessage = roundCreditsInPlanText(estimate.message);
        const estHighlighted = roundedEstMessage.replace(
          /今日预计还能用 ([\d.]+) 积分/,
          `今日预计还能用 <strong class="${estLevelClass}">$1</strong> 积分`
        );
        planHtml += `<br>${estHighlighted === roundedEstMessage ? roundedEstMessage : estHighlighted}`;
      }

      dom.quotaPlan.innerHTML = planHtml;
    } else if (estimate && estimate.message) {
      // 无规划文案但有预估（理论上 plan 总是存在，防御性兜底）
      dom.quotaPlan.textContent = roundCreditsInPlanText(estimate.message);
    } else {
      dom.quotaPlan.textContent = '';
    }
  }

  // 右上角大号显示「今日已用 / 今日预计还能用」（今日已用中性黑，预估按级别配色；
  // estimate 缺失时回退旧版「剩余日均可用」，向后兼容）
  if (dom.quotaDaily && dom.quotaDailyValue) {
    if (estimate) {
      dom.quotaDailyValue.textContent = Math.round(Number(estimate.todayRemaining) || 0).toLocaleString('en-US');
      dom.quotaDaily.classList.remove('quota-card__daily--low', 'quota-card__daily--mid', 'quota-card__daily--high');
      dom.quotaDaily.classList.add(`quota-card__daily--${estimate.level || 'low'}`);
    } else if (plan) {
      dom.quotaDailyValue.textContent = Math.round(Number(plan.dailyAvailable) || 0).toLocaleString('en-US');
      dom.quotaDaily.classList.remove('quota-card__daily--low', 'quota-card__daily--mid', 'quota-card__daily--high');
      dom.quotaDaily.classList.add(`quota-card__daily--${plan.dailyAvailableLevel || 'low'}`);
    }
  }

  // 显示卡片
  dom.quotaCard.style.display = 'block';
}

/**
 * 更新配额卡片右上角「今日已用」数字（Qoder 视图）
 *
 * 数据来源：当天聚合的积分合计。数据未就绪时显示 "—"，
 * 由 popup.js 在今日数据到达后调用更新。
 * 数值四舍五入取整展示（如 155.95 → 156），不显示小数。
 *
 * 警示配色（用原始数值比较，不用取整后的；今日剩余预估功能上线后
 * 比较基准从「剩余日均」换为「今日总预算 todayBudget」）：
 *   - 今日已用 > 今日总预算 → 砖红警示（quota-card__daily-today--red）
 *   - 今日已用 > 今日总预算 × 70%（且 ≤ 预算）→ 赭石警示（quota-card__daily-today--orange）
 *   - 其他情况（含 budget 为 null/undefined 的预估降级）→ 中性黑
 *
 * @param {number|null} todayCredits - 今日已用积分（null/undefined 显示 "—"）
 * @param {number|null} [todayRemaining] - 今日预计还能用原始值（null 时不影响警示色）
 * @param {number|null} [todayBudget] - 今日总预算原始值（警示色比较基准，null 时不加警示色）
 */
function updateQuotaTodayValue(todayCredits, todayRemaining, todayBudget) {
  if (!dom || !dom.quotaTodayValue) return;
  dom.quotaTodayValue.textContent = (todayCredits === null || todayCredits === undefined)
    ? '—'
    : Math.round(Number(todayCredits) || 0).toLocaleString('en-US');

  // 警示色：今日已用 vs 今日总预算（原始数值比较）
  applyTodayWarnClass(dom.quotaTodayValue, todayCredits, todayBudget);
}

/**
 * 给今日数字元素应用/移除警示类（Qoder / TokenHub 两视图共用逻辑）
 *
 * 规则（比较基准为今日总预算 budget）：
 *   today > budget              → quota-card__daily-today--red（砖红）
 *   today > budget × 0.7 且 ≤   → quota-card__daily-today--orange（赭石）
 *   其他（含任一值为 null/undefined）→ 移除全部警示类（中性黑）
 *
 * @param {HTMLElement} el - 今日数字元素
 * @param {number|null} today - 今日已用原始值
 * @param {number|null} budget - 今日总预算原始值
 */
function applyTodayWarnClass(el, today, budget) {
  if (!el) return;
  el.classList.remove('quota-card__daily-today--red', 'quota-card__daily-today--orange');

  if (today === null || today === undefined) return;
  if (budget === null || budget === undefined) return;

  const t = Number(today) || 0;
  const b = Number(budget);
  if (isNaN(b)) return;

  if (t > b) {
    el.classList.add('quota-card__daily-today--red');
  } else if (t > b * 0.7) {
    el.classList.add('quota-card__daily-today--orange');
  }
  // 其他情况保持中性黑（警示类已移除）
}

// 暴露到全局
window.QoderRenderer = {
  initRenderer,
  showLoading,
  showError,
  showEmpty,
  renderTable,
  renderQuotaCard,
  updateQuotaTodayValue,
  applyTodayWarnClass,
  hideAllStates
};

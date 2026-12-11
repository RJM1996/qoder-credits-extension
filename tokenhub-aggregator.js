/**
 * ============================================================
 * tokenhub-aggregator.js — TokenHub 数据聚合模块
 * ============================================================
 *
 * 职责：
 *   1. 按 chargedAt（ISO 8601 带时区）转换为本地日期（YYYY-MM-DD）
 *   2. 每天内按 appName（模型类别）+ packCode 分组
 *   3. 累加 consumeCredits 与调用条数
 *   4. 计算汇总：总积分、总调用、日均积分、日均调用（无花费字段）
 *   5. 支持按时间范围过滤（今天/昨天/近7天/近30天，本地时区）
 *
 * 输入：items 数组（来自 tokenhub-api.js 的 fetchTokenHubUsage）
 * 输出：与 QoderAggregator.aggregate 兼容的 summary + days 结构，
 *       供 tokenhub-renderer.js 渲染，保持两视图布局一致。
 * ============================================================
 */

/**
 * 将 chargedAt（如 "2026-12-04T18:13:00+08:00"）转换为本地日期字符串
 *
 * 直接用 new Date() 解析 ISO 8601 带时区字符串，再取本地时区年月日，
 * 与 Qoder 视图的 timestampToDateStr 行为一致。
 *
 * @param {string} chargedAt - ISO 8601 时间字符串
 * @returns {string|null} YYYY-MM-DD 格式日期，解析失败返回 null
 */
function tokenhubDateStr(chargedAt) {
  if (!chargedAt) return null;
  const d = new Date(chargedAt);
  if (isNaN(d.getTime())) return null;
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * 安全获取数值字段，null/undefined 返回 0
 *
 * @param {*} value - 原始值
 * @returns {number} 安全数值
 */
function tokenhubSafeNum(value) {
  if (value === null || value === undefined || value === '') {
    return 0;
  }
  const num = Number(value);
  return isNaN(num) ? 0 : num;
}

/**
 * 聚合 TokenHub 明细记录
 *
 * 处理流程：
 *   1. 遍历 items，按 chargedAt 转换为本地日期
 *   2. 模型类别解析：modeCode 命中 modes 映射时用映射名称
 *      （如 "Deepseek-v4.1-flash-1017"），未命中回退 appName（如 "Codex"）
 *   3. 同一天 + 同一模型类别 + 同一 packCode 的记录合并
 *   4. 累加 consumeCredits，统计条数
 *   5. 按日期降序排列（最新优先）
 *   6. 计算汇总数据
 *
 * @param {Array} items - TokenHub 明细数组
 * @param {Map<string, string>} [modeMap] - modeCode → 模型名称映射
 *   （来自 tokenhub-quota.js buildModeNameMap，可选）
 * @returns {object} 聚合后的结构化数据（与 Qoder 聚合结构兼容）
 *
 * 返回结构：
 * {
 *   summary: {
 *     totalCredits,    // 总积分（consumeCredits 求和）
 *     totalCalls,      // 总调用条数
 *     dailyAvgCredits, // 日均积分
 *     dailyAvgCalls,   // 日均调用
 *     dayCount,        // 有记录的天数
 *   },
 *   days: [
 *     {
 *       date,          // 'YYYY-MM-DD'
 *       totalCredits,  // 当天总积分
 *       totalCalls,    // 当天总调用
 *       categories: [
 *         {
 *           modelCategory,  // 模型显示名（modes 映射名或 appName），空归入 "Unknown"
 *           packCode,       // 资源包编码
 *           credits,        // 积分
 *           recordCount,    // 调用条数
 *         }
 *       ]
 *     }
 *   ]
 * }
 */
function tokenhubAggregate(items, modeMap) {
  if (!items || items.length === 0) {
    return {
      summary: {
        totalCredits: 0,
        totalCalls: 0,
        dailyAvgCredits: 0,
        dailyAvgCalls: 0,
        dayCount: 0
      },
      days: []
    };
  }

  // 第一层：按日期分组
  const dayMap = new Map();

  for (const item of items) {
    const dateStr = tokenhubDateStr(item.chargedAt);
    if (!dateStr) continue; // 时间解析失败的记录跳过

    if (!dayMap.has(dateStr)) {
      dayMap.set(dateStr, {
        date: dateStr,
        totalCredits: 0,
        totalCalls: 0,
        categoryMap: new Map()
      });
    }

    const dayData = dayMap.get(dateStr);

    // 模型类别：modeCode 命中 modes 映射时用映射名称，未命中回退 appName
    const modelCategory = window.TokenHubQuota.resolveModeName(item.modeCode, item.appName, modeMap);
    const packCode = (item.packCode && String(item.packCode).trim()) || '';
    const catKey = `${modelCategory}||${packCode}`;

    if (!dayData.categoryMap.has(catKey)) {
      dayData.categoryMap.set(catKey, {
        modelCategory,
        packCode,
        credits: 0,
        recordCount: 0
      });
    }

    const catData = dayData.categoryMap.get(catKey);
    catData.credits += tokenhubSafeNum(item.consumeCredits);
    catData.recordCount++;

    dayData.totalCredits += tokenhubSafeNum(item.consumeCredits);
    dayData.totalCalls++;
  }

  // Map 转数组，类别按积分降序
  const days = Array.from(dayMap.values()).map(dayData => {
    const categories = Array.from(dayData.categoryMap.values()).sort((a, b) => {
      return b.credits - a.credits;
    });
    return {
      date: dayData.date,
      totalCredits: dayData.totalCredits,
      totalCalls: dayData.totalCalls,
      categories
    };
  });

  // 按日期降序（最新优先）
  days.sort((a, b) => b.date.localeCompare(a.date));

  // 汇总
  const dayCount = days.length;
  let totalCredits = 0;
  let totalCalls = 0;
  for (const day of days) {
    totalCredits += day.totalCredits;
    totalCalls += day.totalCalls;
  }

  return {
    summary: {
      totalCredits,
      totalCalls,
      // TokenHub 积分是小数（如 4.29），日均保留 2 位小数
      dailyAvgCredits: dayCount > 0 ? Math.round(totalCredits / dayCount * 100) / 100 : 0,
      dailyAvgCalls: dayCount > 0 ? Math.round(totalCalls / dayCount) : 0,
      dayCount
    },
    days
  };
}

/**
 * 按时间范围过滤 TokenHub 明细（本地时区）
 *
 * 复用 Qoder 视图的时间范围语义：
 *   - today：今天 00:00:00 ~ 23:59:59.999
 *   - yesterday：昨天全天
 *   - 7days：近 7 天（含今天）
 *   - 30days：近 30 天（含今天）
 *
 * @param {Array} items - TokenHub 明细数组
 * @param {string} range - 'today' | 'yesterday' | '7days' | '30days'
 * @returns {Array} 过滤后的明细数组
 */
function tokenhubFilterByRange(items, range) {
  if (!items || items.length === 0) return [];

  const { startTime, endTime } = window.QoderAPI.getTimeRange(range);

  return items.filter(item => {
    const ts = new Date(item.chargedAt).getTime();
    if (isNaN(ts)) return false;
    return ts >= startTime && ts <= endTime;
  });
}

/**
 * 按时间范围过滤 dayTotals（按天汇总）
 *
 * @param {Array} dayTotals - [{date, credits, rowCount}]
 * @param {string} range - 时间范围预设
 * @returns {Array} 过滤后的 dayTotals
 */
function tokenhubFilterDayTotals(dayTotals, range) {
  if (!dayTotals || dayTotals.length === 0) return [];

  const { startTime, endTime } = window.QoderAPI.getTimeRange(range);
  const startDateStr = tokenhubDateStrFromTs(startTime);
  const endDateStr = tokenhubDateStrFromTs(endTime);

  return dayTotals.filter(d => d.date >= startDateStr && d.date <= endDateStr);
}

/** 毫秒时间戳 → 本地日期字符串 */
function tokenhubDateStrFromTs(ts) {
  const d = new Date(ts);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * 按小时聚合 TokenHub 明细，生成日内消耗分布曲线（今日剩余预估用）
 *
 * 处理流程：
 *   1. 遍历 items，按 chargedAt（ISO 8601）取本地小时（0-23）
 *   2. 统计每个小时的累计积分与出现天数（去重：同一天同一小时只计 1 个样本天）
 *   3. 归一化：curve[h] = hourCredits[h] / totalCredits（和为 1）
 *
 * @param {Array} items - TokenHub 明细数组（来自 fetchTokenHubUsage）
 * @returns {{curve: number[], sampleDays: number, totalCredits: number}}
 *   curve：24 长度归一化数组（无数据时全 0）；sampleDays：有消耗记录的天数；
 *   totalCredits：参与聚合的总积分（0 表示无数据）
 */
function tokenhubAggregateHourly(items) {
  const hourCredits = new Array(24).fill(0);
  const dayHourSeen = new Set(); // "date|hour" 去重，统计样本天数
  let totalCredits = 0;

  if (items && items.length > 0) {
    for (const item of items) {
      if (!item || !item.chargedAt) continue;
      const ts = new Date(item.chargedAt).getTime();
      if (isNaN(ts)) continue;

      const credits = tokenhubSafeNum(item.consumeCredits);
      if (credits <= 0) continue; // 零消耗记录不参与曲线

      const d = new Date(ts);
      const hour = d.getHours();
      const dateStr = tokenhubDateStrFromTs(ts);
      hourCredits[hour] += credits;
      totalCredits += credits;
      dayHourSeen.add(`${dateStr}|${hour}`);
    }
  }

  // 样本天数 = 不同日期数
  const days = new Set();
  for (const key of dayHourSeen) {
    days.add(key.split('|')[0]);
  }

  const curve = totalCredits > 0
    ? hourCredits.map(c => c / totalCredits)
    : new Array(24).fill(0);

  return {
    curve,
    sampleDays: days.size,
    totalCredits
  };
}

// 暴露到全局
window.TokenHubAggregator = {
  tokenhubAggregate,
  tokenhubAggregateHourly,
  tokenhubFilterByRange,
  tokenhubFilterDayTotals,
  tokenhubDateStr,
  tokenhubSafeNum
};

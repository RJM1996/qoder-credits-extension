/**
 * ============================================================
 * tokenhub-quota.js — TokenHub 配额与每日可用量计算模块
 * ============================================================
 *
 * 职责：
 *   1. 基于 data.cycle（startDay / zoneId / dateTo）计算下一个重置时刻
 *      与剩余天数 daysLeft
 *   2. 结合近 30 天日均用量，预估积分是否够用到重置日
 *   3. 计算接下来每天平均可用积分（remaining / daysLeft）
 *   4. 生成结论与建议文案（富余 → 可多用高倍率模型；紧张 → 建议低倍率）
 *   5. 每日可用量分级（<300 low / 300-700 mid / >700 high），供渲染层配色
 *   6. 模型名映射：productivity.modes 的 key → name（modeCode → 具体模型名）
 *
 * 与 Qoder quota.js 的差异：
 *   - 重置日不硬编码，优先取 data.cycle.dateTo（接口给出的周期截止日），
 *     缺失时回退 startDay（默认 23 号）规则计算
 *   - 配额字段为 productivity.used / total / remaining / percent
 *
 * 输入：
 *   - quotaData：来自 tokenhub-api.js fetchTokenHubQuota 的
 *     { cycle: {dateFrom, dateTo, zoneId, startDay}, productivity: {used, total, remaining, percent, modes} }
 *   - dailyAvgCredits：近 30 天日均积分（null 表示无数据）
 *
 * 输出：buildTokenHubPlan 返回的规划对象（结构对齐 QoderQuota.buildPlan）
 * ============================================================
 */

/** 一天的毫秒数 */
const TH_DAY_MS = 24 * 60 * 60 * 1000;

/** 默认每月重置日（cycle 缺失时的回退值，与接口 startDay 一致） */
const TH_DEFAULT_RESET_DAY = 23;

/**
 * 计算下一个重置时刻
 *
 * 规则（优先级）：
 *   1. cycle.dateTo 存在（如 "2026-12-22"）→ 周期截止日次日 0 点视为重置
 *      （dateTo 是当前周期最后一天，重置发生在其后一天 0 点）
 *   2. 否则按 startDay（默认 23 号）规则：
 *      - 今天日期 < startDay → 本月 startDay 0 点
 *      - 今天日期 >= startDay → 下月 startDay 0 点（跨年处理）
 *
 * @param {object|null} cycle - 周期信息 {dateTo, startDay}
 * @param {Date} [now=new Date()] - 当前时间
 * @returns {Date} 下一个重置时刻（本地时区 0 点）
 */
function thGetNextResetTime(cycle, now) {
  const current = now instanceof Date ? now : new Date();

  // 优先用接口给出的周期截止日
  if (cycle && cycle.dateTo && /^\d{4}-\d{2}-\d{2}$/.test(String(cycle.dateTo))) {
    const parts = String(cycle.dateTo).split('-').map(Number);
    // dateTo 为周期最后一天，重置点 = dateTo 次日 0 点
    const reset = new Date(parts[0], parts[1] - 1, parts[2] + 1, 0, 0, 0, 0);
    if (!isNaN(reset.getTime())) {
      return reset;
    }
  }

  // 回退：按 startDay 规则计算
  const resetDay = Number(cycle && cycle.startDay) || TH_DEFAULT_RESET_DAY;
  let year = current.getFullYear();
  let month = current.getMonth(); // 0-based

  if (current.getDate() >= resetDay) {
    month += 1;
    if (month > 11) {
      month = 0; // 跨年：12 月 → 次年 1 月
      year += 1;
    }
  }

  return new Date(year, month, resetDay, 0, 0, 0, 0);
}

/**
 * 计算剩余天数（从现在到重置时刻）
 *
 * 规则：向上取整，至少 1 天。
 *
 * @param {object|null} cycle - 周期信息
 * @param {Date} [now=new Date()] - 当前时间
 * @returns {number} 剩余天数（>= 1）
 */
function thGetDaysLeft(cycle, now) {
  const current = now instanceof Date ? now : new Date();
  const reset = thGetNextResetTime(cycle, current);
  const diff = reset.getTime() - current.getTime();
  return Math.max(1, Math.ceil(diff / TH_DAY_MS));
}

/**
 * 构建每日可用量规划（结构对齐 QoderQuota.buildPlan）
 *
 * @param {object} quotaData - { cycle, productivity }（来自 fetchTokenHubQuota）
 * @param {number|null} dailyAvgCredits - 近 30 天日均积分（null = 无数据）
 * @returns {object} 规划结果：
 * {
 *   resetDate,        // 'YYYY-MM-DD' 下一个重置日
 *   daysLeft,         // 剩余天数（>= 1）
 *   dailyAvgCredits,  // 透传日均用量（null = 无数据）
 *   projectedUsage,   // 预计到重置日的总用量（日均 × daysLeft，无数据为 null）
 *   isSufficient,     // 积分是否够用（null = 无法判断）
 *   dailyAvailable,   // 每天平均可用积分（remaining / daysLeft，保留 1 位小数）
 *   dailyAvailableLevel, // 'low' | 'mid' | 'high'（<300 / 300-700 / >700）
 *   message           // 结论与建议文案
 * }
 */
function buildTokenHubPlan(quotaData, dailyAvgCredits) {
  const productivity = (quotaData && quotaData.productivity) || {};
  const cycle = (quotaData && quotaData.cycle) || null;

  const remaining = Number(productivity.remaining) || 0;
  const daysLeft = thGetDaysLeft(cycle);
  const reset = thGetNextResetTime(cycle);

  const resetDate = `${reset.getFullYear()}-${String(reset.getMonth() + 1).padStart(2, '0')}-${String(reset.getDate()).padStart(2, '0')}`;

  // 每天平均可用积分（TokenHub 积分是小数，保留 1 位小数）
  const dailyAvailable = Math.round(remaining / daysLeft * 10) / 10;

  // 每日可用量分级（供渲染层配色：<300 红 / 300-700 橙 / >700 绿）
  let dailyAvailableLevel = 'low';
  if (dailyAvailable >= 700) {
    dailyAvailableLevel = 'high';
  } else if (dailyAvailable >= 300) {
    dailyAvailableLevel = 'mid';
  }

  let projectedUsage = null;
  let isSufficient = null;
  let message = '';

  if (dailyAvgCredits === null || dailyAvgCredits === undefined) {
    // 无近 30 天数据，无法预估
    message = `暂无近 30 天用量数据，无法预估是否够用；按剩余 ${daysLeft} 天计，每天平均可用 ${dailyAvailable} 积分`;
  } else if (dailyAvgCredits <= 0) {
    // 近 30 天无消耗
    isSufficient = true;
    projectedUsage = 0;
    message = `近 30 天无积分消耗，剩余积分足够用到重置日（${resetDate}）`;
  } else {
    projectedUsage = dailyAvgCredits * daysLeft;
    isSufficient = remaining >= projectedUsage;

    if (isSufficient) {
      message = `按当前用量（日均 ${dailyAvgCredits}），积分足够用到重置日（${resetDate}），剩余日均可用 ${dailyAvailable} 积分，可适当多用高倍率模型`;
    } else {
      const shortfall = Math.ceil(projectedUsage - remaining);
      message = `按当前用量（日均 ${dailyAvgCredits}），积分预计撑不到重置日（${resetDate}，缺口约 ${shortfall}），建议控制用量、优先使用低倍率模型`;
    }
  }

  return {
    resetDate,
    daysLeft,
    dailyAvgCredits: dailyAvgCredits === null ? null : dailyAvgCredits,
    projectedUsage,
    isSufficient,
    dailyAvailable,
    dailyAvailableLevel,
    message
  };
}

/**
 * 构建 modeCode → 模型名称映射表
 *
 * @param {object|null} quotaData - { productivity: { modes: [{key, name}] } }
 * @returns {Map<string, string>} key → name 映射（无数据返回空 Map）
 */
function buildModeNameMap(quotaData) {
  const map = new Map();
  const modes = quotaData && quotaData.productivity && Array.isArray(quotaData.productivity.modes)
    ? quotaData.productivity.modes
    : [];
  for (const mode of modes) {
    if (mode && mode.key && mode.name) {
      map.set(String(mode.key), String(mode.name));
    }
  }
  return map;
}

/**
 * 解析模型显示名称
 *
 * 规则：
 *   1. modeCode 命中 modes 映射 → 返回映射名称（如 "Deepseek-v4.1-flash-1017"、"旗舰（Ultra）"）
 *   2. 未命中 → 回退 appName（如 "Codex"）
 *   3. 均为空 → "Unknown"
 *
 * @param {string|null} modeCode - 明细记录的 modeCode
 * @param {string|null} appName - 明细记录的 appName
 * @param {Map<string, string>} modeMap - key → name 映射
 * @returns {string} 模型显示名称
 */
function resolveModeName(modeCode, appName, modeMap) {
  if (modeCode && modeMap && modeMap.size > 0) {
    const mapped = modeMap.get(String(modeCode).trim());
    if (mapped) return mapped;
  }
  return (appName && String(appName).trim()) || 'Unknown';
}

/**
 * 构建今日剩余预估（TokenHub 版，结构对齐 QoderQuota.buildTodayEstimate）
 *
 * 公式与降级链与 Qoder 版一致，差异：
 *   - 数值精度保留 1 位小数（TokenHub 积分是小数，对齐 buildTokenHubPlan）
 *
 * @param {object} params - 输入参数：
 *   {
 *     remaining,    // 周期剩余积分（productivity.remaining）
 *     daysLeft,     // 距重置日天数（thGetDaysLeft 结果）
 *     todayUsed,    // 今日已用积分（number|null）
 *     dailyAvg30,   // 近 30 天日均积分（number|null，null 时返回 null）
 *     hourCurve     // {curve: number[24], sampleDays: number}|null
 *   }
 * @returns {object|null} 预估结果（结构同 buildTodayEstimate，数值保留 1 位小数）
 */
function buildTokenHubTodayEstimate(params) {
  const remaining = Number(params && params.remaining) || 0;
  const daysLeft = Math.max(1, Number(params && params.daysLeft) || 1);
  const todayUsedRaw = params && params.todayUsed;
  const todayUsed = (todayUsedRaw === null || todayUsedRaw === undefined) ? 0 : (Number(todayUsedRaw) || 0);
  const dailyAvg30 = params && params.dailyAvg30;
  const hourCurve = params && params.hourCurve;

  // 降级：无近 30 天日均数据，无法预估
  if (dailyAvg30 === null || dailyAvg30 === undefined || isNaN(Number(dailyAvg30))) {
    return null;
  }
  const dailyAvg = Number(dailyAvg30);

  // 基础日额度（线性均分）
  const baseDaily = remaining / daysLeft;

  // 未来时段系数：hourCurve 样本不足时降级为 0.5
  let futureRatio = 0.5;
  let confidence = 'low';
  const curve = (hourCurve && Array.isArray(hourCurve.curve) && hourCurve.curve.length === 24) ? hourCurve.curve : null;
  const sampleDays = (hourCurve && Number(hourCurve.sampleDays)) || 0;

  if (curve && sampleDays >= 7) {
    const now = new Date();
    const t = now.getHours() + now.getMinutes() / 60;
    const floorT = Math.floor(t);
    let pastRatio = 0;
    for (let h = 0; h <= floorT && h < 24; h++) {
      pastRatio += curve[h];
    }
    const frac = t - floorT;
    if (floorT < 24 && frac > 0) {
      pastRatio += curve[floorT] * frac;
    }
    futureRatio = Math.max(0, Math.min(1, 1 - pastRatio));
    confidence = sampleDays >= 14 ? 'high' : 'mid';
  }

  // 安全系数：周期紧张度
  let safetyFactor = 1;
  const projected = dailyAvg * daysLeft;
  if (projected > 0) {
    safetyFactor = Math.max(0, Math.min(1, remaining / projected));
  }

  // 节奏日额度
  const adjustedRhythm = dailyAvg * futureRatio * (0.5 + 0.5 * safetyFactor);

  // 今日总预算 = max(基础日额度, 节奏日额度)，不超过周期剩余
  const todayBudget = Math.min(remaining, Math.max(baseDaily, adjustedRhythm));

  // 今日预计还能用（保留 1 位小数）
  const round1 = v => Math.round(v * 10) / 10;
  const todayRemaining = Math.max(0, round1(todayBudget - todayUsed));

  // 分级（配色用，与 buildTokenHubPlan 一致）
  const budgetForLevel = todayBudget;
  let level = 'low';
  if (budgetForLevel >= 700) {
    level = 'high';
  } else if (budgetForLevel >= 300) {
    level = 'mid';
  }

  const confidenceLabel = confidence === 'high' ? '高' : (confidence === 'mid' ? '中' : '低');
  const message = `今日预计还能用 ${todayRemaining} 积分（剩余时段节奏 ${Math.round(futureRatio * 100)}%，置信度${confidenceLabel}${confidence === 'low' ? '，仅供参考' : ''}）`;

  return {
    todayRemaining,
    todayBudget: round1(todayBudget),
    todayUsed,
    futureRatio,
    confidence,
    level,
    message
  };
}

// 暴露到全局（popup 环境下非 ES module）
window.TokenHubQuota = {
  TH_DEFAULT_RESET_DAY,
  thGetNextResetTime,
  thGetDaysLeft,
  buildTokenHubPlan,
  buildTokenHubTodayEstimate,
  buildModeNameMap,
  resolveModeName
};

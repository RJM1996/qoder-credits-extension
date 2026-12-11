/**
 * ============================================================
 * quota.js — 积分配额与每日可用量计算模块
 * ============================================================
 *
 * 职责：
 *   1. 计算下一个重置时刻（每月 23 号 0 点，处理跨月/跨年）
 *   2. 计算剩余天数 daysLeft（从现在到重置时刻向上取整，至少 1 天）
 *   3. 结合近 30 天日均用量，预估积分是否够用到重置日
 *   4. 计算接下来每天平均可用积分（remaining / daysLeft，四舍五入取整）
 *   5. 生成结论与建议文案（富余 → 可多用高倍率模型；紧张 → 建议低倍率）
 *   6. 每日可用量分级（<300 low / 300-700 mid / >700 high），供渲染层配色
 *
 * 输入：
 *   - quotaSummary：来自 api.js fetchQuota 的 shared_quota.quota_summary
 *     （remaining_value / used_value / limit_value / usage_percentage / unit）
 *   - dailyAvgCredits：近 30 天日均积分（null 表示无数据）
 *
 * 输出：buildPlan 返回的规划对象（见下方 JSDoc）
 * ============================================================
 */

/** 每月重置日（几号） */
const QUOTA_RESET_DAY = 23;

/** 一天的毫秒数 */
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 计算下一个重置时刻
 *
 * 规则：每月 23 号 0 点重置
 *   - 今天日期 < 23 号 → 本月 23 号 0 点
 *   - 今天日期 >= 23 号（23 号当天 0 点已过）→ 下月 23 号 0 点
 *   - 12 月跨年 → 次年 1 月 23 号
 *
 * @param {Date} [now=new Date()] - 当前时间
 * @returns {Date} 下一个重置时刻（本地时区 0 点）
 */
function getNextResetTime(now) {
  const current = now instanceof Date ? now : new Date();
  let year = current.getFullYear();
  let month = current.getMonth(); // 0-based

  if (current.getDate() >= QUOTA_RESET_DAY) {
    // 已到/过 23 号，指向下月 23 号
    month += 1;
    if (month > 11) {
      month = 0;   // 跨年：12 月 → 次年 1 月
      year += 1;
    }
  }

  return new Date(year, month, QUOTA_RESET_DAY, 0, 0, 0, 0);
}

/**
 * 计算剩余天数（从现在到重置时刻）
 *
 * 规则：向上取整，至少 1 天。
 *   - 例：现在 10-16 20:00，重置 10-23 00:00 → 差 6.17 天 → 7 天
 *   - 例：恰好等于重置时刻 → 0 天 → 兜底为 1 天
 *
 * @param {Date} [now=new Date()] - 当前时间
 * @returns {number} 剩余天数（>= 1）
 */
function getDaysLeft(now) {
  const current = now instanceof Date ? now : new Date();
  const reset = getNextResetTime(current);
  const diff = reset.getTime() - current.getTime();
  return Math.max(1, Math.ceil(diff / DAY_MS));
}

/**
 * 构建每日可用量规划
 *
 * @param {object} quotaSummary - 配额摘要（remaining_value / limit_value / unit 等）
 * @param {number|null} dailyAvgCredits - 近 30 天日均积分（null = 无数据）
 * @returns {object} 规划结果：
 * {
 *   resetDate,        // 'YYYY-MM-DD' 下一个重置日
 *   daysLeft,         // 剩余天数（>= 1）
 *   dailyAvgCredits,  // 透传日均用量（null = 无数据）
 *   projectedUsage,   // 预计到重置日的总用量（日均 × daysLeft，无数据为 null）
 *   isSufficient,     // 积分是否够用（null = 无法判断）
 *   dailyAvailable,   // 每天平均可用积分（remaining / daysLeft，四舍五入取整）
 *   dailyAvailableLevel, // 'low' | 'mid' | 'high'（<300 / 300-700 / >700）
 *   message           // 结论与建议文案
 * }
 */
function buildPlan(quotaSummary, dailyAvgCredits) {
  const remaining = Number(quotaSummary && quotaSummary.remaining_value) || 0;
  const daysLeft = getDaysLeft();
  const reset = getNextResetTime();

  const resetDate = `${reset.getFullYear()}-${String(reset.getMonth() + 1).padStart(2, '0')}-${String(reset.getDate()).padStart(2, '0')}`;

  // 每天平均可用积分（四舍五入取整）
  const dailyAvailable = Math.round(remaining / daysLeft);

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
 * 构建今日剩余预估（今日预计还能用多少积分）
 *
 * 公式：
 *   todayRemaining = min(remaining, max(baseDaily, adjustedRhythm) − todayUsed)
 *   baseDaily      = remaining / daysLeft                    （线性均分，下限兜底）
 *   adjustedRhythm = dailyAvg30 × futureRatio × (0.5 + 0.5 × safetyFactor)
 *   safetyFactor   = clamp(remaining / (dailyAvg30 × daysLeft), 0, 1)
 *   futureRatio    = 1 − pastRatio                           （今日剩余时段的历史消耗占比）
 *   pastRatio      = Σ curve[0..floor(t)] + curve[ceil(t)] × (t − floor(t))
 *
 * 降级链（任一数据缺失逐级回退，永不抛错）：
 *   - hourCurve 样本 < 7 天 → futureRatio = 0.5（按半天估），confidence = 'low'
 *   - dailyAvg30 为 null/undefined → 返回 null（UI 显示「—」）
 *   - todayUsed 为 null → 视为 0
 *
 * @param {object} params - 输入参数：
 *   {
 *     remaining,    // 周期剩余积分（number，必填）
 *     daysLeft,     // 距重置日天数（number，必填，>= 1）
 *     todayUsed,    // 今日已用积分（number|null，null 视为 0）
 *     dailyAvg30,   // 近 30 天日均积分（number|null，null 时返回 null）
 *     hourCurve     // {curve: number[24], sampleDays: number}|null（日内消耗分布）
 *   }
 * @returns {object|null} 预估结果（dailyAvg30 缺失时返回 null）：
 * {
 *   todayRemaining,   // 今日预计还能用（>= 0，取整）
 *   todayBudget,      // 今日总预算（未扣今日已用，取整）
 *   todayUsed,        // 今日已用（透传，null → 0）
 *   futureRatio,      // 今日剩余时段消耗占比 0-1（降级时 0.5）
 *   confidence,       // 'high'（样本>=14天）| 'mid'（>=7天）| 'low'（更少/降级）
 *   level,            // 'low' | 'mid' | 'high'（<300 / 300-700 / >700，配色用）
 *   message           // 「今日预计还能用 X 积分（剩余时段节奏 Y%，置信度 Z）」
 * }
 */
function buildTodayEstimate(params) {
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
    // 当前时刻 t（小时，含小数）
    const now = new Date();
    const t = now.getHours() + now.getMinutes() / 60;
    const floorT = Math.floor(t);
    let pastRatio = 0;
    for (let h = 0; h <= floorT && h < 24; h++) {
      pastRatio += curve[h];
    }
    // 当前小时的部分消耗（线性插值）
    const frac = t - floorT;
    if (floorT < 24 && frac > 0) {
      pastRatio += curve[floorT] * frac;
    }
    futureRatio = Math.max(0, Math.min(1, 1 - pastRatio));
    confidence = sampleDays >= 14 ? 'high' : 'mid';
  }

  // 安全系数：周期紧张度（1 = 宽裕，0 = 完全不够用）
  let safetyFactor = 1;
  const projected = dailyAvg * daysLeft;
  if (projected > 0) {
    safetyFactor = Math.max(0, Math.min(1, remaining / projected));
  }

  // 节奏日额度
  const adjustedRhythm = dailyAvg * futureRatio * (0.5 + 0.5 * safetyFactor);

  // 今日总预算 = max(基础日额度, 节奏日额度)，不超过周期剩余
  const todayBudget = Math.min(remaining, Math.max(baseDaily, adjustedRhythm));

  // 今日预计还能用
  const todayRemaining = Math.max(0, Math.round(todayBudget - todayUsed));

  // 分级（配色用，与 buildPlan 一致）
  const budgetForLevel = Math.round(todayBudget);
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
    todayBudget: Math.round(todayBudget),
    todayUsed,
    futureRatio,
    confidence,
    level,
    message
  };
}

// 暴露到全局（popup 环境下非 ES module）
window.QoderQuota = {
  QUOTA_RESET_DAY,
  getNextResetTime,
  getDaysLeft,
  buildPlan,
  buildTodayEstimate
};

/**
 * ============================================================
 * tokenhub-cockpit.js — TokenHub 余量驾驶舱渲染模块
 * ============================================================
 *
 * 目标：一屏回答「今天还能安全用多少积分」与「历史积分怎么花」。
 * 设计：方向 A 骨架 + 无白边暖灰磨砂材质 + 最小必要文案。
 *
 * 数据：全部来自 TokenHub 真实接口（usage 明细 + quota-summary），
 * 不填模拟历史；本周期刚开始不足 7 天时只展示已过去的真实日期。
 * ============================================================ */

(function attachTokenHubCockpit(global) {
  const VALID_RANGES = ['7days', '14days', 'cycle'];
  const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  const COLORS = ['var(--m1)', 'var(--m2)', 'var(--m3)', 'var(--m4)'];
  const DAY_MS = 86400000;

  let root = null;
  let dom = {};
  let handlers = {};
  const state = {
    range: '7days',
    model: '',
    selectedDate: null,
    snapshot: null,
    bannerAction: null,
    context: null
  };

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, ch => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[ch]);
  }

  function num(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
  }

  function r1(value) {
    return Math.round(num(value) * 10) / 10;
  }

  function f0(value) {
    return Math.round(num(value)).toLocaleString('en-US');
  }

  function pct1(part, total) {
    return total > 0 ? (part / total * 100).toFixed(1) + '%' : '0.0%';
  }

  function localDateStr(date) {
    const d = date instanceof Date ? date : new Date(date);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  function parseDateStr(str) {
    const parts = String(str || '').split('-').map(Number);
    if (parts.length !== 3 || parts.some(n => !n)) return null;
    const d = new Date(parts[0], parts[1] - 1, parts[2], 12, 0, 0);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  function addDaysStr(str, delta) {
    const d = parseDateStr(str);
    if (!d) return str;
    d.setDate(d.getDate() + delta);
    return localDateStr(d);
  }

  function diffDaysStr(fromStr, toStr) {
    const a = parseDateStr(fromStr);
    const b = parseDateStr(toStr);
    if (!a || !b) return 0;
    return Math.round((b.getTime() - a.getTime()) / DAY_MS);
  }

  function mdShort(str) {
    const d = parseDateStr(str);
    return d ? `${d.getMonth() + 1}/${d.getDate()}` : str;
  }

  function mdDot(str) {
    return String(str || '').slice(5).replace('-', '.');
  }

  function mmSlashDd(str) {
    const d = parseDateStr(str);
    if (!d) return str;
    return `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
  }

  function weekday(str) {
    const d = parseDateStr(str);
    return d ? WEEKDAYS[d.getDay()] : '';
  }

  function niceMax(v) {
    if (!(v > 0)) return 10;
    const steps = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 7, 8, 10];
    const mag = Math.pow(10, Math.floor(Math.log(v) / Math.LN10));
    const target = v * 1.04;
    for (const s of steps) {
      if (s * mag >= target) return s * mag;
    }
    return 10 * mag;
  }

  function axisLabel(v) {
    return v >= 10000 ? Math.round(v / 10000) + '万' : f0(v);
  }

  function resolveModelName(item, modeMap) {
    if (global.TokenHubQuota && global.TokenHubQuota.resolveModeName) {
      return global.TokenHubQuota.resolveModeName(item.modeCode, item.appName, modeMap);
    }
    return (item.appName && String(item.appName)) || 'Unknown';
  }

  /**
   * 将原始快照整理为按日期索引的视图数据（按日期缓存 model 列表与数值）
   */
  function buildContext(snapshot) {
    const byDate = new Map();
    const dayTotalsMap = new Map();
    (snapshot.dayTotals || []).forEach(d => {
      if (d && d.date) {
        dayTotalsMap.set(d.date, { credits: num(d.credits), calls: num(d.rowCount) });
      }
    });

    function ensureDay(date) {
      if (!byDate.has(date)) {
        byDate.set(date, { date, modelMap: new Map(), models: [], totalCredits: 0, totalCalls: 0 });
      }
      return byDate.get(date);
    }

    const modeMap = snapshot.modeMap || null;
    (snapshot.items || []).forEach(item => {
      if (!item) return;
      const date = global.TokenHubAggregator.tokenhubDateStr(item.chargedAt);
      if (!date) return;
      const name = resolveModelName(item, modeMap);
      const pack = (item.packCode && String(item.packCode).trim()) || '';
      const key = `${name}||${pack}`;
      const day = ensureDay(date);
      if (!day.modelMap.has(key)) day.modelMap.set(key, { name, pack, credits: 0, calls: 0 });
      const entry = day.modelMap.get(key);
      entry.credits += num(item.consumeCredits);
      entry.calls += 1;
    });

    byDate.forEach(day => {
      // 同名模型跨 packCode 时合并展示，避免模型排行出现重复名称
      const merged = new Map();
      day.modelMap.forEach(entry => {
        if (!merged.has(entry.name)) merged.set(entry.name, { name: entry.name, credits: 0, calls: 0 });
        const m = merged.get(entry.name);
        m.credits += entry.credits;
        m.calls += entry.calls;
      });
      day.models = Array.from(merged.values()).sort((a, b) => b.credits - a.credits);
      const itemSum = day.models.reduce((s, m) => s + m.credits, 0);
      const dt = dayTotalsMap.get(day.date);
      day.totalCredits = dt ? dt.credits : itemSum;
      day.totalCalls = dt ? dt.calls : day.models.reduce((s, m) => s + m.calls, 0);
      delete day.modelMap;
    });

    // 若 dayTotals 中有明细未覆盖的日期（如分页上限），也纳入日序列
    dayTotalsMap.forEach((dt, date) => {
      if (!byDate.has(date)) {
        byDate.set(date, { date, models: [], totalCredits: dt.credits, totalCalls: dt.calls });
      }
    });

    return { byDate, dayTotalsMap, today: localDateStr(new Date()) };
  }

  function cycleBounds(snapshot, ctx) {
    const cycle = (snapshot.quotaData && snapshot.quotaData.cycle) || {};
    let from = cycle.dateFrom && parseDateStr(cycle.dateFrom) ? cycle.dateFrom : null;
    if (!from) {
      const dates = Array.from(ctx.byDate.keys()).sort();
      from = dates[0] || ctx.today;
    }
    if (from > ctx.today) from = ctx.today;
    const to = cycle.dateTo && parseDateStr(cycle.dateTo) ? cycle.dateTo : addDaysStr(from, 30);
    return { from, to, startDay: Number(cycle.startDay) || 23 };
  }

  function getRangeDates(snapshot, range, ctx) {
    const bounds = cycleBounds(snapshot, ctx);
    let dates = [];
    if (range === 'cycle') {
      let cursor = bounds.from;
      let guard = 0;
      while (cursor <= ctx.today && guard < 62) {
        dates.push(cursor);
        cursor = addDaysStr(cursor, 1);
        guard++;
      }
    } else {
      const count = range === '14days' ? 14 : 7;
      for (let i = count - 1; i >= 0; i--) {
        const d = addDaysStr(ctx.today, -i);
        // 当前请求为周期全量：周期开始之前的日期未包含在本次数据内，不伪造 0 值
        if (d >= bounds.from && d <= ctx.today) dates.push(d);
      }
    }
    return { dates, bounds };
  }

  function dayValue(day, model) {
    if (!model) return day ? day.totalCredits : 0;
    if (!day) return 0;
    const hit = day.models.find(m => m.name === model);
    return hit ? hit.credits : 0;
  }

  /**
   * 计算 Hero 额度模型（纯函数，供渲染与测试）
   * 今日安全份额 = (周期剩余 + 今日已用) / 含今天到重置日的天数
   * 今日可再用 = 今日安全份额 - 今日已用（先加回今日已用再均摊，避免重复扣减）
   */
  function computeHeroMetrics(snapshot, ctx) {
    const p = (snapshot.quotaData && snapshot.quotaData.productivity) || {};
    const bounds = cycleBounds(snapshot, ctx);
    const total = Math.max(0, num(p.total));
    const remaining = num(p.remaining);
    const todayEntry = ctx.byDate.get(ctx.today);
    const todayUsed = todayEntry ? todayEntry.totalCredits : 0;
    const daysIncludingToday = Math.max(1, diffDaysStr(ctx.today, bounds.to) + 1);
    const daysAfter = Math.max(0, daysIncludingToday - 1);
    const share = Math.round((remaining + todayUsed) / daysIncludingToday * 10) / 10;
    const safe = Math.round((share - todayUsed) * 10) / 10;

    // 近 7 天日均：只统计本周期内已过去的真实日期（含周期内零消耗日）
    const recentDates = [];
    for (let i = 6; i >= 0; i--) {
      const d = addDaysStr(ctx.today, -i);
      if (d >= bounds.from && d <= ctx.today) recentDates.push(d);
    }
    const avg7 = recentDates.length
      ? recentDates.reduce((s, d) => s + (ctx.byDate.get(d) ? ctx.byDate.get(d).totalCredits : 0), 0) / recentDates.length
      : 0;

    const projected = r1(remaining - avg7 * daysAfter);
    const ratio = total > 0 ? projected / total : 0;
    // 状态同时考虑今日安全额度与周期末外推：
    // 今日已用超过今日安全份额（safe < 0）或周期预计超支 -> 超支；
    // 今日可用见底（safe 显示为 0）或今日剩余份额不足 20% 或周期结余偏紧 -> 偏紧。
    const todayOver = todayUsed > share || remaining < 0;
    const todayTight = safe <= 0 || (share > 0 && safe / share < 0.2);
    const tone = (todayOver || projected < 0)
      ? 'over'
      : (todayTight || ratio < 0.15 ? 'tight' : 'normal');
    const conclusion = tone === 'over' ? '超支' : (tone === 'tight' ? '偏紧' : '充裕');
    const used = num(p.used) || Math.max(0, total - remaining);
    const totalCycleDays = Math.max(1, diffDaysStr(bounds.from, bounds.to) + 1);
    // 含今天的已过天数：例如 12/23 开始、今天 12/27 → 第 5 天（5/31 ≈ 16%）
    const elapsedDays = Math.max(1, Math.min(totalCycleDays, diffDaysStr(bounds.from, ctx.today) + 1));

    return {
      total, remaining, used, todayUsed, share, safe, avg7, projected,
      avgDays: recentDates.length, elapsedDays, totalCycleDays,
      tone, conclusion, daysAfter, daysIncludingToday, bounds,
      timePct: Math.min(100, Math.max(0, elapsedDays / totalCycleDays * 100))
    };
  }

  function getModelTotals(dates, ctx) {
    const map = new Map();
    dates.forEach(date => {
      const day = ctx.byDate.get(date);
      if (!day) return;
      day.models.forEach(m => {
        if (!map.has(m.name)) map.set(m.name, { name: m.name, credits: 0, calls: 0 });
        const entry = map.get(m.name);
        entry.credits += m.credits;
        entry.calls += m.calls;
      });
    });
    return Array.from(map.values()).sort((a, b) => b.credits - a.credits);
  }

  function renderHeaderReset(metrics) {
    const chip = document.getElementById('thResetChip');
    const daysEl = document.getElementById('thResetDays');
    if (!chip || !daysEl) return;
    if (metrics.daysAfter <= 0) {
      chip.innerHTML = '<b>今日</b><span> 重置</span>';
    } else {
      chip.innerHTML = '<span>余 </span><b id="thResetDays">' + metrics.daysAfter + '</b><span> 天</span>';
    }
    chip.title = `当前周期 ${metrics.bounds.from} ～ ${metrics.bounds.to}`;
  }

  function renderHero(snapshot, metrics) {
    root.dataset.tone = metrics.tone;
    dom.heroNum.textContent = f0(Math.max(0, metrics.safe));
    dom.pillText.textContent = metrics.conclusion;
    dom.pill.className = 'pill pill--' + (metrics.tone === 'normal' ? 'ok' : metrics.tone);

    const endLabel = mmSlashDd(metrics.bounds.to);
    if (metrics.projected < 0) {
      dom.verdictLine.innerHTML = '预计缺口 <b>' + f0(-metrics.projected) + '</b>';
    } else {
      dom.verdictLine.innerHTML = endLabel + ' 预计余 <b>' + f0(metrics.projected) + '</b>';
    }
    const todayTip = metrics.todayUsed > metrics.share
      ? `今日已用 ${f0(metrics.todayUsed)}，超今日安全份额 ${f0(metrics.todayUsed - metrics.share)} 积分；`
      : '';
    dom.pill.title = metrics.todayUsed > metrics.share
      ? `今日已用超过今日安全份额（今日额度已超支）`
      : (metrics.tone === 'tight' ? '今日可再用或周期末预计结余偏紧' : '今日与周期额度均充裕');
    dom.verdictLine.title = `${todayTip}按本周期近 ${metrics.avgDays} 天日均 ${f0(metrics.avg7)} 积分推算至 ${endLabel}（今天之后还有约 ${metrics.daysAfter} 个完整日）`;

    const sharePct = metrics.share > 0
      ? Math.min(100, Math.max(metrics.todayUsed > 0 ? 1.5 : 0, metrics.todayUsed / metrics.share * 100))
      : 0;
    dom.shareFill.style.width = sharePct.toFixed(2) + '%';
    dom.shareVal.innerHTML = '<b>' + f0(metrics.todayUsed) + '</b> <span class="dim">/</span> ' + f0(metrics.share);
    dom.runwayShare.title = `今日已用 ${f0(metrics.todayUsed)} / 今日安全份额 ${f0(metrics.share)} 积分`;
    dom.shareTrack.setAttribute('aria-label', `今日已用 ${f0(metrics.todayUsed)}，今日安全份额 ${f0(metrics.share)} 积分`);

    const usedPct = metrics.total > 0 ? Math.min(100, Math.max(metrics.used > 0 ? 1 : 0, metrics.used / metrics.total * 100)) : 0;
    dom.cycleFill.style.width = usedPct.toFixed(2) + '%';
    dom.cycleVal.innerHTML = '<b>' + f0(metrics.used) + '</b> <span class="dim">/</span> ' + f0(metrics.total);
    dom.runwayCycle.title = `本周期已用 ${f0(metrics.used)} / 总额 ${f0(metrics.total)} 积分（剩余 ${f0(metrics.remaining)}）`;
    dom.cycleTrack.setAttribute('aria-label', `本周期已用 ${f0(metrics.used)}，总额 ${f0(metrics.total)} 积分`);
    dom.timeMark.style.left = metrics.timePct.toFixed(2) + '%';
    dom.timeMark.title = `周期时间进度 ${Math.round(metrics.timePct)}%`;

    renderHeaderReset(metrics);
    dom.formula.innerHTML =
      '<div class="formula__title">今日安全额度怎么来</div>' +
      '<div class="formula__row"><span class="formula__step">①</span>周期剩余 <b>' + f0(metrics.remaining) + '</b> + 今日已用 <b>' + f0(metrics.todayUsed) + '</b> = <b>' + f0(metrics.remaining + metrics.todayUsed) + '</b></div>' +
      '<div class="formula__row"><span class="formula__step">②</span>÷ 到重置日含今天 <b>' + metrics.daysIncludingToday + '</b> 天 = 今日安全份额 <b>' + f0(metrics.share) + '</b></div>' +
      '<div class="formula__row"><span class="formula__step">③</span>− 今日已用 <b>' + f0(metrics.todayUsed) + '</b> = 今日可再用 <b>' + f0(Math.max(0, metrics.safe)) + '</b></div>' +
      '<div class="formula__note">先加回今日已用再均摊，最后减去今日已用，避免今天的用量被重复扣减。</div>';
  }

  function renderMenu(modelTotals, rangeLabel) {
    const total = modelTotals.reduce((s, m) => s + m.credits, 0);
    dom.filterBtn.querySelector('.fname').textContent = state.model || '模型';
    dom.filterBtn.classList.toggle('is-active', !!state.model);
    let html = '';
    html += '<button type="button" class="menu__item' + (!state.model ? ' is-on' : '') + '" role="menuitem" data-model=""><span class="menu__name">全部模型</span><span class="menu__val">' + f0(total) + '</span></button>';
    html += modelTotals.map(m =>
      '<button type="button" class="menu__item' + (state.model === m.name ? ' is-on' : '') + '" role="menuitem" data-model="' + esc(m.name) + '">' +
      '<span class="menu__name">' + esc(m.name) + '</span><span class="menu__val">' + f0(m.credits) + '</span></button>'
    ).join('');
    dom.menu.innerHTML = html;
  }

  function renderChart(ctx, dates, metrics) {
    const values = dates.map(date => dayValue(ctx.byDate.get(date), state.model));
    const n = values.length;
    const maxV = Math.max.apply(null, values.concat([1]));
    const scaleMax = niceMax(maxV);
    const peakValue = values.reduce((m, v) => Math.max(m, v), 0);
    const barH = parseFloat(global.getComputedStyle(root).getPropertyValue('--bar-h')) || 82;

    const gap = n >= 22 ? 4 : n >= 14 ? 8 : n >= 7 ? 14 : 20;
    const bw = Math.max(5, Math.min(40, Math.floor((440 - Math.max(0, n - 1) * gap) / Math.max(1, n))));
    dom.bars.style.setProperty('--gap', gap + 'px');
    dom.yMax.textContent = axisLabel(scaleMax);

    const today = ctx.today;
    let html = '';
    for (let i = 0; i < n; i++) {
      const date = dates[i];
      const v = values[i];
      const day = ctx.byDate.get(date);
      const h = Math.max(3, (v / scaleMax) * barH);
      const isToday = date === today;
      const isPeak = peakValue > 0 && v === peakValue;
      const isSel = state.selectedDate === date;
      const showVal = v > 0 && (n <= 9 || isPeak || isToday);
      const showX = n <= 9 || i === n - 1 || (i % 3 === 0);
      const calls = state.model
        ? (day ? day.models.filter(m => m.name === state.model).reduce((s, m) => s + m.calls, 0) : 0)
        : (day ? day.totalCalls : 0);
      const label = `${mdShort(date)}${isToday ? ' 今天' : ''}，${f0(v)} 积分，${calls} 次调用${state.model ? '（' + state.model + '）' : ''}`;
      html += '<button type="button" class="bar' + (isToday ? ' is-today' : '') + (isPeak ? ' is-peak' : '') +
        (isSel ? ' is-selected' : '') + (v <= 0 ? ' is-zero' : '') + '"' +
        ' data-date="' + date + '" data-v="' + v + '" data-calls="' + calls + '" style="--h:' + h.toFixed(1) + 'px;--bw:' + bw + 'px"' +
        ' aria-label="' + esc(label) + '" aria-pressed="' + (isSel ? 'true' : 'false') + '">' +
        '<span class="bar__val' + (showVal ? '' : ' is-hidden') + '">' + (showVal ? f0(v) : '') + '</span>' +
        '<span class="bar__fill"></span>' +
        '<span class="bar__x' + (showX ? '' : ' is-hidden') + '">' + (isToday ? '今天' : mdShort(date)) + '</span></button>';
    }
    dom.bars.innerHTML = html;

    const avg = n ? values.reduce((s, v) => s + v, 0) / n : 0;
    const avgY = Math.min(barH, (avg / scaleMax) * barH);
    dom.avgLine.style.setProperty('--avg-y', avgY.toFixed(1) + 'px');
    dom.avgLine.title = `日均 ${f0(avg)} 积分（虚线参考）`;
    avoidAvgLabelOverlap();
    dom.resetMark.textContent = mdDot(metrics.bounds.to);
  }

  /** 日均标签若与柱顶数字相交则自动上移，避免文字遮挡 */
  function avoidAvgLabelOverlap() {
    if (!dom.avgLine || !dom.bars) return;
    const label = dom.avgLine.querySelector('.avgline__label');
    if (!label) return;
    label.style.bottom = '';
    const vals = Array.from(dom.bars.querySelectorAll('.bar__val:not(.is-hidden)'));
    let curBottom = 2;
    for (let i = 0; i < 6; i++) {
      const lr = label.getBoundingClientRect();
      if (!lr.width || !lr.height) return; // jsdom 或无布局环境直接跳过
      let hit = false;
      for (const v of vals) {
        const vr = v.getBoundingClientRect();
        if (lr.right > vr.left - 3 && lr.left < vr.right + 3 && lr.bottom > vr.top - 2 && lr.top < vr.bottom + 2) {
          curBottom += Math.ceil(lr.bottom - vr.top) + 5;
          label.style.bottom = curBottom + 'px';
          hit = true;
          break;
        }
      }
      if (!hit) return;
    }
  }

  function renderDayDetail(ctx, dates) {
    if (!state.selectedDate || !dates.includes(state.selectedDate)) {
      dom.dayDetail.hidden = true;
      dom.dayDetail.innerHTML = '';
      return;
    }
    const day = ctx.byDate.get(state.selectedDate) || { date: state.selectedDate, models: [], totalCredits: 0, totalCalls: 0 };
    const models = day.models;
    const total = models.reduce((s, m) => s + m.credits, 0) || 1;
    const top = models.slice(0, 3);
    const rest = models.slice(3);
    const restSum = rest.reduce((s, m) => s + m.credits, 0);

    const segs = top.map((m, i) =>
      '<i class="dd__seg" style="width:' + ((m.credits / total) * 100).toFixed(2) + '%;background:' + COLORS[i] + '"></i>'
    ).join('') + (restSum > 0 ? '<i class="dd__seg" style="width:' + ((restSum / total) * 100).toFixed(2) + '%;background:' + COLORS[3] + '"></i>' : '');

    const grid = top.map((m, i) =>
      '<div class="dd-m"><div class="dd-m__name"><i style="background:' + COLORS[i] + '"></i><span>' + esc(m.name) + '</span></div>' +
      '<div class="dd-m__val">' + f0(m.credits) + '<span>积分 · ' + pct1(m.credits, total) + ' · ' + m.calls + ' 次</span></div></div>'
    ).join('');
    const restHtml = restSum > 0
      ? '<div class="dd__rest">其余 ' + rest.length + ' 项：' + rest.map(m => esc(m.name) + ' ' + f0(m.credits) + '（' + pct1(m.credits, total) + '）').join('、') + '</div>'
      : '';

    dom.dayDetail.hidden = false;
    dom.dayDetail.innerHTML =
      '<div class="dd__head"><span class="dd__date">' + mdShort(day.date) + ' ' + weekday(day.date) + '</span>' +
      '<span class="dd__sum"><b>' + f0(day.totalCredits) + '</b> 积分 · <b>' + day.totalCalls + '</b> 次</span>' +
      '<button type="button" class="dd__close" data-role="ddClose" aria-label="收起当日明细" title="收起">×</button></div>' +
      (models.length ? '<div class="dd__bar">' + segs + '</div><div class="dd__grid">' + grid + restHtml + '</div>' : '');
  }

  function renderRank(modelTotals) {
    const total = modelTotals.reduce((s, m) => s + m.credits, 0);
    if (!modelTotals.length || total <= 0) {
      dom.rankBar.innerHTML = '';
      dom.rankLegend.innerHTML = '<div class="rank__empty">—</div>';
      return;
    }
    const top = modelTotals.slice(0, 3);
    const restSum = modelTotals.slice(3).reduce((s, m) => s + m.credits, 0);
    const items = top.map((m, i) => ({ name: m.name, credits: m.credits, color: COLORS[i] }));
    if (restSum > 0) items.push({ name: '其他', credits: restSum, color: COLORS[3] });

    dom.rankBar.innerHTML = items.map(it =>
      '<i class="rank__seg" title="' + esc(it.name) + ' ' + f0(it.credits) + '（' + pct1(it.credits, total) + '）" style="width:' + (it.credits / total * 100).toFixed(2) + '%;background:' + it.color + '"></i>'
    ).join('');
    dom.rankLegend.innerHTML = items.map(it => {
      const focus = !!state.model && (it.name === state.model || (it.name === '其他' && !modelTotals.slice(0, 3).some(m => m.name === state.model)));
      const dim = !!state.model && !focus;
      return '<div class="lg' + (focus ? ' is-focus' : '') + (dim ? ' is-dim' : '') + '">' +
        '<div class="lg__name" title="' + esc(it.name) + '"><i style="background:' + it.color + '"></i><span>' + esc(it.name) + '</span></div>' +
        '<div class="lg__val">' + f0(it.credits) + '<span>' + pct1(it.credits, total) + '</span></div></div>';
    }).join('');
  }

  function renderAll(snapshot, range) {
    if (!snapshot || !root) return;
    S_setRange(range || state.range);
    state.snapshot = snapshot;
    const ctx = buildContext(snapshot);
    const { dates } = getRangeDates(snapshot, state.range, ctx);
    const modelTotals = getModelTotals(dates, ctx);
    if (state.model && !modelTotals.some(m => m.name === state.model)) {
      state.model = '';
    }
    if (state.selectedDate && !dates.includes(state.selectedDate)) {
      state.selectedDate = null;
    }
    state.context = { ctx, dates };

    dom.authbar.hidden = true;
    dom.loading.style.display = 'none';
    dom.error.style.display = 'none';
    dom.dashboard.style.display = 'block';
    dom.incompleteTip.hidden = snapshot.isComplete !== false;
    hideMenu();
    hideFormula();
    hideTooltip();

    const metrics = computeHeroMetrics(snapshot, ctx);
    const rangeLabel = state.range === '7days' ? '近7天' : state.range === '14days' ? '近14天' : '本周期';
    renderHero(snapshot, metrics);
    renderMenu(modelTotals, rangeLabel);
    renderChart(ctx, dates, metrics);
    renderDayDetail(ctx, dates);
    renderRank(modelTotals);
  }

  function S_setRange(range) {
    state.range = VALID_RANGES.includes(range) ? range : '7days';
    if (!dom.rangeSeg) return;
    dom.rangeSeg.querySelectorAll('[data-th-range]').forEach(btn => {
      const on = btn.dataset.thRange === state.range;
      btn.classList.toggle('is-on', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }

  function hideMenu() {
    if (!dom.menu) return;
    dom.menu.hidden = true;
    dom.filterBtn.setAttribute('aria-expanded', 'false');
  }

  function hideFormula() {
    if (!dom.formula) return;
    dom.formula.hidden = true;
    dom.formulaBtn.setAttribute('aria-expanded', 'false');
  }

  function hideTooltip() {
    if (dom.tooltip) dom.tooltip.hidden = true;
  }

  function showTooltipForBar(bar) {
    if (!bar || !dom.tooltip) return;
    const date = bar.dataset.date;
    const day = state.context && state.context.ctx.byDate.get(date);
    let html = '<b>' + esc(mdShort(date)) + ' ' + esc(weekday(date)) + '</b><br>' +
      '<b>' + esc(f0(bar.dataset.v)) + '</b> 积分 · ' + esc(bar.dataset.calls) + ' 次';
    if (day && !state.model && day.models[0]) {
      html += '<br><span class="t-dim">主模型：' + esc(day.models[0].name) + '</span>';
    }
    dom.tooltip.innerHTML = html;
    dom.tooltip.hidden = false;
    const fill = bar.querySelector('.bar__fill');
    const r = (fill || bar).getBoundingClientRect();
    const tw = dom.tooltip.offsetWidth || 140;
    const th = dom.tooltip.offsetHeight || 52;
    const left = Math.max(8, Math.min((global.innerWidth || 600) - tw - 8, r.left + r.width / 2 - tw / 2));
    let top = r.top - th - 8;
    if (top < 8) top = r.bottom + 8;
    dom.tooltip.style.left = left + 'px';
    dom.tooltip.style.top = top + 'px';
  }

  function setLoading(isLoading) {
    if (!root) return;
    const refreshBtn = document.getElementById('thRefreshBtn');
    if (refreshBtn) refreshBtn.classList.toggle('is-loading', !!isLoading);
    if (isLoading && !state.snapshot) {
      dom.loading.style.display = 'flex';
      dom.error.style.display = 'none';
      dom.dashboard.style.display = 'none';
      dom.authbar.hidden = true;
    }
  }

  function showError(err, cachedSnapshot) {
    if (!root) return;
    const message = (err && err.message) || '请求失败，请稍后重试';
    const auth = !!(err && (err.status === 401 || err.status === 403 || err.loginExpired)) || /登录|过期|401|403/.test(message);
    setLoading(false);

    if (cachedSnapshot) {
      renderAll(cachedSnapshot, state.range);
      dom.authbar.hidden = false;
      dom.authbar.innerHTML = '<span>' + (auth ? '登录态已失效，显示缓存数据' : '刷新失败，显示上次数据') + '</span>' +
        '<span class="authbar__spacer"></span><button type="button" data-banner-act="' + (auth ? 'login' : 'retry') + '">' +
        (auth ? '重新登录' : '重试') + '</button>';
      state.bannerAction = auth ? 'login' : 'retry';
      return;
    }

    state.snapshot = null;
    dom.loading.style.display = 'none';
    dom.dashboard.style.display = 'none';
    dom.authbar.hidden = true;
    dom.errorText.textContent = message;
    dom.error.style.display = 'flex';
  }

  function init(options) {
    root = document.getElementById('tokenhubCockpit');
    handlers = options || {};
    if (!root || root.dataset.bound === '1') return;
    root.dataset.bound = '1';
    root.dataset.tone = 'normal';

    root.querySelectorAll('[data-role]').forEach(el => {
      const key = el.dataset.role;
      dom[key] = el;
    });

    dom.rangeSeg.addEventListener('click', e => {
      const btn = e.target.closest('[data-th-range]');
      if (!btn) return;
      const next = btn.dataset.thRange;
      if (next === state.range) return;
      state.range = VALID_RANGES.includes(next) ? next : '7days';
      S_setRange(state.range);
      hideMenu();
      hideFormula();
      if (state.snapshot) renderAll(state.snapshot, state.range);
      if (handlers.onRangeChange) handlers.onRangeChange(state.range);
    });

    dom.filterBtn.addEventListener('click', e => {
      e.stopPropagation();
      hideFormula();
      const open = dom.menu.hidden;
      dom.menu.hidden = !open;
      dom.filterBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
      if (open) fitMenuHeight();
    });

    function fitMenuHeight() {
      dom.menu.style.maxHeight = '';
      dom.menu.classList.remove('is-scrollable');
      if (dom.menu.hidden) return;

      // 先取消高度上限测量完整自然高度；jsdom 无布局尺寸时交给 CSS 默认值
      dom.menu.style.maxHeight = 'none';
      const fullH = dom.menu.scrollHeight;
      const btnRect = dom.filterBtn.getBoundingClientRect();
      if (!fullH || !btnRect.height) {
        dom.menu.style.maxHeight = '';
        return;
      }

      // 菜单在触发按钮下方完整放下：可用高度取到视口底部（也是滚动容器底部）的间距
      const avail = Math.max(112, (global.innerHeight || 500) - btnRect.bottom - 12);
      const rowEl = dom.menu.querySelector('.menu__item');
      const rowH = (rowEl && rowEl.getBoundingClientRect().height) || 28;
      const cs = global.getComputedStyle(dom.menu);
      const pad = (parseFloat(cs.paddingTop) || 5) + (parseFloat(cs.paddingBottom) || 5);

      if (fullH <= avail) {
        dom.menu.style.maxHeight = fullH + 'px';
      } else {
        // 必须滚动时，max-height 对齐整数行高，保证最后一行完整显示不被切半
        const rows = Math.max(2, Math.floor((avail - pad) / rowH));
        dom.menu.style.maxHeight = Math.ceil(rows * rowH + pad) + 'px';
        dom.menu.classList.add('is-scrollable');
      }
    }

    dom.menu.addEventListener('click', e => {
      const item = e.target.closest('[data-model]');
      if (!item) return;
      state.model = item.dataset.model || '';
      hideMenu();
      if (state.snapshot) renderAll(state.snapshot, state.range);
    });

    dom.formulaBtn.addEventListener('click', e => {
      e.stopPropagation();
      hideMenu();
      const open = dom.formula.hidden;
      dom.formula.hidden = !open;
      dom.formulaBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    });

    dom.bars.addEventListener('click', e => {
      const bar = e.target.closest('.bar');
      if (!bar) return;
      const date = bar.dataset.date;
      state.selectedDate = state.selectedDate === date ? null : date;
      hideTooltip();
      if (state.snapshot) renderAll(state.snapshot, state.range);
      if (state.selectedDate && dom.dayDetail && dom.dayDetail.scrollIntoView) {
        try { dom.dayDetail.scrollIntoView({ block: 'nearest' }); } catch (_) {}
      }
      setTimeout(hideTooltip, 80);
    });

    dom.bars.addEventListener('mouseover', e => {
      const bar = e.target.closest('.bar');
      if (bar) showTooltipForBar(bar);
    });
    dom.bars.addEventListener('mouseout', e => {
      const bar = e.target.closest('.bar');
      if (bar && (!e.relatedTarget || !bar.contains(e.relatedTarget))) hideTooltip();
    });
    dom.bars.addEventListener('focusin', e => {
      const bar = e.target.closest('.bar');
      if (bar && !state.selectedDate) showTooltipForBar(bar);
    });
    dom.bars.addEventListener('focusout', hideTooltip);

    dom.dayDetail.addEventListener('click', e => {
      if (e.target.closest('[data-role="ddClose"]')) {
        state.selectedDate = null;
        hideTooltip();
        if (state.snapshot) renderAll(state.snapshot, state.range);
      }
    });

    dom.retry.addEventListener('click', () => handlers.onRetry && handlers.onRetry());
    dom.login.addEventListener('click', () => handlers.onLogin && handlers.onLogin());
    dom.authbar.addEventListener('click', e => {
      const btn = e.target.closest('[data-banner-act]');
      if (!btn) return;
      if (btn.dataset.bannerAct === 'login' && handlers.onLogin) handlers.onLogin();
      if (btn.dataset.bannerAct === 'retry' && handlers.onRetry) handlers.onRetry();
    });

    const refreshBtn = document.getElementById('thRefreshBtn');
    if (refreshBtn) {
      refreshBtn.addEventListener('click', () => {
        invalidateForRefresh();
        handlers.onRefresh && handlers.onRefresh();
      });
    }

    root.querySelector('.thck-scroll').addEventListener('scroll', hideTooltip, { passive: true });
    document.addEventListener('click', e => {
      if (!root.contains(e.target)) {
        hideMenu();
        hideFormula();
      }
    });
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape') {
        hideMenu();
        hideFormula();
        hideTooltip();
      }
    });
  }

  function invalidateForRefresh() {
    hideMenu();
    hideFormula();
    hideTooltip();
  }

  function clearCacheState() {
    state.snapshot = null;
    state.selectedDate = null;
  }

  global.TokenHubCockpit = {
    init,
    renderDashboard: renderAll,
    setLoading,
    showError,
    clearCacheState,
    computeHeroMetrics,
    getState: () => ({ range: state.range, model: state.model, selectedDate: state.selectedDate })
  };
})(window);

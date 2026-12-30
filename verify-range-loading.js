/**
 * verify-range-loading.js — TokenHub 余量驾驶舱加载与交互回归验证
 *
 * 运行：node verify-range-loading.js
 */

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const DIR = __dirname;
let passCount = 0;
let failCount = 0;
const failures = [];

function assert(cond, name) {
  if (cond) {
    passCount++;
    console.log(`  ✅ PASS: ${name}`);
  } else {
    failCount++;
    failures.push(name);
    console.log(`  ❌ FAIL: ${name}`);
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function dateStrOffset(daysOffset) {
  const d = new Date();
  d.setHours(12, 0, 0, 0);
  d.setDate(d.getDate() + daysOffset);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const TODAY = dateStrOffset(0);
const CYCLE_FROM = dateStrOffset(-20);
const CYCLE_TO = dateStrOffset(10);

const mockItems = [];
const mockDayTotals = [];
for (let i = -20; i <= 0; i++) {
  const date = dateStrOffset(i);
  const total = i === 0 ? 120.5 : (i % 4 === 0 ? 0 : 40 + ((i + 40) % 7) * 35);
  if (total > 0) {
    const c1 = Math.round(total * 0.6 * 10) / 10;
    const c2 = Math.round((total - c1) * 10) / 10;
    mockItems.push(
      { chargedAt: `${date}T10:00:00+08:00`, consumeCredits: c1, modeCode: 'mode-a', appName: 'App', packCode: 'p1' },
      { chargedAt: `${date}T14:00:00+08:00`, consumeCredits: c2, modeCode: 'mode-b', appName: 'App', packCode: 'p1' }
    );
    mockDayTotals.push({ date, credits: c1 + c2, rowCount: 2 });
  } else {
    mockDayTotals.push({ date, credits: 0, rowCount: 0 });
  }
}

const html = fs.readFileSync(path.join(DIR, 'popup.html'), 'utf8');
const dom = new JSDOM(html, {
  url: 'chrome-extension://abcdefg/popup.html',
  runScripts: 'outside-only',
  pretendToBeVisual: true
});
const { window } = dom;

const messageLog = [];
const storageMap = new Map();
let failMode = null;

window.chrome = {
  runtime: {
    lastError: null,
    sendMessage(message, callback) {
      messageLog.push({ ...message });
      setTimeout(() => {
        if (failMode) {
          callback({ ok: false, error: { message: failMode === 401 ? 'TokenHub 登录已过期' : '模拟服务异常', status: failMode } });
          return;
        }
        if (message.type === 'tokenhub-quota') {
          callback({
            ok: true,
            data: {
              cycle: { dateFrom: CYCLE_FROM, dateTo: CYCLE_TO, zoneId: 'Asia/Shanghai', startDay: 23 },
              productivity: {
                used: 6000, total: 30000, remaining: 24000, percent: 20,
                modes: [
                  { key: 'mode-a', name: 'Model Alpha' },
                  { key: 'mode-b', name: 'Model Beta' },
                  { key: 'mode-c', name: 'Model Gamma' }
                ]
              }
            }
          });
        } else if (message.type === 'tokenhub-usage') {
          callback({
            ok: true,
            data: { items: mockItems, dayTotals: mockDayTotals, totalRows: mockItems.length, isComplete: true }
          });
        } else {
          callback({ ok: false, error: { message: 'unknown type' } });
        }
      }, 10);
    }
  },
  storage: {
    local: {
      get(keys, callback) {
        const result = {};
        for (const k of (Array.isArray(keys) ? keys : [keys])) {
          if (storageMap.has(k)) result[k] = storageMap.get(k);
        }
        callback(result);
      },
      set(obj, callback) {
        Object.keys(obj).forEach(k => storageMap.set(k, obj[k]));
        if (callback) callback();
      }
    }
  },
  tabs: { create() {} }
};

const scripts = [
  'api.js', 'aggregator.js', 'quota.js', 'renderer.js',
  'tokenhub-api.js', 'tokenhub-quota.js', 'tokenhub-aggregator.js',
  'tokenhub-renderer.js', 'tokenhub-cockpit.js', 'popup.js'
];
for (const s of scripts) {
  window.eval(fs.readFileSync(path.join(DIR, s), 'utf8'));
}

async function main() {
  const doc = window.document;
  const root = doc.getElementById('tokenhubCockpit');
  const q = sel => root.querySelector(sel);
  const qa = sel => Array.from(root.querySelectorAll(sel));

  console.log('\n=== 场景 1：默认「近7天」余量驾驶舱首载 ===');
  doc.dispatchEvent(new window.Event('DOMContentLoaded', { bubbles: true }));
  await sleep(150);

  const usageCalls = messageLog.filter(m => m.type === 'tokenhub-usage');
  const quotaCalls = messageLog.filter(m => m.type === 'tokenhub-quota');
  assert(usageCalls.length === 1 && !usageCalls[0].date, `首载只拉 1 次周期全量（无 date，实际 ${JSON.stringify(usageCalls)}）`);
  assert(quotaCalls.length === 1, `首载并行拉取 1 次额度接口（实际 ${quotaCalls.length}）`);
  assert(q('[data-role="dashboard"]').style.display === 'block', '驾驶舱主内容已显示');
  assert(q('[data-th-range="7days"]').classList.contains('is-on'), '默认选中「近7天」');
  assert(qa('[data-role="bars"] .bar').length === 7, `默认渲染 7 根近7天柱（实际 ${qa('[data-role="bars"] .bar').length}）`);
  assert(doc.getElementById('thResetDays').textContent === '10', '顶部余量天数为周期剩余完整日 10');

  const expectedSafe = Math.round((24000 + 120.5) / 11 - 120.5);
  assert(Number(q('[data-role="heroNum"]').textContent.replace(/,/g, '')) === expectedSafe, `今日可再用主数字公式正确（实际 ${q('[data-role="heroNum"]').textContent}，期望 ${expectedSafe}）`);
  // 周期已过去 21 天（含今天），总 31 天 → 67.74%（不能误用剩余含今天 11 天算成 35% 或其它错误口径）
  const expectedTimePct = 21 / 31 * 100;
  const timeLeft = parseFloat(q('[data-role="timeMark"]').style.left);
  const timeTitle = q('[data-role="timeMark"]').title;
  assert(Math.abs(timeLeft - expectedTimePct) < 0.05 && timeTitle === `周期时间进度 ${Math.round(expectedTimePct)}%`,
    `周期时间进度按含今天已过天数计算（刻度 ${timeLeft.toFixed(2)}%，提示 ${timeTitle}）`);
  const expectedEndLabel = CYCLE_TO.slice(5).replace('-', '/') + ' 预计余';
  assert(q('[data-role="verdictLine"]').textContent.includes(expectedEndLabel) && q('[data-role="verdictLine"]').title.includes('近 7 天日均'),
    `周期末标签为「${expectedEndLabel}」且提示写明近 7 天样本（实际 ${q('[data-role="verdictLine"]').textContent}）`);
  assert(q('[data-role="dayDetail"]').hidden, '默认不展开日明细、不显示操作说明段落');
  assert(!root.textContent.includes('演示数据'), '正式驾驶舱不显示「演示数据」文案');

  console.log('\n=== 场景 2：范围本地切换与真实周期边界 ===');
  messageLog.length = 0;
  q('[data-th-range="14days"]').click();
  await sleep(20);
  assert(messageLog.length === 0, '切「近14天」零网络请求');
  assert(qa('[data-role="bars"] .bar').length === 14, `近14天显示 14 根柱（实际 ${qa('[data-role="bars"] .bar').length}）`);

  q('[data-th-range="cycle"]').click();
  await sleep(20);
  assert(messageLog.length === 0, '切「本周期」零网络请求');
  assert(qa('[data-role="bars"] .bar').length === 21, `本周期显示已过去的 21 个真实日期（实际 ${qa('[data-role="bars"] .bar').length}）`);

  q('[data-th-range="7days"]').click();
  await sleep(20);
  assert(messageLog.length === 0 && qa('[data-role="bars"] .bar').length === 7, '切回近7天即时本地渲染零请求');

  window.eval(`(function(){
    const s = {
      items: [], dayTotals: [{ date: '${TODAY}', credits: 10, rowCount: 1 }],
      isComplete: true, modeMap: new Map(),
      quotaData: { cycle: { dateFrom: '${TODAY}', dateTo: '${CYCLE_TO}', startDay: 23 }, productivity: { used: 10, total: 1000, remaining: 990, modes: [] } }
    };
    window.TokenHubCockpit.renderDashboard(s, '7days');
  })()`);
  assert(qa('[data-role="bars"] .bar').length === 1, '周期今天才重置时只显示 1 根真实日期柱，不伪造周期外 0');
  assert(q('[data-role="verdictLine"]').title.includes('近 1 天日均'), '周期只有 1 天样本时提示如实写「近 1 天日均」');

  // 今日额度与周期外推独立判定：今日超安全份额时不能因周期末预计结余多而显示「充裕」
  const mkHeroCtx = (todayUsed, pastDaily) => {
    const today = '2026-12-30';
    const byDate = new Map();
    for (let i = 6; i >= 1; i--) {
      const d = new Date(2026, 11, 30 - i, 12);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      byDate.set(key, { date: key, models: [], totalCredits: pastDaily, totalCalls: 1 });
    }
    byDate.set(today, { date: today, models: [], totalCredits: todayUsed, totalCalls: 1 });
    return { today, byDate, boundsFrom: '2026-12-23' };
  };
  const mkHeroSnap = (remaining, used, from, to) => ({
    quotaData: {
      cycle: { dateFrom: from || dateStrOffset(-7), dateTo: to || dateStrOffset(23), startDay: 23 },
      productivity: { total: 26000, remaining, used, modes: [] }
    }
  });

  const screenshotSnap = mkHeroSnap(26000 - 3803, 3803);
  const screenshotDayTotals = [{ date: TODAY, credits: 1072, rowCount: 1 }];
  for (let i = 1; i <= 6; i++) {
    screenshotDayTotals.push({ date: dateStrOffset(-i), credits: 446, rowCount: 1 });
  }
  window.TokenHubCockpit.renderDashboard({
    items: [], dayTotals: screenshotDayTotals,
    isComplete: true, modeMap: new Map(), quotaData: screenshotSnap.quotaData
  }, '7days');
  assert(q('[data-role="pillText"]').textContent === '超支' && q('[data-role="heroNum"]').textContent === '0'
    && q('[data-role="verdictLine"]').textContent.includes('预计余')
    && !q('[data-role="verdictLine"]').textContent.includes('预计缺口'),
    `今日可再用为 0 且超今日份额时胶囊显示超支，周期预计结余仍正常展示（实际胶囊 ${q('[data-role="pillText"]').textContent}，右侧 ${q('[data-role="verdictLine"]').textContent}）`);

  const shotMetrics = window.TokenHubCockpit.computeHeroMetrics(screenshotSnap, mkHeroCtx(1072, 340.8));
  assert(shotMetrics.safe < 0 && shotMetrics.projected > 0 && shotMetrics.tone === 'over' && shotMetrics.conclusion === '超支',
    `今日超安全份额（safe=${shotMetrics.safe}）即使周期预计结余为正也判为超支（${shotMetrics.conclusion}）`);

  const tightToday = window.TokenHubCockpit.computeHeroMetrics(
    mkHeroSnap(20000, 6000), mkHeroCtx(780, 100)
  );
  assert(tightToday.safe > 0 && tightToday.safe / tightToday.share < 0.2 && tightToday.conclusion === '偏紧',
    `今日剩余份额不足 20% 时判为偏紧（safe=${tightToday.safe}，share=${tightToday.share}）`);

  const normalToday = window.TokenHubCockpit.computeHeroMetrics(
    mkHeroSnap(22000, 4000), mkHeroCtx(300, 400)
  );
  assert(normalToday.tone === 'normal' && normalToday.conclusion === '充裕', '今日与周期均宽裕时判为充裕');

  await window.eval(`loadTokenHubDashboard(true)`);
  await sleep(50);

  console.log('\n=== 场景 3：柱形展开、模型筛选与公式浮层 ===');
  const targetBar = qa('[data-role="bars"] .bar').find(b => Number(b.dataset.v) > 0);
  targetBar.click();
  await sleep(120);
  assert(!q('[data-role="dayDetail"]').hidden && q('[data-role="dayDetail"]').textContent.includes('Model Alpha'), '点击柱形就地展开当日模型明细');
  assert(q('[data-role="tooltip"]').hidden, '点击展开后悬停气泡已收起');
  q('[data-role="dayDetail"] .dd__close').click();
  assert(q('[data-role="dayDetail"]').hidden, '点击关闭按钮收起明细');

  q('[data-role="filterBtn"]').click();
  assert(!q('[data-role="menu"]').hidden, '点击「模型」打开筛选菜单');
  q('[data-role="menu"] [data-model="Model Beta"]').click();
  assert(q('[data-role="filterBtn"]').classList.contains('is-active'), '模型筛选生效并高亮筛选按钮');
  q('[data-role="filterBtn"]').click();
  q('[data-role="menu"] [data-model=""]').click();
  assert(!q('[data-role="filterBtn"]').classList.contains('is-active'), '恢复全部模型筛选');

  q('[data-role="formulaBtn"]').click();
  assert(!q('[data-role="formula"]').hidden && q('[data-role="formula"]').textContent.includes('避免今天的用量被重复扣减'), '公式说明按需展开');
  q('[data-role="formulaBtn"]').click();

  console.log('\n=== 场景 4：强制刷新与视图切换缓存复用 ===');
  messageLog.length = 0;
  doc.getElementById('thRefreshBtn').click();
  await sleep(100);
  assert(messageLog.filter(m => m.type === 'tokenhub-usage').length === 1, '点击顶部刷新强制重拉 1 次周期明细');
  assert(messageLog.filter(m => m.type === 'tokenhub-quota').length === 1, '点击刷新同步重拉 1 次额度');

  messageLog.length = 0;
  doc.querySelector('.view-tab[data-view="models"]').click();
  await sleep(50);
  assert(doc.body.classList.contains('view--models') && doc.getElementById('modelView').style.display === 'block', '切到「模型」tab 显示原模型列表容器');
  doc.querySelector('.view-tab[data-view="tokenhub"]').click();
  await sleep(50);
  assert(messageLog.length === 0, '从模型 tab 切回 TokenHub 复用快照零请求');
  assert(q('[data-role="dashboard"]').style.display === 'block', '切回后驾驶舱正常恢复');

  console.log('\n=== 场景 5：401 保留缓存与首次失败错误态 ===');
  failMode = 401;
  await window.eval(`loadTokenHubDashboard(true)`);
  await sleep(50);
  assert(!q('[data-role="authbar"]').hidden && q('[data-role="authbar"]').textContent.includes('登录态已失效'), '401 时显示内联登录失效缓存提示');
  assert(q('[data-role="dashboard"]').style.display === 'block', '401 时保留上次成功数据在屏幕内');

  failMode = null;
  messageLog.length = 0;
  await window.eval(`loadTokenHubDashboard(true)`);
  await sleep(60);
  assert(messageLog.some(m => m.type === 'tokenhub-quota') && q('[data-role="authbar"]').hidden, '401 清缓存后恢复请求成功并收起提示');

  // 无缓存首次失败的展示与原地重试恢复
  failMode = 500;
  window.TokenHubCockpit.showError({ message: '模拟服务异常', status: 500 }, null);
  assert(q('[data-role="error"]').style.display === 'flex' && q('[data-role="errorText"]').textContent.includes('模拟服务异常'), '无缓存首次失败时显示错误态与重试入口');
  failMode = null;
  q('[data-role="retry"]').click();
  await sleep(80);
  assert(q('[data-role="dashboard"]').style.display === 'block', '点击错误态「重试」后成功恢复驾驶舱');

  console.log('\n=== 场景 6：会话缓存并发去重不回归 ===');
  messageLog.length = 0;
  window.eval(`invalidateTokenHubSessionCache()`);
  const samePromise = window.eval(`(function(){ const a = getSessionTokenHubUsage('7days'); const b = getSessionTokenHubUsage('7days'); return a === b; })()`);
  await sleep(50);
  assert(samePromise && messageLog.filter(m => m.type === 'tokenhub-usage').length === 1, '并发请求共享同一 Promise 只发一次请求');

  console.log(`\n========== 汇总 ==========\n通过: ${passCount}，失败: ${failCount}`);
  if (failCount > 0) {
    console.log('失败项:', failures.join(' | '));
    process.exit(1);
  }
  console.log('全部通过 ✅');
}

main().catch(err => {
  console.error('验证脚本异常:', err);
  process.exit(1);
});

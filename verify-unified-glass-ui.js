/**
 * verify-unified-glass-ui.js — 三视图统一玻璃 UI 与积分整数展示回归验证
 * 运行：node verify-unified-glass-ui.js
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
const CYCLE_FROM = dateStrOffset(-12);
const CYCLE_TO = dateStrOffset(18);

// 带小数的积分数据：所有积分展示必须四舍五入取整
const modelSpecs = [
  ['m1', 'Kimi-K3.2-Flash', 115.9],
  ['m2', 'MiniMax-M4', 96.7],
  ['m3', 'Deepseek-V4.1-Flash-1214', 42.2],
  ['m4', 'Qwen4-Max', 18.5]
];
const items = [];
for (const [modeCode, appName, base] of modelSpecs) {
  items.push({ chargedAt: `${TODAY}T10:00:00+08:00`, consumeCredits: base, modeCode, appName, packCode: 'p1' });
}
// 昨天再放一根 680.8 的柱顶测试值
const YESTERDAY = dateStrOffset(-1);
items.push({ chargedAt: `${YESTERDAY}T10:00:00+08:00`, consumeCredits: 680.8, modeCode: 'm1', appName: 'Kimi-K3.2-Flash', packCode: 'p1' });

const dayTotals = [
  { date: TODAY, credits: 273.3, rowCount: 4 },
  { date: YESTERDAY, credits: 680.8, rowCount: 1 }
];

const snapshot = {
  items,
  dayTotals,
  isComplete: true,
  modeMap: new Map(modelSpecs.map(([k, n]) => [k, n])),
  quotaData: {
    cycle: { dateFrom: CYCLE_FROM, dateTo: CYCLE_TO, startDay: 23 },
    productivity: { used: 1812.1, total: 26000, remaining: 24187.9, percent: 6.9, modes: [] }
  }
};

const html = fs.readFileSync(path.join(DIR, 'popup.html'), 'utf8');
const dom = new JSDOM(html, {
  url: 'chrome-extension://abcdefg/popup.html',
  runScripts: 'outside-only',
  pretendToBeVisual: true
});
const { window } = dom;

const qoderFetchUrls = [];
window.fetch = async (url) => {
  qoderFetchUrls.push(String(url));
  if (String(url).includes('organization-shared-usages')) {
    return {
      ok: true,
      json: async () => ({
        shared_quota: {
          quota_summary: {
            used_value: 1800.4,
            limit_value: 5000,
            remaining_value: 3199.6,
            usage_percentage: 36.0,
            unit: 'credits'
          }
        }
      })
    };
  }
  return {
    ok: true,
    json: async () => ({
      data: [
        { begin_at: Date.now() - 3600000, model_category: 'Claude', credits: 25.6, cost: 1.234, original_cost: 1.5 },
        { begin_at: Date.now() - 1800000, model_category: 'GPT-4', credits: 12.3, cost: 0.5, original_cost: 0.6 }
      ],
      page_result: { next_token: null }
    })
  };
};

window.chrome = {
  runtime: {
    lastError: null,
    sendMessage(message, callback) {
      setTimeout(() => {
        if (message.type === 'tokenhub-quota') {
          callback({
            ok: true,
            data: {
              cycle: { dateFrom: CYCLE_FROM, dateTo: CYCLE_TO, startDay: 23 },
              productivity: {
                used: 1812.1, total: 26000, remaining: 24187.9,
                modes: [
                  { key: 'a', name: 'Qwen4-Max', iconUrl: '' },
                  { key: 'b', name: 'Qwen3.8-Flash', iconUrl: '' },
                  { key: 'c', name: 'Qwen3.7-Plus', iconUrl: '' },
                  { key: 'd', name: 'Deepseek-V4-Pro', iconUrl: '' },
                  { key: 'e', name: 'GLM-5.4', iconUrl: '' },
                  { key: 'f', name: 'Kimi-K3.2-Flash', iconUrl: '' }
                ]
              }
            }
          });
        } else if (message.type === 'tokenhub-usage') {
          callback({ ok: true, data: { items, dayTotals, totalRows: items.length, isComplete: true } });
        } else {
          callback({ ok: false, error: { message: 'unknown' } });
        }
      }, 5);
    }
  },
  storage: {
    local: {
      get(_keys, cb) { cb({}); },
      set(_obj, cb) { if (cb) cb(); }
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

function isIntText(text) {
  return /^-?\d{1,3}(,\d{3})*$|^-?\d+$/.test(String(text).trim());
}

async function main() {
  const doc = window.document;
  const root = doc.getElementById('tokenhubCockpit');
  const q = sel => root.querySelector(sel);
  const qa = sel => Array.from(root.querySelectorAll(sel));

  console.log('\n=== 1. TokenHub 驾驶舱全部积分位置整数展示 ===');
  await sleep(120);

  // 直接渲染精确小数快照做断言
  window.TokenHubCockpit.renderDashboard(snapshot, '7days');

  assert(q('[data-role="shareVal"]').textContent.replace(/\s+/g, ' ').includes('273 /') || isIntText(q('[data-role="shareVal"] b').textContent),
    `今日跑道值为整数（实际 ${q('[data-role="shareVal"]').textContent.trim()}）`);
  const shareParts = q('[data-role="shareVal"]').textContent.split('/').map(s => s.trim());
  const cycleParts = q('[data-role="cycleVal"]').textContent.split('/').map(s => s.trim());
  assert(shareParts.length === 2 && shareParts.every(isIntText), `今日跑道两端均整数（${shareParts.join(' / ')}）`);
  assert(cycleParts.length === 2 && cycleParts.every(isIntText), `周期跑道两端均整数（${cycleParts.join(' / ')}）`);

  const barVals = qa('.bar__val').map(el => el.textContent.trim()).filter(Boolean);
  assert(barVals.length > 0 && barVals.every(isIntText) && barVals.includes('681'),
    `柱顶数字全部整数且 680.8→681（实际 ${barVals.join(', ')}）`);

  // 日明细：点击昨天柱
  const yBar = qa('.bar').find(b => b.dataset.date === YESTERDAY);
  yBar.click();
  await sleep(20);
  const ddSums = Array.from(q('[data-role="dayDetail"]').querySelectorAll('.dd__sum b')).map(el => el.textContent);
  const ddModelCredits = Array.from(q('[data-role="dayDetail"]').querySelectorAll('.dd-m__val')).map(el => el.childNodes[0].textContent);
  assert(ddSums.length === 2 && ddSums.every(isIntText), `日明细总积分/次数为整数（${ddSums.join(', ')}）`);
  assert(ddModelCredits.every(isIntText), `日明细各模型积分为整数（${ddModelCredits.join(', ')}）`);

  // 模型菜单
  q('[data-role="filterBtn"]').click();
  const menuVals = qa('[data-role="menu"] .menu__val').map(el => el.textContent);
  assert(menuVals.length >= 2 && menuVals.every(isIntText), `模型筛选菜单合计/各项积分为整数（${menuVals.join(', ')}）`);
  q('[data-role="filterBtn"]').click();

  // 排行 legend
  const lgVals = qa('.lg__val').map(el => el.childNodes[0].textContent);
  assert(lgVals.length > 0 && lgVals.every(isIntText), `底部模型占比 legend 积分为整数（${lgVals.join(', ')}）`);

  // 公式浮层
  q('[data-role="formulaBtn"]').click();
  const formulaVals = Array.from(q('[data-role="formula"]').querySelectorAll('b')).map(el => el.textContent);
  assert(formulaVals.length >= 5 && formulaVals.every(isIntText), `ⓘ 公式浮层积分数字全部整数（${formulaVals.join(', ')}）`);
  q('[data-role="formulaBtn"]').click();

  // 悬停 tooltip（mouseover 直接触发渲染函数）
  const yBarLive = qa('.bar').find(b => b.dataset.date === YESTERDAY);
  yBarLive.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
  const tipB = Array.from(q('[data-role="tooltip"]').querySelectorAll('b')).map(el => el.textContent);
  assert(q('[data-role="tooltip"]').hidden === false && tipB.length >= 2 && isIntText(tipB[1]),
    `悬停 tooltip 积分为整数（${tipB.join(' | ')}）`);
  yBarLive.dispatchEvent(new window.MouseEvent('mouseout', { bubbles: true }));

  // title 与 aria 同步取整
  const titles = [
    q('[data-role="verdictLine"]').title,
    q('[data-role="runwayShare"]').title,
    q('[data-role="runwayCycle"]').title,
    q('[data-role="avgLine"]').title,
    ...Array.from(root.querySelectorAll('.rank__seg')).map(el => el.title),
    ...qa('.bar').map(b => b.getAttribute('aria-label'))
  ];
  const badTitle = titles.find(t => /积分[^%]*\d+\.\d+/.test(t) || /\d+\.\d+\s*积分/.test(t) || /已用 \d+\.\d+/.test(t) || /日均 \d+\.\d+/.test(t));
  assert(!badTitle, `title/aria-label 中积分金额同步取整（异常项：${badTitle || '无'}）`);
  assert(!/\d+\.\d+\s*积分/.test(q('[data-role="dayDetail"]').textContent), '日明细积分文本不含小数积分组合');
  assert(!/\d+\.\d+\s*积分/.test(root.textContent), '驾驶舱整体无「小数 + 积分」文本');

  console.log('\n=== 2. 三视图 body 类互斥与顶栏切换 ===');
  const body = doc.body;
  assert(body.classList.contains('view--tokenhub') && !body.classList.contains('view--qoder') && !body.classList.contains('view--models'),
    '初始 TokenHub body 类正确');

  doc.querySelector('.view-tab[data-view="qoder"]').click();
  await sleep(150);
  assert(body.classList.contains('view--qoder') && !body.classList.contains('view--tokenhub') && !body.classList.contains('view--models'),
    '切到 Qoder：view--qoder 真、tokenhub/models 假');
  assert(doc.getElementById('quotaCard').style.display !== 'none', 'Qoder 配额卡正常显示');
  assert(doc.getElementById('tableWrap').style.display !== 'none' || doc.getElementById('emptyState').style.display === 'flex',
    'Qoder 表格或空态正常渲染');
  assert(doc.querySelector('.range-btn[data-range="today"]').classList.contains('range-btn--active'), 'Qoder 默认「今天」激活');
  doc.querySelector('.range-btn[data-range="7days"]').click();
  await sleep(80);
  assert(doc.querySelector('.range-btn[data-range="7days"]').classList.contains('range-btn--active') &&
    !doc.querySelector('.range-btn[data-range="today"]').classList.contains('range-btn--active'),
    'Qoder range 按钮切换逻辑未破坏（近7天激活）');
  assert(qoderFetchUrls.some(u => u.includes('start_time')), 'Qoder 视图按原逻辑发起 fetch 请求');

  // Qoder 配额规划文案中的积分取整
  window.QoderRenderer.renderQuotaCard(
    { used_value: 100.4, limit_value: 1000, remaining_value: 899.6, usage_percentage: 10.04, unit: 'credits' },
    { dailyAvailable: 321.6, dailyAvailableLevel: 'low', message: '按当前用量（日均 123.4），每天平均可用 321.6 积分，剩余日均可用 321 积分' },
    { todayRemaining: 456.7, level: 'mid', message: '今日预计还能用 456.7 积分（剩余时段节奏 62%，置信度中）' }
  );
  const planText = doc.getElementById('quotaPlan').textContent;
  assert(!/\d+\.\d+/.test(planText) && planText.includes('123') && planText.includes('457'),
    `Qoder 规划说明积分取整（实际：${planText}）`);

  doc.querySelector('.view-tab[data-view="models"]').click();
  await sleep(100);
  assert(body.classList.contains('view--models') && !body.classList.contains('view--tokenhub') && !body.classList.contains('view--qoder'),
    '切到模型：view--models 真、qoder/tokenhub 假');
  const listEl = doc.getElementById('tokenhubModelList');
  const toggleBtn = doc.getElementById('tokenhubModelToggle');
  assert(listEl.style.display === 'block' && doc.querySelectorAll('.model-group').length > 0,
    '模型列表分组正常渲染');
  assert(!listEl.classList.contains('model-list--expanded') && toggleBtn.getAttribute('aria-expanded') === 'false',
    '模型列表默认收起');
  toggleBtn.click();
  assert(listEl.classList.contains('model-list--expanded') && toggleBtn.getAttribute('aria-expanded') === 'true' && toggleBtn.textContent.includes('收起'),
    '展开全部按钮切换为展开态且 class/aria 正确');
  toggleBtn.click();
  assert(!listEl.classList.contains('model-list--expanded') && toggleBtn.getAttribute('aria-expanded') === 'false',
    '再次点击收起模型列表');

  doc.querySelector('.view-tab[data-view="tokenhub"]').click();
  await sleep(50);
  assert(body.classList.contains('view--tokenhub') && !body.classList.contains('view--qoder') && !body.classList.contains('view--models'),
    '切回 TokenHub：body 类重新互斥正确');

  console.log('\n=== 3. 统一玻璃 CSS 关联与参数 ===');
  const css = fs.readFileSync(path.join(DIR, 'unified-glass.css'), 'utf8');
  assert(html.includes('href="unified-glass.css"') && html.indexOf('unified-glass.css') > html.indexOf('tokenhub-cockpit.css'),
    'popup.html 在 tokenhub-cockpit.css 后加载 unified-glass.css');
  assert(css.includes('body.view--qoder > .header') && css.includes('body.view--models > .header') && !css.includes('#3a8a3d'),
    'unified-glass.css 覆盖 Qoder/模型顶栏且不使用旧 Qoder 绿');
  assert(css.includes('#0A84FF') && css.includes('backdrop-filter: blur(28px) saturate(130%)'),
    'unified-glass.css 使用 iOS 蓝与磨砂玻璃材质参数');

  console.log('\n=== 4. storage 配额超限自动清理旧缓存与 lastError 消费 ===');
  const origStorage = window.chrome.storage.local;
  const fakeStore = { cache_tokenhub_30days_old: { huge: true } };
  let failWrites = 1;
  window.chrome.storage.local = {
    set(obj, cb) {
      if (failWrites > 0) {
        failWrites--;
        window.chrome.runtime.lastError = { message: 'Resource::kQuotaBytes quota exceeded' };
        cb();
        window.chrome.runtime.lastError = null;
        return;
      }
      Object.assign(fakeStore, obj);
      cb();
    },
    get(_k, cb) { window.chrome.runtime.lastError = null; cb(Object.assign({}, fakeStore)); },
    remove(keys, cb) { keys.forEach(k => delete fakeStore[k]); cb(); }
  };
  const quotaRetryOk = await window.eval(`setCache('qoder', '30days', { small: 1 })`);
  assert(quotaRetryOk === true && !('cache_tokenhub_30days_old' in fakeStore), '配额满时自动清理旧 TokenHub 缓存并重试成功');
  failWrites = 99;
  const quotaFailSafe = await window.eval(`setCache('qoder', '30days', { small: 2 })`);
  assert(quotaFailSafe === false, '持续配额失败且无旧缓存可清时安全返回 false 不抛未处理错误');
  window.chrome.storage.local = origStorage;

  console.log(`\n========== 汇总 ==========\n通过: ${passCount}，失败: ${failCount}`);
  if (failCount > 0) {
    console.error('失败项：\n' + failures.join('\n'));
    process.exit(1);
  }
  console.log('全部通过 ✅');
  process.exit(0);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});

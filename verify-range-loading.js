/**
 * verify-range-loading.js — TokenHub 按时间范围按需加载优化验证脚本
 *
 * 验证目标（jsdom 模拟 popup 环境 + mock chrome.runtime / fetch）：
 *   1. 打开插件默认「今天」tab：只发起当天范围请求（date=今天），不拉周期全量
 *   2. 切时间范围：各范围独立请求（today→date、7days/30days→全量），
 *      会话缓存按 range 分 key，切回已加载范围零请求
 *   3. 预估数据链路：30days storage 缓存命中时预估正常；未命中时预估降级
 *      （estimate 为 null，UI 显示「—」）且后台异步补全（prefetch 发起全量请求）
 *   4. 重试强制刷新：失效会话缓存重新请求
 *   5. 登录过期（401）：失效会话缓存
 *   6. 50 页截断：单日数据量小，today 请求 isComplete=true 无截断警告
 *
 * 运行：node verify-range-loading.js
 */

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const DIR = __dirname;

// ---------- 工具 ----------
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
  return new Promise(r => setTimeout(r, ms));
}

function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function yesterdayStr() {
  const d = new Date(Date.now() - 24 * 60 * 60 * 1000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// ---------- 构造 jsdom 环境 ----------
const html = fs.readFileSync(path.join(DIR, 'popup.html'), 'utf8');
const dom = new JSDOM(html, {
  url: 'chrome-extension://abcdefg/popup.html',
  runScripts: 'outside-only',
  pretendToBeVisual: true
});

const { window } = dom;

// ---------- mock chrome ----------
// 请求日志：记录每次 background 消息（type + date）
const messageLog = [];
// storage mock（内存 Map）
const storageMap = new Map();

window.chrome = {
  runtime: {
    lastError: null,
    sendMessage(message, callback) {
      messageLog.push({ ...message });
      // 模拟 background 响应：按 type + date 返回数据
      setTimeout(() => {
        if (message.type === 'tokenhub-quota') {
          callback({
            ok: true,
            data: {
              cycle: { dateFrom: '2026-12-23', dateTo: '2027-01-22', zoneId: 'Asia/Shanghai', startDay: 23 },
              productivity: {
                used: 1000, total: 5000, remaining: 4000, percent: 20,
                modes: [{ key: 'mode-a', name: 'Model A' }]
              }
            }
          });
        } else if (message.type === 'tokenhub-usage') {
          const date = message.date || null;
          if (date) {
            // 单日查询：只返回当天明细
            callback({
              ok: true,
              data: {
                items: [
                  { chargedAt: `${date}T10:00:00+08:00`, consumeCredits: 5.5, modeCode: 'mode-a', appName: 'App', packCode: 'p1' },
                  { chargedAt: `${date}T14:00:00+08:00`, consumeCredits: 3.2, modeCode: 'mode-a', appName: 'App', packCode: 'p1' }
                ],
                dayTotals: [{ date, credits: 8.7, rowCount: 2 }],
                totalRows: 2, actualWorkNo: 'w1', hasMore: false, nextCursor: null, isComplete: true
              }
            });
          } else {
            // 周期全量：返回多天明细（模拟 30 天）
            const items = [];
            const dayTotals = [];
            for (let i = 0; i < 30; i++) {
              const d = new Date(Date.now() - i * 24 * 60 * 60 * 1000);
              const ds = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
              items.push({ chargedAt: `${ds}T11:00:00+08:00`, consumeCredits: 10, modeCode: 'mode-a', appName: 'App', packCode: 'p1' });
              dayTotals.push({ date: ds, credits: 10, rowCount: 1 });
            }
            callback({
              ok: true,
              data: { items, dayTotals, totalRows: 30, actualWorkNo: 'w1', hasMore: false, nextCursor: null, isComplete: true }
            });
          }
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
        const keyArr = Array.isArray(keys) ? keys : [keys];
        for (const k of keyArr) {
          if (storageMap.has(k)) result[k] = storageMap.get(k);
        }
        callback(result);
      },
      set(obj, callback) {
        for (const k of Object.keys(obj)) storageMap.set(k, obj[k]);
        if (callback) callback();
      }
    }
  },
  tabs: {
    create(opts) { /* no-op */ }
  }
};

// ---------- 加载各模块（按 popup.html 顺序） ----------
const scripts = [
  'api.js', 'aggregator.js', 'quota.js', 'renderer.js',
  'tokenhub-api.js', 'tokenhub-quota.js', 'tokenhub-aggregator.js',
  'tokenhub-renderer.js', 'popup.js'
];

for (const s of scripts) {
  const code = fs.readFileSync(path.join(DIR, s), 'utf8');
  try {
    window.eval(code);
  } catch (err) {
    console.error(`加载 ${s} 失败: ${err.message}`);
    process.exit(1);
  }
}

// ---------- 主流程 ----------
async function main() {
  console.log('\n=== 场景 1：打开插件默认「今天」tab，只发起当天范围请求 ===');
  messageLog.length = 0;
  window.document.dispatchEvent(new window.Event('DOMContentLoaded', { bubbles: true }));
  await sleep(200);

  const usageCalls = messageLog.filter(m => m.type === 'tokenhub-usage');
  const todayCalls = usageCalls.filter(m => m.date === todayStr());
  const fullCalls = usageCalls.filter(m => !m.date);
  assert(todayCalls.length === 1, `「今天」首开只发起 1 次当天范围请求（实际 ${todayCalls.length}）`);
  assert(usageCalls[0] && usageCalls[0].date === todayStr(), `首个 usage 请求带 date=今天（实际 ${usageCalls[0] && usageCalls[0].date}）`);
  const quotaCalls = messageLog.filter(m => m.type === 'tokenhub-quota');
  assert(quotaCalls.length === 1, `quota 请求 1 次（实际 ${quotaCalls.length}）`);
  // 预估链路：30days storage 缓存未命中 → prefetch 后台补全（异步发起全量请求，
  // 不阻塞首屏渲染——这是方案 B 的异步补全设计，非「今天」主流程拉全量）
  assert(fullCalls.length === 1, `预估数据后台异步补全发起 1 次全量请求（实际 ${fullCalls.length}）`);
  // 表格渲染：今日数据
  const tableBody = window.document.getElementById('tableBody');
  assert(tableBody.children.length > 0, '「今天」表格已渲染');
  const warnRow = Array.from(tableBody.children).some(tr => tr.textContent.includes('数据量过大'));
  assert(!warnRow, '「今天」无 50 页截断警告');

  console.log('\n=== 场景 2：切时间范围各自独立请求与缓存命中 ===');
  // 2a. 切「昨天」：新请求（date=昨天）
  messageLog.length = 0;
  window.eval(`loadData('yesterday')`);
  await sleep(200);
  let yCalls = messageLog.filter(m => m.type === 'tokenhub-usage');
  assert(yCalls.length === 1 && yCalls[0].date === yesterdayStr(), `切「昨天」发起 1 次 date=昨天 请求（实际 ${JSON.stringify(yCalls)}）`);

  // 2b. 切「近7天」：新请求（全量，无 date）
  messageLog.length = 0;
  window.eval(`loadData('7days')`);
  await sleep(200);
  let d7Calls = messageLog.filter(m => m.type === 'tokenhub-usage');
  assert(d7Calls.length === 1 && !d7Calls[0].date, `切「近7天」发起 1 次全量请求（无 date）（实际 ${JSON.stringify(d7Calls)}）`);

  // 2c. 切「近30天」：新请求（全量）——注意 prefetch 已缓存 30days 会话缓存，可能零请求
  messageLog.length = 0;
  window.eval(`loadData('30days')`);
  await sleep(200);
  let d30Calls = messageLog.filter(m => m.type === 'tokenhub-usage');
  // prefetch（场景1）已发起 30days 全量请求并写入会话缓存，此处应命中缓存零请求
  assert(d30Calls.length === 0, `切「近30天」命中 prefetch 会话缓存零请求（实际 ${d30Calls.length}）`);

  // 2d. 切回「今天」：命中会话缓存零请求
  messageLog.length = 0;
  window.eval(`loadData('today')`);
  await sleep(200);
  let backCalls = messageLog.filter(m => m.type === 'tokenhub-usage');
  assert(backCalls.length === 0, `切回「今天」命中会话缓存零请求（实际 ${backCalls.length}）`);

  // 2e. 切回「昨天」：命中缓存零请求
  messageLog.length = 0;
  window.eval(`loadData('yesterday')`);
  await sleep(200);
  let backYCalls = messageLog.filter(m => m.type === 'tokenhub-usage');
  assert(backYCalls.length === 0, `切回「昨天」命中会话缓存零请求（实际 ${backYCalls.length}）`);

  console.log('\n=== 场景 3：预估数据链路（30days storage 缓存命中） ===');
  // 场景 1 的 prefetch 已回写 30days storage 缓存。重新模拟「缓存命中」路径：
  // 直接调用 getTokenHub30DaysDailyAvg（无 usageResultPromise），应命中 storage 缓存返回日均
  const avg = await window.eval(`getTokenHub30DaysDailyAvg()`);
  assert(avg !== null && typeof avg.dailyAvg === 'number' && avg.dailyAvg > 0, `30days 缓存命中返回日均（实际 ${avg && avg.dailyAvg}）`);
  assert(avg.hourCurve && Array.isArray(avg.hourCurve.curve) && avg.hourCurve.curve.length === 24, 'hourCurve 24 长度数组');
  assert(avg.hourCurve.sampleDays >= 7, `hourCurve 样本天数 >= 7（实际 ${avg.hourCurve.sampleDays}）`);

  console.log('\n=== 场景 4：预估降级（无缓存、无全量数据时 estimate 为 null） ===');
  // 清空 storage + 重置 prefetch 标记 + 清会话缓存，模拟全新 popup 首开「今天」
  storageMap.clear();
  window.eval(`
    prefetchTokenHub30DaysForEstimate._started = false;
    invalidateTokenHubSessionCache();
  `);
  // mock quota 请求正常，但拦截 prefetch 的全量请求（模拟补全失败）：
  // 直接验证 getTokenHub30DaysDailyAvg 返回 null（降级）
  const origSendMessage = window.chrome.runtime.sendMessage;
  window.chrome.runtime.sendMessage = (message, callback) => {
    if (message.type === 'tokenhub-usage' && !message.date) {
      // 拦截全量请求：模拟失败
      setTimeout(() => callback({ ok: false, error: { message: 'mock fail', status: 500 } }), 10);
      return;
    }
    return origSendMessage(message, callback);
  };
  const avg2 = await window.eval(`getTokenHub30DaysDailyAvg()`);
  assert(avg2 === null, '无缓存且全量请求失败时预估降级返回 null');
  // 恢复 sendMessage
  window.chrome.runtime.sendMessage = origSendMessage;
  // 重置 prefetch 标记（catch 分支已重置，此处兜底）
  window.eval(`prefetchTokenHub30DaysForEstimate._started = false;`);

  console.log('\n=== 场景 5：重试强制刷新（失效会话缓存重新请求） ===');
  messageLog.length = 0;
  window.eval(`loadData('today', true)`);
  await sleep(200);
  let retryCalls = messageLog.filter(m => m.type === 'tokenhub-usage');
  assert(retryCalls.length === 1 && retryCalls[0].date === todayStr(), `重试后强制重新请求「今天」（实际 ${JSON.stringify(retryCalls)}）`);

  console.log('\n=== 场景 6：登录过期（401）失效会话缓存 ===');
  // mock 401 响应（quota 也返回 401，贴近真实登录过期场景）
  window.chrome.runtime.sendMessage = (message, callback) => {
    setTimeout(() => callback({ ok: false, error: { message: '登录已过期', status: 401 } }), 10);
  };
  // 先失效会话缓存（模拟 TTL 过期后遇到登录过期），确保 usage 请求真实发出
  window.eval(`invalidateTokenHubSessionCache()`);
  messageLog.length = 0;
  window.eval(`loadData('today')`);
  await sleep(400);
  // 401 错误 UI 应显示（errorState 可见 + 错误文案 + 登录按钮）
  const errorState = window.document.getElementById('errorState');
  const errorText = window.document.getElementById('errorText');
  const loginBtn = window.document.getElementById('loginBtn');
  assert(errorState && errorState.style.display === 'flex', '登录过期时错误状态已显示');
  assert(errorText && errorText.textContent.includes('登录'), `错误文案含登录提示（实际 ${errorText && errorText.textContent}）`);
  assert(loginBtn && loginBtn.style.display === 'inline-flex', '登录按钮已显示');
  // 401 错误应触发 invalidateTokenHubSessionCache（清空会话缓存）。
  // 行为验证：恢复正常 mock 后再 loadData，若缓存已被清空则应重新发起请求
  // （prefetch 的 30days 全量请求失败后已重置标记，此处可能再次发起后台补全——
  // 属预估补全链路，不算「今天」主流程请求）
  window.chrome.runtime.sendMessage = origSendMessage;
  messageLog.length = 0;
  window.eval(`loadData('today')`);
  await sleep(200);
  let after401Calls = messageLog.filter(m => m.type === 'tokenhub-usage' && m.date === todayStr());
  assert(after401Calls.length === 1,
    `登录过期清缓存后，下次加载重新请求「今天」（实际 ${JSON.stringify(after401Calls)}）`);

  console.log('\n=== 场景 7：缓存命中与并发去重 ===');
  // 场景 6 已重新请求并写入 today 会话缓存，切回「今天」应零请求（缓存命中）
  messageLog.length = 0;
  window.eval(`loadData('today')`);
  await sleep(200);
  let hitCalls = messageLog.filter(m => m.type === 'tokenhub-usage');
  assert(hitCalls.length === 0, `缓存命中时切「今天」零请求（实际 ${hitCalls.length}）`);
  // 并发去重：同范围两次调用共享同一 Promise（缓存命中路径，不发请求）
  const samePromise = window.eval(`
    (function() {
      const p1 = getSessionTokenHubUsage('today');
      const p2 = getSessionTokenHubUsage('today');
      return p1 === p2;
    })()
  `);
  assert(samePromise === true, '并发去重：同范围两次调用共享同一 Promise');
  // 并发去重（未命中路径）：换一个未加载的范围，两次调用应共享同一新请求
  messageLog.length = 0;
  const samePromise2 = window.eval(`
    (function() {
      const p1 = getSessionTokenHubUsage('7days');
      const p2 = getSessionTokenHubUsage('7days');
      return p1 === p2;
    })()
  `);
  await sleep(200);
  assert(samePromise2 === true, '未命中路径并发去重：两次调用共享同一 Promise');
  let dedupCalls = messageLog.filter(m => m.type === 'tokenhub-usage');
  assert(dedupCalls.length === 1, `未命中路径并发去重只发起 1 次请求（实际 ${dedupCalls.length}）`);

  // ---------- 汇总 ----------
  console.log('\n========== 汇总 ==========');
  console.log(`通过: ${passCount}，失败: ${failCount}`);
  if (failCount > 0) {
    console.log('失败项:', failures.join(' | '));
    process.exit(1);
  } else {
    console.log('全部通过 ✅');
  }
}

main().catch(err => {
  console.error('验证脚本异常:', err);
  process.exit(1);
});

/**
 * verify-dashboard-cache.js — TokenHub 驾驶舱跨打开持久化缓存验证
 *
 * 覆盖：
 *   1. 冷启动无缓存：显示 loading，走网络，成功后写入版本化缓存
 *   2. 有缓存热启动：立即渲染缓存且不显示 loading；慢网络（>1s）不阻塞首屏；
 *      后台刷新成功后更新界面与缓存
 *   3. 后台刷新失败：保留缓存展示；401 登录过期仍显示内联提示
 *   4. 强制刷新绕过缓存读取并写入最新结果；缓存读返回晚于强制刷新时正确丢弃
 *   5. storage 写入配额失败：清理旧版本 dashboard key 后重试一次；不误删
 *      cache_qoder_* 与 cache_tokenhub_* 聚合缓存；持续失败不影响功能
 *   6. 超大缓存（>4MB）降级轻量字段或跳过持久化，不崩溃
 *   7. 损坏/旧版本缓存按无缓存降级，不崩溃
 *
 * 运行：node verify-dashboard-cache.js
 */

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const DIR = __dirname;
let passCount = 0;
let failCount = 0;
const failures = [];
const unhandledRejections = [];

process.on('unhandledRejection', err => {
  unhandledRejections.push(err);
});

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

async function waitUntil(fn, timeout = 2000, interval = 10) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      if (fn()) return true;
    } catch (_) {}
    await sleep(interval);
  }
  return false;
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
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
const CACHE_KEY = 'cache_tokenhub_dashboard_v1';
const MAX_BYTES = 4 * 1024 * 1024;

const html = fs.readFileSync(path.join(DIR, 'popup.html'), 'utf8');
const scripts = [
  'api.js', 'aggregator.js', 'quota.js', 'renderer.js',
  'tokenhub-api.js', 'tokenhub-quota.js', 'tokenhub-aggregator.js',
  'tokenhub-renderer.js', 'tokenhub-cockpit.js', 'popup.js'
];
const scriptSources = scripts.map(s => [s, fs.readFileSync(path.join(DIR, s), 'utf8')]);

function makeUsage(scale, modeKey) {
  const items = [];
  const dayTotals = [];
  for (let i = -20; i <= 0; i++) {
    const date = dateStrOffset(i);
    const total = i === 0 ? 120 * scale : (i % 4 === 0 ? 0 : 40 * scale);
    if (total > 0) {
      const c1 = Math.round(total * 0.6 * 10) / 10;
      const c2 = Math.round((total - c1) * 10) / 10;
      items.push(
        { chargedAt: `${date}T10:00:00+08:00`, consumeCredits: c1, modeCode: modeKey, appName: 'App', packCode: 'p1' },
        { chargedAt: `${date}T14:00:00+08:00`, consumeCredits: c2, modeCode: modeKey, appName: 'App', packCode: 'p1' }
      );
    }
    dayTotals.push({ date, credits: total, rowCount: total > 0 ? 2 : 0 });
  }
  return { items, dayTotals, totalRows: items.length, isComplete: true };
}

function makeQuota(remaining, used, modeKey, modeName) {
  return {
    cycle: { dateFrom: CYCLE_FROM, dateTo: CYCLE_TO, zoneId: 'Asia/Shanghai', startDay: 23 },
    productivity: {
      used,
      total: 30000,
      remaining,
      percent: Math.round((used / 30000) * 10000) / 100,
      modes: [{ key: modeKey, name: modeName }]
    }
  };
}

function makeCachePayload({ remaining, used, modeKey, modeName, receivedAt }) {
  const usage = makeUsage(1, modeKey);
  const quota = makeQuota(remaining, used, modeKey, modeName);
  const ts = receivedAt || Date.now() - 60 * 1000;
  return {
    version: 1,
    receivedAt: ts,
    savedAt: ts,
    snapshot: {
      items: usage.items,
      dayTotals: usage.dayTotals,
      isComplete: true,
      quotaData: quota,
      modeMapEntries: [[modeKey, modeName]],
      receivedAt: ts
    }
  };
}

/**
 * 创建一个全新的 popup 会话（独立 JSDOM，等价于重新打开 popup）
 */
function createSession(options = {}) {
  const store = options.store || {};
  const networkLog = [];
  const storageLog = { get: [], set: [], remove: [], getCompleted: 0 };
  let failWritesLeft = options.failWrites || 0;

  const dom = new JSDOM(html, {
    url: 'chrome-extension://abcdefg/popup.html',
    runScripts: 'outside-only',
    pretendToBeVisual: true
  });
  const { window } = dom;

  const runtime = {
    lastError: null,
    sendMessage(message, callback) {
      networkLog.push({ type: message.type, date: message.date, force: message.force === true, at: Date.now() });
      const netDelay = options.networkDelay === undefined ? 10 : options.networkDelay;
      const delay = typeof netDelay === 'function' ? netDelay(message) : netDelay;
      setTimeout(() => {
        let response;
        try {
          if (options.network) {
            response = options.network(message);
          } else if (message.type === 'tokenhub-quota') {
            response = { ok: true, data: makeQuota(12000, 18000, 'mode-fresh', 'FreshModel') };
          } else if (message.type === 'tokenhub-usage') {
            response = { ok: true, data: makeUsage(1, 'mode-fresh') };
          } else {
            response = { ok: false, error: { message: 'unknown type' } };
          }
        } catch (err) {
          response = { ok: false, error: { message: String((err && err.message) || err), status: 500 } };
        }
        callback(response);
      }, delay);
    }
  };

  const local = {
    get(keys, callback) {
      storageLog.get.push(keys);
      const getDelay = options.getDelay || 0;
      const run = () => {
        storageLog.getCompleted++;
        if (options.getError) {
          runtime.lastError = { message: 'mock storage get error' };
          callback({});
          runtime.lastError = null;
          return;
        }
        const result = {};
        if (keys === null) {
          Object.keys(store).forEach(k => { result[k] = clone(store[k]); });
        } else {
          const list = Array.isArray(keys) ? keys : [keys];
          list.forEach(k => { if (Object.prototype.hasOwnProperty.call(store, k)) result[k] = clone(store[k]); });
        }
        callback(result);
      };
      if (getDelay > 0) {
        setTimeout(run, getDelay);
      } else {
        run();
      }
    },
    set(obj, callback) {
      storageLog.set.push(Object.keys(obj));
      const permanent = !!options.permanentFailWrites;
      const shouldFail = permanent || failWritesLeft > 0;
      if (shouldFail) {
        if (!permanent) failWritesLeft--;
        runtime.lastError = { message: 'Resource::kQuotaBytes quota exceeded' };
        if (callback) callback();
        runtime.lastError = null;
        return;
      }
      Object.keys(obj).forEach(k => { store[k] = clone(obj[k]); });
      if (callback) callback();
    },
    remove(keys, callback) {
      const list = Array.isArray(keys) ? keys : [keys];
      storageLog.remove.push(list.slice());
      list.forEach(k => { delete store[k]; });
      if (callback) callback();
    }
  };

  window.chrome = {
    runtime,
    storage: { local },
    tabs: { create() {} }
  };

  for (const [, src] of scriptSources) {
    window.eval(src);
  }

  return {
    dom,
    window,
    doc: window.document,
    store,
    networkLog,
    storageLog,
    start() {
      window.document.dispatchEvent(new window.Event('DOMContentLoaded', { bubbles: true }));
    }
  };
}

async function main() {
  console.log('\n=== 1. 冷启动无缓存：loading → 网络 → 写缓存 ===');
  const store1 = {};
  const s1 = createSession({ store: store1, networkDelay: 60 });
  s1.start();
  await sleep(5);
  const root1 = s1.doc.getElementById('tokenhubCockpit');
  const q1 = sel => root1.querySelector(sel);
  assert(q1('[data-role="loading"]').style.display === 'flex', '无缓存冷启动显示 loading');
  assert(q1('[data-role="dashboard"]').style.display !== 'block', '无缓存冷启动等待网络时未显示驾驶舱');
  await waitUntil(() => q1('[data-role="dashboard"]').style.display === 'block', 1000);
  assert(s1.networkLog.filter(m => m.type === 'tokenhub-usage').length === 1 &&
    s1.networkLog.filter(m => m.type === 'tokenhub-quota').length === 1,
    '冷启动分别发起 1 次 usage 与 1 次 quota 网络请求');
  assert(q1('[data-role="loading"]').style.display === 'none', '网络返回后隐藏 loading');
  assert(root1.textContent.includes('FreshModel'), '冷启动渲染网络结果');
  await waitUntil(() => !!store1[CACHE_KEY], 1000);
  const cached1 = store1[CACHE_KEY];
  assert(!!cached1 && cached1.version === 1 && typeof cached1.receivedAt === 'number' &&
    cached1.snapshot && Array.isArray(cached1.snapshot.compactItems) && cached1.snapshot.compactItems.length > 0,
    '成功快照写入版本化 key（version + receivedAt + 紧凑明细元组）');
  assert(Array.isArray(cached1.snapshot.modeMapEntries) &&
    cached1.snapshot.modeMapEntries.some(e => Array.isArray(e) && e[1] === 'FreshModel'),
    '缓存显式序列化 modeMap（避免 Map 丢失模型名）');
  assert(!('lightweight' in cached1.snapshot) &&
    Array.isArray(cached1.snapshot.compactItems[0]) && cached1.snapshot.compactItems[0].length === 5,
    '缓存使用五字段紧凑明细元组（非轻量降级）');

  console.log('\n=== 2. 有缓存热启动：先渲染缓存、无 loading；1.2s 慢网络不阻塞首屏 ===');
  const store2 = {};
  const seededReceivedAt = Date.now() - 5 * 60 * 1000;
  store2[CACHE_KEY] = makeCachePayload({
    remaining: 24000, used: 6000, modeKey: 'mode-cached', modeName: 'CachedModel', receivedAt: seededReceivedAt
  });
  const s2 = createSession({
    store: store2,
    networkDelay: 1200,
    network(message) {
      if (message.type === 'tokenhub-quota') {
        return { ok: true, data: makeQuota(10000, 20000, 'mode-fresh', 'FreshModel') };
      }
      return { ok: true, data: makeUsage(1, 'mode-fresh') };
    }
  });
  const tFirstPaint = Date.now();
  s2.start();
  const root2 = s2.doc.getElementById('tokenhubCockpit');
  const q2 = sel => root2.querySelector(sel);
  const firstPaintOk = await waitUntil(() => q2('[data-role="dashboard"]').style.display === 'block', 500, 5);
  const firstPaintMs = Date.now() - tFirstPaint;
  assert(firstPaintOk && firstPaintMs < 500, `缓存命中首屏在 ${firstPaintMs}ms 内渲染（网络 1200ms 不阻塞）`);
  assert(q2('[data-role="loading"]').style.display === 'none', '缓存命中渲染后 loading 隐藏（不显示 loading）');
  assert(root2.textContent.includes('CachedModel') && !root2.textContent.includes('FreshModel'), '首屏展示缓存快照内容（CachedModel）');
  assert(s2.networkLog.filter(m => m.type === 'tokenhub-usage').length === 1 &&
    s2.networkLog.filter(m => m.type === 'tokenhub-quota').length === 1,
    '展示缓存的同时仍发起后台刷新');
  await sleep(120);
  assert(q2('[data-role="loading"]').style.display === 'none' &&
    root2.textContent.includes('CachedModel'), '后台刷新在途（>1s）时持续展示缓存、不回到 loading');
  await waitUntil(() => root2.textContent.includes('FreshModel'), 2000, 30);
  assert(q2('[data-role="dashboard"]').style.display === 'block' &&
    q2('[data-role="loading"]').style.display === 'none', '后台刷新成功后更新界面且保持驾驶舱展示');
  await waitUntil(() => store2[CACHE_KEY] && store2[CACHE_KEY].receivedAt > seededReceivedAt, 1000);
  const refreshed2 = store2[CACHE_KEY];
  assert(refreshed2.receivedAt > seededReceivedAt &&
    refreshed2.snapshot.quotaData.productivity.remaining === 10000,
    '后台刷新成功后更新持久化缓存（receivedAt 与最新配额）');

  console.log('\n=== 3. 后台刷新失败：保留缓存展示，401 仍提示登录过期 ===');
  const store3 = {};
  store3[CACHE_KEY] = makeCachePayload({
    remaining: 24000, used: 6000, modeKey: 'mode-cached', modeName: 'CachedModel'
  });
  const s3 = createSession({
    store: store3,
    networkDelay: 30,
    network() {
      return { ok: false, error: { message: 'TokenHub 登录已过期', status: 401 } };
    }
  });
  s3.start();
  const root3 = s3.doc.getElementById('tokenhubCockpit');
  const q3 = sel => root3.querySelector(sel);
  await waitUntil(() => q3('[data-role="authbar"]') && !q3('[data-role="authbar"]').hidden, 1000);
  assert(q3('[data-role="dashboard"]').style.display === 'block' &&
    root3.textContent.includes('CachedModel'), '刷新 401 失败时保留缓存驾驶舱展示');
  assert(!q3('[data-role="authbar"]').hidden &&
    q3('[data-role="authbar"]').textContent.includes('登录态已失效'),
    '登录过期仍显示「登录态已失效」内联提示');
  assert(q3('[data-role="loading"]').style.display === 'none', '失败后不残留 loading');
  assert(store3[CACHE_KEY].snapshot.quotaData.productivity.remaining === 24000, '失败不会清空或破坏已有缓存');

  console.log('\n=== 4. 强制刷新绕过缓存读取，最新结果写缓存 ===');
  const store4 = {};
  store4[CACHE_KEY] = makeCachePayload({
    remaining: 24000, used: 6000, modeKey: 'mode-cached', modeName: 'CachedModel'
  });
  let latestRemaining = 10000;
  const s4 = createSession({
    store: store4,
    networkDelay: 25,
    network(message) {
      if (message.type === 'tokenhub-quota') {
        return { ok: true, data: makeQuota(latestRemaining, 30000 - latestRemaining, 'mode-fresh', 'FreshModel') };
      }
      return { ok: true, data: makeUsage(1, 'mode-fresh') };
    }
  });
  s4.start();
  await sleep(120);
  const root4 = s4.doc.getElementById('tokenhubCockpit');
  const q4 = sel => root4.querySelector(sel);
  assert(root4.textContent.includes('FreshModel'), '初始化后台刷新已更新为最新结果');
  const getCountBeforeForce = s4.storageLog.get.filter(k => k === CACHE_KEY || (Array.isArray(k) && k.includes(CACHE_KEY))).length;
  latestRemaining = 5000;
  s4.networkLog.length = 0;
  await s4.window.eval('loadTokenHubDashboard(true)');
  const getCountAfterForce = s4.storageLog.get.filter(k => k === CACHE_KEY || (Array.isArray(k) && k.includes(CACHE_KEY))).length;
  assert(getCountAfterForce === getCountBeforeForce, '强制刷新绕过缓存读取（未新增 dashboard cache get）');
  assert(s4.networkLog.length === 2 && s4.networkLog.every(m => m.force === true),
    '强制刷新向 background 透传 force:true，跳过其短 TTL 缓存');
  await waitUntil(() => store4[CACHE_KEY].snapshot.quotaData.productivity.remaining === 5000, 1000);
  assert(store4[CACHE_KEY].snapshot.quotaData.productivity.remaining === 5000,
    '强制刷新成功后用最新结果写缓存');
  assert(q4('[data-role="dashboard"]').style.display === 'block' && q4('[data-role="loading"]').style.display === 'none',
    '强制刷新后界面正常展示最新结果');
  // 连续两次强制刷新应复用进行中的强制请求（防并发重复请求）
  s4.networkLog.length = 0;
  s4.window.eval('loadTokenHubDashboard(true); loadTokenHubDashboard(true);');
  await sleep(80);
  assert(s4.networkLog.filter(m => m.type === 'tokenhub-usage').length === 1 &&
    s4.networkLog.filter(m => m.type === 'tokenhub-quota').length === 1,
    '连续强制刷新复用同一在途请求，不产生并发重复网络请求');

  console.log('\n=== 5. 缓存读返回晚于强制刷新：旧缓存必须被丢弃 ===');
  const store5 = {};
  const seededOld = Date.now() - 10 * 60 * 1000;
  store5[CACHE_KEY] = makeCachePayload({
    remaining: 24000, used: 6000, modeKey: 'mode-cached', modeName: 'CachedModel', receivedAt: seededOld
  });
  const s5 = createSession({
    store: store5,
    getDelay: 150,
    networkDelay: 35,
    network(message) {
      if (message.type === 'tokenhub-quota') {
        return { ok: true, data: makeQuota(5000, 25000, 'mode-fresh', 'FreshModel') };
      }
      return { ok: true, data: makeUsage(1, 'mode-fresh') };
    }
  });
  s5.start();
  await sleep(10);
  // 缓存读 150ms 才返回；立刻触发强制刷新（35ms 网络），模拟强制刷新取代慢缓存读
  await s5.window.eval('loadTokenHubDashboard(true)');
  const root5 = s5.doc.getElementById('tokenhubCockpit');
  const q5 = sel => root5.querySelector(sel);
  await waitUntil(() => root5.textContent.includes('FreshModel'), 200, 5);
  assert(s5.storageLog.getCompleted === 0, '强制刷新不等待慢缓存读取（缓存读尚未返回已完成刷新）');
  assert(root5.textContent.includes('FreshModel') && !root5.textContent.includes('CachedModel'),
    '强制刷新结果先渲染（FreshModel）');
  await sleep(220); // 等慢缓存读返回
  assert(root5.textContent.includes('FreshModel') && !root5.textContent.includes('CachedModel'),
    '过期缓存读返回后被 generation 丢弃，不覆盖新结果');
  assert(q5('[data-role="dashboard"]').style.display === 'block' &&
    q5('[data-role="loading"]').style.display === 'none', '竞态后驾驶舱展示正常');
  await waitUntil(() => store5[CACHE_KEY] && store5[CACHE_KEY].receivedAt > seededOld, 1000);
  assert(store5[CACHE_KEY].snapshot.quotaData.productivity.remaining === 5000 &&
    store5[CACHE_KEY].receivedAt > seededOld, '竞态后缓存为最新强制刷新结果');

  console.log('\n=== 6. storage 写配额失败：清理旧版本 dashboard 后重试一次，不误删其他缓存 ===');
  const store6 = {
    cache_tokenhub_dashboard_v0: { version: 0, huge: 'legacy-dashboard' },
    cache_tokenhub_dashboard: { legacy: true },
    'cache_qoder_7days_2026-12-31': { keep: 'qoder' },
    'cache_tokenhub_30days_2026-12-31': { keep: 'aggregate-30d' },
    'cache_tokenhub_7days_2026-12-31': { keep: 'aggregate-7d' }
  };
  const s6 = createSession({ store: store6, failWrites: 1, networkDelay: 10 });
  s6.start();
  const root6 = s6.doc.getElementById('tokenhubCockpit');
  await waitUntil(() => root6.querySelector('[data-role="dashboard"]').style.display === 'block', 1000);
  await waitUntil(() => !!store6[CACHE_KEY], 1000);
  assert(root6.querySelector('[data-role="dashboard"]').style.display === 'block' &&
    root6.querySelector('[data-role="loading"]').style.display === 'none',
    '写入配额失败后重试成功，功能与展示不受影响');
  assert(!!store6[CACHE_KEY] && store6[CACHE_KEY].version === 1, '首次写失败后清理旧版本并重试写入成功');
  assert(!('cache_tokenhub_dashboard_v0' in store6) && !('cache_tokenhub_dashboard' in store6),
    '仅清理旧版本/无版本 dashboard key');
  assert(store6['cache_qoder_7days_2026-12-31'] && store6['cache_tokenhub_30days_2026-12-31'] &&
    store6['cache_tokenhub_7days_2026-12-31'],
    '不误删 cache_qoder_* 与现有 cache_tokenhub_* 聚合缓存');

  console.log('\n=== 7. storage 持续写失败：不崩溃、不影响功能 ===');
  const store7 = {
    'cache_qoder_7days_2026-12-31': { keep: 'qoder' },
    'cache_tokenhub_30days_2026-12-31': { keep: 'aggregate-30d' }
  };
  const s7 = createSession({ store: store7, permanentFailWrites: true, networkDelay: 10 });
  s7.start();
  const root7 = s7.doc.getElementById('tokenhubCockpit');
  await waitUntil(() => root7.querySelector('[data-role="dashboard"]').style.display === 'block', 1000);
  await sleep(40);
  assert(root7.querySelector('[data-role="dashboard"]').style.display === 'block' &&
    root7.querySelector('[data-role="loading"]').style.display === 'none',
    '持久化持续失败时仍正常展示驾驶舱');
  assert(!(CACHE_KEY in store7), '持久化失败时不写入损坏缓存');
  assert(store7['cache_qoder_7days_2026-12-31'] && store7['cache_tokenhub_30days_2026-12-31'],
    '持续失败清理时也不误删 Qoder / 聚合缓存');

  console.log('\n=== 8. 原始大对象压缩落盘；极端日汇总仍降级但绝不跳过持久化 ===');
  const store8 = {};
  const s8 = createSession({ store: store8 });
  const bigItems = [];
  for (let i = 0; i < 3000; i++) {
    bigItems.push({
      chargedAt: `${TODAY}T10:00:00+08:00`,
      consumeCredits: 1,
      modeCode: 'mode-x',
      appName: 'HeavyModel',
      packCode: 'p',
      rawDebugPayload: 'A'.repeat(2400)
    });
  }
  const smallDayTotals = makeUsage(1, 'mode-x').dayTotals;
  const quota8 = makeQuota(20000, 10000, 'mode-x', 'HeavyModel');
  quota8.productivity.apps = Array.from({ length: 1500 }, (_, i) => ({
    key: `app-${i}`, name: `App ${i}`, rawPayload: 'B'.repeat(900)
  }));
  quota8.productivity.breakdown = Array.from({ length: 1500 }, (_, i) => ({
    key: `breakdown-${i}`, rawPayload: 'C'.repeat(900)
  }));
  const bigPayloadJson = JSON.stringify(bigItems);
  const dayTotalsJson = JSON.stringify(smallDayTotals);
  const quotaJson = JSON.stringify(quota8);
  const res8 = await s8.window.eval(`(async () => {
    return persistTokenHubDashboardSnapshot({
      items: ${bigPayloadJson},
      dayTotals: ${dayTotalsJson},
      isComplete: true,
      quotaData: ${quotaJson},
      modeMap: new Map([['mode-x', 'HeavyModel']]),
      receivedAt: Date.now()
    });
  })()`);
  assert(res8 === true, '原始响应超过 4MB 的快照经紧凑压缩后仍可完整持久化');
  const cached8 = store8[CACHE_KEY];
  assert(!!cached8 && !cached8.snapshot.lightweight &&
    cached8.snapshot.compactItems.length === 3000 &&
    cached8.snapshot.compactItems[0].length === 5 &&
    cached8.snapshot.quotaData.productivity.apps === undefined &&
    cached8.snapshot.quotaData.productivity.breakdown === undefined &&
    cached8.snapshot.quotaData.productivity.modes.length === 1,
    '落盘只保留五字段明细与展示必需配额字段，丢弃 apps/breakdown/rawDebugPayload');
  const cached8Bytes = Buffer.byteLength(JSON.stringify(cached8), 'utf8');
  assert(cached8Bytes < 500 * 1024, `紧凑缓存仅 ${cached8Bytes} 字节，远小于 4MB 自设上限`);

  // 用该持久化缓存重新打开 popup：慢网络下也必须立刻展示上次数据与模型名
  const s8b = createSession({ store: store8, networkDelay: 1200 });
  const t8b = Date.now();
  s8b.start();
  const firstPaint8Ok = await waitUntil(() => {
    const root = s8b.doc.getElementById('tokenhubCockpit');
    return root && root.querySelector('[data-role="dashboard"]').style.display === 'block' &&
      root.textContent.includes('HeavyModel');
  }, 500, 5);
  const firstPaint8 = Date.now() - t8b;
  assert(firstPaint8Ok && firstPaint8 < 500,
    `重开加载紧凑缓存首屏 ${firstPaint8}ms（网络 1200ms 不阻塞，且模型名保留）`);

  // 极端日汇总导致轻量字段仍超 4MB：降级后依然尝试落盘，不跳过缓存
  const hugeDayTotals = [];
  for (let i = 0; i < 4500; i++) {
    hugeDayTotals.push({ date: `d${i}`, credits: i, note: 'B'.repeat(900) });
  }
  const res8b = await s8.window.eval(`(async () => {
    return persistTokenHubDashboardSnapshot({
      items: [],
      dayTotals: ${JSON.stringify(hugeDayTotals)},
      isComplete: true,
      quotaData: ${quotaJson},
      modeMap: new Map(),
      receivedAt: Date.now()
    });
  })()`);
  const cached8b = store8[CACHE_KEY];
  assert(res8b === true && !!cached8b && cached8b.snapshot.lightweight === true &&
    cached8b.snapshot.compactItems.length === 0 && cached8b.snapshot.dayTotals.length === 4500,
    '极端超大日汇总时降级为仅日汇总，但仍尝试落盘而不是放弃缓存');

  console.log('\n=== 9. 损坏 / 旧版本缓存：按无缓存降级并走网络 ===');
  const store9 = {
    [CACHE_KEY]: { version: 99, snapshot: { items: 'bad', dayTotals: null } }
  };
  const s9 = createSession({ store: store9, networkDelay: 20 });
  s9.start();
  await sleep(5);
  const root9 = s9.doc.getElementById('tokenhubCockpit');
  assert(root9.querySelector('[data-role="loading"]').style.display === 'flex', '损坏/旧版本缓存视作无缓存，先显示 loading');
  await waitUntil(() => root9.querySelector('[data-role="dashboard"]').style.display === 'block', 1000);
  assert(root9.querySelector('[data-role="dashboard"]').style.display === 'block' &&
    root9.textContent.includes('FreshModel'), '损坏缓存不崩溃，网络返回后正常渲染');
  await waitUntil(() => store9[CACHE_KEY] && store9[CACHE_KEY].version === 1, 1000);
  assert(store9[CACHE_KEY].version === 1, '成功后覆盖为合法版本缓存');

  assert(unhandledRejections.length === 0, `全程无未处理 Promise 拒绝（实际 ${unhandledRejections.length}）`);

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

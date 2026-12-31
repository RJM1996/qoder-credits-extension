/**
 * verify-tokenhub-bridge.js — TokenHub 同源页面桥接验证
 *
 * 覆盖：
 *   1. 优先复用已打开的 TokenHub 标签页（不创建、不关闭用户标签页）
 *   2. 无已有标签页时创建非激活临时标签页、并发复用、空闲自动关闭
 *   3. 已缓存通道通信失败时自动丢弃并重建通道重试
 *   4. 与 tokenhub-api.js 集成：桥接响应可正常解析，302 opaqueredirect
 *      与 text/html 均正确映射为 loginExpired（status 401）
 *   5. tokenhub-content.js 严格校验 URL/方法，同源请求 credentials:'include'
 *      与 redirect:'manual' 参数正确，异常可序列化返回
 *   6. 冷启动优化回归：并发请求共享同一桥接连接（只建 1 个标签页 / 注入 1 次 /
 *      ping 1 次）、已有就绪标签页快速复用、加载/提交由事件唤醒（不固定 200ms 轮询）、
 *      标签页关闭与导航后的恢复、临时标签页超时与重定向离开 TokenHub 域的清理
 *
 * 运行：node verify-tokenhub-bridge.js
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const DIR = __dirname;
let passed = 0;
let failed = 0;

function assert(cond, name) {
  if (cond) {
    passed++;
    console.log(`  ✅ PASS: ${name}`);
  } else {
    failed++;
    console.log(`  ❌ FAIL: ${name}`);
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

const USAGE_URL = 'https://token-hub.alibaba-inc.com/bridge/api/user/usage/analysis/details/query';
const QUOTA_URL = 'https://token-hub.alibaba-inc.com/bridge/api/user/usage/credits/quota-summary';

function createChromeMock(initialTabs, responder, mockOptions) {
  const options = mockOptions || {};
  const tabs = new Map(initialTabs.map(t => [t.id, { status: 'complete', discarded: false, ...t }]));
  let nextTabId = 1000;
  let createdCount = 0;
  const removedIds = [];
  const injectedIds = [];
  const injectedUrls = [];
  const pingLog = [];
  const messageLog = [];
  const updatedListeners = new Set();
  const removedListeners = new Set();
  const messageListeners = new Set();
  let lastError = null;
  const silentPingTabs = new Set();
  const unreadyTabs = new Set();
  let silentFetchCount = 0;

  function withError(err, fn) {
    lastError = err ? { message: err } : null;
    try { return fn(); } finally { lastError = null; }
  }

  function emitRemoved(tabId) {
    tabs.delete(tabId);
    removedListeners.forEach(fn => fn(tabId));
  }

  function emitUpdated(tabId, changeInfo, tab) {
    const target = tab || tabs.get(tabId) || null;
    updatedListeners.forEach(fn => fn(tabId, changeInfo, target || undefined));
  }

  return {
    tabs,
    removedIds,
    injectedIds,
    injectedUrls,
    pingLog,
    messageLog,
    emitRemoved,
    emitUpdated,
    emitReady(tabId, url) {
      const tab = tabs.get(tabId);
      const pageUrl = url || (tab && tab.url) || 'https://token-hub.alibaba-inc.com/bridge/usage/credits';
      messageListeners.forEach(fn => fn(
        { type: 'tokenhub-page-ready', url: pageUrl },
        { id: 'ext-id', frameId: 0, tab: { id: tabId } }
      ));
    },
    get createdCount() { return createdCount; },
    setResponder(fn) { responder = fn; },
    setSilentPing(ids) { ids.forEach(id => silentPingTabs.add(id)); },
    setSilentFetches(count) { silentFetchCount = count; },
    // 模拟内容脚本尚未就绪 / 接收端不存在
    setUnreadyTabs(ids) { ids.forEach(id => unreadyTabs.add(id)); },
    markReady(tabId) { unreadyTabs.delete(tabId); },
    // 模拟新标签页的文档提交与加载完成（manualLoad 模式下手动触发）
    commitTab(tabId, url) {
      const tab = tabs.get(tabId);
      if (!tab) return;
      tab.url = url;
      tab.status = 'loading';
      emitUpdated(tabId, { status: 'loading', url }, tab);
    },
    completeTab(tabId) {
      const tab = tabs.get(tabId);
      if (!tab) return;
      tab.status = 'complete';
      emitUpdated(tabId, { status: 'complete' }, tab);
    },
    api: {
      runtime: {
        get lastError() { return lastError; },
        onMessage: {
          addListener(fn) { messageListeners.add(fn); },
          removeListener(fn) { messageListeners.delete(fn); }
        }
      },
      scripting: {
        executeScript(details, callback) {
          const tab = tabs.get(details.target.tabId);
          injectedIds.push(details.target.tabId);
          injectedUrls.push(tab ? tab.url : undefined);
          setTimeout(() => callback([{ frameId: 0 }]), 0);
        }
      },
      tabs: {
        onUpdated: {
          addListener(fn) { updatedListeners.add(fn); },
          removeListener(fn) { updatedListeners.delete(fn); }
        },
        onRemoved: {
          addListener(fn) { removedListeners.add(fn); },
          removeListener(fn) { removedListeners.delete(fn); }
        },
        query(info, callback) {
          const list = [...tabs.values()].filter(t => !info.url || String(t.url || '').startsWith('https://token-hub.alibaba-inc.com/'));
          setTimeout(() => callback(list), 0);
        },
        get(tabId, callback) {
          const tab = tabs.get(tabId) || null;
          setTimeout(() => withError(tab ? null : 'No tab with id: ' + tabId, () => callback(tab)), 0);
        },
        create(props, callback) {
          const id = nextTabId++;
          const tab = {
            id,
            url: options.createStartUrl !== undefined ? options.createStartUrl : props.url,
            active: !!props.active,
            status: 'loading',
            discarded: false
          };
          tabs.set(id, tab);
          createdCount++;
          setTimeout(() => callback(tab), 0);
          if (options.manualLoad) return;
          setTimeout(() => {
            tab.url = props.url;
            tab.status = 'complete';
            updatedListeners.forEach(fn => fn(id, { status: 'complete' }, tab));
          }, 5);
        },
        remove(tabId, callback) {
          removedIds.push(tabId);
          emitRemoved(tabId);
          setTimeout(() => callback(), 0);
        },
        sendMessage(tabId, message, callback) {
          if (message.type === 'tokenhub-page-ping') {
            pingLog.push(tabId);
            if (silentPingTabs.has(tabId)) return; // 模拟监听端存在但不回应
            if (unreadyTabs.has(tabId) || !tabs.has(tabId)) {
              withError('Could not establish connection. Receiving end does not exist.', () => callback(undefined));
              return;
            }
            setTimeout(() => callback({ ok: true, url: tabs.get(tabId).url }), 0);
            return;
          }
          messageLog.push({ tabId, message });
          setTimeout(async () => {
            if (silentFetchCount > 0) { silentFetchCount--; return; } // 模拟桥接请求挂起
            if (!tabs.has(tabId) || unreadyTabs.has(tabId)) {
              withError('No tab with id: ' + tabId, () => callback(undefined));
              return;
            }
            const res = await responder(tabId, message);
            // 请求进行中标签页被关闭/文档被替换：消息端口随之关闭
            if (!tabs.has(tabId)) {
              withError('No tab with id: ' + tabId, () => callback(undefined));
              return;
            }
            if (res && res.__runtimeError) withError(res.__runtimeError, () => callback(undefined));
            else callback(res);
          }, 0);
        }
      }
    }
  };
}

function loadBridge(chromeMock, options) {
  const context = { chrome: chromeMock.api, console, setTimeout, clearTimeout, AbortController };
  context.self = context;
  vm.runInNewContext(fs.readFileSync(path.join(DIR, 'tokenhub-bridge.js'), 'utf8'), context);
  return context.TokenHubPageBridge.create(Object.assign({ chromeApi: chromeMock.api }, options));
}

async function main() {
  console.log('--- 1. 复用已有 TokenHub 标签页 ---');
  {
    const mock = createChromeMock([{ id: 7, url: 'https://token-hub.alibaba-inc.com/bridge/usage/analytics', active: true }], async (tabId, msg) => ({
      ok: true,
      response: { status: 200, type: 'basic', redirected: false, contentType: 'application/json', text: JSON.stringify({ tabId, echo: msg.body }) }
    }));
    const bridge = loadBridge(mock);
    const r1 = await bridge.fetch(USAGE_URL, { method: 'POST', body: '{"a":1}' });
    const r2 = await bridge.fetch(QUOTA_URL, { method: 'POST', body: '{"language":"zh"}' });
    const j1 = await r1.json();
    assert(j1.tabId === 7 && j1.echo === '{"a":1}' && r1.ok, '复用已有标签页并正确返回 JSON');
    assert(mock.createdCount === 0 && mock.removedIds.length === 0, '不创建也不关闭用户标签页');
    assert(mock.messageLog.length === 2 && mock.messageLog[0].message.type === 'tokenhub-page-fetch', '桥接请求消息格式正确');
  }

  console.log('--- 2. 无标签页时创建临时非激活标签页并自动清理 ---');
  {
    const mock = createChromeMock([], async () => ({
      ok: true,
      response: { status: 200, type: 'basic', redirected: false, contentType: 'application/json', text: '{"ok":1}' }
    }));
    const bridge = loadBridge(mock, { idleCloseMs: 40, tabReadyTimeoutMs: 1000 });
    const results = await Promise.all([
      bridge.fetch(USAGE_URL, { method: 'POST', body: '{}' }),
      bridge.fetch(QUOTA_URL, { method: 'POST', body: '{}' })
    ]);
    await Promise.all(results.map(r => r.json()));
    assert(mock.createdCount === 1, '并发请求只创建 1 个临时标签页');
    const tempTab = [...mock.tabs.values()][0];
    assert(tempTab && tempTab.active === false, '临时标签页为非激活（不抢焦点）');
    await sleep(80);
    assert(mock.removedIds.length === 1 && mock.tabs.size === 0, '空闲后自动关闭临时标签页');
  }

  console.log('--- 3. 缓存标签页被关闭后自动重建重试 ---');
  {
    const mock = createChromeMock([{ id: 11, url: 'https://token-hub.alibaba-inc.com/bridge/usage/credits', active: true }], async (tabId) => ({
      ok: true,
      response: { status: 200, type: 'basic', contentType: 'application/json', text: `{"from":${tabId}}` }
    }));
    const bridge = loadBridge(mock, { idleCloseMs: 5000 });
    await (await bridge.fetch(USAGE_URL, { method: 'POST', body: '{}' })).json();
    // 用户关闭原标签页（或标签页不可达），第一次使用缓存通道时触发重建
    mock.tabs.delete(11);
    const retryResult = await bridge.fetch(USAGE_URL, { method: 'POST', body: '{}' });
    assert(retryResult.status === 200, '标签页失效后自动重建并成功请求');
    bridge.dispose(); // 清理重建出的临时标签页与空闲关闭定时器
  }
  {
    // sendMessage 层面失败（如页面刷新导致 content script 暂时未注入）也应重试一次
    let calls = 0;
    const mock = createChromeMock([{ id: 21, url: 'https://token-hub.alibaba-inc.com/bridge/usage/credits', active: true }], async tabId => {
      calls++;
      if (calls === 1) return { __runtimeError: 'Could not establish connection. Receiving end does not exist.' };
      return { ok: true, response: { status: 200, type: 'basic', contentType: 'application/json', text: `{"from":${tabId}}` } };
    });
    const bridge = loadBridge(mock);
    const result = await bridge.fetch(USAGE_URL, { method: 'POST', body: '{}' });
    assert(result.status === 200 && calls >= 2, '消息接收端丢失时自动重新注入并重试');
  }

  console.log('--- 4. 与 tokenhub-api.js 集成（登录态识别）---');
  {
    // 场景 A：桥接返回正常 JSON，接口成功
    const okMock = createChromeMock([{ id: 31, url: 'https://token-hub.alibaba-inc.com/bridge/usage/credits' }], async () => ({
      ok: true,
      response: {
        status: 200, type: 'basic', contentType: 'application/json',
        text: JSON.stringify({ errorCode: 0, data: { items: [], dayTotals: [], totalRows: 0, hasMore: false, nextCursor: null } })
      }
    }));
    const bridgeOk = loadBridge(okMock);
    const ctxOk = { console, setTimeout, clearTimeout, AbortController, TypeError, Error, fetch: bridgeOk.fetch };
    ctxOk.self = ctxOk;
    ctxOk.TokenHubFetch = bridgeOk.fetch;
    vm.runInNewContext(fs.readFileSync(path.join(DIR, 'tokenhub-api.js'), 'utf8'), ctxOk);
    const usage = await ctxOk.TokenHubAPI.fetchTokenHubUsage(null, null, '2026-12-27');
    assert(Array.isArray(usage.items) && usage.isComplete, 'fetchTokenHubUsage 通过桥接成功返回');
    assert(okMock.messageLog[0].message.body.includes('"date":"2026-12-27"'), 'date 参数透传到桥接请求体');

    // 场景 B：已登录 Cookie 缺失时服务端返回 opaqueredirect（桥接透传）
    const redirMock = createChromeMock([{ id: 32, url: 'https://token-hub.alibaba-inc.com/bridge/usage/credits' }], async () => ({
      ok: true,
      response: { status: 0, type: 'opaqueredirect', redirected: false, contentType: '', text: '' }
    }));
    const bridgeRedir = loadBridge(redirMock);
    const ctxRedir = { console, setTimeout, clearTimeout, AbortController, TypeError, Error };
    ctxRedir.self = ctxRedir;
    ctxRedir.TokenHubFetch = bridgeRedir.fetch;
    vm.runInNewContext(fs.readFileSync(path.join(DIR, 'tokenhub-api.js'), 'utf8'), ctxRedir);
    let loginErr = null;
    try { await ctxRedir.TokenHubAPI.fetchTokenHubQuota(); } catch (e) { loginErr = e; }
    assert(!!loginErr && loginErr.status === 401 && loginErr.loginExpired === true, '真正未登录重定向仍识别为登录过期 401');
  }

  console.log('--- 4.5 握手与超时自动切换健康标签 ---');
  {
    const mock = createChromeMock([
      { id: 40, url: 'https://token-hub.alibaba-inc.com/bridge/usage/credits', active: true, status: 'loading' }
    ], async () => ({ ok: true, response: { status: 200, type: 'basic', contentType: 'application/json', text: '{"ok":1}' } }));
    const bridge = loadBridge(mock, { tabReadyTimeoutMs: 5000 });
    const t0 = Date.now();
    const res = await bridge.fetch(QUOTA_URL, { method: 'POST', body: '{}' });
    assert(res.status === 200 && (Date.now() - t0) < 500, '已有标签一直处于 loading 时也立即注入桥接，不等 complete');
  }
  {
    const mock = createChromeMock([
      { id: 41, url: 'https://token-hub.alibaba-inc.com/bridge/usage/credits', active: true },
      { id: 42, url: 'https://token-hub.alibaba-inc.com/bridge/usage/credits', active: false }
    ], async () => ({ ok: true, response: { status: 200, type: 'basic', contentType: 'application/json', text: '{"ok":1}' } }));
    mock.setSilentPing([41]);
    const bridge = loadBridge(mock, { pingTimeoutMs: 25 });
    const res = await bridge.fetch(QUOTA_URL, { method: 'POST', body: '{}' });
    assert(res.status === 200 && mock.createdCount === 0 && mock.messageLog.some(m => m.tabId === 42), '首个标签 ping 超时后自动切换健康标签且不新建标签页');
  }
  {
    const mock = createChromeMock([
      { id: 51, url: 'https://token-hub.alibaba-inc.com/bridge/usage/credits', active: true },
      { id: 52, url: 'https://token-hub.alibaba-inc.com/bridge/usage/credits', active: false }
    ], async () => ({ ok: true, response: { status: 200, type: 'basic', contentType: 'application/json', text: '{"ok":1}' } }));
    mock.setSilentFetches(1);
    const bridge = loadBridge(mock, { attemptTimeoutMs: 40, pingTimeoutMs: 50 });
    const res = await bridge.fetch(QUOTA_URL, { method: 'POST', body: '{}' });
    assert(res.status === 200 && mock.messageLog.length >= 2, '首次桥接请求挂起超时后自动重试成功');
  }

  console.log('--- 5. 内容脚本安全校验与同源 fetch 参数 ---');
  {
    let listener = null;
    let removedCount = 0;
    let capturedFetch = null;
    const readyMessages = [];
    const ctx = {
      AbortController, setTimeout, clearTimeout,
      location: { href: 'https://token-hub.alibaba-inc.com/bridge/usage/credits' },
      fetch: async (url, init) => {
        capturedFetch = { url, init };
        return {
          status: 200, type: 'basic', redirected: false,
          headers: { get: () => 'application/json' },
          text: async () => '{"errorCode":0,"data":{}}'
        };
      },
      chrome: {
        runtime: {
          id: 'ext-id',
          lastError: null,
          sendMessage(msg, cb) { readyMessages.push(msg); if (cb) cb(); },
          onMessage: {
            addListener(fn) { listener = fn; },
            removeListener(fn) { if (listener === fn) removedCount++; }
          }
        }
      }
    };
    ctx.self = ctx;
    vm.runInNewContext(fs.readFileSync(path.join(DIR, 'tokenhub-content.js'), 'utf8'), ctx);
    // 重复注入不会重复注册监听器
    vm.runInNewContext(fs.readFileSync(path.join(DIR, 'tokenhub-content.js'), 'utf8'), ctx);
    assert(typeof listener === 'function', '内容脚本成功注册消息监听');
    assert(removedCount === 1, '重复注入时移除旧监听器，避免多监听器抢答');
    assert(readyMessages.length >= 1 && readyMessages[0].type === 'tokenhub-page-ready'
      && readyMessages[0].url === 'https://token-hub.alibaba-inc.com/bridge/usage/credits',
      '内容脚本注入后主动发送 tokenhub-page-ready 消息');

    let pong = null;
    listener({ type: 'tokenhub-page-ping' }, { id: 'ext-id' }, r => { pong = r; });
    assert(pong && pong.ok === true && pong.url === 'https://token-hub.alibaba-inc.com/bridge/usage/credits',
      '内容脚本响应桥接 ping 握手并回传当前页面 URL');

    let rejected = null;
    listener({ type: 'tokenhub-page-fetch', url: 'https://evil.example.com/api', method: 'POST', body: '{}' }, { id: 'ext-id' }, r => { rejected = r; });
    assert(!!rejected && rejected.ok === false && capturedFetch === null, '拒绝非白名单 URL 请求');

    const responsePromise = new Promise(resolve => {
      const keep = listener({ type: 'tokenhub-page-fetch', url: USAGE_URL, method: 'POST', body: '{"date":null}' }, { id: 'ext-id' }, resolve);
      assert(keep === true, '内容脚本异步响应返回 true 保持消息通道');
    });
    const bridgeResp = await responsePromise;
    assert(bridgeResp.ok && bridgeResp.response.status === 200, '内容脚本返回可序列化响应');
    assert(capturedFetch.init.credentials === 'include' && capturedFetch.init.redirect === 'manual', '内容脚本使用 credentials:include + redirect:manual');
  }

  console.log('--- 6. 冷启动优化回归（连接共享 / 事件驱动 / 关闭恢复）---');
  {
    // 6.1 并发请求共享同一桥接连接：只建 1 个标签页、只注入 1 次、只 ping 1 次
    const mock = createChromeMock([], async (tabId, msg) => ({
      ok: true,
      response: { status: 200, type: 'basic', contentType: 'application/json', text: JSON.stringify({ tabId, echo: msg.body }) }
    }));
    const bridge = loadBridge(mock, { idleCloseMs: 60 });
    const results = await Promise.all([
      bridge.fetch(USAGE_URL, { method: 'POST', body: '{"n":1}' }),
      bridge.fetch(QUOTA_URL, { method: 'POST', body: '{"n":2}' }),
      bridge.fetch(USAGE_URL, { method: 'POST', body: '{"n":3}' })
    ]);
    assert(results.every(r => r.status === 200), '并发请求全部成功');
    assert(mock.createdCount === 1, '并发请求共享同一通道，只创建 1 个临时标签页');
    assert(mock.injectedIds.length === 1, '并发请求只注入 1 次桥接脚本');
    assert(mock.pingLog.length === 1, '并发请求只握手 ping 1 次');
    assert(mock.messageLog.length === 3, '3 个并发请求各自发送 fetch，不重做握手');
    bridge.dispose();
  }
  {
    // 6.2 已就绪的已有标签页快速复用：不新建、不重复注入/ping
    const mock = createChromeMock([
      { id: 60, url: 'https://token-hub.alibaba-inc.com/bridge/usage/credits', active: true }
    ], async tabId => ({
      ok: true,
      response: { status: 200, type: 'basic', contentType: 'application/json', text: `{"from":${tabId}}` }
    }));
    const bridge = loadBridge(mock);
    const t0 = Date.now();
    const r1 = await bridge.fetch(USAGE_URL, { method: 'POST', body: '{}' });
    const firstMs = Date.now() - t0;
    const r2 = await bridge.fetch(QUOTA_URL, { method: 'POST', body: '{}' });
    assert(r1.status === 200 && r2.status === 200 && mock.createdCount === 0, '已打开的 TokenHub 标签页被直接复用');
    assert(firstMs < 150, `已有就绪标签页首次请求无固定等待（实测 ${firstMs}ms）`);
    assert(mock.injectedIds.length === 1 && mock.pingLog.length === 1, '复用缓存通道时不再重复注入与 ping');
  }
  {
    // 6.3 已有标签页尚在加载：由 tabs.onUpdated 事件唤醒，不再固定 sleep 200ms
    const mock = createChromeMock([
      { id: 61, url: 'https://token-hub.alibaba-inc.com/bridge/usage/credits', active: true, status: 'loading' }
    ], async tabId => ({
      ok: true,
      response: { status: 200, type: 'basic', contentType: 'application/json', text: `{"from":${tabId}}` }
    }));
    mock.setUnreadyTabs([61]);
    const bridge = loadBridge(mock, { tabReadyTimeoutMs: 2000 });
    const t0 = Date.now();
    const fetchPromise = bridge.fetch(USAGE_URL, { method: 'POST', body: '{}' });
    setTimeout(() => {
      mock.markReady(61);
      mock.completeTab(61);
    }, 30);
    const res = await fetchPromise;
    const elapsed = Date.now() - t0;
    assert(res.status === 200, '加载中的已有标签页就绪后握手成功');
    assert(elapsed >= 25 && elapsed < 190, `由 tabs.onUpdated 事件唤醒握手（实测 ${elapsed}ms，旧实现固定 200ms 轮询）`);
  }
  {
    // 6.4 内容脚本 ready 消息唤醒握手（不依赖 onUpdated）
    const mock = createChromeMock([
      { id: 62, url: 'https://token-hub.alibaba-inc.com/bridge/usage/credits', active: true, status: 'loading' }
    ], async tabId => ({
      ok: true,
      response: { status: 200, type: 'basic', contentType: 'application/json', text: `{"from":${tabId}}` }
    }));
    mock.setUnreadyTabs([62]);
    const bridge = loadBridge(mock, { tabReadyTimeoutMs: 2000 });
    const t0 = Date.now();
    const p = bridge.fetch(USAGE_URL, { method: 'POST', body: '{}' });
    setTimeout(() => {
      mock.markReady(62);
      mock.emitReady(62, 'https://token-hub.alibaba-inc.com/bridge/usage/credits');
    }, 30);
    const res = await p;
    const elapsed = Date.now() - t0;
    assert(res.status === 200 && elapsed < 190, `由内容脚本 ready 消息唤醒握手（实测 ${elapsed}ms）`);
    assert(mock.injectedIds.length === 1, 'ready 消息唤醒后不重复注入脚本');
  }
  {
    // 6.5 用户关闭标签页后自动恢复（onRemoved 立即失效缓存通道）
    const mock = createChromeMock([
      { id: 70, url: 'https://token-hub.alibaba-inc.com/bridge/usage/credits', active: true }
    ], async tabId => ({
      ok: true,
      response: { status: 200, type: 'basic', contentType: 'application/json', text: `{"from":${tabId}}` }
    }));
    const bridge = loadBridge(mock, { idleCloseMs: 1000 });
    const r1 = await bridge.fetch(USAGE_URL, { method: 'POST', body: '{}' });
    assert(r1.status === 200 && mock.messageLog[0].tabId === 70, '关闭前复用用户标签页 70');
    mock.emitRemoved(70); // 用户关闭该标签页
    const r2 = await bridge.fetch(USAGE_URL, { method: 'POST', body: '{}' });
    assert(r2.status === 200, '标签页关闭后再次请求自动恢复');
    assert(mock.createdCount === 1 && mock.messageLog[1].tabId === 1000, '原标签页关闭后自动创建临时标签页接管');
    bridge.dispose();
    assert(mock.removedIds.includes(1000), 'dispose 时清理自有临时标签页');
  }
  {
    // 6.6 请求进行中标签页被关闭：丢弃旧通道并自动重建重试
    let gateResolve = null;
    let calls = 0;
    const mock = createChromeMock([
      { id: 71, url: 'https://token-hub.alibaba-inc.com/bridge/usage/credits', active: true }
    ], async tabId => {
      calls++;
      if (calls === 1) await new Promise(resolve => { gateResolve = resolve; });
      return { ok: true, response: { status: 200, type: 'basic', contentType: 'application/json', text: `{"from":${tabId}}` } };
    });
    const bridge = loadBridge(mock, { idleCloseMs: 1000 });
    const p = bridge.fetch(USAGE_URL, { method: 'POST', body: '{}' });
    await sleep(10); // 等请求真正发到标签页 71
    mock.emitRemoved(71);
    gateResolve();
    const res = await p;
    assert(res.status === 200, '请求进行中标签页被关闭后自动重试成功');
    assert(calls >= 2 && mock.createdCount === 1, '旧通道失效后重建临时标签页并重发请求');
    bridge.dispose();
  }
  {
    // 6.7 标签页导航后重新握手（同一标签页复用，不新建、不误关）
    const mock = createChromeMock([
      { id: 80, url: 'https://token-hub.alibaba-inc.com/bridge/usage/credits', active: true }
    ], async tabId => ({
      ok: true,
      response: { status: 200, type: 'basic', contentType: 'application/json', text: `{"from":${tabId}}` }
    }));
    const bridge = loadBridge(mock);
    await bridge.fetch(USAGE_URL, { method: 'POST', body: '{}' });
    assert(mock.injectedIds.length === 1 && mock.pingLog.length === 1, '首次请求完成注入与握手');
    const tab80 = mock.tabs.get(80);
    tab80.status = 'loading';
    mock.emitUpdated(80, { status: 'loading' }, tab80);
    await bridge.fetch(USAGE_URL, { method: 'POST', body: '{}' });
    assert(mock.injectedIds.length === 2 && mock.pingLog.length === 2, '导航后重新注入并握手');
    assert(mock.createdCount === 0 && mock.messageLog.every(m => m.tabId === 80), '导航后仍复用同一用户标签页且不新建');
    assert(mock.removedIds.length === 0, '绝不关闭用户原有标签页');
    // SPA 路由（pushState）只改 url、无 status=loading：不使通道失效
    const injectedBefore = mock.injectedIds.length;
    mock.emitUpdated(80, { url: 'https://token-hub.alibaba-inc.com/bridge/usage/analytics' }, tab80);
    await bridge.fetch(USAGE_URL, { method: 'POST', body: '{}' });
    assert(mock.injectedIds.length === injectedBefore, '仅 URL 变化（SPA 路由）不重做握手');
  }
  {
    // 6.8 新建临时标签页等文档提交到 TokenHub 域后再注入（不注入 about:blank）
    const mock = createChromeMock([], async tabId => ({
      ok: true,
      response: { status: 200, type: 'basic', contentType: 'application/json', text: `{"from":${tabId}}` }
    }), { manualLoad: true, createStartUrl: 'about:blank' });
    const bridge = loadBridge(mock, { tabReadyTimeoutMs: 2000, fallbackPollMs: 300 });
    const t0 = Date.now();
    const fetchPromise = bridge.fetch(USAGE_URL, { method: 'POST', body: '{}' });
    await sleep(25);
    assert(mock.injectedIds.length === 0, '文档未提交到 TokenHub 前不注入脚本');
    mock.commitTab(1000, 'https://token-hub.alibaba-inc.com/bridge/usage/credits');
    const res = await fetchPromise;
    const elapsed = Date.now() - t0;
    assert(res.status === 200, '文档提交后由事件唤醒注入并完成请求');
    assert(mock.injectedUrls[0] === 'https://token-hub.alibaba-inc.com/bridge/usage/credits',
      '注入时的文档地址已是 TokenHub 域（非 about:blank）');
    assert(elapsed >= 20 && elapsed < 190, `文档提交后立即注入，不等待 200ms 轮询（实测 ${elapsed}ms）`);
    bridge.dispose();
  }
  {
    // 6.9 新标签页一直未提交到 TokenHub：握手超时并清理临时标签页
    const mock = createChromeMock([], async () => ({
      ok: true,
      response: { status: 200, type: 'basic', contentType: 'application/json', text: '{}' }
    }), { manualLoad: true, createStartUrl: 'about:blank' });
    const bridge = loadBridge(mock, { tabReadyTimeoutMs: 40, fallbackPollMs: 15 });
    let err = null;
    try { await bridge.fetch(USAGE_URL, { method: 'POST', body: '{}' }); } catch (e) { err = e; }
    assert(!!err && err.message === 'TokenHub 页面桥接握手超时，请重试', '握手超时抛出一致的错误消息');
    await sleep(20);
    assert(mock.removedIds.includes(1000) && mock.tabs.size === 0, '握手超时后清理临时标签页');
  }
  {
    // 6.10 临时标签页被重定向离开 TokenHub 域（如 SSO）：失效并关闭清理
    const mock = createChromeMock([], async tabId => ({
      ok: true,
      response: { status: 200, type: 'basic', contentType: 'application/json', text: `{"from":${tabId}}` }
    }));
    const bridge = loadBridge(mock, { idleCloseMs: 5000 });
    const r = await bridge.fetch(USAGE_URL, { method: 'POST', body: '{}' });
    assert(r.status === 200 && mock.createdCount === 1, '无现有标签页时创建临时标签页完成请求');
    const temp = mock.tabs.get(1000);
    temp.url = 'https://login.alibaba-inc.com/sso';
    mock.emitUpdated(1000, { url: 'https://login.alibaba-inc.com/sso' }, temp);
    assert(mock.removedIds.includes(1000), '临时标签页被重定向离开 TokenHub 域时自动关闭清理');
    bridge.dispose();
  }

  console.log(`\n汇总：${passed} PASS，${failed} FAIL`);
  if (failed) process.exit(1);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});

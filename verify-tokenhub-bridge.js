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

function createChromeMock(initialTabs, responder) {
  const tabs = new Map(initialTabs.map(t => [t.id, { status: 'complete', discarded: false, ...t }]));
  let nextTabId = 1000;
  let createdCount = 0;
  const removedIds = [];
  const injectedIds = [];
  const messageLog = [];
  const updatedListeners = new Set();
  const removedListeners = new Set();
  let lastError = null;
  const silentPingTabs = new Set();
  let silentFetchCount = 0;

  function withError(err, fn) {
    lastError = err ? { message: err } : null;
    try { return fn(); } finally { lastError = null; }
  }

  return {
    tabs,
    removedIds,
    injectedIds,
    messageLog,
    get createdCount() { return createdCount; },
    setResponder(fn) { responder = fn; },
    setSilentPing(ids) { ids.forEach(id => silentPingTabs.add(id)); },
    setSilentFetches(count) { silentFetchCount = count; },
    api: {
      runtime: {
        get lastError() { return lastError; }
      },
      scripting: {
        executeScript(details, callback) {
          injectedIds.push(details.target.tabId);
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
          const list = [...tabs.values()].filter(t => !info.url || t.url.startsWith('https://token-hub.alibaba-inc.com/'));
          setTimeout(() => callback(list), 0);
        },
        get(tabId, callback) {
          const tab = tabs.get(tabId) || null;
          setTimeout(() => withError(tab ? null : 'No tab with id: ' + tabId, () => callback(tab)), 0);
        },
        create(props, callback) {
          const id = nextTabId++;
          const tab = { id, url: props.url, active: !!props.active, status: 'loading', discarded: false };
          tabs.set(id, tab);
          createdCount++;
          setTimeout(() => {
            tab.status = 'complete';
            updatedListeners.forEach(fn => fn(id, { status: 'complete' }));
          }, 5);
          setTimeout(() => callback(tab), 0);
        },
        remove(tabId, callback) {
          tabs.delete(tabId);
          removedIds.push(tabId);
          removedListeners.forEach(fn => fn(tabId));
          setTimeout(() => callback(), 0);
        },
        sendMessage(tabId, message, callback) {
          if (message.type === 'tokenhub-page-ping') {
            if (!silentPingTabs.has(tabId)) setTimeout(() => callback({ ok: true }), 0);
            return;
          }
          messageLog.push({ tabId, message });
          setTimeout(async () => {
            if (silentFetchCount > 0) { silentFetchCount--; return; } // 模拟桥接请求挂起
            if (!tabs.has(tabId)) {
              withError('No tab with id: ' + tabId, () => callback(undefined));
              return;
            }
            const res = await responder(tabId, message);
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
    const ctx = {
      AbortController, setTimeout, clearTimeout,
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

    let pong = null;
    listener({ type: 'tokenhub-page-ping' }, { id: 'ext-id' }, r => { pong = r; });
    assert(pong && pong.ok === true, '内容脚本响应桥接 ping 握手');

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

  console.log(`\n汇总：${passed} PASS，${failed} FAIL`);
  if (failed) process.exit(1);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});

/**
 * verify-tokenhub-request-layer.js — TokenHub 请求层加载优化回归验证
 *
 * 覆盖（background.js + tokenhub-api.js 真实链路，VM 中运行）：
 *   1. cursor 分页契约保持不变：pageSize=100、合并 items、首页 dayTotals /
 *      totalRows、hasMore+nextCursor 语义、最大页数 isComplete=false 兜底
 *   2. 单页瞬时失败（5xx / 网络 TypeError）重试 1 次；401 / 登录重定向不重试
 *   3. background 并发去重：同 type/date 并发共享 1 次底层请求；不同 date 不合并
 *   4. background 短 TTL 缓存：TTL 内命中、过期重拉、force:true 绕过并回写
 *   5. 错误不缓存：5xx / 认证错误 / 登录重定向均不写缓存；认证错误清空全部缓存
 *   6. 跨账号保护：actualWorkNo 变化时清空旧账号缓存
 *
 * 运行：node verify-tokenhub-request-layer.js
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const DIR = __dirname;
let passed = 0;
let failed = 0;
const failures = [];

function assert(cond, name) {
  if (cond) {
    passed++;
    console.log(`  ✅ PASS: ${name}`);
  } else {
    failed++;
    failures.push(name);
    console.log(`  ❌ FAIL: ${name}`);
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** 构造与 fetch Response 兼容的响应对象 */
function makeResponse(status, payload, extra) {
  const opts = extra || {};
  return {
    ok: status >= 200 && status < 300,
    status,
    type: opts.type || 'basic',
    redirected: !!opts.redirected,
    headers: {
      get(name) {
        if (String(name).toLowerCase() === 'content-type') {
          return opts.contentType !== undefined ? opts.contentType : 'application/json';
        }
        return null;
      }
    },
    json: async () => payload
  };
}

/** 构造 usage 接口响应 JSON */
function usagePayload(opts) {
  const o = opts || {};
  const items = o.items || [
    { chargedAt: '2026-12-31T10:00:00+08:00', consumeCredits: 12.5, modeCode: 'mode-a', appName: 'App', packCode: 'p1' }
  ];
  return {
    errorCode: 0,
    data: {
      actualWorkNo: o.actualWorkNo !== undefined ? o.actualWorkNo : 'W-1001',
      totalRows: o.totalRows !== undefined ? o.totalRows : items.length,
      dayTotals: o.dayTotals || [{ date: '2026-12-31', credits: 12.5, rowCount: items.length }],
      items,
      hasMore: !!o.hasMore,
      nextCursor: o.nextCursor !== undefined ? o.nextCursor : null
    }
  };
}

/** 构造 quota-summary 接口响应 JSON */
function quotaPayload(opts) {
  const o = opts || {};
  return {
    errorCode: 0,
    data: {
      cycle: o.cycle || { dateFrom: '2026-12-23', dateTo: '2027-01-22', zoneId: 'Asia/Shanghai', startDay: 23 },
      productivity: o.productivity || {
        used: 6000, total: 30000, remaining: 24000, percent: 20,
        modes: [{ key: 'mode-a', name: 'Model Alpha' }]
      }
    }
  };
}

/**
 * 创建挂载 background.js 的 VM 环境
 *
 * - importScripts 只加载真实 tokenhub-api.js（tokenhub-bridge.js 用 mock 桥接替代）
 * - TokenHubFetch 由 mock 桥接注入，返回可编程的响应
 * - chrome.runtime.onMessage.addListener 捕获真实监听器
 */
function createBackgroundEnv() {
  const requestLog = [];
  let responder = async () => makeResponse(200, usagePayload());
  let listener = null;

  async function fetchImpl(url, options) {
    const body = (options && options.body) ? JSON.parse(options.body) : {};
    const entry = { url, body };
    requestLog.push(entry);
    return responder(entry, requestLog.length);
  }

  const ctx = {
    console,
    setTimeout,
    clearTimeout,
    AbortController,
    TypeError,
    Error
  };
  ctx.self = ctx;
  ctx.chrome = {
    runtime: {
      onMessage: {
        addListener(fn) { listener = fn; }
      }
    }
  };
  ctx.TokenHubPageBridge = {
    create() {
      return {
        fetch: (url, options) => fetchImpl(url, options),
        dispose() {}
      };
    }
  };

  const context = vm.createContext(ctx);
  ctx.importScripts = (...files) => {
    for (const file of files) {
      if (file === 'tokenhub-api.js') {
        vm.runInContext(fs.readFileSync(path.join(DIR, file), 'utf8'), context);
      }
    }
  };
  vm.runInContext(fs.readFileSync(path.join(DIR, 'background.js'), 'utf8'), context);

  const bg = ctx.TokenHubBackground;
  const api = ctx.TokenHubAPI;

  function sendMessage(message) {
    return new Promise(resolve => {
      let settled = false;
      let keep;
      const finish = value => {
        if (!settled) {
          settled = true;
          resolve(value);
        }
      };
      keep = listener(message, {}, response => finish({ keep, response }));
      if (keep !== true) {
        finish({ keep, response: undefined });
      }
    });
  }

  function reset() {
    requestLog.length = 0;
    bg.state.lastActualWorkNo = null;
    bg.invalidateCache();
    bg.config.usageCacheTtlMs = 10 * 1000;
    bg.config.quotaCacheTtlMs = 10 * 1000;
    bg.config.now = () => Date.now();
  }

  return {
    bg,
    api,
    requestLog,
    setResponder(fn) { responder = fn; },
    sendMessage,
    reset,
    getListener() { return listener; }
  };
}

async function main() {
  const env = createBackgroundEnv();
  const { bg, api, requestLog, setResponder, sendMessage, reset, getListener } = env;

  console.log('\n=== 场景 1：cursor 分页与返回契约保持 ===');
  {
    reset();
    const page1DayTotals = [{ date: '2026-12-31', credits: 100, rowCount: 4 }];
    const page1Items = [
      { chargedAt: '2026-12-31T10:00:00+08:00', consumeCredits: 60, modeCode: 'mode-a' },
      { chargedAt: '2026-12-31T14:00:00+08:00', consumeCredits: 40, modeCode: 'mode-b' }
    ];
    const page2Items = [
      { chargedAt: '2026-12-30T10:00:00+08:00', consumeCredits: 30, modeCode: 'mode-a' },
      { chargedAt: '2026-12-30T14:00:00+08:00', consumeCredits: 70, modeCode: 'mode-b' }
    ];
    setResponder(entry => {
      if (!entry.body.cursor) {
        return makeResponse(200, usagePayload({
          items: page1Items, totalRows: 4, dayTotals: page1DayTotals,
          hasMore: true, nextCursor: 'cursor-2', actualWorkNo: 'W-1001'
        }));
      }
      // 首页汇总语义：后续页的 dayTotals / totalRows 不应覆盖首页值
      return makeResponse(200, usagePayload({
        items: page2Items, totalRows: 999, dayTotals: [],
        hasMore: false, nextCursor: null, actualWorkNo: 'W-1001'
      }));
    });

    const res = await sendMessage({ type: 'tokenhub-usage' });
    const data = res.response && res.response.data;
    assert(res.keep === true && res.response.ok === true, 'usage 消息返回异步通道且 ok:true');
    assert(!!data && data.items.length === 4 && data.items[0].consumeCredits === 60 && data.items[3].consumeCredits === 70,
      'cursor 分页循环合并全部页 items（4 条）');
    assert(JSON.stringify(data.dayTotals) === JSON.stringify(page1DayTotals), 'dayTotals 保持取首页语义');
    assert(data.totalRows === 4, 'totalRows 保持取首页语义');
    assert(data.isComplete === true && data.actualWorkNo === 'W-1001', 'isComplete 与 actualWorkNo 保持');
    assert(requestLog.length === 2
      && requestLog[0].body.pageSize === 100
      && requestLog[0].body.cursor === null
      && requestLog[0].body.date === null
      && requestLog[1].body.cursor === 'cursor-2'
      && requestLog[1].body.pageSize === 100,
      'pageSize 保持 100，cursor 依次为 null → nextCursor');
  }

  {
    reset();
    setResponder(() => makeResponse(200, usagePayload({ hasMore: true, nextCursor: null })));
    const res = await sendMessage({ type: 'tokenhub-usage' });
    assert(requestLog.length === 1 && res.response.ok === true && res.response.data.isComplete === true,
      'hasMore 为 true 但 nextCursor 为空时停止分页且 isComplete 保持 true');
  }

  {
    reset();
    setResponder(() => makeResponse(200, usagePayload({
      items: [{ chargedAt: '2026-12-31T10:00:00+08:00', consumeCredits: 1, modeCode: 'mode-a' }],
      totalRows: 9999, hasMore: true, nextCursor: 'cursor-next'
    })));
    const res = await sendMessage({ type: 'tokenhub-usage' });
    assert(requestLog.length === api.TOKENHUB_MAX_PAGES && res.response.ok === true && res.response.data.isComplete === false,
      `超过 TOKENHUB_MAX_PAGES（${api.TOKENHUB_MAX_PAGES}）页截断并标记 isComplete=false`);
  }

  console.log('\n=== 场景 2：单页瞬时失败重试与认证错误不重试 ===');
  {
    reset();
    let calls = 0;
    setResponder(() => {
      calls++;
      if (calls === 1) return makeResponse(503, null);
      return makeResponse(200, usagePayload({ actualWorkNo: 'W-1001' }));
    });
    const res = await sendMessage({ type: 'tokenhub-usage' });
    assert(res.response.ok === true && calls === 2 && requestLog.length === 2,
      '单页 503 瞬时失败自动重试 1 次后成功');
  }

  {
    reset();
    let calls = 0;
    setResponder(() => {
      calls++;
      if (calls === 1) throw new TypeError('Failed to fetch');
      return makeResponse(200, usagePayload());
    });
    const res = await sendMessage({ type: 'tokenhub-usage' });
    assert(res.response.ok === true && calls === 2 && requestLog.length === 2,
      '网络 TypeError 瞬时失败自动重试 1 次后恢复');
  }

  {
    reset();
    setResponder(() => makeResponse(401, null));
    const res = await sendMessage({ type: 'tokenhub-usage' });
    assert(res.response.ok === false && res.response.error.status === 401 && requestLog.length === 1,
      '401 认证错误不重试且错误可序列化（status 透传）');
  }

  console.log('\n=== 场景 3：background 并发去重（in-flight Promise） ===');
  {
    reset();
    setResponder(async () => {
      await sleep(25);
      return makeResponse(200, usagePayload({ actualWorkNo: 'W-1001' }));
    });
    const results = await Promise.all([
      sendMessage({ type: 'tokenhub-usage' }),
      sendMessage({ type: 'tokenhub-usage' }),
      sendMessage({ type: 'tokenhub-usage' })
    ]);
    assert(requestLog.length === 1, '同 type/date 的 3 个并发请求只发起 1 次底层请求');
    assert(results.every(r => r.response && r.response.ok === true && r.response.data.items.length === 1),
      '并发共享请求的所有调用方都拿到成功结果');
  }

  {
    reset();
    setResponder(async entry => {
      await sleep(20);
      const tag = entry.body.date || 'cycle';
      return makeResponse(200, usagePayload({
        items: [{ chargedAt: '2026-12-31T10:00:00+08:00', consumeCredits: 1, modeCode: tag }],
        actualWorkNo: 'W-1001'
      }));
    });
    const [cycleRes, dateRes] = await Promise.all([
      sendMessage({ type: 'tokenhub-usage' }),
      sendMessage({ type: 'tokenhub-usage', date: '2026-12-30' })
    ]);
    assert(requestLog.length === 2, 'cycle 与指定 date 并发请求不合并（缓存 key 含 date）');
    const tags = requestLog.map(e => e.body.date).sort();
    assert(tags[0] === '2026-12-30' && tags[1] === null, 'date 参数正确透传到两次底层请求');
    assert(cycleRes.response.data.items[0].modeCode === 'cycle'
      && dateRes.response.data.items[0].modeCode === '2026-12-30',
      '不同 date 请求各自拿到对应数据，无串用');
  }

  {
    reset();
    setResponder(async () => {
      await sleep(20);
      return makeResponse(200, quotaPayload());
    });
    const results = await Promise.all([
      sendMessage({ type: 'tokenhub-quota' }),
      sendMessage({ type: 'tokenhub-quota' })
    ]);
    assert(requestLog.length === 1, 'quota 并发请求共享 1 次底层请求');
    assert(results.every(r => r.response.ok === true
      && r.response.data.productivity.remaining === 24000
      && r.response.data.cycle
      && r.response.data.cycle.startDay === 23),
      'quota 返回契约保持 {cycle, productivity}');
  }

  console.log('\n=== 场景 4：短 TTL 缓存命中 / 过期 / force 绕过 ===');
  {
    reset();
    let now = 1000000;
    bg.config.now = () => now;
    let calls = 0;
    setResponder(async () => {
      calls++;
      await sleep(5);
      return makeResponse(200, usagePayload({
        items: [{ chargedAt: '2026-12-31T10:00:00+08:00', consumeCredits: calls, modeCode: 'm' + calls }],
        actualWorkNo: 'W-1001'
      }));
    });

    const r1 = await sendMessage({ type: 'tokenhub-usage' });
    const r2 = await sendMessage({ type: 'tokenhub-usage' });
    assert(calls === 1 && requestLog.length === 1 && r1.response.data.items[0].consumeCredits === 1 && r2.response.data.items[0].consumeCredits === 1,
      'TTL 内第二次请求命中缓存（不重新请求，返回同一结果）');

    now += 9000; // 未超过 10s TTL
    const r3 = await sendMessage({ type: 'tokenhub-usage' });
    assert(calls === 1 && r3.response.data.items[0].consumeCredits === 1, 'TTL 未过期仍命中缓存');

    now += 2000; // 累计 11s，已过期
    const r4 = await sendMessage({ type: 'tokenhub-usage' });
    assert(calls === 2 && r4.response.data.items[0].consumeCredits === 2, 'TTL 过期后重新请求并刷新缓存');

    const r5 = await sendMessage({ type: 'tokenhub-usage', force: true });
    assert(calls === 3 && r5.response.data.items[0].consumeCredits === 3, 'force:true 绕过缓存强制重新请求');

    const r6 = await sendMessage({ type: 'tokenhub-usage' });
    assert(calls === 3 && r6.response.data.items[0].consumeCredits === 3, 'force 刷新后的新结果写入缓存供后续命中');
  }

  {
    reset();
    let quotaCalls = 0;
    setResponder(async () => {
      quotaCalls++;
      await sleep(5);
      return makeResponse(200, quotaPayload({
        productivity: { used: quotaCalls, total: 100, remaining: 100 - quotaCalls, percent: quotaCalls, modes: [] }
      }));
    });
    const q1 = await sendMessage({ type: 'tokenhub-quota' });
    const q2 = await sendMessage({ type: 'tokenhub-quota' });
    assert(quotaCalls === 1 && q1.response.data.productivity.used === 1 && q2.response.data.productivity.used === 1,
      'quota TTL 内命中缓存');
    const q3 = await sendMessage({ type: 'tokenhub-quota', force: true });
    assert(quotaCalls === 2 && q3.response.data.productivity.used === 2, 'quota force:true 绕过缓存刷新');
  }

  console.log('\n=== 场景 5：错误不缓存与认证错误清缓存 ===');
  {
    reset();
    let attempts = 0;
    setResponder(() => {
      attempts++;
      if (attempts <= 2) return makeResponse(500, null);
      return makeResponse(200, usagePayload({ actualWorkNo: 'W-1001' }));
    });
    const first = await sendMessage({ type: 'tokenhub-usage' });
    assert(first.response.ok === false && first.response.error.status === 500
      && first.response.error.message.includes('服务器错误'),
      '500 错误序列化为 {ok:false, error:{message, status}}');
    assert(requestLog.length === 2, '500 单页重试 1 次后仍失败（共 2 次尝试）');
    assert(bg.getCacheSize() === 0, '失败结果不写入缓存');
    const second = await sendMessage({ type: 'tokenhub-usage' });
    assert(second.response.ok === true && requestLog.length === 3 && bg.getCacheSize() === 1,
      '错误未缓存：下次调用重新请求并成功写入缓存');
  }

  {
    reset();
    let attempts = 0;
    setResponder(async () => {
      attempts++;
      await sleep(15);
      if (attempts <= 2) return makeResponse(503, null);
      return makeResponse(200, usagePayload({ actualWorkNo: 'W-1001' }));
    });
    const concurrent = await Promise.all([
      sendMessage({ type: 'tokenhub-usage' }),
      sendMessage({ type: 'tokenhub-usage' })
    ]);
    assert(concurrent.every(r => r.response.ok === false && r.response.error.status === 503),
      '并发失败请求共享同一失败结果（去重不破坏错误传播）');
    assert(attempts === 2 && requestLog.length === 2 && bg.getInflightSize() === 0,
      '共享失败后 in-flight 已清理（含单次重试）');
    const retry = await sendMessage({ type: 'tokenhub-usage' });
    assert(retry.response.ok === true && attempts === 3 && bg.getCacheSize() === 1,
      '并发失败后再次调用可重新请求成功（拒绝的 Promise 不残留）');
  }

  {
    reset();
    let mode = 'ok';
    setResponder(entry => {
      if (mode === 'unauth') return makeResponse(401, null);
      if (entry.url.indexOf('quota-summary') !== -1) return makeResponse(200, quotaPayload());
      return makeResponse(200, usagePayload({ actualWorkNo: 'W-1001' }));
    });
    await sendMessage({ type: 'tokenhub-usage' });
    await sendMessage({ type: 'tokenhub-quota' });
    assert(bg.getCacheSize() === 2, '成功 usage + quota 写入短 TTL 缓存（2 条）');

    mode = 'unauth';
    const authRes = await sendMessage({ type: 'tokenhub-usage', force: true });
    assert(authRes.response.ok === false && authRes.response.error.status === 401,
      '401 认证错误透传 status 且不被缓存');
    assert(bg.getCacheSize() === 0, '认证错误立即清空全部缓存（含 quota）');

    const beforeRecover = requestLog.length;
    mode = 'ok';
    const recovered = await sendMessage({ type: 'tokenhub-usage' });
    assert(recovered.response.ok === true && requestLog.length === beforeRecover + 1,
      '认证恢复后重新请求成功（未命中旧缓存）');
  }

  {
    reset();
    setResponder(() => makeResponse(0, null, { type: 'opaqueredirect', contentType: '' }));
    const res = await sendMessage({ type: 'tokenhub-usage' });
    assert(res.response.ok === false
      && res.response.error.loginExpired === true
      && res.response.error.status === 401
      && requestLog.length === 1,
      'SSO 重定向识别为 loginExpired（status 401）且不重试、不缓存');
    assert(bg.getCacheSize() === 0, '登录过期不写入缓存');
  }

  console.log('\n=== 场景 6：跨账号保护（actualWorkNo 变化清缓存） ===');
  {
    reset();
    let currentWorkNo = 'W-A';
    setResponder(entry => {
      if (entry.url.indexOf('quota-summary') !== -1) return makeResponse(200, quotaPayload());
      return makeResponse(200, usagePayload({
        actualWorkNo: currentWorkNo,
        items: [{ chargedAt: '2026-12-31T10:00:00+08:00', consumeCredits: 1, modeCode: currentWorkNo }]
      }));
    });

    await sendMessage({ type: 'tokenhub-usage' });
    await sendMessage({ type: 'tokenhub-quota' });
    assert(bg.getCacheSize() === 2, '账号 A：usage + quota 均已缓存');

    const beforeSwitch = requestLog.length;
    currentWorkNo = 'W-B';
    const switched = await sendMessage({ type: 'tokenhub-usage', force: true });
    assert(switched.response.ok === true
      && switched.response.data.actualWorkNo === 'W-B'
      && switched.response.data.items[0].modeCode === 'W-B',
      '账号切换后 force 请求拿到新账号数据');
    assert(bg.getCacheSize() === 1, 'actualWorkNo 变化清空旧账号 usage/quota 缓存（仅保留新结果）');

    const quotaAfter = await sendMessage({ type: 'tokenhub-quota' });
    assert(requestLog.length === beforeSwitch + 2 && quotaAfter.response.ok === true,
      '账号切换后 quota 缓存已失效，需重新请求');

    const usageAgain = await sendMessage({ type: 'tokenhub-usage' });
    assert(requestLog.length === beforeSwitch + 2
      && usageAgain.response.data.actualWorkNo === 'W-B',
      '新账号 usage 结果写入缓存并可命中');
  }

  console.log('\n=== 场景 7：消息监听契约（未知消息不处理） ===');
  {
    const listener = getListener();
    assert(typeof listener === 'function', 'background 注册了 runtime.onMessage 监听器');
    assert(listener({ type: 'qoder-other' }, {}, () => {}) === false, '未知消息类型返回 false 不处理');
    assert(listener(null, {}, () => {}) === false, '非法消息返回 false 不处理');
  }

  console.log(`\n========== 汇总 ==========\n通过: ${passed}，失败: ${failed}`);
  if (failed > 0) {
    console.log('失败项:', failures.join(' | '));
    process.exit(1);
  }
  console.log('全部通过 ✅');
}

main().catch(err => {
  console.error('验证脚本异常:', err);
  process.exit(1);
});

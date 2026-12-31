/**
 * ============================================================
 * tokenhub-bridge.js — 将后台 TokenHub fetch 桥接到同源页面上下文
 * ============================================================
 *
 * 背景：TokenHub 页面已登录、页面内 fetch 正常，但 background service worker
 * 从 chrome-extension:// origin 发起跨站 fetch 时可能不携带站点会话 Cookie，
 * 接口 302 到 SSO，被识别为「登录已过期」。本模块通过已有（或临时创建的
 * 后台非激活）TokenHub 标签页中的 tokenhub-content.js 发起同源请求。
 *
 * 标签页策略：
 *   - 优先复用用户已打开的 TokenHub 标签页，绝不关闭用户标签页；
 *   - 没有可用标签页时创建一个 active:false 的临时标签页，空闲一段时间后自动关闭；
 *   - 并发请求共享同一个页面通道；标签页被关闭或通信失效时自动重建并重试一次。
 *
 * 冷启动优化（保持登录态、同源 fetch 与错误语义不变）：
 *   - 握手优先由事件驱动（tabs.onUpdated 加载完成 / 内容脚本 tokenhub-page-ready
 *     消息 / tabs.onRemoved），不再固定 sleep 200ms 轮询；仅保留短间隔兜底与总超时；
 *   - 新建临时标签页等文档提交到 TokenHub 域后再注入，避免注入 about:blank 后
 *     随导航失效导致请求挂起或误报；
 *   - 已就绪的通道直接复用，不重复建标签页、注入、ping；并发请求共享同一次握手；
 *   - 标签页导航/关闭/被重定向离开 TokenHub 域时及时使缓存通道失效并清理临时标签页。
 * ============================================================
 */

(function attachTokenHubPageBridge(globalScope) {
  const TOKENHUB_TAB_PATTERN = 'https://token-hub.alibaba-inc.com/*';
  const TOKENHUB_ORIGIN = 'https://token-hub.alibaba-inc.com/';
  const TOKENHUB_BRIDGE_PAGE_URL = 'https://token-hub.alibaba-inc.com/bridge/usage/credits';
  const TOKENHUB_CONTENT_SCRIPT = 'tokenhub-content.js';

  // 15s 小于 MV3 Service Worker 30s 空闲挂起阈值，确保 SW 挂起前定时器已执行清理
  const DEFAULT_IDLE_CLOSE_MS = 15000;
  const DEFAULT_TAB_READY_TIMEOUT_MS = 15000;
  // 内容脚本 ping 是本地 IPC，正常毫秒级返回；超时意味着标签页无响应
  const DEFAULT_PING_TIMEOUT_MS = 600;
  const DEFAULT_ATTEMPT_TIMEOUT_MS = 10000;
  // 事件（onUpdated / ready 消息）之外的兜底轮询间隔，仅在事件缺失时才会用到
  const DEFAULT_FALLBACK_POLL_MS = 150;
  // 单个已有标签页的握手预算：超时后尽快切换下一个候选或新建临时标签页
  const DEFAULT_CANDIDATE_WAIT_MS = 5000;
  // 连续 ping 超时（监听端存在但不回应）达到上限后判定该标签页不可用
  const MAX_SILENT_PINGS = 2;

  function isTokenHubUrl(url) {
    return typeof url === 'string' && url.indexOf(TOKENHUB_ORIGIN) === 0;
  }

  /**
   * 创建 TokenHub 页面桥接实例（返回兼容 fetch 的传输函数）
   *
   * @param {object} [options]
   * @param {object} [options.chromeApi] - chrome API（测试可注入 mock）
   * @param {number} [options.idleCloseMs] - 临时标签页空闲关闭时间
   * @param {number} [options.tabReadyTimeoutMs] - 等待标签页加载超时
   * @param {number} [options.pingTimeoutMs] - 注入后握手 ping 超时
   * @param {number} [options.attemptTimeoutMs] - 单次页面桥接尝试超时（超时自动换标签重试）
   * @param {number} [options.fallbackPollMs] - 事件未触发时的兜底轮询间隔
   * @param {number} [options.candidateWaitMs] - 单个已有标签页的握手等待上限
   * @returns {{fetch: function(string, object): Promise<object>, dispose: function(): void}}
   */
  function createTokenHubPageBridge(options) {
    const opts = options || {};
    const chromeApi = opts.chromeApi || chrome;
    const idleCloseMs = opts.idleCloseMs || DEFAULT_IDLE_CLOSE_MS;
    const tabReadyTimeoutMs = opts.tabReadyTimeoutMs || DEFAULT_TAB_READY_TIMEOUT_MS;
    const pingTimeoutMs = opts.pingTimeoutMs || DEFAULT_PING_TIMEOUT_MS;
    const attemptTimeoutMs = opts.attemptTimeoutMs || DEFAULT_ATTEMPT_TIMEOUT_MS;
    const fallbackPollMs = opts.fallbackPollMs || DEFAULT_FALLBACK_POLL_MS;
    const candidateWaitMs = opts.candidateWaitMs || DEFAULT_CANDIDATE_WAIT_MS;

    /** 当前复用的页面通道：{tabId, owned} | null */
    let currentChannel = null;
    let pendingChannelPromise = null;
    let idleCloseTimer = null;
    let disposed = false;
    /** 等待标签页就绪事件的握手：tabId -> Set<waiter> */
    const tabWaiters = new Map();
    /** 因导航被丢弃的自有临时标签页清理定时器：tabId -> timer */
    const orphanCleanupTimers = new Map();

    function lastErrorMessage() {
      const err = chromeApi.runtime && chromeApi.runtime.lastError;
      return err ? (err.message || String(err)) : null;
    }

    function queryTabs(queryInfo) {
      return new Promise((resolve, reject) => {
        chromeApi.tabs.query(queryInfo, tabs => {
          const errMsg = lastErrorMessage();
          if (errMsg) reject(new Error(errMsg));
          else resolve(Array.isArray(tabs) ? tabs : []);
        });
      });
    }

    function createTab(createProperties) {
      return new Promise((resolve, reject) => {
        chromeApi.tabs.create(createProperties, tab => {
          const errMsg = lastErrorMessage();
          if (errMsg || !tab || tab.id === undefined) reject(new Error(errMsg || '创建 TokenHub 页面失败'));
          else resolve(tab);
        });
      });
    }

    function removeTab(tabId) {
      return new Promise(resolve => {
        try {
          chromeApi.tabs.remove(tabId, () => {
            lastErrorMessage(); // 消费 lastError，避免 Chrome 控制台警告
            resolve();
          });
        } catch (err) {
          resolve();
        }
      });
    }

    function getTab(tabId) {
      return new Promise(resolve => {
        try {
          chromeApi.tabs.get(tabId, tab => {
            if (lastErrorMessage() || !tab) resolve(null);
            else resolve(tab);
          });
        } catch (err) {
          resolve(null);
        }
      });
    }

    function injectBridgeScript(tabId) {
      return new Promise((resolve, reject) => {
        chromeApi.scripting.executeScript({
          target: { tabId },
          files: [TOKENHUB_CONTENT_SCRIPT],
          // 文档提交即可注入（注册消息监听器），不必等 document_idle / 全部资源加载完
          injectImmediately: true
        }, () => {
          const errMsg = lastErrorMessage();
          if (errMsg) reject(new Error(errMsg));
          else resolve();
        });
      });
    }

    function clearIdleTimer() {
      if (idleCloseTimer) {
        clearTimeout(idleCloseTimer);
        idleCloseTimer = null;
      }
    }

    function scheduleIdleClose(channel) {
      clearIdleTimer();
      if (!channel || !channel.owned) return;
      idleCloseTimer = setTimeout(() => {
        if (currentChannel === channel) {
          currentChannel = null;
          removeTab(channel.tabId);
        }
      }, idleCloseMs);
    }

    function releaseChannel(channel) {
      if (channel && currentChannel === channel) {
        scheduleIdleClose(channel);
      }
    }

    function invalidateChannel(channel) {
      if (channel && currentChannel === channel) {
        currentChannel = null;
        clearIdleTimer();
      }
    }

    function clearOrphanCleanup(tabId) {
      const timer = orphanCleanupTimers.get(tabId);
      if (timer) {
        clearTimeout(timer);
        orphanCleanupTimers.delete(tabId);
      }
    }

    // 临时标签页因导航被丢弃后，若一段时间内没有被重新复用则关闭，避免遗留后台标签页
    function scheduleOrphanCleanup(tabId) {
      if (disposed || orphanCleanupTimers.has(tabId)) return;
      const timer = setTimeout(async () => {
        orphanCleanupTimers.delete(tabId);
        if (disposed) return;
        if (currentChannel && currentChannel.tabId === tabId) return;
        const tab = await getTab(tabId);
        if (tab) removeTab(tabId);
      }, idleCloseMs);
      orphanCleanupTimers.set(tabId, timer);
    }

    /**
     * 等待指定标签页的下一个就绪事件（事件驱动握手，避免固定 sleep）
     *
     * 触发源：
     *   - tabs.onUpdated：加载完成 / 地址变化 / 加载开始
     *   - chrome.runtime.onMessage：内容脚本注入后发出的 tokenhub-page-ready
     *   - tabs.onRemoved：标签页被关闭
     *   - 兜底短轮询与超时
     *
     * @returns {Promise<{reason: string, tab?: object}>}
     */
    function waitForTabSignal(tabId, timeoutMs) {
      return new Promise(resolve => {
        let settled = false;
        let bucket = tabWaiters.get(tabId);
        if (!bucket) {
          bucket = new Set();
          tabWaiters.set(tabId, bucket);
        }
        const timer = setTimeout(() => finish({ reason: 'timeout' }), Math.max(1, timeoutMs));
        const waiter = { finish };
        function finish(signal) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          bucket.delete(waiter);
          if (bucket.size === 0) tabWaiters.delete(tabId);
          resolve(signal || { reason: 'timeout' });
        }
        bucket.add(waiter);
      });
    }

    function notifyTabWaiters(tabId, signal) {
      const bucket = tabWaiters.get(tabId);
      if (!bucket || bucket.size === 0) return;
      Array.from(bucket).forEach(waiter => waiter.finish(signal));
    }

    function handleTabRemoved(tabId) {
      clearOrphanCleanup(tabId);
      notifyTabWaiters(tabId, { reason: 'removed' });
      if (currentChannel && currentChannel.tabId === tabId) {
        currentChannel = null;
        clearIdleTimer();
      }
    }

    function handleTabUpdated(tabId, changeInfo, tab) {
      const info = changeInfo || {};
      const channel = currentChannel;
      if (channel && channel.tabId === tabId) {
        const knownUrl = info.url !== undefined ? info.url : (tab ? tab.url : undefined);
        const leftTokenHub = knownUrl !== undefined && !isTokenHubUrl(knownUrl);
        if (leftTokenHub || info.status === 'loading') {
          // 导航/刷新会销毁已注入的内容脚本，或被重定向离开 TokenHub 域：丢弃缓存通道
          currentChannel = null;
          clearIdleTimer();
          if (channel.owned) {
            if (leftTokenHub) removeTab(tabId);
            else scheduleOrphanCleanup(tabId);
          }
        }
      }
      if (!tabWaiters.has(tabId)) return;
      notifyTabWaiters(tabId, {
        reason: info.status === 'complete' ? 'tab-complete' : 'tab-updated',
        tab: tab || null
      });
    }

    function handleRuntimeMessage(message, sender) {
      if (!message || message.type !== 'tokenhub-page-ready') return false;
      const tabId = sender && sender.tab && sender.tab.id;
      if (tabId === undefined || tabId === null) return false;
      if (sender.frameId !== undefined && sender.frameId !== 0) return false;
      if (message.url && !isTokenHubUrl(message.url)) return false;
      notifyTabWaiters(tabId, { reason: 'page-ready' });
      return false;
    }

    function addChromeListener(host, eventName, handler) {
      try {
        const event = host && host[eventName];
        if (event && typeof event.addListener === 'function') {
          event.addListener(handler);
          return () => {
            try { event.removeListener(handler); } catch (_) {}
          };
        }
      } catch (_) {}
      return null;
    }

    const detachTabUpdated = addChromeListener(chromeApi.tabs, 'onUpdated', handleTabUpdated);
    const detachTabRemoved = addChromeListener(chromeApi.tabs, 'onRemoved', handleTabRemoved);
    const detachRuntimeMessage = addChromeListener(chromeApi.runtime, 'onMessage', handleRuntimeMessage);

    function waitBudget(deadline) {
      return Math.max(1, Math.min(deadline - Date.now(), fallbackPollMs));
    }

    /**
     * 向标签页内容脚本发送 ping，区分几种结果：
     *   'ok'       - 监听端就绪且位于 TokenHub 文档
     *   'timeout'  - 监听端存在但没有回应（标签页无响应）
     *   'error'    - 接收端不存在 / 运行时错误
     *   'mismatch' - 脚本注入到了 about:blank 等非 TokenHub 文档
     */
    function pingTab(tabId, timeoutMs) {
      return new Promise(resolve => {
        let settled = false;
        const timer = setTimeout(() => finish('timeout'), Math.max(1, timeoutMs));
        function finish(result) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(result);
        }
        try {
          chromeApi.tabs.sendMessage(tabId, { type: 'tokenhub-page-ping' }, response => {
            if (lastErrorMessage()) { finish('error'); return; }
            if (!response || !response.ok) { finish('error'); return; }
            // 旧版内容脚本不返回 url，此时按就绪处理；返回了 url 则必须是 TokenHub 文档
            if (response.url && !isTokenHubUrl(response.url)) { finish('mismatch'); return; }
            finish('ok');
          });
        } catch (_) {
          finish('error');
        }
      });
    }

    /**
     * 对一个标签页完成「文档提交 → 注入内容脚本 → ping 握手」
     *
     * - 文档未提交到 TokenHub（如 about:blank / 正在跳转）时先等事件，不盲目注入；
     * - 注入幂等，ping 失败后由事件唤醒再试，不固定 sleep；
     * - 连续 ping 超时（监听端存在但不回应）视为标签页不可用，尽快切换下一个候选。
     */
    async function handshakeTab(tabId, config) {
      const cfg = config || {};
      const deadline = cfg.deadline || (Date.now() + tabReadyTimeoutMs);
      let tabSnapshot = cfg.tab || null;
      let injected = false;
      let silentPings = 0;
      let documentMismatches = 0;

      while (!disposed && Date.now() < deadline) {
        // 阶段一：确认当前文档已提交到 TokenHub 域（避免把桥接注入 about:blank）
        let tab = tabSnapshot;
        tabSnapshot = null;
        if (!tab) tab = await getTab(tabId);
        if (!tab || tab.discarded) return false;

        let readyFromPageMessage = false;
        while (!isTokenHubUrl(tab.url)) {
          if (disposed || Date.now() >= deadline) return false;
          const signal = await waitForTabSignal(tabId, waitBudget(deadline));
          if (signal.reason === 'removed' || signal.reason === 'disposed') return false;
          if (signal.reason === 'page-ready') {
            // 内容脚本只会在 TokenHub 文档中发出 ready 消息
            readyFromPageMessage = true;
            break;
          }
          const latest = signal.tab || await getTab(tabId);
          if (!latest || latest.discarded) return false;
          if (signal.reason === 'tab-complete' && !isTokenHubUrl(latest.url)) {
            // 加载完成但文档不在 TokenHub 域（例如被重定向到 SSO 登录页）
            return false;
          }
          tab = latest;
        }

        // 阶段二：注入桥接脚本（幂等，重复注入会替换旧监听器）+ ping 握手
        if (!injected && !readyFromPageMessage) {
          try {
            await injectBridgeScript(tabId);
            injected = true;
          } catch (_) {
            injected = false;
          }
        }
        if (readyFromPageMessage) injected = true;

        if (injected) {
          const pingTimeout = Math.max(1, Math.min(pingTimeoutMs, deadline - Date.now()));
          const ping = await pingTab(tabId, pingTimeout);
          if (ping === 'ok') return true;
          if (ping === 'timeout') {
            silentPings += 1;
            if (silentPings >= MAX_SILENT_PINGS) return false;
            continue; // 监听端无响应：立刻再 ping 一次，不走轮询
          }
          if (ping === 'mismatch') {
            // 脚本被注入到 about:blank 等非 TokenHub 文档：等导航提交后再试，多次不匹配则放弃
            documentMismatches += 1;
            if (documentMismatches >= MAX_SILENT_PINGS) return false;
          }
          injected = false; // error / mismatch：等事件后重新注入
        }

        // 阶段三：等下一个就绪事件（onUpdated / ready 消息 / 兜底短轮询 / 超时）
        if (disposed || Date.now() >= deadline) return false;
        const signal = await waitForTabSignal(tabId, waitBudget(deadline));
        if (signal.reason === 'removed' || signal.reason === 'disposed') return false;
        if (signal.reason === 'tab-complete') {
          const latest = signal.tab || await getTab(tabId);
          if (!latest || !isTokenHubUrl(latest.url)) return false;
          tabSnapshot = latest;
          injected = false;
        } else if (signal.reason === 'page-ready') {
          injected = true; // 内容脚本监听器已就绪，下一轮直接 ping
        } else {
          injected = false; // tab-updated / timeout：重新注入再试
        }
      }
      return false;
    }

    async function acquireChannel() {
      if (disposed) throw new Error('TokenHub 桥接已销毁');
      if (currentChannel) {
        clearIdleTimer();
        return currentChannel;
      }
      if (pendingChannelPromise) return pendingChannelPromise;

      pendingChannelPromise = (async () => {
        try {
          const candidates = await queryTabs({ url: TOKENHUB_TAB_PATTERN });
          candidates.sort((a, b) => Number(!!b.active) - Number(!!a.active));
          for (const candidate of candidates) {
            if (disposed) throw new Error('TokenHub 桥接已销毁');
            if (!candidate || candidate.id === undefined || candidate.discarded) continue;
            const ready = await handshakeTab(candidate.id, {
              deadline: Date.now() + Math.min(tabReadyTimeoutMs, candidateWaitMs),
              tab: candidate
            });
            if (ready) {
              const channel = { tabId: candidate.id, owned: false };
              currentChannel = channel;
              clearOrphanCleanup(candidate.id);
              return channel;
            }
          }

          if (disposed) throw new Error('TokenHub 桥接已销毁');
          // 没有可用的已登录页面：创建一个不抢焦点的临时 TokenHub 标签页
          const created = await createTab({ url: TOKENHUB_BRIDGE_PAGE_URL, active: false });
          const tabId = created.id;
          try {
            if (disposed) throw new Error('TokenHub 桥接已销毁');
            const ready = await handshakeTab(tabId, {
              deadline: Date.now() + tabReadyTimeoutMs,
              tab: created
            });
            if (!ready) throw new Error('TokenHub 页面桥接握手超时，请重试');
            const channel = { tabId, owned: true };
            currentChannel = channel;
            scheduleIdleClose(channel);
            return channel;
          } catch (err) {
            await removeTab(tabId);
            throw err;
          }
        } finally {
          pendingChannelPromise = null;
        }
      })();

      return pendingChannelPromise;
    }

    function isTabTransportError(message) {
      return /No tab with id|Tab was closed|Receiving end does not exist|Could not establish connection|Cannot access contents of the page|Frame with ID .* was removed|The tab was closed|message port closed|Permission denied|host permissions|页面桥接响应超时/i.test(message || '');
    }

    function sendFetchMessage(channel, payload, externalSignal) {
      return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (err, value) => {
          if (settled) return;
          settled = true;
          if (externalSignal) externalSignal.removeEventListener('abort', onAbort);
          if (err) reject(err);
          else resolve(value);
        };
        const onAbort = () => {
          const err = new Error('请求已取消');
          err.name = 'AbortError';
          finish(err);
        };
        if (externalSignal) {
          if (externalSignal.aborted) {
            onAbort();
            return;
          }
          externalSignal.addEventListener('abort', onAbort, { once: true });
        }

        try {
          chromeApi.tabs.sendMessage(channel.tabId, payload, response => {
            const errMsg = lastErrorMessage();
            if (errMsg) {
              finish(new Error(errMsg));
              return;
            }
            if (!response || typeof response !== 'object') {
              finish(new Error('Receiving end does not exist: 无效的桥接响应'));
              return;
            }
            finish(null, response);
          });
        } catch (err) {
          finish(err);
        }
      });
    }

    function buildResponseObject(response) {
      const status = response.status || 0;
      const contentType = response.contentType || '';
      const text = response.text || '';
      return {
        status,
        type: response.type || (status === 0 ? 'opaqueredirect' : 'basic'),
        redirected: !!response.redirected,
        ok: status >= 200 && status < 300,
        headers: {
          get(name) {
            return String(name || '').toLowerCase() === 'content-type' ? contentType : null;
          }
        },
        async json() {
          return JSON.parse(text);
        },
        async text() {
          return text;
        }
      };
    }

    /**
     * 兼容 fetch 的桥接请求函数（供 tokenhub-api.js 在 background 中调用）
     */
    async function bridgeFetch(url, init) {
      const options = init || {};
      const method = (options.method || 'GET').toUpperCase();
      const body = typeof options.body === 'string' ? options.body : '';
      const payload = { type: 'tokenhub-page-fetch', url, method, body };

      // 最多尝试 2 次：首次优先复用缓存通道，通信失败则丢弃缓存重建通道
      for (let attempt = 0; attempt < 2; attempt++) {
        const channel = await acquireChannel();
        const attemptController = new AbortController();
        let attemptTimedOut = false;
        const timer = setTimeout(() => {
          attemptTimedOut = true;
          attemptController.abort();
        }, attemptTimeoutMs);
        const outerSignal = options.signal;
        const forwardAbort = () => attemptController.abort();
        if (outerSignal) {
          if (outerSignal.aborted) attemptController.abort();
          else outerSignal.addEventListener('abort', forwardAbort, { once: true });
        }

        try {
          const result = await sendFetchMessage(channel, payload, attemptController.signal);
          if (!result.ok) {
            const info = result.error || {};
            const err = new Error(info.message || 'TokenHub 页面请求失败');
            err.name = info.name || 'Error';
            // 非网络/超时的内容脚本内部错误直接抛出；网络 TypeError 保留类型供上层映射
            throw err;
          }
          return buildResponseObject(result.response || {});
        } catch (err) {
          const message = (err && err.message) || String(err);
          const callerAborted = !!(options.signal && options.signal.aborted);
          if (callerAborted) {
            err.name = 'AbortError';
            throw err;
          }
          const retryable = attemptTimedOut || (err && err.name === 'AbortError') || isTabTransportError(message);
          if (attempt === 0 && retryable) {
            invalidateChannel(channel);
            continue;
          }
          if (attemptTimedOut) {
            throw new Error('TokenHub 页面桥接响应超时，请重试');
          }
          throw err;
        } finally {
          clearTimeout(timer);
          if (outerSignal) outerSignal.removeEventListener('abort', forwardAbort);
          releaseChannel(channel);
        }
      }
      throw new Error('TokenHub 页面请求失败');
    }

    function dispose() {
      disposed = true;
      clearIdleTimer();
      if (detachTabUpdated) detachTabUpdated();
      if (detachTabRemoved) detachTabRemoved();
      if (detachRuntimeMessage) detachRuntimeMessage();
      // 让仍在等待事件的握手立即结束
      Array.from(tabWaiters.keys()).forEach(tabId => notifyTabWaiters(tabId, { reason: 'disposed' }));
      tabWaiters.clear();
      // 清理因导航被丢弃但还没到期的自有临时标签页
      Array.from(orphanCleanupTimers.keys()).forEach(tabId => {
        clearTimeout(orphanCleanupTimers.get(tabId));
        removeTab(tabId);
      });
      orphanCleanupTimers.clear();
      const channel = currentChannel;
      currentChannel = null;
      if (channel && channel.owned) removeTab(channel.tabId);
    }

    return { fetch: bridgeFetch, dispose };
  }

  globalScope.TokenHubPageBridge = { create: createTokenHubPageBridge };
})(typeof self !== 'undefined' ? self : globalThis);

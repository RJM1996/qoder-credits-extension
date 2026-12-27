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
 * ============================================================
 */

(function attachTokenHubPageBridge(globalScope) {
  const TOKENHUB_TAB_PATTERN = 'https://token-hub.alibaba-inc.com/*';
  const TOKENHUB_BRIDGE_PAGE_URL = 'https://token-hub.alibaba-inc.com/bridge/usage/credits';
  const TOKENHUB_CONTENT_SCRIPT = 'tokenhub-content.js';
  // 15s 小于 MV3 Service Worker 30s 空闲挂起阈值，确保 SW 挂起前定时器已执行清理
  const DEFAULT_IDLE_CLOSE_MS = 15000;
  const DEFAULT_TAB_READY_TIMEOUT_MS = 15000;
  const DEFAULT_PING_TIMEOUT_MS = 1500;
  const DEFAULT_ATTEMPT_TIMEOUT_MS = 10000;

  /**
   * 创建 TokenHub 页面桥接实例（返回兼容 fetch 的传输函数）
   *
   * @param {object} [options]
   * @param {object} [options.chromeApi] - chrome API（测试可注入 mock）
   * @param {number} [options.idleCloseMs] - 临时标签页空闲关闭时间
   * @param {number} [options.tabReadyTimeoutMs] - 等待标签页加载超时
   * @param {number} [options.pingTimeoutMs] - 注入后握手超时
   * @param {number} [options.attemptTimeoutMs] - 单次页面桥接尝试超时（超时自动换标签重试）
   * @returns {{fetch: function(string, object): Promise<object>, dispose: function(): void}}
   */
  function createTokenHubPageBridge(options) {
    const opts = options || {};
    const chromeApi = opts.chromeApi || chrome;
    const idleCloseMs = opts.idleCloseMs || DEFAULT_IDLE_CLOSE_MS;
    const tabReadyTimeoutMs = opts.tabReadyTimeoutMs || DEFAULT_TAB_READY_TIMEOUT_MS;
    const pingTimeoutMs = opts.pingTimeoutMs || DEFAULT_PING_TIMEOUT_MS;
    const attemptTimeoutMs = opts.attemptTimeoutMs || DEFAULT_ATTEMPT_TIMEOUT_MS;

    /** 当前复用的页面通道：{tabId, owned} | null */
    let currentChannel = null;
    let pendingChannelPromise = null;
    let idleCloseTimer = null;
    let disposed = false;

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
          files: [TOKENHUB_CONTENT_SCRIPT]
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

    if (chromeApi.tabs.onRemoved && typeof chromeApi.tabs.onRemoved.addListener === 'function') {
      chromeApi.tabs.onRemoved.addListener(tabId => {
        if (currentChannel && currentChannel.tabId === tabId) {
          currentChannel = null;
          clearIdleTimer();
        }
      });
    }

    async function tryUseExistingTab(tab) {
      if (!tab || tab.id === undefined || tab.discarded) return null;
      try {
        // 不等 tab.status === 'complete'：TokenHub 页常因外部资源长时间处于 loading，
        // DOM 就绪后即可注入桥接并做同源 fetch；未就绪时每 200ms 重试（上限 5s）
        const ready = await injectAndPingUntilReady(tab.id);
        if (!ready) return null;
        return { tabId: tab.id, owned: false };
      } catch (_) {
        return null;
      }
    }

    async function injectAndPingUntilReady(tabId) {
      const maxWait = Math.min(tabReadyTimeoutMs, 5000);
      const deadline = Date.now() + maxWait;
      while (Date.now() < deadline) {
        try {
          await injectBridgeScript(tabId);
          if (await sendTabPing(tabId)) return true;
        } catch (_) {}
        await new Promise(resolve => setTimeout(resolve, 200));
      }
      return false;
    }

    async function acquireChannel() {
      if (disposed) throw new Error('TokenHub 桥接已销毁');
      if (currentChannel) {
        const existing = currentChannel;
        clearIdleTimer();
        // 确认标签页仍存在（onRemoved 未及时触发时的防御）
        const tab = await getTab(existing.tabId);
        if (tab && !tab.discarded) return existing;
        invalidateChannel(existing);
      }
      if (pendingChannelPromise) return pendingChannelPromise;

      pendingChannelPromise = (async () => {
        try {
          const candidates = await queryTabs({ url: TOKENHUB_TAB_PATTERN });
          candidates.sort((a, b) => Number(!!b.active) - Number(!!a.active));
          for (const candidate of candidates) {
            const channel = await tryUseExistingTab(candidate);
            if (channel) {
              currentChannel = channel;
              return channel;
            }
          }

          // 没有可用的已登录页面：创建一个不抢焦点的临时 TokenHub 标签页
          const created = await createTab({ url: TOKENHUB_BRIDGE_PAGE_URL, active: false });
          const tabId = created.id;
          try {
            const ready = await injectAndPingUntilReady(tabId);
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
      return /No tab with id|Tab was closed|Receiving end does not exist|Could not establish connection|Cannot access contents of the page|Frame with ID .* was removed|The tab was closed|Permission denied|host permissions|页面桥接响应超时/i.test(message || '');
    }

    function sendTabPing(tabId) {
      return new Promise(resolve => {
        let settled = false;
        const timer = setTimeout(() => finish(false), pingTimeoutMs);
        function finish(ok) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(ok);
        }
        try {
          chromeApi.tabs.sendMessage(tabId, { type: 'tokenhub-page-ping' }, response => {
            if (lastErrorMessage()) finish(false);
            else finish(!!(response && response.ok));
          });
        } catch (_) {
          finish(false);
        }
      });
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
          clearTimeout(timer);
          if (outerSignal) outerSignal.removeEventListener('abort', forwardAbort);
          releaseChannel(channel);

          if (!result.ok) {
            const info = result.error || {};
            const err = new Error(info.message || 'TokenHub 页面请求失败');
            err.name = info.name || 'Error';
            // 非网络/超时的内容脚本内部错误直接抛出；网络 TypeError 保留类型供上层映射
            throw err;
          }
          return buildResponseObject(result.response || {});
        } catch (err) {
          clearTimeout(timer);
          if (outerSignal) outerSignal.removeEventListener('abort', forwardAbort);
          releaseChannel(channel);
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
        }
      }
      throw new Error('TokenHub 页面请求失败');
    }

    function dispose() {
      disposed = true;
      clearIdleTimer();
      const channel = currentChannel;
      currentChannel = null;
      if (channel && channel.owned) removeTab(channel.tabId);
    }

    return { fetch: bridgeFetch, dispose };
  }

  globalScope.TokenHubPageBridge = { create: createTokenHubPageBridge };
})(typeof self !== 'undefined' ? self : globalThis);

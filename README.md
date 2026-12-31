# Qoder / TokenHub 积分用量浏览器插件

一个 Chrome 浏览器插件，用于查看 [TokenHub](https://token-hub.alibaba-inc.com) 与 [Qoder](https://qoder.com) 的积分用量、每日剩余可用额度与可用模型。默认打开 **TokenHub 余量驾驶舱**，三个页签（`TokenHub | Qoder | 模型`）统一使用暖灰磨砂玻璃 UI。

## 界面预览

TokenHub 余量驾驶舱（真实使用截图：今日可再用、双层余量跑道、近7天趋势与模型占比；积分数值均四舍五入取整展示）：

![TokenHub 余量驾驶舱](screenshots/tokenhub-cockpit.png)

## 功能

### Qoder 视图

- 📊 按天聚合展示积分用量和花费
- 📅 支持查看昨天 / 今天 / 近7天 / 近30天
- 💰 美元花费自动换算人民币
- 📈 汇总统计：总积分、总花费、日均积分、日均花费（单日面板自动隐藏日均行）
- 🏷️ 按模型类别分组（GPT-4、Claude、Performance 等）
- ✅ 区分 Charged（已计费）/ Not Charged（未计费）
- 🎯 **本周期配额卡片**：已用 / 总量 / 剩余 / 使用率 + 进度条（使用率 ≥80% 转警示赭石色）
- 🧮 **每日可用量规划**：基于每月 23 号 0 点重置规则 + 近 30 天日均用量，预估积分是否够用到重置日；并给出高/低倍率模型使用建议
- 🔮 **今日剩余预估**：`todayRemaining = min(周期剩余, max(基础日额度, 日均×未来时段系数×安全系数) − 今日已用)`，其中未来时段系数来自近 30 天日内 24 小时消耗曲线（样本 <7 天降级为 0.5）；右上角大号显示「今日已用 / 预计还能用」积分对（今日已用中性灰，预估 iOS 蓝，不足 / 超预算按柔和警示色提示），规划说明折叠为单行弱化展示
- 🔐 **登录过期跳转**：登录态失效（401/403）时一键跳转 qoder.com/account/usage 重新登录

### TokenHub 视图

- 🔀 顶部 `TokenHub | Qoder | 模型` 胶囊分段切换（**默认 TokenHub 余量驾驶舱**），无白边暖灰磨砂质感，首屏 600×500 零滚动
- 🎯 **今日可再用**：主数字直接给出今天还能安全使用的积分（`(周期剩余 + 今日已用) ÷ 到重置日含今天天数 − 今日已用`，避免今日用量被重复扣减），配 `充裕 / 偏紧 / 超支` 状态胶囊与「MM/DD 预计余」（重置日前预计结余，非自然月月底）。状态同时看今日与周期：今日已用超过今日安全份额（或周期末预计超支）判 `超支`；今日可再用见底、今日剩余份额不足 20% 或周期末预计结余低于总额 15% 判 `偏紧`；其余为 `充裕`；计算过程收在 `ⓘ` 浮层
- 🛤️ **双层余量跑道**：今日已用 / 今日安全份额、本周期已用 / 总额两条比例跑道，周期跑道刻度为**含今天的已过日历天数 / 周期总天数**（如 12/23 开始、12/27 为 `5/31≈16%`）；所有积分统一四舍五入取整、千分位展示（悬停提示同步取整），占比保留最多 1 位小数
- 📊 **历史节奏趋势**：默认「近7天」胶囊切换（`近7天 / 近14天 / 本周期` 本地即时切换零额外请求），柱状图柱顶与悬停积分均取整展示 + 日均参考虚线；点击柱形就地展开当日 Top 模型积分/占比/调用明细，支持按模型筛选与底部模型占比排行
- 🏷️ **模型名称映射**：明细的 modeCode 通过额度接口 `productivity.modes` 映射为具体模型名（如 "Deepseek-v4.1-flash-1017"、"旗舰（Ultra）"），未命中回退 appName（如 "Codex"）
- 📈 **真实数据口径**：一次周期全量拉取（`date: null`）后本地过滤近7天/近14天/本周期；本周期不足 7 天时只展示已过去的真实日期，不伪造周期外 0；日均按本周期已过去的近 7 天日历日计算（含周期内零消耗日）
- 🤖 **可用模型视图**（第三个 tab）：展示额度接口 `productivity.modes` 返回的可用模型，按名称关键词自动分组（档位 / DeepSeek / Qwen / GLM / Kimi / MiniMax / 其他，未命中归「其他」），磨砂玻璃双列分组面板；每组默认收起显示前 5 个，点击 iOS 蓝胶囊按钮「展开全部 N 个」展开并在模型面板内整体滚动；图标带浅灰半透明圆角底座，加载失败自动换首字母占位块；加载/空态/错误均在磨砂面板内展示，错误可重试或跳转 TokenHub 登录页
- 🔐 **错误与登录恢复**：首次加载失败在磨砂面板内提供「重试 / 登录」；若刷新时登录失效（401/403），保留上次成功数据并内联提示「登录态已失效，显示缓存数据」，「重新登录」一键跳转 TokenHub credits 页

## UI 配色

**三视图统一玻璃体系**（TokenHub / Qoder / 模型同一套视觉语言，样式集中在 `unified-glass.css` 与 `tokenhub-cockpit.css`）：

- **顶栏统一**：三个视图共用暖灰雾面渐变背景与玻璃胶囊顶栏（`TokenHub | Qoder | 模型` iOS 分段控件、白色激活滑块软阴影），不再出现深炭黑 `#232323` 标题栏；`余 N 天 / 刷新` 仅在 TokenHub 视图显示
- **面板与材质**：统一 `rgba(248,248,250,.54~.56)` 磨砂玻璃面块 + `backdrop-filter: blur(28px~32px) saturate(130%)` + 无白边 border + 柔和阴影（Qoder 配额卡/汇总/表格面板、模型双列分组面板、TokenHub 驾驶舱面板）
- **主强调色统一 iOS 蓝 `#0A84FF`**：范围分段激活态、进度条、spinner、重试主按钮均为 iOS 蓝/蓝胶囊体系，不再使用 Qoder 绿大块按钮；登录次按钮统一浅灰半透明胶囊
- **积分取整展示**：所有积分数值（TokenHub 主数字、跑道、柱顶、日明细、模型筛选、模型占比、公式浮层、tooltip，以及 Qoder 表格/汇总/配额/规划文案中的积分）均四舍五入为整数并加千分位，不显示积分小数；百分比保留 1 位小数，美元/人民币花费保留 2 位小数
- 文字与警示：主文字 `#1D1D1F`、次级文字 `#555A64`，错误与缺口提示使用柔和警示红 `#C93400`
- 设计存档：`配色方案预览.html` / `配色方案预览2.html`

## 安装

1. 打开 Chrome，访问 `chrome://extensions`
2. 开启右上角「开发者模式」
3. 点击「加载已解压的扩展程序」
4. 选择本插件目录（`qoder-credits-extension/`）
5. 登录 [qoder.com](https://qoder.com) 与 [token-hub.alibaba-inc.com](https://token-hub.alibaba-inc.com/bridge/usage/credits) 后，点击工具栏插件图标即可使用

> 本修复新增了 `scripting` 权限（用于把同源请求桥按需注入 TokenHub 页面），更新代码后请在 `chrome://extensions` 点击本插件的「重新加载」，必要时按提示允许新权限。

> 注意：manifest 变更（如新增 host_permissions / background service worker）后，需在 `chrome://extensions` 点击「重新加载」使新权限生效。

## 使用

- 点击插件图标弹出独立面板
- 顶部玻璃胶囊 `TokenHub | Qoder | 模型` 切换三个页签（默认 TokenHub）
- TokenHub 视图：默认「近7天」余量驾驶舱——上方「今日可再用」大数字 + 「MM/DD 预计余」（周期重置日前预计结余），中间今日/周期双层余量条（含今天时间进度刻度），下方近7天/近14天/本周期趋势柱与模型占比；点击柱子就地展开当日模型明细，「模型」按钮可按模型筛选
- Qoder 视图：玻璃配额卡显示当前周期（每月 23 号重置）用量与余量、今日已用/预计可用，下方胶囊切换今天/昨天/近7天/近30天，磨砂表格按日期倒序展示明细与小计
- 模型页签：磨砂双列分组展示可用模型，点击「展开全部」或「收起」切换浏览
- 请求失败可按页面按钮「重试」或点击「登录」跳转对应平台重新登录（Qoder 跳 qoder.com 用量页，TokenHub/模型跳 TokenHub credits 页）

## 技术栈

- 纯原生 JS + HTML + CSS，零外部依赖
- Chrome Extension Manifest V3
- Popup 模式 + Background Service Worker（TokenHub 请求编排与同源页面桥接）
- TokenHub 请求由 popup 通过 `chrome.runtime.sendMessage` 交给 background service worker 编排分页，底层 HTTP 请求通过 `tokenhub-bridge.js` 桥接到 TokenHub 同源页面上下文执行（避免扩展后台跨站上下文缺失站点会话 Cookie 导致已登录仍误判「登录已过期」）；Qoder 请求保持 popup 直接 fetch

## 项目结构

```
qoder-credits-extension/
├── manifest.json            # 插件清单（Manifest V3，含 background service worker）
├── background.js            # Background Service Worker（TokenHub 请求编排与页面桥接入口）
├── tokenhub-bridge.js       # TokenHub 同源页面桥接传输（复用已有标签页或创建临时非激活标签页）
├── tokenhub-content.js      # 按需注入 TokenHub 页面执行的同源接口请求桥（白名单校验）
├── popup.html               # popup 页面骨架（含视图切换 tab）
├── popup.js                 # 入口控制器（视图切换 + 数据加载分发 + background 通信 + generation 竞态保护）
├── api.js                   # Qoder API 请求与分页模块（含配额接口）
├── aggregator.js            # Qoder 数据聚合模块（按天聚合 + 日内小时曲线 aggregateHourly）
├── quota.js                 # Qoder 配额计算模块（重置日/每日可用规划/今日剩余预估 buildTodayEstimate）
├── renderer.js              # Qoder 渲染模块（表格+配额卡片+今日预估+公共状态）
├── tokenhub-api.js          # TokenHub API 请求与分页模块（含额度接口，popup/worker 双环境兼容；date 参数支持单日查询）
├── tokenhub-quota.js        # TokenHub 配额计算模块（周期重置日/每日可用规划/今日剩余预估/模型名映射）
├── tokenhub-aggregator.js   # TokenHub 数据聚合与时间过滤模块（含日内小时曲线 tokenhubAggregateHourly）
├── tokenhub-renderer.js     # TokenHub 渲染模块（表格+配额卡片+今日预估+dayTotals 汇总+模型视图渲染）
├── tokenhub-cockpit.js      # TokenHub 余量驾驶舱渲染（今日可再用、双层跑道、趋势柱、日明细、模型筛选与错误缓存态）
├── tokenhub-cockpit.css     # TokenHub 余量驾驶舱样式（无白边磨砂材质、胶囊分段控件、600×500 布局）
├── unified-glass.css        # 三视图统一玻璃顶栏 + Qoder/模型视图玻璃面板与控件样式
├── verify-range-loading.js  # TokenHub 余量驾驶舱加载与交互的 jsdom 回归脚本（node verify-range-loading.js）
├── verify-dashboard-cache.js # TokenHub 驾驶舱跨打开持久化缓存（stale-while-revalidate）jsdom 验证脚本（node verify-dashboard-cache.js）
├── verify-tokenhub-bridge.js # TokenHub 同源页面桥接验证脚本（node verify-tokenhub-bridge.js）
├── verify-unified-glass-ui.js # 三视图积分取整、视图互斥与玻璃 DOM 结构 jsdom 回归脚本
├── styles.css               # 基础布局与通用组件样式（三视图玻璃样式由 tokenhub-cockpit.css / unified-glass.css 覆盖）
├── screenshots/             # README 预览截图
├── icons/                   # 图标
│   ├── icon16.png
│   ├── icon48.png
│   └── icon128.png
├── 配色方案预览.html          # 设计存档（配色方案对比预览）
├── 配色方案预览2.html         # 设计存档（配色方案对比预览）
├── TokenHub功能任务报告.md    # TokenHub 功能开发执行报告（含各轮迭代记录）
├── 功能优化调研方案.md        # 今日剩余预估 + 模型推荐调研方案（模型推荐未实施）
├── 简化实现方案.md            # 今日剩余预估 + 模型列表展示实现方案（本次实施依据）
├── 功能实现任务报告.md        # 本次功能实现执行报告（改动清单/验收自查/遗留问题）
└── README.md
```

## API 接口

### Qoder

插件调用 Qoder 官方接口获取数据：

```
GET https://qoder.com/api/v1/me/usages/big_model_credits/histories
  ?page=1&page_size=100
  &start_time={start}&end_time={end}
  &order_by=begin_at&order=-1
```

- 自动携带 qoder.com 登录态 cookie（`credentials: include`）
- 支持 `next_token` 分页，自动拉取全量数据
- 15s 超时保护，最大 50 页限制

配额接口（当前周期用量与余量）：

```
GET https://qoder.com/api/v1/me/organization-shared-usages/big_model_credits
```

- 读取 `shared_quota.quota_summary` 下的 `remaining_value` / `used_value` / `limit_value` / `usage_percentage`
- 配额数据不缓存，每次打开 popup 都重新请求
- 401/403 时提示登录过期并支持一键跳转登录页

### TokenHub

TokenHub 请求经 background service worker 编排、再通过同源页面桥执行（popup 直接跨域 POST 会被 CORS preflight 拦截；background worker 直接跨站 fetch 可能因不携带站点会话 Cookie 而 302 跳 SSO）：

```
popup.js ──sendMessage──▶ background.js ──sendMessage──▶ TokenHub 页面内 tokenhub-content.js ──同源 fetch──▶ TokenHub API
        ◀──{ok, data | error}──────────          ◀──{status, contentType, text}──        （credentials: include）
```

桥接页面选择规则：

- 优先复用当前浏览器中已打开的 TokenHub 标签页（不关闭用户标签页），通过 `chrome.scripting.executeScript` 注入 `tokenhub-content.js`；**不等 `tab.status === 'complete'`**（页面外部资源可能长时间 loading），以标签页更新事件 + 内容脚本就绪消息驱动握手，150ms 短间隔兜底（上限 5s），并发请求共享同一连接
- 内容脚本重复注入时替换旧监听器避免多监听抢答；单次页面请求 8s 超时，桥接单次尝试 10s 超时或通信异常自动换标签重试一次（真正用户取消除外）
- 没有可用 TokenHub 标签页时，自动创建一个 `active: false` 的临时标签页，并发请求共享，空闲 15 秒后自动关闭
- 内容脚本仅响应本扩展请求，且严格限制两个 TokenHub 查询接口 URL、`POST` 方法与请求体大小

用量明细接口（经桥接在 TokenHub 页面同源上下文执行）：

```
POST https://token-hub.alibaba-inc.com/bridge/api/user/usage/analysis/details/query
Content-Type: application/json

{
  "period": "cycle", "targetWorkNo": null, "packCode": null,
  "appName": null, "modeCode": null, "date": null,
  "pageSize": 100, "cursor": null,
  "groupPacks": true, "groupModes": true
}
```

- 自动携带 token-hub.alibaba-inc.com 登录态 cookie（`credentials: include`，在 TokenHub 同源页面上下文中执行）
- 请求头补齐 `Accept-Language`，贴近真实浏览器请求
- 响应 `data.items`（明细，含 `chargedAt` / `appName` / `packCode` / `consumeCredits`）、`data.dayTotals`（按天汇总）、`data.hasMore` / `data.nextCursor`（游标分页）
- `hasMore && nextCursor` 时循环拉取全量，15s 超时保护，最大 50 页限制
- **按时间范围按需加载**：`date` 字段传具体日期（如 `"2026-12-22"`）时接口只返回当天明细——「今天」「昨天」面板传对应日期（单次请求、无 50 页截断）；「近7天」「近30天」保持 `date: null` 拉周期全量（一次请求覆盖多天，本地按 `chargedAt` 过滤）
- 401/403 或 `errorCode` 非 0 时提示登录过期并支持一键跳转 TokenHub 用量分析页重新登录

额度接口（当前周期配额 + 模型名映射，同样经同源页面桥执行）：

```
POST https://token-hub.alibaba-inc.com/bridge/api/user/usage/credits/quota-summary
Content-Type: application/json

{ "language": "zh" }
```

- 响应 `data.cycle`：`{ dateFrom, dateTo, zoneId, startDay }`（周期信息，每月 23 号重置）
- 响应 `data.productivity`：`{ used, total, remaining, percent, modes, apps, breakdown }`
  - `used/total/remaining/percent` 渲染配额卡片（已用/总量/剩余/使用率 + 进度条）
  - `modes: [{ key, name, iconUrl }]` 提供 modeCode → 模型名映射（如 mode-7f5c… → "Deepseek-v4.1-flash-1017"），明细表格模型类别列优先显示映射名，未命中回退 appName
- `data.exclusive`（专属额度分组）暂不展示
- **跨打开快照缓存 + 会话内快照**：TokenHub 驾驶舱成功快照会持久化到 `chrome.storage.local` 的版本化 key `cache_tokenhub_dashboard_v1`（含 `receivedAt`、`modeMapEntries`）；重新打开 popup 时优先读取缓存并立即渲染（命中缓存不显示 loading），同时后台发起 usage 周期全量（`date: null`）+ `quota-summary` 刷新（stale-while-revalidate），刷新成功后更新界面与缓存；网络慢于 1 秒也不阻塞首屏。后台刷新失败沿用 `showError(err, cachedSnapshot)` 保留缓存展示，401/403 仍提示登录失效。点击顶部「刷新」或「重试」强制刷新：绕过缓存读取、清空 5 分钟 TTL 会话缓存并用最新结果重写缓存。写入时会把原始明细压缩为五字段元组、配额只保留展示必需字段，保证缓存体积远小于存储上限并始终尝试落盘（极端超大时才降级为仅日汇总）；写入配额满时仅清理旧版本/无版本 dashboard key 后重试一次（不触碰 `cache_qoder_*` 与现有 `cache_tokenhub_*` 聚合缓存），写入失败不影响功能。popup 生命周期内近7天 / 近14天 / 本周期及视图来回切换仍本地即时渲染、零额外请求
- **今日与重置日计算**：今日安全份额 = `(周期剩余 + 今日已用) ÷ 到周期截止日含今天天数`，今日可再用 = 份额 − 今日已用；「MM/DD 预计余」按本周期已过近 7 个日历日的实际日均（周期刚重置不足 7 天时按实际天数，悬停提示写明样本数）外推到周期截止日，非自然月月底
- **周期时间进度**：`（今天 − dateFrom + 1）÷（dateTo − dateFrom + 1）`，含今天口径，刻度位置与悬停百分比一致
- 401/403 或 `loginExpired` 时失效会话缓存；已有成功快照时保留缓存视图并提示重新登录

### 请求架构与竞态处理

- Qoder 请求：popup 直接 fetch（正常工作，保持现状）
- TokenHub 请求：popup → `chrome.runtime.sendMessage` → background service worker 编排分页，底层 HTTP 通过 `tokenhub-bridge.js` 桥接到 TokenHub 同源标签页（页面内 fetch + `credentials: include`，不依赖扩展后台跨站 Cookie）
- background 请求层对同 `type + date` 的并发请求做 in-flight 去重，并对成功结果做 10 秒内存短缓存（错误与 401/403/loginExpired 不缓存，认证错误/账号变化立即清空）；强制刷新透传 `force: true` 绕过缓存，单页网络/5xx 瞬时失败自动重试 1 次
- 错误对象跨 message channel 需序列化：background 返回 `{ok:false, error:{message, status}}`，popup 侧还原为带 `status` 的 Error
- AbortSignal 无法跨 channel 传递：background 侧保留 15s 单页超时，桥接层单次尝试 10s 超时自动换标签重试；popup 侧用「加载代数 generation」比对忽略过期响应——generation 只在 `loadTokenHubDashboard` 加载入口递增，切范围本地渲染不受在途请求干扰

## License

MIT

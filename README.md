# Qoder / TokenHub 积分用量浏览器插件

一个 Chrome 浏览器插件，用于查看 [Qoder](https://qoder.com) 与 [TokenHub](https://token-hub.alibaba-inc.com) 两个平台的积分用量明细。顶部可一键切换 Qoder / TokenHub 视图，两视图共用时间筛选与表格布局。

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
- 🔮 **今日剩余预估**：`todayRemaining = min(周期剩余, max(基础日额度, 日均×未来时段系数×安全系数) − 今日已用)`，其中未来时段系数来自近 30 天日内 24 小时消耗曲线（样本 <7 天降级为 0.5）；右上角大号显示「今日已用 / 预计还能用」积分对（今日已用中性黑，预估 <300 砖红 / 300-700 赭石 / ≥700 品牌绿；今日已用超今日预算 70%/100% 转赭石/砖红警示），文案行附剩余时段节奏与置信度
- 🔐 **登录过期跳转**：登录态失效（401/403）时一键跳转 qoder.com/account/usage 重新登录

### TokenHub 视图

- 🔀 顶部 `TokenHub | Qoder | 模型` 三 tab 一键切换（**默认 TokenHub 视图**），显示与交互与 Qoder 视图保持一致
- 📊 按天聚合展示 TokenHub 积分用量：日期、模型类别、积分（consumeCredits 求和）、调用次数
- 🏷️ **模型名称映射**：明细的 modeCode 通过额度接口 `productivity.modes` 映射为具体模型名（如 "Deepseek-v4.1-flash-1017"、"旗舰（Ultra）"），未命中回退 appName（如 "Codex"）
- 📅 时间筛选（今天/昨天/近7天/近30天）复用现有交互，按 chargedAt 本地过滤
- 📈 汇总统计：总积分、总调用、日均积分、日均调用（TokenHub 无花费字段，花费列与花费汇总项自动隐藏）
- 🎯 **本周期配额卡片**：已用 / 总量 / 剩余 / 使用率 + 进度条（使用率 ≥80% 转警示赭石色），数据取额度接口 `productivity` 的 used/total/remaining/percent
- 🧮 **每日可用量规划**：基于额度接口 `cycle`（每月 23 号重置，优先取 dateTo 周期截止日）+ 近 30 天日均用量预估积分是否够用到重置日
- 🔮 **今日剩余预估**：与 Qoder 视图同款算法（数值保留 1 位小数），右上角大号显示「今日已用 / 预计还能用」积分对，文案行附剩余时段节奏与置信度
- 🗂️ **周期用量汇总**：dayTotals 汇总（周期总积分 / 总调用 / 活跃天数 / 单日峰值）展示在配额卡片下方；时间筛选为「今天」时整行隐藏（周期统计对单日无意义）
- 🤖 **可用模型视图**（第三个 tab）：展示额度接口 `productivity.modes` 返回的可用模型，按名称关键词自动分组（档位 / DeepSeek / Qwen / GLM / Kimi / MiniMax / 其他，未命中归「其他」），分组双列网格布局；每组默认收起显示前 5 个，点击「展开全部 N 个」展开（滚动容器限高）；图标加载失败自动换首字母占位块；配额数据未加载时自动触发请求，登录过期可一键跳转 TokenHub 登录页
- 🔐 **失败登录跳转**：接口请求失败（不区分登录过期 401/403 还是网络错误）时显示「登录」按钮，一键跳转 token-hub.alibaba-inc.com/bridge/usage/credits 重新登录

## UI 配色

**极简黑白 + 品牌色点缀（方案 B）**：

- 深炭黑标题栏（`#232323`）+ 纯白底，无大面积色块
- 品牌色仅点缀关键元素：Qoder 绿 `#3a8a3d`（剩余量 / 进度条 / 选中按钮 / spinner / 重试按钮）、TokenHub 蓝 `#2563a8`（TokenHub 视图标题 / 剩余量 / 进度条 / 重试按钮）
- 错误态按钮：重试（主操作，品牌色实心 + 循环箭头图标）与登录（次操作，白底灰描边 + 登录图标）横排并重，按视图品牌色自动切换
- 警示色统一压暗：砖红 `#cc3d3d`（低日均可用 / 错误文案）、赭石 `#c87f1a`（中档日均可用 / 使用率 ≥80% 进度条）
- 文字色基准：`#1a1a1a` / `#555` / `#9a9a9a` 三级灰
- 设计存档：`配色方案预览.html` / `配色方案预览2.html`

## 安装

1. 打开 Chrome，访问 `chrome://extensions`
2. 开启右上角「开发者模式」
3. 点击「加载已解压的扩展程序」
4. 选择本插件目录（`qoder-credits-extension/`）
5. 登录 [qoder.com](https://qoder.com) 与 [token-hub.alibaba-inc.com](https://token-hub.alibaba-inc.com/bridge/usage/credits) 后，点击工具栏插件图标即可使用

> 注意：manifest 变更（如新增 host_permissions / background service worker）后，需在 `chrome://extensions` 点击「重新加载」使新权限生效。

## 使用

- 点击插件图标弹出独立面板
- 顶部 `TokenHub | Qoder` tab 切换数据源视图（默认 TokenHub）
- Qoder 视图：配额卡片显示当前周期（每月 23 号重置）的用量与余量，右上角大号显示「今日已用 / 剩余日均」积分对
- TokenHub 视图：配额卡片显示当前周期配额（已用/总量/剩余/使用率 + 每日可用规划），右上角同样显示「今日已用 / 剩余日均」积分对，下方显示周期用量汇总（dayTotals）
- 默认加载「今天」的数据，点击按钮切换时间范围
- 表格按日期倒序排列，每天末尾显示小计
- Qoder 视图汇总行显示总积分、总花费、日均积分、日均花费；TokenHub 视图显示总积分、总调用、日均积分、日均调用（今天/昨天单日面板隐藏日均行）
- 请求失败时点击「登录」按钮按当前视图跳转对应平台重新登录（TokenHub/模型视图跳 credits 页）

## 技术栈

- 纯原生 JS + HTML + CSS，零外部依赖
- Chrome Extension Manifest V3
- Popup 模式 + Background Service Worker（TokenHub 跨域请求代理）
- TokenHub 请求经 background service worker 执行（host_permissions 授权的 worker fetch 不受页面 CORS 限制），popup 通过 `chrome.runtime.sendMessage` 通信；Qoder 请求保持 popup 直接 fetch

## 项目结构

```
qoder-credits-extension/
├── manifest.json            # 插件清单（Manifest V3，含 background service worker）
├── background.js            # Background Service Worker（TokenHub 请求代理，CORS 修复）
├── popup.html               # popup 页面骨架（含视图切换 tab）
├── popup.js                 # 入口控制器（视图切换 + 数据加载分发 + background 通信 + generation 竞态保护）
├── api.js                   # Qoder API 请求与分页模块（含配额接口）
├── aggregator.js            # Qoder 数据聚合模块（按天聚合 + 日内小时曲线 aggregateHourly）
├── quota.js                 # Qoder 配额计算模块（重置日/每日可用规划/今日剩余预估 buildTodayEstimate）
├── renderer.js              # Qoder 渲染模块（表格+配额卡片+今日预估+公共状态）
├── tokenhub-api.js          # TokenHub API 请求与分页模块（含额度接口，popup/worker 双环境兼容）
├── tokenhub-quota.js        # TokenHub 配额计算模块（周期重置日/每日可用规划/今日剩余预估/模型名映射）
├── tokenhub-aggregator.js   # TokenHub 数据聚合与时间过滤模块（含日内小时曲线 tokenhubAggregateHourly）
├── tokenhub-renderer.js     # TokenHub 渲染模块（表格+配额卡片+今日预估+dayTotals 汇总+模型视图渲染）
├── styles.css               # 样式（极简黑白 + 品牌色点缀，方案 B）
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

TokenHub 请求经 background service worker 代理执行（popup 直接跨域 POST 会被 CORS preflight 拦截）：

```
popup.js ──chrome.runtime.sendMessage──▶ background.js ──fetch──▶ token-hub.alibaba-inc.com
        ◀──{ok, data | error}──────────          （host_permissions 授权，不受页面 CORS 限制）
```

用量明细接口（background 内执行）：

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

- 自动携带 token-hub.alibaba-inc.com 登录态 cookie（`credentials: include`，background worker 中执行）
- 请求头补齐 `Accept-Language`，贴近真实浏览器请求
- 响应 `data.items`（明细，含 `chargedAt` / `appName` / `packCode` / `consumeCredits`）、`data.dayTotals`（按天汇总）、`data.hasMore` / `data.nextCursor`（游标分页）
- `hasMore && nextCursor` 时循环拉取全量，15s 超时保护，最大 50 页限制
- 接口按周期返回全量明细，时间范围（今天/昨天/近7天/近30天）在本地按 `chargedAt` 过滤
- 401/403 或 `errorCode` 非 0 时提示登录过期并支持一键跳转 TokenHub 用量分析页重新登录

额度接口（当前周期配额 + 模型名映射，background 内执行）：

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
- **会话级缓存**（popup 生命周期内）：usage 明细与 quota 额度各缓存请求 Promise（5 分钟时效），切换时间范围（今天/昨天/近7天/近30天）与视图（TokenHub↔Qoder↔模型）零网络请求、本地过滤即时渲染；手动点「重试」或登录过期后强制刷新；重新打开 popup 全量刷新（storage 缓存兜底冷启动）
- 结合 `cycle`（优先 `dateTo` 周期截止日，回退 `startDay` 规则）与近 30 天日均用量计算每日可用规划
- 401/403 或 `errorCode` 非 0 时走登录过期处理

### 请求架构与竞态处理

- Qoder 请求：popup 直接 fetch（正常工作，保持现状）
- TokenHub 请求：popup → `chrome.runtime.sendMessage` → background service worker fetch（CORS 豁免）
- 错误对象跨 message channel 需序列化：background 返回 `{ok:false, error:{message, status}}`，popup 侧还原为带 `status` 的 Error
- AbortSignal 无法跨 channel 传递：background 侧保留 15s 超时；popup 侧用「加载代数 generation」比对忽略过期响应——generation 只在 `loadTokenHubData` 入口（用户切换时间范围/视图）递增，配额规划等内部请求不影响主流程有效性判断；主流程 usage 结果以 Promise 形式传给配额规划复用，避免重复全量请求

## License

MIT

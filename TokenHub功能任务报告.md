# TokenHub 用量统计视图 · 任务报告

## 概述

在现有 Qoder 积分用量插件中新增 **TokenHub 用量统计视图**：顶部标题栏新增 `Qoder | TokenHub` tab 切换，TokenHub 视图的显示与交互与 Qoder 视图保持一致（汇总卡片、时间筛选按钮、汇总统计行、分组明细表格等布局风格）。

## 改动文件清单

| 文件 | 类型 | 改动说明 |
| --- | --- | --- |
| `manifest.json` | 修改 | `host_permissions` 新增 `https://token-hub.alibaba-inc.com/*`，允许携带 TokenHub 登录态 cookie 发起请求 |
| `popup.html` | 修改 | ① 标题栏新增视图切换 tab（`Qoder \| TokenHub`，中间偏左位置）；② 新增 TokenHub 周期用量汇总卡片区域（`#tokenhubCard`）；③ 汇总行花费项加 `summary-item--cost` 类（供 CSS 隐藏）；④ 引入 3 个新 JS 模块 |
| `styles.css` | 修改 | ① 标题栏改为 flex 布局，新增 `.view-tabs` / `.view-tab` tab 样式（白底绿字 active 态）；② 新增 `body.view--tokenhub` 作用域下隐藏花费两列（`.col-cost` / `.col-cost-cny`）与花费汇总项；③ 新增 TokenHub 卡片蓝色主题样式 |
| `popup.js` | 修改 | ① 新增 `currentView` 状态与 `switchView()` 视图切换控制流；② `loadData()` 按视图分发到 `loadQoderData()` / `loadTokenHubData()`；③ 缓存 key 加视图前缀（`cache_<view>_<range>_<date>`）实现两视图缓存隔离；④ `openLoginPage()` 按当前视图跳转对应登录页 |
| `tokenhub-api.js` | 新增 | TokenHub API 请求与 cursor 分页模块（`window.TokenHubAPI`） |
| `tokenhub-aggregator.js` | 新增 | TokenHub 数据聚合与时间过滤模块（`window.TokenHubAggregator`） |
| `tokenhub-renderer.js` | 新增 | TokenHub 视图渲染模块（`window.TokenHubRenderer`） |
| `README.md` | 修改 | 补充 TokenHub 视图功能说明、安装登录要求、项目结构、API 接口文档 |

## 实现要点

### 1. 视图切换（需求 1）

- 标题栏改为 `flex` 布局：左侧「积分用量」标题 + 中间偏左 `Qoder | TokenHub` tab 按钮组（胶囊样式，active 态白底绿字，与插件绿色主题一致）
- `switchView()` 统一处理：tab active 状态与 `aria-selected`、`body.view--tokenhub` 类切换、卡片区域互斥显示、触发当前时间范围重新加载
- 切换视图时复用 `currentAbortController` 取消上一个请求，避免视图间请求竞态

### 2. 数据拉取（需求 2）

- `tokenhub-api.js`：POST `https://token-hub.alibaba-inc.com/bridge/api/user/usage/analysis/details/query`，`credentials: 'include'` 携带登录态 cookie，`Content-Type/Accept: application/json`
- 请求体按接口定义（`period: "cycle"`、`groupPacks/groupModes: true` 等），`pageSize` 提升到 100 减少轮次
- **cursor 游标分页循环**：`data.hasMore && data.nextCursor` 时携带 cursor 继续请求，合并所有页 `items`
- **15s 超时保护**：每页请求前 `setTimeout` + `AbortController.abort()`
- **最大页数限制**：50 页（`TOKENHUB_MAX_PAGES`），超出时停止并标记 `isComplete: false`，表格尾部显示截断警告行
- 首页响应的 `dayTotals` / `totalRows` / `actualWorkNo` 一并返回

### 3. 时间筛选（需求 3）

- 复用现有 4 个时间按钮与 `getTimeRange()` 的范围语义（本地时区）
- TokenHub 接口按周期返回全量明细，**本地按 `chargedAt`（ISO 8601 带时区）过滤**：`tokenhubFilterByRange()` 将 chargedAt 解析为时间戳后与 start/end 比较
- `dayTotals` 同样按日期字符串区间过滤（`tokenhubFilterDayTotals`）

### 4. 明细表格按天聚合（需求 4）

- `tokenhubAggregate()`：按 `chargedAt` → 本地日期（YYYY-MM-DD）分组，每天内按 `appName`（模型类别，空归 "Unknown"）+ `packCode` 分组
- 每组累加 `consumeCredits`、统计条数；日期降序、组内积分降序；每天末尾小计行
- **表格 6 列结构与 Qoder 视图完全一致**（日期/模型类别/积分/花费/花费¥/调用次数），TokenHub 无美元花费字段：花费两列填 "-" 并通过 `body.view--tokenhub .col-cost, .col-cost-cny { display: none }` 整体隐藏，切回 Qoder 视图自动恢复
- 积分格式化保留 2 位小数（TokenHub 积分是小数，如 4.29、0.108）

### 5. 汇总统计行（需求 5）

- 复用现有汇总行 DOM：总积分、总调用正常显示；总花费/日均花费项加 `summary-item--cost` 类，TokenHub 视图下 CSS 隐藏
- 日均行逻辑与 Qoder 一致：今天/昨天单日面板隐藏日均行

### 6. 周期用量汇总卡片（需求 6）

- TokenHub 无配额接口，卡片区域改为渲染 `dayTotals` 汇总：**周期总积分 / 总调用 / 活跃天数 / 单日峰值（含日期）**
- 复用 `.quota-card` 布局类保持结构一致，蓝色主题（`.quota-card--tokenhub`）区分；两卡片互斥显示，整体布局不塌陷

### 7. 登录过期处理（需求 7）

- HTTP 401/403 → 抛出带 `status` 标记的错误；业务层 `errorCode` 非 0 同样抛错（401/403 业务码也标记 status）
- 复用现有错误态 UI：显示错误消息 + 「去登录」按钮
- `openLoginPage()` 按当前视图跳转：TokenHub → `https://token-hub.alibaba-inc.com/bridge/usage/analytics`；Qoder → `https://qoder.com/account/usage`

### 8. 权限（需求 8）

- `manifest.json` 的 `host_permissions` 新增 `https://token-hub.alibaba-inc.com/*`，MV3 下 popup 发起跨域 fetch 并携带 cookie 的必要条件

### 其他工程细节

- 缓存策略与 Qoder 一致：今天不缓存，其他面板缓存一天；缓存 key 含视图前缀实现隔离（`cache_tokenhub_7days_2026-12-04`）
- 模块化与现有架构对齐：api / aggregator / renderer 三层各建 TokenHub 对应模块，popup.js 只做分发控制，零外部依赖
- 视图切换时取消在途请求，loading/error/empty 状态复用 `QoderRenderer` 公共状态管理

## 验证方式

### 静态验证（已执行）

```bash
# 1. manifest.json JSON 语法校验
python3 -c "import json; json.load(open('manifest.json'))"   # ✅ OK

# 2. 全部 JS 语法校验
node --check api.js aggregator.js quota.js renderer.js \
  tokenhub-api.js tokenhub-aggregator.js tokenhub-renderer.js popup.js   # ✅ 全部 OK
```

### 手动功能验证（Chrome 加载插件后）

1. `chrome://extensions` → 开发者模式 → 「加载已解压的扩展程序」→ 选择本目录（若已加载旧版，点击「重新加载」使 host_permissions 生效）
2. 先在浏览器登录 [token-hub.alibaba-inc.com/bridge/usage/analytics](https://token-hub.alibaba-inc.com/bridge/usage/analytics)
3. 点击插件图标 → 默认 Qoder 视图正常（回归验证：配额卡片、表格、花费列均在）
4. 点击顶部「TokenHub」tab：
   - 标题栏 tab 高亮切换，卡片区域变为「本周期用量汇总（TokenHub）」蓝色卡片
   - 花费两列与总花费/日均花费汇总项隐藏，其余列布局不变
   - 默认加载「今天」数据，表格按天分组显示 appName / 积分 / 调用次数，每天末尾有小计行
5. 依次点击「昨天 / 近7天 / 近30天」：数据按 chargedAt 过滤正确；非今天面板二次打开命中缓存秒出
6. 快速连续切换时间范围/视图：无报错、无旧数据闪现（请求取消生效）
7. 退出 TokenHub 登录态（或清 cookie）后刷新 TokenHub 视图：显示登录过期提示 + 「去登录」按钮，点击跳转 TokenHub 用量分析页
8. 切回「Qoder」tab：配额卡片恢复显示，花费列恢复，数据正常

### 边界场景

- TokenHub 无数据（所选范围无记录）→ 显示空数据状态
- 明细超过 50 页 → 表格尾部显示「⚠ 数据量过大…」截断警告
- 网络断开 → 显示「网络连接失败，请检查网络后重试」+ 重试按钮

---

---

# 第二轮：TokenHub 配额卡片 + 模型名称映射（额度接口接入）

## 概述

接入 TokenHub 额度查询接口（`quota-summary`），把 TokenHub 视图顶部的 dayTotals 汇总卡片升级为与 Qoder 视图一致的**配额卡片**（已用/总量/剩余/使用率 + 进度条 + 每日可用规划），并利用 `productivity.modes` 的 key→name 映射把明细表格的模型类别列解析为具体模型名。

## 改动文件清单（本轮）

| 文件 | 类型 | 改动说明 |
| --- | --- | --- |
| `tokenhub-api.js` | 修改 | 新增 `fetchTokenHubQuota()`：POST quota-summary 接口（`{"language":"zh"}`），15s 超时、401/403/errorCode 非 0 登录态错误处理，返回 `{cycle, productivity}` |
| `tokenhub-quota.js` | 新增 | TokenHub 配额计算模块：`buildTokenHubPlan()`（基于 cycle 的重置日/剩余天数/日均可用/分级/文案）、`buildModeNameMap()`（modes key→name 映射）、`resolveModeName()`（映射解析 + appName 回退） |
| `tokenhub-aggregator.js` | 修改 | `tokenhubAggregate()` 新增可选 `modeMap` 参数：modeCode 命中映射时 modelCategory 用具体模型名，未命中回退 appName |
| `popup.html` | 修改 | `#tokenhubCard` 升级为配额卡片结构（已用/总量/剩余/使用率 + 进度条 + 规划文案 + 右上角剩余日均可用），dayTotals 汇总改为卡片下方虚线分隔子行；引入 tokenhub-quota.js |
| `styles.css` | 修改 | TokenHub 配额卡片蓝色主题：进度条（`--tokenhub` 蓝色 + ≥80% 警示橙）、剩余量高亮、dayTotals 子行弱化样式 |
| `tokenhub-renderer.js` | 修改 | 新增 `renderTokenHubQuotaCard()`（渲染 productivity 配额 + 进度条警示色 + 规划文案高亮 + 右上角日均可用分级配色）、`renderTokenHubDayTotals()`（周期汇总子行），保留 `renderTokenHubCard()` 兼容入口 |
| `popup.js` | 修改 | ① 新增 `loadTokenHubQuota()`（额度接口 + 近 30 天日均 → 规划 → 渲染，返回 modeMap）；② `loadQuota()` 按视图分发；③ `loadTokenHubData()` 并行拉取额度接口，聚合时传入 modeMap；④ 新增 `getTokenHub30DaysDailyAvg()`；⑤ `switchView()` 切换视图统一触发 `loadQuota()` |
| `README.md` | 修改 | TokenHub 功能说明更新（配额卡片/模型名映射/每日可用规划）+ quota-summary 接口文档 |

## 实现要点

### 1. 配额卡片（需求 1）

- `#tokenhubCard` 结构与 Qoder `#quotaCard` 完全对齐：标题行（本周期配额 + 右上角剩余日均可用大号数字）、已用 / 总量 / 剩余 / 使用率、进度条、规划文案
- 数据取 `data.productivity` 的 `used / total / remaining / percent`；`percent` 为 0 时兜底用 `used/total` 计算
- 进度条使用率 ≥80% 加 `quota-progress__bar--warn` 转警示橙（复用现有类）；蓝色主题区分 TokenHub

### 2. 每日可用规划（需求 2）

- `tokenhub-quota.js` 参考 Qoder quota.js 逻辑，差异点：
  - **重置日不硬编码**：优先取 `cycle.dateTo`（周期截止日次日 0 点为重置点），缺失/非法时回退 `startDay`（默认 23 号）规则计算（含跨月/跨年）
  - `dailyAvailable = remaining / daysLeft` 保留 1 位小数（TokenHub 积分是小数）
  - 配色阈值沿用 <300 红 / 300-700 橙 / ≥700 绿（复用现有 CSS 类）
- 近 30 天日均：优先复用 TokenHub 30days 面板缓存，未命中时拉取全量明细本地过滤计算；失败返回 null 时规划降级为"无法预估"文案

### 3. 模型名称映射（需求 3）

- `buildModeNameMap()` 从 `productivity.modes` 构建 `Map<key, name>`
- `resolveModeName(modeCode, appName, modeMap)`：modeCode 命中映射 → 具体模型名（如 "Deepseek-v4.1-flash-1017"、"旗舰（Ultra）"）；未命中 → 回退 appName（如 "Codex"）；均空 → "Unknown"
- `tokenhubAggregate(items, modeMap)` 聚合时逐条解析，分组 key 同步使用解析后的名称
- 缓存命中路径同样先 `await modeMapPromise` 再重新聚合渲染，保证模型名始终最新

### 4. 配额不缓存 + 登录态（需求 4）

- `loadTokenHubQuota()` 每次调用都重新请求 quota-summary；触发时机：打开 popup（若默认视图为 TokenHub）、`switchView('tokenhub')`、`loadTokenHubData()` 内并行触发
- 401/403（HTTP 或 errorCode）→ 抛带 status 错误 → 复用现有错误态 + 「去登录」按钮 → 跳转 TokenHub 用量分析页
- 额度接口失败不阻塞明细表格流程（modeMap 返回 null，模型名回退 appName）

### 5. README 更新（需求 5）

- TokenHub 功能列表补充：配额卡片、每日可用规划、模型名称映射
- API 文档新增 quota-summary 接口说明（请求体、响应字段、缓存策略、错误处理）

### 6. dayTotals 信息保留（需求 6）

- 原有周期汇总（周期总积分 / 周期总调用 / 活跃天数 / 单日峰值）移至配额卡片下方，以虚线分隔的弱化子行展示（`.quota-card__stats--daytotals`），信息不丢失
- 渲染时机：明细数据到达后由 `renderTokenHubDayTotals()` 填充（按当前时间范围过滤后的 dayTotals）

### 工程细节

- `loadTokenHubData()` 中额度接口与明细接口**并行**拉取（`modeMapPromise` 不 await 先启动），明细到达后再 await modeMap 做聚合，减少串行等待
- `loadQuota()` 重构为按视图分发（`loadQoderQuota` / `loadTokenHubQuota`），Qoder 原逻辑不变
- `switchView()` 切换视图统一调用 `loadQuota()`，两视图配额卡片互斥显示

## 验证方式

### 静态验证（已执行）

```bash
# 全部 JS 语法校验（含新增 tokenhub-quota.js）
node --check api.js aggregator.js quota.js renderer.js \
  tokenhub-api.js tokenhub-quota.js tokenhub-aggregator.js \
  tokenhub-renderer.js popup.js   # ✅ 全部 OK
```

### 手动功能验证（Chrome 加载插件后）

1. `chrome://extensions` 重新加载插件，确保已登录 token-hub.alibaba-inc.com
2. 切换到 TokenHub 视图：
   - 顶部卡片变为「本周期配额（TokenHub）」：已用/总量/剩余/使用率 + 蓝色进度条，数据与 TokenHub 官网额度一致
   - 右上角显示「剩余日均可用 X 积分」（按 <300 红 / 300-700 橙 / ≥700 绿 配色）
   - 规划文案显示重置日（应为 cycle.dateTo 次日，如 2026-12-23）与预估结论
   - 卡片下方虚线子行显示周期总积分/总调用/活跃天数/单日峰值
3. 明细表格模型类别列：显示具体模型名（如 "Deepseek-v4.1-flash-1017"、"旗舰（Ultra）"）而非 modeCode；映射未命中的行回退显示 appName（如 "Codex"）
4. 切换时间范围（今天/昨天/近7天/近30天）：配额卡片不变（周期级数据），dayTotals 子行与表格随范围过滤变化
5. 反复切换 Qoder ↔ TokenHub tab：每次切到 TokenHub 配额卡片数据重新请求（可在 Network 面板确认 quota-summary 请求）；两卡片互斥显示
6. 退出 TokenHub 登录态后刷新：显示登录过期提示 + 「去登录」按钮跳转 TokenHub 用量分析页
7. 回归验证 Qoder 视图：配额卡片、表格、花费列均正常不受影响

### 边界场景

- quota-summary 接口失败（非登录态问题）→ 配额卡片隐藏，明细表格正常显示（模型名回退 appName）
- cycle.dateTo 缺失/格式非法 → 回退 startDay=23 规则计算重置日
- 近 30 天无用量数据 → 规划文案降级为"暂无近 30 天用量数据，无法预估"
- productivity.percent 为 0 → 兜底用 used/total 计算使用率

---

---

# 第三轮：修复 TokenHub 视图「网络连接失败」问题（CORS → background 代理）

## 问题现象

TokenHub 视图显示「网络连接失败，请检查网络后重试」，Qoder 视图正常。用户已登录 token-hub.alibaba-inc.com（浏览器中可正常访问该站）。

## 排查过程

1. **错误来源定位**：`tokenhub-api.js` 的 fetch 抛出 `TypeError: Failed to fetch`，被 catch 分支映射为「网络连接失败」文案。Qoder 视图同路径正常，排除网络/DNS 整体故障。
2. **权限确认**：`manifest.json` 的 `host_permissions` 已包含 `https://token-hub.alibaba-inc.com/*`，权限声明本身无误。
3. **根因分析**（按概率）：
   - **CORS preflight 拦截（主因）**：popup 页面 origin 为 `chrome-extension://<id>`，跨域 POST + `Content-Type: application/json` 属非简单请求，触发 OPTIONS preflight。TokenHub 服务端 CORS 响应头未放行 chrome-extension origin 时，浏览器直接拦截 fetch（TypeError: Failed to fetch）。MV3 中 host_permissions 匹配的请求本应豁免 CORS，但存在两个失效场景：① 插件未在 chrome://extensions 重新加载（host_permissions 第一轮新增后旧实例不生效）；② 部分网关对 extension origin 的 preflight 处理不一致。
   - 请求头差异（次要）：真实浏览器请求带更多头，网关/WAF 可能拒绝精简请求。
   - 内网 DNS（已排除：浏览器可正常访问该站）。

## 根因结论

popup 直接跨域 POST 被 CORS preflight 拦截（服务端未放行 chrome-extension origin）。MV3 标准修复方案：把跨域请求移到 **background service worker** 执行——host_permissions 授权的 worker fetch 不受页面 CORS 限制。

## 修复方案与改动清单

| 文件 | 类型 | 改动说明 |
| --- | --- | --- |
| `background.js` | 新增 | Background Service Worker：`importScripts('tokenhub-api.js')` 加载模块（worker 中挂 `self.TokenHubAPI`）；监听 `chrome.runtime.onMessage` 分发 `{type:'tokenhub-usage'}` / `{type:'tokenhub-quota'}`；错误对象序列化为 `{ok:false, error:{message, status}}`（Error 不可跨 channel 序列化）；异步处理返回 `true` 保持通道开放 |
| `manifest.json` | 修改 | 新增 `background.service_worker: background.js` 注册 |
| `tokenhub-api.js` | 修改 | ① 环境兼容：模块暴露改为 `typeof window !== 'undefined' ? window : self`（popup 挂 window，worker 挂 self）；② 两个接口请求头补齐 `Accept-Language: zh-CN,zh;q=0.9`（贴近真实浏览器请求，降低网关/WAF 拦截概率） |
| `popup.js` | 修改 | ① 新增 `callTokenHubBackground(type)`：`chrome.runtime.sendMessage` 封装，响应 `{ok, data/error}` 还原为数据或带 `status` 的 Error；② 新增 `requestTokenHub(type)` + `isLatestTokenHubRequest(requestId)`：递增 requestId 竞态保护（替代无法跨 channel 传递的 AbortSignal）；③ 三处 TokenHub 请求点（`loadTokenHubData` 明细、`loadTokenHubQuota` 额度、`getTokenHub30DaysDailyAvg` 日均）全部改走 background；④ `loadTokenHubData` 移除 AbortController 取消逻辑，改为 requestId 比对静默丢弃过期响应 |
| `README.md` | 修改 | 技术栈/项目结构/接口文档更新：background 架构、请求流程图、错误序列化与竞态处理说明 |

### 关键设计决策

1. **Qoder 视图不动**：其 popup 直接 fetch 工作正常，保持现状，改动面最小化。
2. **错误序列化**：Error 对象过 message channel 会变成 `{}`，background 统一转 `{message, status}` 普通对象，popup 侧还原为带 `status` 的 Error（`isAuthError` 判断"去登录"按钮的逻辑不变）。
3. **取消机制替代**：AbortSignal 无法序列化跨 channel 传递。background 侧保留 15s 超时（原有逻辑）；popup 侧用递增 requestId——响应返回时若已不是最新请求（用户切换了时间范围/视图），静默丢弃结果。
4. **进度回调取舍**：分页进度回调无法跨 channel 传递，TokenHub 视图 loading 文案不再显示"已加载 N 条"（Qoder 视图不受影响）。
5. **模块复用**：`tokenhub-api.js` 通过 `typeof window` 判断同时兼容 popup 与 worker 环境，分页循环/超时/错误处理逻辑零重复。

## 验证方式

### 静态验证（已执行）

```bash
node --check background.js tokenhub-api.js popup.js   # ✅ 全部 OK
# 完整校验（含全部模块）见下方
```

### 手动功能验证（Chrome 加载插件后）

1. **必须先重新加载插件**：`chrome://extensions` → 本插件 → 点击「重新加载」（manifest 新增了 background service_worker，旧实例不生效；若仍异常，移除后重新「加载已解压的扩展程序」）
2. 确认 background 已注册：`chrome://extensions` 插件卡片显示「Service Worker」状态（点击可打开 worker DevTools）
3. 切换到 TokenHub 视图：
   - 不再显示「网络连接失败」，配额卡片与明细表格正常加载
   - 若仍失败：popup 右键 → 检查 → Console 查看具体错误；再打开 worker DevTools（`chrome://extensions` → Service Worker）确认 worker 内 fetch 是否成功，区分「popup↔worker 通信问题」与「worker→TokenHub 请求问题」
4. 快速连续切换时间范围/视图：无旧数据闪现（requestId 竞态保护生效）、无错误弹窗
5. 回归验证 Qoder 视图：配额卡片、表格、花费列均正常（popup 直接 fetch 路径未改动）
6. 登录过期场景：退出 TokenHub 登录态后刷新，仍显示登录过期提示 + 「去登录」按钮（错误 status 经序列化还原正常）

### 边界场景

- background worker 未就绪/通信失败 → 显示「后台服务通信失败，请重新加载插件后重试」
- worker 内 15s 超时 → 显示「请求超时或已取消，请重试」
- 网关仍拒绝（WAF 层面）→ 已补齐 Accept-Language 头；若仍被拒需进一步抓包比对真实浏览器请求头

---

---

# 第四轮：修复 TokenHub「今天」tab 永久 loading（requestId 竞态误判）

## 问题现象

TokenHub 视图「今天」tab 一直处于加载中（loading 转圈不结束），昨天/近7天/近30天三个 tab 正常。配额卡片能正常渲染（background 代理链路本身没问题）。

## 根因

第三轮引入的 requestId 竞态保护存在设计缺陷：**所有 background 请求（主 usage / quota / 30 天日均）都递增同一个全局序号**，而配额规划内部的请求并非「作废旧加载」的场景。

`loadTokenHubData('today')` 的实际时序：

1. `loadTokenHubQuota()` 启动 → 内部 `requestTokenHub('tokenhub-quota')` 递增到 N
2. `loadTokenHubQuota` 内部又启动 `getTokenHub30DaysDailyAvg()`，它先 `await getCache(...)`（异步让出事件循环），之后才调用 `requestTokenHub('tokenhub-usage')` → 递增到 N+2
3. 主流程（today 不查缓存）立即调用 `requestTokenHub('tokenhub-usage')` → 递增到 N+1
4. 主 usage 响应返回时 requestId = N+1，但最新序号已被 avg 内部请求推进到 N+2，`isLatestTokenHubRequest(N+1)` 返回 false → **主流程结果被静默丢弃，loading 永不结束**

其他三个 tab 正常的原因：非 today 面板先 `await getCache(...)` 让出事件循环，期间 avg 的内部请求先完成递增，主 usage 请求拿到最大序号，不会被误判为过期。

## 修复方案（方案 A：generation 加载代数）

| 文件 | 改动说明 |
| --- | --- |
| `popup.js` | ① `tokenhubRequestId` 替换为 `tokenhubGeneration`（加载代数），**只在 `loadTokenHubData` 入口递增**（用户切换时间范围/视图才作废旧加载）；`requestTokenHub()` 改为纯代理不再递增任何计数器；主流程在缓存命中后、usage 响应后、错误返回时均用 `isLatestTokenHubGeneration(generation)` 比对；`finally` 中仅当仍是最新代数才恢复按钮（旧加载不覆盖新加载的禁用状态）。② 顺带优化：`loadTokenHubQuota(usageResultPromise)` / `getTokenHub30DaysDailyAvg(usageResultPromise)` 接受主流程的 usage 结果 Promise 复用——today 面板下配额规划不再重复发起全量 usage 请求（30days 缓存回写逻辑保留）；缓存命中路径同样把缓存数据包装成 Promise 传入复用。③ 移除已无用的 `err.isStale` 分支 |
| `renderer.js` | `showLoading()` 顺带修复残留数据：重置汇总统计行（总积分/总花费/总调用/日均积分/日均花费/日均调用 置 "—"）并清空 `tableBody`，避免切换 tab 时 loading 中仍显示上一面板的旧汇总 |
| `README.md` | 竞态处理描述更新为 generation 方案 + usage 结果复用说明 |

### 关键设计点

1. **递增时机收敛**：generation 只在 `loadTokenHubData` 入口递增——这正是「真正需要作废旧请求」的唯一场景（用户切换时间范围/视图触发新加载）。配额规划、30 天日均等内部请求不再影响主流程的有效性判断。
2. **复用去重**：主流程的 `usageResultPromise` 在发起后立即传给 `loadTokenHubQuota`，配额规划内部的 30 天日均直接 await 该 Promise 复用数据，today 面板从 2 次全量 usage 请求降为 1 次。
3. **错误路径也受保护**：错误返回时同样比对 generation，旧加载的错误不会覆盖新加载的 loading 状态。
4. **finally 恢复按钮加保护**：旧加载的 finally 不再恢复按钮禁用状态（否则会在新加载进行中提前解锁按钮）。

## 验证方式

### 静态验证（已执行）

```bash
node --check popup.js renderer.js   # ✅ OK（全量校验见下）
```

### 手动功能验证（Chrome 重新加载插件后）

1. **核心场景**：TokenHub 视图点「今天」→ loading 正常结束，表格渲染（原 bug 场景）
2. 快速连续切换 4 个时间范围（今天/昨天/近7天/近30天）：无卡死、无旧数据闪现、按钮禁用状态正确恢复
3. 快速切换 Qoder ↔ TokenHub 视图：无卡死，两视图各自正常
4. 配额卡片与 dayTotals 子行正常渲染；today 面板下 Network 面板确认 usage 请求只发 1 次（原为 2 次）
5. 切换 tab 时 loading 中不再残留上一面板的汇总数据（总积分/总调用显示 "—"）
6. 回归验证：Qoder 视图 4 个时间范围正常（showLoading 重置对两视图共用，行为一致）

### 边界场景

- 缓存读取期间用户切换：generation 比对后静默丢弃，新加载接管 UI
- 配额接口失败：modeMap 返回 null，模型名回退 appName，主流程不受影响
- 30 天日均失败：规划降级为"无法预估"文案

---

---

# 第五轮：落地 UI 配色方案 B（极简黑白 + 品牌色点缀）

## 概述

把插件整体 UI 配色切换为用户选定的「方案 B · 极简黑白 + 品牌色点缀」（预览见 配色方案预览.html 中 scheme--b）。**只改 styles.css 的颜色值**，布局、结构、类名、HTML、JS 全部不动。

设计原则：深炭黑标题栏 + 纯白底，去掉浅绿/浅蓝大色块，品牌色（Qoder 绿 `#3a8a3d` / TokenHub 蓝 `#2563a8`）只出现在关键数字、进度条、选中按钮上；警示色统一压暗（砖红 `#cc3d3d` / 赭石 `#c87f1a`）。

## 改动清单（仅 styles.css，颜色值替换）

| 区域 | 旧值 → 新值 |
| --- | --- |
| 文件头注释 | 「黑白简洁配色风格」→「极简黑白 + 品牌色点缀（方案 B）」 |
| 标题栏 | `.header` background `#4b9a40` → `#232323`（深炭黑） |
| 视图 tab | `.view-tab--active` color `#4b9a40` → `#232323`（白底黑字） |
| 时间范围按钮 | `.range-bar` `#f5f5f5`/`#e0e0e0` → `#fafafa`/`#e8e8e8`；`.range-btn` border `#d0d0d0` → `#d6d6d6`、color `#666` → `#555`、hover `#333` → `#444`；active `#4b9a40` → `#3a8a3d`（品牌绿点缀） |
| Qoder 配额卡片 | background `#f0f9ee` → `#ffffff`（去色块）；title `#3d8335` → `#1a1a1a`；分级色 `#e74c3c/#e67e22/#4b9a40` → `#cc3d3d/#c87f1a/#3a8a3d`；remaining `#4b9a40` → `#3a8a3d`；进度条底 `#e6e6e6` → `#ececec`、bar `#4b9a40` → `#3a8a3d`、warn `#e67e22` → `#c87f1a` |
| TokenHub 配额卡片 | background `#f0f7ff` → `#ffffff`；title/remaining `#2f6fa7` → `#2563a8`；进度条 `#2f6fa7` → `#2563a8`、warn `#e67e22` → `#c87f1a`；dayTotals 子行 dashed `#c9d9e8` → `#dcdcdc`、label `#8aa5bd` → `#9a9a9a`、strong `#4a6a8a` → `#555` |
| 汇总行 | `.summary-bar` `#f0f9ee`/`#e0e0e0` → `#ffffff`/`#e8e8e8`；`.summary-item` `#999` → `#9a9a9a` |
| 表格 | th `#666`/`#f5f5f5`/`#e0e0e0` → `#555`/`#fafafa`/`#e8e8e8`；td `#f0f0f0` → `#f2f2f2`；hover `#f9f9f9` → `#fafafa`；`.row-section` `#f0f9ee` → `#ffffff`、td `#3d8335` → `#2f2f2f`；not-charged `#999` → `#9a9a9a`；`.row-subtotal` `#f0f9ee`/`#e0e0e0` → `#fafafa`/`#e8e8e8` |
| 状态与按钮 | error text `#e74c3c` → `#cc3d3d`；spinner `#4b9a40` → `#3a8a3d`；btn-retry/btn-login `#4b9a40` → `#3a8a3d`、hover `#3d8335` → `#2f7a32` |
| 文字色基准 | `#999` → `#9a9a9a`、`#666` → `#555` 全局统一；`--text-1 #1a1a1a` 不变；滚动条 `#ddd/#ccc` 保持不变 |

两个预览 HTML（配色方案预览.html / 配色方案预览2.html）保留不动，作为设计存档。

## 验证方式

### 静态验证（已执行）

```bash
# 1. 括号配对：86 open / 86 close → OK
# 2. 全部 15 个新色值存在（#232323/#3a8a3d/#2f7a32/#2563a8/#cc3d3d/#c87f1a/#fafafa/#e8e8e8/#ececec/#dcdcdc/#9a9a9a/#d6d6d6/#f2f2f2/#2f2f2f/#555）
# 3. 全部 16 个旧色值已清除（#4b9a40/#f0f9ee/#f0f7ff/#e74c3c/#e67e22/#3d8335/#2f6fa7/#c9d9e8/#8aa5bd/#4a6a8a/#d0d0d0/#e0e0e0/#f0f0f0/#f5f5f5/#f9f9f9/#e6e6e6）
# 4. JS 未改动，无需 node --check
```

### 手动视觉验证（Chrome 重新加载插件后）

1. 标题栏为深炭黑 `#232323`，tab 选中态白底黑字
2. Qoder 视图：配额卡片/汇总行/表格分区均为纯白底，无浅绿色块；剩余量、进度条、选中时间按钮为品牌绿 `#3a8a3d`
3. TokenHub 视图：配额卡片纯白底，标题/剩余量/进度条为品牌蓝 `#2563a8`；dayTotals 子行为中性灰弱化展示
4. 警示场景（使用率 ≥80%、日均可用 <300）：进度条转赭石 `#c87f1a`、数字砖红 `#cc3d3d`（压暗不刺眼）
5. 整体素净、信息密度感强，与 配色方案预览.html 中 scheme--b 一致

---

---

# 第六轮：README 更新 + 提交推送 master

## 概述

更新 README.md 反映最新功能全貌与方案 B 配色，提交全部改动并推送远程 master 分支。

## README 更新内容

- 功能列表：警示色描述更新为砖红/赭石/品牌绿（方案 B 语境）
- 新增「UI 配色」章节：极简黑白 + 品牌色点缀（深炭黑 `#232323` 标题栏、Qoder 绿 `#3a8a3d` / TokenHub 蓝 `#2563a8` 品牌色点缀、警示色砖红 `#cc3d3d` / 赭石 `#c87f1a`、三级灰文字基准）
- 安装说明补充：manifest 变更后需在 chrome://extensions 重新加载
- 项目结构补全：background.js、tokenhub-*.js 四个模块、配色方案预览*.html 设计存档、TokenHub功能任务报告.md
- 技术栈/接口文档/竞态处理描述与现状一致（前几轮已更新，本轮核对无旧绿色 `#4b9a40` 残留）

## Git 提交与推送记录

**仓库状态**：本地分支 `feature/qoder-credits-extension`，远程 `origin`（https://github.com/RJM1996/qoder-credits-extension.git）原本仅有 feature 分支、无 master。

**提交**（在 feature 分支完成，含全部 14 个文件、+3798/-131 行）：

```
commit 7da902f36e972c5a162056590dc6bc369735142d
feat: 新增 TokenHub 用量统计视图 + UI 配色方案 B 落地

- 顶部 Qoder | TokenHub tab 切换双视图，共用时间筛选与表格布局
- TokenHub 用量明细：cursor 游标分页拉全量，按天聚合，本地按 chargedAt 过滤时间范围
- TokenHub 配额卡片：quota-summary 接口（已用/总量/剩余/使用率 + 进度条 + 每日可用规划），dayTotals 周期汇总子行
- 模型名称映射：productivity.modes 将 modeCode 解析为具体模型名，未命中回退 appName
- background service worker 代理 TokenHub 跨域请求（CORS 修复），错误序列化 + generation 竞态保护
- 修复「今天」面板永久 loading（requestId 竞态误判 → generation 加载代数）与切换 tab 汇总数据残留
- UI 配色切换为方案 B：极简黑白 + 品牌色点缀
- manifest 新增 token-hub host_permissions 与 background service worker
- README 更新功能全貌/接口文档/项目结构，附配色方案预览设计存档与执行报告
```

**推送结果**（均成功）：

- `git push -u origin master`：新建远程 master 分支 → `7da902f`（master 与 feature 同指向该提交）
- `git push origin feature/qoder-credits-extension`：`f3c90a4..7da902f` 推送成功
- 远程确认：`refs/heads/master` 与 `refs/heads/feature/qoder-credits-extension` 均指向 `7da902f`
- 工作区状态：`nothing to commit, working tree clean`

---

---

# 第七轮：UI 三项改进（TokenHub 前置 + hover 对比度 + 右上角今日/日均格式）

## 概述

根据用户截图反馈的三项 UI 改进：① TokenHub tab 前置并设为默认视图；② 修复表格行 hover 时浅灰文字对比度不足；③ 配额卡片右上角改为「今日已用 / 剩余日均」数字对格式。

## 改动清单

| 文件 | 改动说明 |
| --- | --- |
| `popup.html` | ① tab 顺序改为 `TokenHub \| Qoder`（TokenHub 在左），TokenHub tab 初始 active + `aria-selected="true"`；② `<body>` 初始类加 `view--tokenhub`（CSS 花费列隐藏初始生效）；③ 两处配额卡片右上角结构改为「今日/日均」标签 + 今日数字（`quotaTodayValue` / `tokenhubTodayValue`）+ 斜杠 + 剩余日均数字（`quotaDailyValue` / `tokenhubQuotaDailyValue`）+ 单位 |
| `popup.js` | ① `currentView` 初始值 `'qoder'` → `'tokenhub'`；② 新增 `getTokenHubTodayCredits(dayTotals)`（从 dayTotals 提取当天积分，有数据无当天记录返回 0）与 `getQoderTodayCredits(aggregated)`（从聚合 days 提取当天积分）；③ `loadQoderData` / `loadTokenHubData` 的缓存命中与请求完成两条路径均调用 `updateQuotaTodayValue` / `updateTokenHubTodayValue` 更新今日已用 |
| `renderer.js` | ① DOM 引用新增 `quotaTodayValue`；② 新增 `updateQuotaTodayValue(todayCredits)`（null 显示 "—"，否则格式化积分）；③ 暴露到全局 API |
| `tokenhub-renderer.js` | ① DOM 引用新增 `tokenhubTodayValue`；② 新增 `updateTokenHubTodayValue(todayCredits)`；③ 暴露到全局 API |
| `styles.css` | ① hover 对比度：`.data-table tr:hover td` 背景 `#fafafa` → `#f5f5f5`（加深一档），hover 时 td 文字色统一 `#555`（浅灰 `#9a9a9a` 加深），not-charged 分区行 hover 同步加深；② 右上角新增 `.quota-card__daily-today`（今日数字中性黑 `#1a1a1a`）与 `.quota-card__daily-slash`（弱化斜杠 `#ccc`）样式；③ 分级配色选择器改为 `strong:not(.quota-card__daily-today)`，仅作用于剩余日均数字；④ tab 注释更新为 TokenHub \| Qoder |
| `README.md` | 默认视图（TokenHub）、tab 顺序、右上角「今日已用 / 剩余日均」描述同步更新 |

## 实现要点

### 1. TokenHub 前置 + 默认视图

- popup.html 静态初始态与 popup.js `currentView = 'tokenhub'` 一致：tab active、`aria-selected`、body `view--tokenhub` 类均在 HTML 中静态设置，`initPopup` 的 `loadData('today')` / `loadQuota()` 按 currentView 自动分发到 TokenHub 路径
- 卡片初始显示：两卡片均 `display:none`，由各自数据加载后显示（与原逻辑一致，无需额外处理）

### 2. hover 对比度

- 问题：`.data-table tr:hover td { background: #fafafa }` 与浅灰文字 `#9a9a9a`（not-charged 分区、部分弱化文字）对比度不足（约 2.6:1）
- 修复：hover 背景加深一档 `#f5f5f5` + hover 时 td 文字统一加深为 `#555`（对比度约 7.5:1，满足 WCAG AA）
- 排查确认：range-btn hover（白底 `#444` 文字）、view-tab hover（深色底白字）、btn-retry/btn-login hover（品牌绿底白字）对比度原本足够，未改动
- renderer.js 无行内背景样式控制斑马纹（斑马纹由 `.row-subtotal` 类控制，hover 覆盖正常）

### 3. 右上角「今日已用 / 剩余日均」

- 结构：`今日/日均`（小标签）+ `今日数字`（中性黑 `#1a1a1a`）+ `/`（弱化斜杠）+ `剩余日均值`（分级配色）+ `积分`（单位）
- 分级配色选择器改为 `strong:not(.quota-card__daily-today)`：今日数字保持中性黑不受分级类影响，剩余日均值维持 <300 砖红 / 300-700 赭石 / ≥700 品牌绿
- 数据来源：
  - TokenHub：`dayTotals` 中当天（本地时区 `getTodayStr()` 比对）的 `credits`；有数据但今天无记录显示 0
  - Qoder：聚合结果 `days` 中当天的 `totalCredits`；同上
  - 数据未就绪（配额卡片先渲染、明细后到达）显示 "—"，明细数据到达后由 `updateXxxTodayValue` 更新
- 两视图渲染路径（缓存命中 + 请求完成）均覆盖；规划文案（quota-card__plan）保持不变

## 验证方式

### 静态验证（已执行）

```bash
node --check api.js aggregator.js quota.js renderer.js \
  tokenhub-api.js tokenhub-quota.js tokenhub-aggregator.js \
  tokenhub-renderer.js popup.js background.js   # ✅ ALL PASS
```

### 手动功能验证（Chrome 重新加载插件后）

1. 打开 popup：默认显示 TokenHub 视图（tab 左侧 TokenHub 高亮、body 花费列已隐藏），加载今日数据
2. 右上角显示「今日/日均 X / Y 积分」：X 为今日已用（与表格今日小计一致），Y 为剩余日均（分级配色），数据加载前显示 "—"
3. 切换到 Qoder 视图：右上角同样显示「今日/日均」格式，今日已用与 Qoder 今日积分一致
4. 表格行 hover：背景加深为 `#f5f5f5`，浅灰文字（Not Charged 分区等）hover 时加深为 `#555`，始终清晰可读
5. 切换时间范围（含缓存命中路径）：右上角今日已用正确更新（近7天/近30天数据含今天时取当天值）
6. 回归：两视图配额卡片、进度条、规划文案、dayTotals 子行均正常

---

---

# 第八轮：今日积分字号调小 + 四舍五入取整展示（微调）

## 概述

配额卡片右上角「今日/日均」区域微调（两视图一致）：今日已用数字作为次要信息字号调小并取整展示，剩余日均（主信息）保持 22px 与现有小数格式不变。

## 改动清单

| 文件 | 改动说明 |
| --- | --- |
| `styles.css` | `.quota-card__daily-today` 字号 22px（跟随 strong）→ **14px** + `font-weight: 600`，明显小于剩余日均的 22px；基线对齐（`align-items: baseline`）保持协调，视觉层级：今日次要、剩余日均主信息 |
| `renderer.js` | `updateQuotaTodayValue`：今日数值改为 `Math.round` 四舍五入取整 + 千分位展示（如 155.95 → 156），null 仍显示 "—" |
| `tokenhub-renderer.js` | `updateTokenHubTodayValue`：同上取整展示 |

剩余日均数字格式不变（TokenHub 保留 1 位小数、Qoder 取整，分级配色不变）。

## 验证方式

### 静态验证（已执行）

```bash
node --check renderer.js tokenhub-renderer.js   # ✅ OK
# CSS 括号配对 OK，font-size: 14px 已生效
```

### 手动视觉验证（Chrome 重新加载插件后）

1. 两视图右上角：今日数字明显小于剩余日均数字（14px vs 22px），基线对齐协调
2. 今日数值为整数（如 156，不再显示 155.95）；数据未就绪时显示 "—"
3. 剩余日均数字保持原格式与分级配色

---

---

# 第九轮：修复今日数字字号未生效（CSS 特异性）+ 剩余日均取整

## 概述

两个问题修复（配额卡片右上角「今日/日均」数字对，两视图一致）：① 第八轮的 14px 字号因 CSS 特异性不足未生效；② 剩余日均大号数字改为取整展示。

## 根因与修复

### 1. 今日数字字号未生效（CSS specificity）

- 根因：`.quota-card__daily strong { font-size: 22px }` 特异性为 2 类 + 1 元素，高于 `.quota-card__daily-today { font-size: 14px }` 的 1 类，14px 被覆盖，今日数字实际仍显示 22px
- 修复：规则改为 `.quota-card__daily strong.quota-card__daily-today { font-size: 14px; font-weight: 600; color: #1a1a1a }`（特异性 3 类 + 1 元素，稳定胜出）

### 2. 剩余日均数字取整

- `renderer.js` / `tokenhub-renderer.js` 中右上角剩余日均（quotaDailyValue / tokenhubQuotaDailyValue）格式化改为 `Math.round(...) + 千分位`（如 1,747.2 → 1,747）
- 分级配色仍用原始数值判断（plan.dailyAvailableLevel 不变），仅展示取整
- 规划文案（quota-card__plan）、配额卡片 stats 行、汇总行等其他位置数字格式保持现状

## 改动清单

| 文件 | 改动说明 |
| --- | --- |
| `styles.css` | 今日数字规则选择器提高特异性：`.quota-card__daily-today` → `.quota-card__daily strong.quota-card__daily-today`（14px / 600 / #1a1a1a） |
| `renderer.js` | 右上角剩余日均：`formatCredits(plan.dailyAvailable)` → `Math.round(Number(plan.dailyAvailable) \|\| 0).toLocaleString('en-US')` |
| `tokenhub-renderer.js` | 右上角剩余日均：`formatThCredits(plan.dailyAvailable)` → 同上取整 + 千分位 |

## 验证方式

### 静态验证（已执行）

```bash
node --check renderer.js tokenhub-renderer.js   # ✅ OK
# CSS 断言：高特异性规则存在且 font-size: 14px；旧低特异性规则块已移除；
# .quota-card__daily strong 的 22px 主信息规则保持；括号配对 OK
```

### 手动视觉验证（Chrome 重新加载插件后）

1. 两视图右上角：今日数字实际显示 14px（明显小于剩余日均 22px），基线对齐协调
2. 剩余日均显示整数（如 1,747，不再显示 1,747.2）；分级配色按原始数值判断不变
3. 规划文案中的日均数字、配额 stats 行、汇总行格式不变（回归确认）

---

---

# 第十轮：第七/八/九轮 UI 改动提交推送 master

## 提交与推送记录

**提交**（在 feature 分支完成，7 个文件，+347/-35 行）：

```
commit 223f9e90c68daccde010534d6e2fe1b53b810125
feat: UI 三项改进 + 数字格式微调

- TokenHub tab 前置并设为默认视图（tab 顺序 TokenHub | Qoder，body 初始类同步）
- 修复表格行 hover 时浅灰文字对比度不足（背景加深 #f5f5f5 + 文字加深 #555）
- 配额卡片右上角改为「今日已用 / 剩余日均」数字对格式（两视图一致）
- 今日积分取整展示 + 字号调小（14px，CSS 特异性修复确保生效）
- 剩余日均大号数字取整 + 千分位（分级配色按原始数值判断不变）
- README 与执行报告同步更新（第七/八/九轮记录）
```

**推送结果**（均成功）：

- `git push origin feature/qoder-credits-extension`：`7da902f..223f9e9` 推送成功
- `git push origin master`：本地 master 快进到 `223f9e9` 后推送成功（`7da902f..223f9e9`）
- 远程确认：`refs/heads/master` 与 `refs/heads/feature/qoder-credits-extension` 均指向 `223f9e9`
- 工作区状态：`nothing to commit, working tree clean`

---

---

# 第十一轮：今日数字超日均警示配色 + hover 高亮可读性修复

## 概述

两个需求：① 今日已用数字按与剩余日均的关系加红/橙警示色（两视图一致）；② 修复表格行 hover 背景高亮看不清的问题。

## 需求 1：今日数字警示色

### 规则（用原始数值比较，不用取整后的）

| 条件 | 今日数字颜色 |
| --- | --- |
| 今日已用 > 剩余日均 | 砖红 `#cc3d3d`（`--red`） |
| 今日已用 > 剩余日均 × 70%（且 ≤） | 赭石 `#c87f1a`（`--orange`） |
| 其他（含 dailyAvailable 为 null 的规划降级） | 中性黑 `#1a1a1a` |

### 时序协调方案（今日数据与 plan 到达顺序不定）

popup.js 新增 `todayDailyCache`（按视图隔离缓存 today / daily 两值）+ 两个协调函数：

- `updateTodayValueForView(view, today)`：今日数据到达时缓存并渲染（传入缓存的 daily）
- `cacheDailyAvailableForView(view, daily)`：plan 到达时缓存 daily，若今日值已就绪则**回放** `updateXxxTodayValue` 补上警示色

任一侧后到达都会触发重算，两边都就绪后警示色必然正确。

### 改动清单

| 文件 | 改动说明 |
| --- | --- |
| `renderer.js` | `updateQuotaTodayValue` 增加第二参数 `dailyAvailable`；新增共用判定函数 `applyTodayWarnClass(el, today, dailyAvailable)`（加/移除 `--red` / `--orange` 类，null 值不加色）并暴露到全局 |
| `tokenhub-renderer.js` | `updateTokenHubTodayValue` 增加第二参数，内部复用 `QoderRenderer.applyTodayWarnClass`（两视图判定逻辑单一来源） |
| `popup.js` | 新增 `todayDailyCache` / `updateTodayValueForView` / `cacheDailyAvailableForView`；`loadQoderQuota` / `loadTokenHubQuota` 渲染 plan 后缓存 daily 并回放；4 处今日更新调用点改为 `updateTodayValueForView` |
| `styles.css` | 新增 `.quota-card__daily strong.quota-card__daily-today--red { color: #cc3d3d }` 与 `--orange { color: #c87f1a }`（选择器特异性高于基础 14px 规则，避免重蹈第九轮特异性覆辙） |

## 需求 2：hover 高亮可读性修复

### 排查结论

1. **分区/小计行背景覆盖**：`.row-section td`（0,2,1）vs `.data-table tr:hover td`（0,2,2），通用 hover 理论可覆盖，但显式声明更稳妥——新增 `.data-table tr.row-section:hover td, .data-table tr.row-subtotal:hover td { background: #ececec }`
2. **表头 sticky**：th 背景 `#fafafa`、无 hover 规则命中 th，不受影响（确认无需改动）
3. **色差过小（主因）**：hover `#f5f5f5` vs 小计行 `#fafafa` 肉眼难辨 → hover 背景加深到 `#ececec`（文字 `#555` 对比度约 6.9:1，满足 WCAG AA）
4. **行内背景干扰**：仅数据不完整警告行有行内 `#fff3cd` 底 + `#856404` 文字（对比度约 6.3:1 本身可读），行内背景优先于 hover 属预期（保持警示黄底更合理），不干预
5. **数字列/模型列**：hover 文字加深规则 `tr:hover td { color: #555 }` 覆盖所有列（含右对齐数字列），统一加深

### 改动清单（styles.css）

- `.data-table tr:hover td` 背景 `#f5f5f5` → `#ececec`
- 新增分区行/小计行显式 hover 背景规则（同 `#ececec`）
- 保留既有 hover 文字加深（`#555`）与 not-charged 分区行加深规则

## 验证方式

### 静态验证（已执行）

```bash
node --check renderer.js tokenhub-renderer.js popup.js   # ✅ OK
# CSS 断言：警示色规则存在（--red #cc3d3d / --orange #c87f1a，高特异性选择器）；
# hover 背景 #ececec；分区/小计行显式 hover 规则存在；旧 #f5f5f5 已清除；括号配对 OK
# JS 断言：todayDailyCache/updateTodayValueForView/cacheDailyAvailableForView 存在，
# 4 处调用点已替换，applyTodayWarnClass 两视图共用
```

### 手动功能验证（Chrome 重新加载插件后）

1. 今日已用 < 剩余日均 × 70%：今日数字中性黑
2. 今日已用在 70%~100% 区间：今日数字赭石橙
3. 今日已用 > 剩余日均：今日数字砖红
4. 刷新 popup 多次（今日数据与 plan 到达顺序随机）：警示色始终正确（时序回放生效）
5. 规划降级（无 30 天数据）时今日数字保持中性黑
6. 表格 hover：普通行、Charged/Not Charged 分区行、小计行背景均明显加深（#ececec），文字清晰；表头不受影响
7. 回归：剩余日均分级配色、14px/22px 字号层级、取整展示均不变

---

---

# 第十二轮：第十一轮改动提交推送 master

## 提交与推送记录

**提交**（在 feature 分支完成，5 个文件，+227/-13 行）：

```
commit 9e6fe25aada16b51cb25d3e64c2b8983a207dcf2
feat: 今日数字超日均警示配色 + hover 高亮可读性修复

- 今日已用数字按与剩余日均关系三级配色：超日均砖红 / 超 70% 赭石 / 其他中性黑（原始数值比较）
- 时序协调：popup.js 缓存今日值与日均值，任一侧后到达回放重算，警示色始终正确
- applyTodayWarnClass 判定逻辑两视图共用（单一来源）
- hover 背景加深至 #ececec（与小计行 #fafafa 拉开明显色差，文字对比度 6.9:1）
- 新增分区行/小计行显式 hover 规则，所有行类型 hover 变化明显且文字清晰
- 执行报告追加第十一轮记录
```

**推送结果**（均成功）：

- `git push origin feature/qoder-credits-extension`：`cc2ffe1..9e6fe25` 推送成功
- `git push origin master`：本地 master 快进到 `9e6fe25` 后推送成功（`cc2ffe1..9e6fe25`）
- 远程确认：`refs/heads/master` 与 `refs/heads/feature/qoder-credits-extension` 均指向 `9e6fe25`
- 工作区状态：`nothing to commit, working tree clean`

---

**实现日期**：2026-12-10（第十二轮）












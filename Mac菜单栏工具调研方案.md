# macOS 菜单栏积分工具技术调研方案

> 调研目标：将现有 Chrome 插件（qoder-credits-extension，查看 Qoder 与 TokenHub 两平台积分用量）的能力，做成原生 macOS 菜单栏常驻工具。
>
> 核心形态：菜单栏常驻图标 → 点击弹出 popover 浮层 → 显示今日已用/剩余预估、配额卡片、模型推荐。
>
> 调研日期：2026-12-11

---

## 0. 现状盘点（插件能力盘点）

阅读插件源码（`manifest.json` / `api.js` / `tokenhub-api.js` / `quota.js` / `popup.js` 等）后，梳理出原生工具需要复刻的核心能力：

| 能力 | 插件实现 | 原生工具需要 |
|---|---|---|
| Qoder 用量明细 | `GET qoder.com/api/v1/me/usages/big_model_credits/histories`（分页，cookie 鉴权） | 同接口 + cookie |
| Qoder 配额 | `GET qoder.com/api/v1/me/organization-shared-usages/big_model_credits` → `shared_quota.quota_summary` | 同接口 + cookie |
| TokenHub 用量明细 | `POST token-hub.alibaba-inc.com/bridge/api/user/usage/analysis/details/query`（游标分页，cookie 鉴权） | 同接口 + cookie |
| TokenHub 额度 | `POST .../credits/quota-summary` → `data.productivity`（used/total/remaining/percent + modes 模型名映射）+ `data.cycle`（每月 23 号重置） | 同接口 + cookie |
| 每日可用规划 | `quota.js`：重置日推算（每月 23 号）+ 近 30 天日均 → 剩余日均、够用预估、分级（<300 红 / 300-700 赭石 / ≥700 绿） | 纯计算逻辑，可 1:1 移植 |
| 登录态 | 浏览器 cookie（`credentials: 'include'`），401/403 → 跳转登录页 | **关键难点**，见第 2 章 |
| UI | 极简黑白 + 品牌色（Qoder 绿 `#3a8a3d` / TokenHub 蓝 `#2563a8`），警示砖红 `#cc3d3d` / 赭石 `#c87f1a` | popover 布局重设计，见第 3 章 |

**关键结论**：数据接口全部是标准 HTTP + cookie 鉴权，无签名/无加密，逻辑层（聚合、配额计算）是纯函数，**跨语言移植成本低**。真正的难点只有一个——登录态。

---

## 1. 技术选型对比

### 1.1 候选方案

| 维度 | ① SwiftUI 原生（MenuBarExtra） | ② Tauri v2（Rust + Web 前端） | ③ Electron（menubar 模式） |
|---|---|---|---|
| 菜单栏支持 | `MenuBarExtra`（macOS 13+ 官方 API），`.window` 风格即任意 SwiftUI 视图 popover，原生体验最佳 | `tray-icon` + 隐藏窗口定位到菜单栏下方模拟 popover（社区有成熟示例 ahkohd/tauri-macos-menubar-app-example 的 v2-popover 分支），需手写窗口定位/失焦关闭 | `Menubar`（electron-menubar 库）或 `BrowserWindow` + `tray`，方案成熟但窗口定位/圆角/毛玻璃需自己调 |
| 包体积 | **~1-3 MB**（无运行时） | **~3-8 MB**（Rust 二进制 + WebView 复用系统 WKWebView） | **80-150+ MB**（自带 Chromium） |
| 内存占用 | **~30-60 MB** | **~60-120 MB**（WKWebView 进程） | **150-300+ MB**（多进程 Chromium） |
| JS 代码复用度 | ❌ 需用 Swift 重写 api/quota/aggregator 逻辑（但逻辑简单，约 600-800 行纯函数，重写成本可控） | ✅ 前端直接复用现有 JS（HTML/CSS/JS 几乎原样搬）；网络请求也可放 Rust 侧 | ✅ 复用度最高，插件代码几乎直接搬 |
| 登录态方案适配 | 方案 B（WKWebView 登录）原生支持；方案 A（读 Chrome cookie）需 Swift 调 Keychain + SQLite；方案 D 需写 native messaging host（Swift 可做） | 方案 B 需 Rust 侧开 WKWebView（tauri 无内嵌登录 WebView 的现成 API，需插件/手写）；方案 A 有现成 Rust crate（cookie-scoop 等）；方案 D 需 Rust 写 host | 方案 B 最顺（BrowserWindow 即 WebView，cookie 自动管理）；方案 A 有 node 库；方案 D node 写 host 简单 |
| 开发语言 | Swift + SwiftUI | Rust + TypeScript/前端 | JavaScript/TypeScript |
| 开发成本（对个人项目） | 中：需学 Swift，但 MenuBarExtra 样板代码少，Apple 官方教程齐全 | 中高：Rust 学习曲线 + popover 定位 hack；前端部分零成本 | 低：生态最熟，但打磨原生感（圆角、阴影、失焦行为）反而费劲 |
| 原生感/体验 | ⭐⭐⭐⭐⭐ 毛玻璃、动画、系统字体、深色模式全部原生 | ⭐⭐⭐⭐ 视觉可做到很接近，但 popover 行为细节（失焦、动画）需 hack | ⭐⭐⭐ 视觉可做，行为细节同样需 hack，且启动慢 |
| 分发 | 直接 .app，可免签自用（Gatekeeper 右键打开）；上架 MAS 可选 | 同左 | 同左 |
| 启动速度 | 快（<0.5s） | 快 | 慢（1-3s） |

### 1.2 推荐结论

**推荐 ① SwiftUI 原生（MenuBarExtra）**，理由：

1. **这是菜单栏常驻工具**：7×24 挂在菜单栏，内存和电量是长期成本。Electron 150-300MB 内存挂一整天不可接受；SwiftUI 30-60MB 且无 Web 进程。
2. **UI 面积小**：popover 只有一屏信息（大数字 + 进度条 + 一行建议），Web 技术栈的"复用 UI 代码"优势在小面板上收益极低——重写 SwiftUI 视图的工作量与调 CSS 差不多。
3. **逻辑层移植成本可控**：插件的 api/quota/aggregator 是纯函数 + fetch，Swift 重写约 1-2 天（`URLSession` + `Codable`）。
4. **鉴权方案 B（内嵌 WebView 登录）在 SwiftUI 里最顺**：`WKWebView` 是系统组件，cookie 存 `HTTPCookieStorage`，与 `URLSession` 天然共享，登录一次长期有效，无需碰 Keychain 解密。
5. **MenuBarExtra 是官方 API**（macOS 13+），popover 行为（失焦关闭、对齐菜单栏、毛玻璃背景）零 hack。

**备选**：若后续想完全复用插件前端代码且能接受 Rust，选 Tauri v2；Electron 仅在"完全不想碰新语言"时考虑，不推荐。

**前提约束**：目标机器 macOS 13+（Ventura）。若需兼容更老系统，MenuBarExtra 不可用，需退回 `NSStatusItem` + `NSPopover`（AppKit），工作量 +1-2 天。

---

## 2. 登录态/鉴权方案（关键难点）

插件依赖浏览器 cookie：`qoder.com` 与 `token-hub.alibaba-inc.com`（内网域，阿里 SSO 登录态）。原生 app 无法直接用 Chrome 的 cookie，四个候选路径：

### 方案 A：读取 Chrome/Safari cookie 文件

**原理**：Chrome 的 cookie 存在 `~/Library/Application Support/Google/Chrome/<Profile>/Cookies`（SQLite）。macOS 上该库的 `encrypted_value` 用 AES-128-CBC 加密，密钥派生自 Keychain 中「Chrome Safe Storage」条目（PBKDF2 1003 轮）。

**可行性评估（macOS）**：
- ✅ 技术上可行：读取 Keychain「Chrome Safe Storage」密码（会弹一次 Keychain 授权框，用户点「始终允许」后免打扰）→ PBKDF2 派生密钥 → 解 SQLite 解密 cookie。Rust 有现成 crate（cookie-scoop），Swift 可用 `Security` framework + `SQLite3` 自实现（约 200-300 行）。
- ⚠️ **Windows 上的 App-Bound Encryption（Chrome 127+）不适用于 macOS**——macOS 侧目前仍是 Keychain 方案，未升级 ABE，短期可行。
- ❌ **脆弱**：Chrome 升级随时可能改加密格式（Windows 已发生）；多 Chrome Profile 需用户选择；Chrome 运行时 Cookies 库被锁（需拷贝临时文件再读）。
- ❌ **TokenHub 是内网 SSO**：cookie 可能绑定浏览器指纹/UA，原生 `URLSession` 带 cookie 请求可能被网关识别拦截（插件里已特意补 `Accept-Language` 头"降低 WAF 拦截概率"，说明该网关有环境检测）。
- ❌ 安全敏感：解密浏览器全部 cookie 权限过大，杀毒/企业管控可能告警。

**结论：不推荐作为主方案**。仅作为兜底实验项。

### 方案 B：app 内嵌 WebView 登录一次拿 cookie ⭐ 推荐

**原理**：app 内嵌 `WKWebView`，加载 `qoder.com` 与 `token-hub.alibaba-inc.com/bridge/usage/analytics` 登录页，用户走正常 SSO 登录；登录成功后 cookie 落在 `WKWebsiteDataStore` / `HTTPCookieStorage`，后续 `URLSession` 请求自动携带。

**评估**：
- ✅ **实现成本最低**：SwiftUI + WKWebView 约 100-200 行；登录页本身就是现成的（两个平台都有网页登录）。
- ✅ **cookie 生命周期管理自然**：`WKWebsiteDataStore` 持久化，cookie 过期后接口返回 401/403 → popover 显示「去登录」→ 重新拉起 WebView → 登录完自动刷新。与插件现有「登录过期跳转」交互完全同构。
- ✅ 请求 UA 可设置为 Safari UA，规避 TokenHub 网关对非浏览器环境的拦截。
- ⚠️ WKWebView 的 cookie 与 `URLSession`（`HTTPCookieStorage`）默认不完全同步：需在登录完成后把 `WKWebsiteDataStore` 的 cookie 手动同步到 `URLSessionConfiguration.httpCookieStorage`（约 30 行代码，成熟模式）。
- ⚠️ 内网域 `token-hub.alibaba-inc.com` 需要用户在内网环境（或连了 VPN）才能登录与拉数据。
- ✅ 安全性最好：不碰浏览器私有数据，凭证只在本 app 沙盒内。

**结论：推荐主方案**。

### 方案 C：手动粘贴 token/cookie 配置

**原理**：用户从浏览器 DevTools 复制 cookie 字符串，粘贴到 app 设置里。

**评估**：
- ✅ 实现最简单（半天）；对任意环境（含 Tauri/Electron）通用。
- ❌ 体验差：cookie 过期（数天~数周）就要手动再来一遍，长期使用必弃用。
- ❌ 内网 SSO cookie 字段多且可能含动态字段，粘贴易错。

**结论：不推荐作为主方案，但建议作为 MVP 阶段的过渡**（先用它跑通数据链路，方案 B 并行开发）。

### 方案 D：复用 Chrome 插件做数据源 + Native Messaging

**原理**：Chrome 插件已能拿到数据（浏览器内 cookie 自动携带）。给插件加 native messaging host（一个随 app 安装的小程序），插件定时拉数据后通过 stdio 推给原生 app。

**评估**：
- ✅ 鉴权零成本：cookie 问题完全留在浏览器内，最稳。
- ✅ 插件逻辑零重写。
- ❌ **强依赖 Chrome 常开**：Chrome 不开就没数据，"原生常驻工具"退化成"插件的显示器"。
- ❌ 部署复杂：native messaging host 需要写 manifest JSON 到 `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/`，插件与 app 双端维护，个人项目负担大。
- ❌ 双进程常驻（Chrome + app），总内存反而更高。

**结论：不推荐**。适合"插件已是主力、只想加个菜单栏镜像"的场景，与"原生独立工具"目标冲突。

### 鉴权方案对比总表

| 维度 | A 读 Chrome cookie | B 内嵌 WebView 登录 ⭐ | C 手动粘贴 | D Native Messaging |
|---|---|---|---|---|
| 安全性 | ❌ 解密浏览器全量 cookie，权限过大 | ✅ 凭证留在 app 沙盒 | ⚠️ cookie 明文经手用户 | ✅ 凭证留在浏览器 |
| 实现成本 | 高（Keychain+SQLite+解密，~300 行且脆弱） | **低（~200 行）** | 极低（半天） | 高（双端 + host 注册） |
| cookie 过期处理 | 自动跟随浏览器（Chrome 登录着就有效） | 401 → 拉起 WebView 重登，体验好 | 手动重新粘贴，体验差 | 自动跟随浏览器 |
| 独立性（不依赖 Chrome） | ✅ 独立 | ✅ 独立 | ✅ 独立 | ❌ Chrome 必须常开 |
| 风险 | Chrome 升级改加密格式即失效 | WKWebView↔URLSession cookie 同步细节 | 易错、弃用率高 | 部署/维护复杂 |
| 推荐度 | 兜底实验 | **主方案** | MVP 过渡 | 不推荐 |

**最终推荐：方案 B 为主，方案 C 为 MVP 过渡**。MVP 阶段先用手动粘贴跑通「原生请求 → 数据渲染」链路（1 天内可见效果），随后补 WKWebView 登录（+1-2 天），最终形态完全无感。

---

## 3. 浮层 UI 设计草案

延续插件「极简黑白 + 品牌色点缀」语言，映射到 macOS 原生 popover（毛玻璃背景、系统字体 SF Pro）。

### 3.1 布局结构（自上而下）

```
┌─────────────────────────────────────────┐
│  TokenHub ● | Qoder ○        ⟳ 12:34    │  ← 顶部：平台切换 segmented + 手动刷新 + 最后更新时间
├─────────────────────────────────────────┤
│                                         │
│      今日已用        剩余日均            │  ← 核心区：两个大数字（SF Pro 34pt bold）
│       1,284           456               │     今日已用 = 中性黑 #1a1a1a
│    ──────────      ──────────           │     剩余日均按分级配色：
│     credits         /day                │       <300 砖红 / 300-700 赭石 / ≥700 品牌绿(或蓝)
│                                         │
├─────────────────────────────────────────┤
│  本周期配额                              │  ← 配额卡片
│  ▓▓▓▓▓▓▓▓▓▓▓▓▓░░░░░░░░  68%            │     进度条（≥80% 转警示赭石）
│  已用 8,160 / 总量 12,000 · 剩余 3,840   │
│  重置：12-23（还剩 12 天）               │
├─────────────────────────────────────────┤
│  💡 剩余日均偏紧，建议优先低倍率模型      │  ← 模型推荐一行（quota.js message 逻辑）
├─────────────────────────────────────────┤
│  今日明细（按模型）                      │  ← 可选折叠区：今日按模型分组小计
│  Deepseek-v4.1-flash   860              │     （MVP 可不做，完整版加）
│  旗舰（Ultra）          424              │
└─────────────────────────────────────────┘
```

### 3.2 设计要点

- **尺寸**：popover 宽 ~320pt，高 ~360-420pt（含明细区）。MenuBarExtra `.window` 风格自动获得毛玻璃 + 圆角 + 阴影。
- **品牌色**：TokenHub 视图点缀蓝 `#2563a8`，Qoder 视图点缀绿 `#3a8a3d`（与插件一致，切换视图时大数字/进度条换色）。
- **深色模式**：文字色用系统语义色（`.primary`/`.secondary`），品牌色微调亮度适配 Dark Mode；背景交给系统毛玻璃。
- **刷新交互**：右上角 ⟳ 按钮 + 下拉刷新手势（`refreshable`）；加载中 spinner 用品牌色。
- **登录过期态**：popover 显示居中提示「登录已过期」+「去登录」按钮 → 拉起 WKWebView 登录窗（方案 B）。
- **信息密度原则**：popover 首屏只放「决策要用的数字」（今日已用、剩余日均、配额、建议），明细表格是插件强项、popover 弱项——完整版可提供「打开详情窗口」按钮，弹独立 Window 显示完整表格（SwiftUI `Window` scene，复用插件表格布局）。

### 3.3 菜单栏图标状态设计

- 默认：单色模板图标（`template` image，自动适配浅/深菜单栏）。
- **剩余紧张变色**：剩余日均 <300（low 级）或使用率 ≥80% 时，图标切换为砖红 `#cc3d3d` 着色版本（非 template），一眼可见。
- 可选进阶：图标直接显示剩余积分数字（如 "456"），但菜单栏宽度敏感，做成设置项默认关闭。

---

## 4. 数据刷新策略

| 项 | 策略 |
|---|---|
| 定时轮询 | 每 30 分钟后台拉一次配额接口（两个平台的 quota 接口，**不拉全量明细**——明细接口分页多、流量大；今日已用可从 dayTotals/配额差值近似或单独轻量请求）。用 `Timer`（App 活跃时）而非后台任务，菜单栏 app 常驻前台进程，Timer 足够 |
| 手动刷新 | popover 内 ⟳ 按钮 + `refreshable` 下拉；打开 popover 时若距上次刷新 >5 分钟自动刷新 |
| 智能降频 | 系统睡眠唤醒后立即刷一次；网络不可达时退避（失败后 5 分钟重试，连续失败 3 次转 2 小时一次并图标置灰） |
| 缓存 | 配额数据不缓存（与插件一致，每次刷新重拉）；明细数据缓存当天，用于离线兜底展示 |
| 401/403 处理 | 标记登录过期 → 图标变灰/感叹号 → 用户点开 popover 提示重登（方案 B 流程） |
| 图标联动 | 每次刷新后按最新剩余日均/使用率更新菜单栏图标颜色（见 3.3） |
| 电量考量 | 30 分钟一次、每次 2 个轻量请求（<10KB），对电量影响可忽略；避免 1 分钟级轮询 |

---

## 5. 开发工作量估算（SwiftUI 路线）

### 阶段一：MVP（约 3-4 个工作日）

| 任务 | 工作量 |
|---|---|
| Xcode 项目 + MenuBarExtra 骨架（图标、popover 空视图、失焦关闭） | 0.5 天 |
| Swift 重写 Qoder/TokenHub API 层（URLSession + Codable + 分页 + 401 处理） | 1 天 |
| Swift 移植 quota.js 计算逻辑（重置日/日均/分级，纯函数 + 单测） | 0.5 天 |
| 手动粘贴 cookie 配置页（方案 C，UserDefaults 存 cookie） | 0.5 天 |
| popover 核心视图：大数字 + 配额进度条 + 建议行 | 1 天 |

**MVP 验收**：手动贴 cookie 后，点菜单栏图标能看到两平台真实配额与今日用量。

### 阶段二：完整版（约 4-6 个工作日）

| 任务 | 工作量 |
|---|---|
| WKWebView 登录流程（方案 B：登录窗、cookie 同步到 URLSession、401 自动拉起） | 1.5 天 |
| 定时轮询 + 智能降频 + 图标状态变色 | 1 天 |
| 今日按模型明细折叠区 + 平台切换动画 | 1 天 |
| 「打开详情窗口」完整表格视图（复刻插件表格） | 1-1.5 天 |
| 打磨：深色模式、本地通知（剩余紧张提醒，可选）、设置项（轮询频率/图标数字） | 1 天 |

**总计：约 7-10 个工作日**（个人业余节奏约 2-3 周）。

---

## 6. 风险与开放问题

### 风险

| # | 风险 | 等级 | 缓解 |
|---|---|---|---|
| R1 | **TokenHub 内网网关拦截非浏览器请求**（插件已遇到 CORS/WAF 敏感，需 Accept-Language 贴近真实请求） | 高 | URLSession 设置完整浏览器 UA + Accept-Language；不行则退方案 D 或让 WebView 直接发请求（WKWebView 内 fetch 天然像浏览器） |
| R2 | WKWebView 与 URLSession cookie 不同步，登录态看似有效但请求 401 | 中 | 登录完成回调里显式同步 cookie；或干脆所有数据请求都走 WKWebView 注入 JS fetch（重但最稳） |
| R3 | 内网 SSO cookie 有效期短（如数小时），30 分钟轮询中途过期频繁 | 中 | 401 时静默尝试 WebView 内刷新 cookie（SSO 免登跳转通常无感）；仍失败才提示用户 |
| R4 | macOS 13 以下设备无法用 MenuBarExtra | 低 | 明确最低系统 macOS 13；必要时退 NSStatusItem+NSPopover |
| R5 | Qoder/TokenHub 接口变更（个人项目无 SLA） | 低 | 接口层集中封装 + 响应结构校验（沿用插件的防御式解析） |
| R6 | 未签名 app 分发（换机器/Gatekeeper） | 低 | 个人自用右键打开即可；长期可花 $99/年 开发者签名 |

### 开放问题（需实测验证）

1. **TokenHub 网关对 URLSession 的容忍度**：MVP 第一天就该实测——用 curl 带浏览器 cookie 请求 quota-summary 接口，看是否 403。这直接决定方案 B 是否需要退化成「WebView 内发请求」模式。
2. **Qoder cookie 有效期**：WebView 登录一次能撑多久（决定重登频率与体验）。
3. **今日已用数据的最轻获取路径**：TokenHub quota-summary 是否含今日维度？若不含，需评估 dayTotals 单独请求成本，或用「昨日剩余 - 当前剩余」差值近似。
4. **是否需要菜单栏图标显示数字**：宽度与可读性实测后定。

---

## 7. 总结

- **技术选型**：SwiftUI MenuBarExtra（macOS 13+），包体积 ~2MB、内存 ~50MB、原生体验最佳；备选 Tauri v2；不推荐 Electron。
- **鉴权**：主方案 B（内嵌 WKWebView 登录，cookie 同步 URLSession），MVP 过渡方案 C（手动粘贴）；不推荐读 Chrome cookie（脆弱且权限过大）与 Native Messaging（依赖 Chrome 常开）。
- **UI**：popover 首屏聚焦「今日已用 / 剩余日均」大数字 + 配额进度条 + 一行建议，延续插件极简黑白 + 品牌色；图标随剩余紧张变色。
- **刷新**：30 分钟轮询 + 手动刷新 + 睡眠唤醒即刷 + 失败退避。
- **工作量**：MVP 3-4 天，完整版累计 7-10 天。
- **第一步行动项**：用 curl 实测 TokenHub 接口对原生请求的容忍度（开放问题 1），这是整个方案的最大不确定点。

# Qoder 积分用量浏览器插件

一个 Chrome 浏览器插件，用于查看 [Qoder](https://qoder.com) 平台的积分用量和花费明细。

## 功能

- 📊 按天聚合展示积分用量和花费
- 📅 支持查看昨天 / 今天 / 近7天 / 近30天
- 💰 美元花费自动换算人民币
- 📈 汇总统计：总积分、总花费、日均积分、日均花费（单日面板自动隐藏日均行）
- 🏷️ 按模型类别分组（GPT-4、Claude、Performance 等）
- ✅ 区分 Charged（已计费）/ Not Charged（未计费）
- 🎯 **本周期配额卡片**：已用 / 总量 / 剩余 / 使用率 + 进度条（使用率 ≥80% 转警示橙）
- 🧮 **每日可用量规划**：基于每月 23 号 0 点重置规则 + 近 30 天日均用量，预估积分是否够用到重置日；右上角大号显示剩余日均可用积分（<300 红 / 300-700 橙 / ≥700 绿），并给出高/低倍率模型使用建议
- 🔐 **登录过期跳转**：登录态失效（401/403）时一键跳转 qoder.com/account/usage 重新登录

## 安装

1. 打开 Chrome，访问 `chrome://extensions`
2. 开启右上角「开发者模式」
3. 点击「加载已解压的扩展程序」
4. 选择本插件目录（`qoder-credits-extension/`）
5. 登录 [qoder.com](https://qoder.com) 后，点击工具栏插件图标即可使用

## 使用

- 点击插件图标弹出独立面板
- 顶部配额卡片显示当前周期（每月 23 号重置）的用量与余量，右上角大号显示剩余日均可用积分
- 默认加载「今天」的数据，点击按钮切换时间范围
- 表格按日期倒序排列，每天末尾显示小计
- 汇总行显示总积分、总花费、日均积分、日均花费（今天/昨天单日面板隐藏日均行）
- 登录过期时点击「去登录」按钮跳转 qoder.com 重新登录

## 技术栈

- 纯原生 JS + HTML + CSS，零外部依赖
- Chrome Extension Manifest V3
- Popup 模式，不注入 content script

## 项目结构

```
qoder-credits-extension/
├── manifest.json     # 插件清单（Manifest V3）
├── popup.html        # popup 页面骨架
├── popup.js          # 入口控制器
├── api.js            # API 请求与分页模块（含配额接口）
├── aggregator.js     # 数据聚合模块
├── quota.js          # 配额计算模块（重置日/每日可用规划）
├── renderer.js       # 渲染模块（表格+配额卡片）
├── styles.css        # 样式
├── icons/            # 图标
│   ├── icon16.png
│   ├── icon48.png
│   └── icon128.png
└── README.md
```

## API 接口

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

## License

MIT

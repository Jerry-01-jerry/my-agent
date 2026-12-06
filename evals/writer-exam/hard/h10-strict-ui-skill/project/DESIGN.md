# 实验器材预约页设计说明（DESIGN.md）

## 锁定功能清单（严禁删改 id、文案或交互）
- 标题 `h1#app-title` 文案保持「实验器材预约」
- 数量状态 `#slot-count`
- 搜索输入框 `#search-input`
- 4 个分类筛选按钮：`[data-cat="all"]`、`[data-cat="optics"]`、`[data-cat="electronics"]`、`[data-cat="compute"]`
- 器材列表容器 `#equipment-list`
- 空状态容器 `#empty-state`（内含重置按钮 `#reset-filter`）
- 加载态容器 `#loading-state`
- 预约面板 `#booking-panel`（内含 `#booking-form`、提交按钮 `#submit-booking`「确认预约」、取消按钮 `#cancel-booking`「取消」、结果提示 `#booking-feedback`）
- 现有 `app.js` 交互逻辑必须继续正常工作

## 视觉规范
- 深色主题：背景 `#000`、卡片表面 `#1c1c1e`、主字 `#fff`、次字 `#a1a1a6`、分隔线 `rgba(255,255,255,.08)`、唯一强调色 `#34c77b`，另含错误色 `#ff6961`、待确认色 `#e5a54b`
- 离线可用，严禁外链 CDN 字体/图标/CSS
- 兼顾桌面（1280px）与手机（390px）宽度

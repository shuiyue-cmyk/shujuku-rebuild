# UnbirthDB 前端从零重建基线清单

参照分支：`frontend_rebuild_plan_start`（基于 `master` `0ea0901d`；对照远端 `origin/frontend_refactor_implementation` `cb4a71a8`）。

本清单记录旧 16 个页面的去向、权限门控、配置作用域、关键副作用与切换验收条件。新前端位于 `source/src/frontend/`，通过独立入口 `source/src/entry-frontend.ts` 与 `source/rollup.frontend.config.js` 构建到 `source/dist/frontend/`，**零引用** `presentation/`、`presentation-v2/`、`presentation-v3/`。

## 1. 旧入口 → 新四入口映射

| 旧页面 ID | 旧页面标题 | 旧门控 | 新入口 | 详情/动作目标 |
| --- | --- | --- | --- | --- |
| `basic-config` | 基础配置 | 无 | `chat`（当前聊天） | `setup`（首次连接/常用配置） |
| `dashboard` | 仪表盘 | 无 | `chat`（当前聊天） | `overview` |
| `form-fill` | 填表工作台 | 无 | `chat`（当前聊天） / `tables` | `catchup`（执行区）；规则区见 `tables/rules` |
| `table` | 填表规则 | 无 | `tables`（表格） | `rules`（选中表后编辑结构、规则、参考来源） |
| `plot` | 剧情推进 | `plot`（暂停标记：`plot-paused-by-decision-recall`） | `plot`（剧情） | `planning` |
| `decision-recall` | 纪要召回 | `decision-recall` | `plot`（剧情） | `recall` |
| `agent` | Agent | 无 | `plot`（剧情） | `agent` |
| `vector-index` | 交火模式 | `vector-index` | `plot`（剧情） | `vector` |
| `content-replace` | 正文替换 | `content-replace` | `plot`（剧情） | `replace` |
| `token-savings` | Token 节省 | `token-savings` | `plot`（剧情） | `token-savings` |
| `continuation` | 智能续写 | `continuation` | `plot`（剧情） | `continuation`（独立会话区） |
| `api` | API | 无 | `settings`（设置） | `models`（普通预设与决策预设严格隔离） |
| `data-mgmt` | 数据管理 | 无 | `settings`（设置） | `backup`（导入导出、恢复检查、休眠数据） |
| `advanced-tools` | 高级工具 | 无 | `settings`（设置） | `diagnostics`（日志、导出、诊断） |
| `developer` | 开发者选项 | `developerOptionsEnabled` | `settings`（设置） | `developer` |
| `ai-support` | AI 客服 | 无 | `settings`（设置） | `support`（亦可从失败现场直达） |

## 2. 边界与偏好兼容

- UI 状态存储键保持 `acu_v2_ui_state`；读写时按 section 合并，**严禁覆盖**旧版本字段（如 `railCollapsed`、`claudeStyleSuggested`、`router.activePageId` 等）。
- 外观偏好（`appearance.uiScale` / `uiStyle` / `liquidGlass` / `claudeColorMode`、`theme.activeId` / `customThemes`）兼容读取并沿用原值。
- 基础模式 / 高手模式仅影响默认可见信息密度与直达入口，**切换模式不启停任何业务功能**。
- 公开桥接 `window.AutoCardUpdaterV2` 保留 `open` / `openApp` / `openShell` / `openVisualizer` / `refreshVisualizer` 契约，并注册 `registerUiSurface_ACU`。
- 新前端根容器使用 `#acu-app-frontend`；实例互斥探测同时兼容 `#acu-app-v2` 与 `#acu-app-frontend`，避免试用期单会话同时运行两套前端。

## 3. 禁止的隐性副作用

- 打开「当前聊天」首页时：**不**自动触发总结、**不**发起模型请求、**不**主动全量扫描聊天。
- 设置读取失败时：保留最后已知快照并标注「可能过期」，**禁止**以空对象或默认值覆盖原配置。
- 手动填表 / 一键追平执行前：必须校验 `hasRuntimeTableData_ACU()`，建立聊天身份 + 隔离键 + 表集合不可变快照，并在确认后执行 TOCTOU 复检。
- 切聊或用户中止后：丢弃迟到进度与旧上下文写入。

## 4. 隔离验收门禁

1. `tests/frontend/architecture-isolation.test.ts` 确认 `src/frontend/` 与 `src/entry-frontend.ts` 对 `presentation/`、`presentation-v2/`、`presentation-v3/` 零引用。
2. `rollup -c rollup.frontend.config.js` 独立打包至 `dist/frontend/index.js` 与 `dist/frontend/manifest.json`，不触碰既有 `dist/extension/index.js` 与根目录 `index.js`。
3. 全量 `tsc --noEmit`、新前端单测与既有测试回归通过。
4. 尚未完成的真机宿主验证项：TauriTavern 桌面与移动端实测（软键盘、大字号 125%、外部工具 `st-yuzi-phone` / `st-acu-visualizer` 联调）。

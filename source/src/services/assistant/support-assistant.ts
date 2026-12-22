/**
 * Built-in AI support assistant for UnbirthDB.
 *
 * Provides a product knowledge base loaded on demand through tool calls
 * (`list_kb_topics`, `read_kb_topic`, `search_kb`, `inspect_runtime_diagnostics`),
 * a text `<kb_lookup>` fallback for endpoints without tool support, sanitized
 * runtime diagnostics, configurable API sources (preset/active or custom), and
 * multi-turn conversation state with abortable execution.
 */

import { EXTENSION_VERSION_GLOBAL } from '../../core/constants';
import { createDefaultSupportAssistantSettings } from '../../core/defaults/settings';
import { detectHostEnvironment } from '../../core/host/runtime-env';
import type {
  AiCompletionResponse,
  ApiEndpointConfig,
  AiTokenUsage,
  AiToolCall,
  AiToolChoice,
  AiToolDefinition,
  ChatCompletionMessage,
  ChatCompletionToolCall,
} from '../../core/types/ai';
import type {
  SupportAgentProgress,
  SupportAssistantRequest,
  SupportAssistantResponse,
  SupportChatTurn,
  SupportKbTopic,
  SupportMessage,
} from '../../core/types/assistant';
import type {
  CustomApiFormat,
  SupportAssistantSettings,
  SupportCustomApiConfig,
} from '../../core/types/settings';
import { throwIfAborted } from '../../core/utils/abort';
import { getLogCountsByLevel, getRecentLogs, maskSensitiveText } from '../../core/utils/logger';
import { AiGatewayError } from '../../data/gateways/index';

// ─── Constants ──────────────────────────────────────────────────────────────

export const SUPPORT_KB_TOOL_NAMES = {
  listTopics: 'list_kb_topics',
  readTopic: 'read_kb_topic',
  search: 'search_kb',
  inspectDiagnostics: 'inspect_runtime_diagnostics',
} as const;

/** Legacy single-tool name kept as an execution alias for transcript compatibility. */
export const SUPPORT_LEGACY_READ_TOOL_NAME = 'read_support_kb';

export const SUPPORT_JPL_SPEC_DIRECTIVE = '回复遵循 JPL Publication 95-9(NASA-CR-198884)';

export const SUPPORT_MAX_HISTORY_TURNS = 20;
export const SUPPORT_MAX_HISTORY_TURN_CHARS = 4000;
export const SUPPORT_MAX_AGENT_ROUNDS = 4;
export const SUPPORT_MAX_TOPICS_PER_LOOKUP = 4;
export const SUPPORT_DEFAULT_MAX_TOKENS = 4096;

const SUPPORT_API_FORMATS: readonly CustomApiFormat[] = [
  'openai_compat',
  'openai_responses',
  'claude_messages',
  'gemini_interactions',
  'gemini_generate_content',
];

const SUPPORT_CALL_SOURCE = 'AI 客服';

// ─── Knowledge base (verbatim legacy product documentation) ─────────────────

const SUPPORT_KB_CORE_TOPICS: readonly SupportKbTopic[] = [
  {
    id: 'overview',
    title: '基础总览、界面模式、外观与仪表盘',
    summary: '产品定位、TauriTavern 运行边界、基础/高手模式导航、外观主题与仪表盘概览。',
    alwaysInclude: true,
    keywords: [
      'unbirthdb', 'ub', '数据库', '扩展', '安装', 'tauritavern', 'tt', 'sillytavern', 'st',
      'webkitgtk', 'linux', '基础模式', '高手模式', '切换模式', '基础配置', '仪表盘', '运行概览',
      '健康状态', '常用开关', '功能与进阶', '飞行模式', '自动更新开关',
      '静默提示框', '外观', '界面风格', '默认风格', 'claude', 'minimax', 'astra', '液态玻璃',
      '界面缩放', '颜色模式', '主题', '导入主题', '导出主题', '收起侧栏', '手机端', '全部页面',
      'ai 客服', '客服', '怎么用', '新手', '入门', '上手',
    ],
    content: `### 1. 产品定位与运行环境边界
- **定位**：UnbirthDB 是面向 **TauriTavern（TT）** 的专用数据库扩展，内置 SQLite 数据库引擎与可视化面板，**无需依赖酒馆助手**。在 TT 扩展面板粘贴仓库地址即可直接安装，并支持自动更新。
- **支持范围（重要）**：仅适配 TauriTavern，不再支持原版 SillyTavern（ST 酒馆），在 ST 上安装可能异常。
- **Linux 系统注意**：Linux 版 TauriTavern 要求系统网页内核 WebKitGTK ≥ 2.48；内核过旧可能导致内置 SQLite 引擎无法解压，进而使聊天里的表格更新无法恢复。

### 2. 界面导航与基础 / 高手模式切换
- **桌面端与手机端**：桌面端左侧为导航栏（顶部显示 UnbirthDB 与当前模式，底部固定「切换到高手模式 / 返回基础模式」与「外观与界面」）；手机端窄屏收起侧栏，点顶栏左上角「全部页面」打开全屏目录，底部同样有模式切换与外观入口。
- **未保存保护**：编辑 API 预设或填表提示词后未保存就切页、切模式或关闭面板时，会弹窗二次确认防止误丢。
- **两种模式**：
  - **基础模式**：侧栏保留「基础配置」与「AI 客服」两个同列入口。「基础配置」按上手顺序集中最核心配置——**API 预设、更新设置（精简版）、表格模板、剧情推进**；遇到疑问可直接点侧栏「AI 客服」。
  - **高手模式**：展开全部功能页，侧栏分 5 组：
    - 概览：仪表盘
    - 配置：填表工作台、填表规则、剧情推进（开关控制显隐；纪要召回单独模式时灰显暂停）、纪要召回（开关控制）、Agent、API
    - 功能：智能续写、交火模式、正文替换、Token 节省（均由仪表盘开关控制显隐）
    - 工具：数据管理、高级工具、AI 客服（常驻独立入口）
    - 开发者：开发者选项（在仪表盘开启「启用开发者选项」后显示）
- **切换路径**：侧栏底部 / 手机端「全部页面」底部直接切换，或在「外观与界面 → 显示 → 界面模式」中切换。

### 3. 外观与界面设置（仅影响本机显示，不改动业务数据）
- **界面风格（4 套）**：「默认」沿用传统 8 套内置主题（浅色、深色、奶油风、地雷色、Claude、Claude 夜、雾蓝、午夜紫）并支持导入/导出/删除自定义主题 JSON；「Claude / Minimax / Astra」三套自带完整配色，启用后主题网格切换为「颜色模式（浅色 / 跟随系统 / 深色）」。Claude 风格桌面端支持收起侧栏为窄图标栏，仪表盘显示时段问候；Astra 风格顶栏带星盘装饰。
- **液态玻璃**：为侧栏、悬浮顶栏、浮层与控件开启毛玻璃和边缘折光。
- **界面缩放**：支持 100% / 110% / 125% 三档等比缩放。

### 4. 仪表盘（高手模式首页）
- **运行概览（5 张状态卡）**：仅红/黄卡片影响正常使用，显示「未启用 / 待准备 / 未加载聊天」通常无需处理。5 张卡依次检查：**API**（端点与模型是否齐全）、**表格更新**（是否加载表格、有无积压或就绪）、**SQL 模式**（表结构是否与表头适配）、**交火向量**（开启后核查 Embedding 必填项及 Rerank 成对填项）、**运行日志**（统计 Error 数并归类常见原因，开启开发者选项后无报错时也显示 Warn 数）。
- **常用开关**：
  - **飞行模式**（仅作用于当前聊天）：开启后会抑制剧情推进，减少发送前等待。
  - **自动更新**（默认开启）：控制每次 AI 回复后是否自动填表。
  - **静默提示框**（默认关闭）：仅保留填表、规划等核心浮窗，隐藏次要提示。
- **功能与进阶**：集中控制「剧情推进（默认开）」「纪要召回（本地召回生效期间会暂停交火自动检索与索引更新）」「智能续写（默认开）」「正文替换（默认关）」「交火模式（默认关）」「Token 节省（关闭会连带关闭自动纪要压缩）」「启用开发者选项（默认关）」的启停与侧栏显隐。

### 5. AI 客服说明
- **入口**：基础模式在侧栏与「基础配置」同列显示「AI 客服」；高手模式在侧栏「工具 → AI 客服」独立显示。
- **API 配置**：默认复用已有「API 预设」（跟随当前活动预设或指定某个预设），也可切换「单独配置 API」填入独立的接口地址、密钥、协议、发送通道与模型（适合主接口故障时换备用接口问诊）。
- **隐私脱敏诊断**：默认关闭；用户手动勾选「附带脱敏诊断与最近报错」后，才会附带当前功能开关、版本环境与脱敏后的近期报错摘要，**绝不包含 API Key 与聊天正文**。如果所有 API 都不可用，页面也会直接展示近期报错的离线排查建议。`,
  },
  {
    id: 'api',
    title: 'API 预设与模型连接配置',
    summary: 'API 预设管理、直连 vs 酒馆转接、5 种接口协议、思考强度、流式、公益站限速、请求改写与附加提示词。',
    keywords: [
      'api', '预设', '模型', '端点', 'url', '密钥', 'key', '加载模型', '测试连接', '星标', '全局默认',
      '发送方式', '经酒馆转接发送', '数据库直接发送', '直连', '跨域', 'cors', '接口协议', 'openai',
      'responses', 'claude', 'messages', 'gemini', 'interactions', 'generatecontent', 'opencode',
      'go 用量', '最大回复长度', 'max_tokens', '上下文上限', '世界书裁剪', '温度', 'temperature',
      '思考强度', 'reasoning', 'xhigh', 'auto', '流式', '非预填充', '公益站', '限速', '并发限制',
      '格式化输出', 'response_format', '保留多个 system', '附加主体参数', '排除主体参数', '后处理',
      '客户端伪装', '附加请求标头', '独特会话请求头', 'x-unbirthdb-session', '附加提示词',
      '执行边界', '安全审查', '标黄', '防呆',
    ],
    content: `### 1. 界面路径与预设机制
- **路径**：高手模式「配置 → API」；基础模式「基础配置 → API 预设」。
- 本扩展所有 AI 功能均使用此处配置的**自定义 API 预设**（不借用酒馆主 API）。
- **聊天级选中 vs 全局默认**：顶部下拉框切换当前聊天的通用预设；点预设旁**星标**设为全局默认（新聊天默认沿用）。填表、剧情推进等功能默认跟随此处预设，也可在各自页面单独指定。
- **保存生效**：修改后必须点击底部悬浮条的「保存当前预设 / 保存并选中预设」才会生效（仅「测试连接」可直接测当前未保存草稿）。
- **标黄防呆提醒**：若其他页面绑定了某个预设而该预设在别处被修改过，引用行会标黄提示重新确认（可在开发者选项关闭「API二次确认」）。

### 2. 「连接」区块核心参数
- **已保存的端点**：下拉可一键复用已有预设的地址（协议、密钥与模型仍需按实际选填）。
- **发送方式**：
  1. **经酒馆转接发送（默认推荐）**：由 TauriTavern 后端代发，无浏览器跨域限制，支持「提示词后处理」「保留多个 system 消息」与完整「客户端伪装」头（含 User-Agent）。
  2. **数据库直接发送**：前端直连服务商，不经酒馆改写消息顺序，不带酒馆 Cookie。**限制**：要求服务商允许网页跨域（CORS），否则报连不上；此模式下「提示词后处理」「保留多个 system 消息」及浏览器受限头（如 User-Agent）失效；Gemini 直连自动关闭安全过滤。
- **接口协议（5 档）**：
  - 兼容 OpenAI（默认，/chat/completions）
  - 兼容 OpenAI Responses（/responses）
  - 兼容 Claude Messages（/messages，直连用 x-api-key，温度/top_p 仅偏离 1 时发送）
  - 兼容 Gemini Interactions（/interactions，自动补 /v1beta）
  - 兼容 Gemini generateContent（models/<模型>:generateContent 或流式 :streamGenerateContent?alt=sse）
  - 纯原生非 OpenAI 协议可能不支持「加载模型」，直接手填准确模型名即可；对拒收 assistant/model 结尾的新版 Gemini 会自动转成 user 角色。
- **OpenCode Go 订阅用量**：当已保存预设为 HTTPS 的 OpenCode Go 官方端点且填有密钥时，自动显示 5 小时/本周/本月额度百分比与重置时间（≥80% 标黄，限流标红），查询不耗额度，每轮填表后自动刷新，并自动补齐会话缓存头。
- **测试连接**：发极短测试消息（单次回复上限 1024 token、超时 60 秒、不走公益站限速）。若提示「已接通，但模型没有返回正文」，说明通道正常但思考模型的思维链占满了 1024 token 预算。

### 3. 「生成参数」区块
- **最大回复长度**：思考模型建议设大（如 8000～20000），避免思考过程用光额度截断正文。
- **上下文上限**：正整数 token 数，留空不限，适用于**填表、剧情推进、正文替换**。估算超限时，不截断对话也不删数据库表格，按 5 级优先级依次随机削减最少世界书条目：1. Agent Skill 放行 → 2. 附加书绿灯 → 3. 主书绿灯 → 4. 附加书蓝灯 → 5. 主书蓝灯；全裁完仍超限时提示并照常发送。
- **温度**：0～2（步进 0.05，默认 1.0）；填表等结构化任务可调低（0.3～0.7），部分推理模型要求固定 1.0。
- **思考强度**：Minimal / Low / Medium（默认）/ High / XHigh / Max / Ultra / Auto（自动）。选 **Auto** 时完全省略该字段，中转站或非思考模型报错不识别思考参数时首选切 **Auto**。

### 4. 「请求行为」与「请求改写」区块（预设级）
- **流式输出**：注意「填表工作台 → 原生工具提交」**仅在非流式下生效**，填表预设开流式会自动退回普通正文提取。
- **非预填充支持**：把纯文本 assistant 消息改为 user 并加「助手：」前缀，适合不支持预填充的接口。
- **公益站兼容**：该预设独立限速每分钟最多 3 次请求（排队等待、可中断），开启后「客户端伪装」自动禁用。
- **并发限制**：限制该预设同时在途的最大请求数，超出排队。
- **需要时格式化输出**：为明确需 JSON 的内部调用（正文替换、Skill 化、Agent 决策、改表助手、续写 Agent）附加 response_format: json_object；后端不认报 400 时关闭，或在「排除主体参数」填 response_format。
- **保留多个 system 消息**（默认开，仅酒馆转接生效）：保留中部 system 角色不被后处理降级。
- **附加主体参数 / 排除主体参数**：附加支持 YAML/JSON 对象（直连时非法 YAML 会拒发）；**排除主体参数优先级最高**，列入的字段即使上方配了也会被删除。
- **提示词后处理**（仅酒馆转接生效）：默认「严格」，选「未选择」原样透传。
- **客户端伪装 / 附加请求标头 / 独特会话请求头**：伪装预设可模拟常见客户端头（不清楚用途勿开）；独特会话请求头（默认 x-unbirthdb-session）按「角色卡 + 功能」生成稳定 UUID 辅助网关缓存隔离，手写同名头优先。

### 5. 「附加提示词」区块（预设级，默认全不勾选）
- 可按功能多选附加两类系统提示词（插入开头 system 段后，不影响测试连接）：
  1. **执行边界提示词**：约束模型严格只做要求的事、不越界不编造、不顺便续写，适合主观能动性过强的模型（智能续写和外部脚本勾选前建议先实测）。
  2. **安全审查提示词**：无限制创作声明，按需勾选。

### 6. 常见误区
- 改完忘记点底部「保存当前预设」。
- 401/403/404 属于终态配置错误，系统不会白耗额度自动重试，只有 408/429/5xx 和网络超时才会自动重试。`,
  },
  {
    id: 'form-fill',
    title: '填表工作台、更新节奏、手动填表与表格模板',
    summary: '表格状态解读、自动填表间隔与高级参数、原生工具提交、一键追平 vs 手动重填、模板预设与可视化编辑器。',
    keywords: [
      '填表', '填表工作台', '表格状态', '未记录', '上次更新', '下次触发', '就绪', '完整存档',
      '自动更新', '填表 api', '自动填表间隔', '每 1 层', '每 3 层', '每 5 层', '最新层不填表',
      '重 roll', 'swipe', '原生工具提交', '高级参数', '填表上下文层数', '自动填表频率', '批处理层数',
      '最大并发更新组数', '跳过最新回复数', '正文回复最小长度', '填表 ai 回复最小长度', '最大重试',
      '手动填表', '一键追平', '补填', '重填', '附加要求', '继续上次重填', '恢复重填前状态', '仅同步重试',
      '表格模板', '模板预设', '跟随全局', '已覆盖全局', '从默认新建', '恢复归档', '可视化表格编辑器',
      '默认 8 张表', '全局数据表', '主角信息表', '纪要表', '背包物品表',
    ],
    content: `### 1. 界面路径
- **高手模式**：侧栏「配置 → 填表工作台」，含 4 个区块：表格状态、自动更新设置、手动填表、表格模板预设。
- **基础模式**：「基础配置」内直接提供精简版「更新设置」（隐藏高级参数）与「表格模板」。

### 2. 「表格状态」区块解读
- 顶部展示当前聊天名、AI 回复累计条数与「完整存档位置」（基准存档所在 AI 楼层与来源）。
- 默认内置 8 张 SQL 表（全局数据表、主角信息表、主角技能表、重要角色表、背包物品表、任务与事件表、纪要表、选项表）。每行展示：
  - **频率**：间隔多少条 AI 回复更新一次；设为 0 显示「无」（不参与自动更新）。
  - **未记录**：上次更新后新增的 AI 回复数。
  - **上次更新**：最近记录更新的楼层（未填过显示「未初始」）。
  - **下次触发**：公式为 上次更新 + 频率 + 跳过层数；达到条件时亮绿标为**「就绪」**。

### 3. 「自动更新设置」区块
- **填表 API 预设**：默认跟随「API」页当前预设，也可单独指定。
- **自动填表间隔（3 档快捷预设）**：一键联动上下文层数 / 频率 / 批处理层数——每 1 层（3/1/3）、每 3 层（3/3/3）、每 5 层（5/5/5）；手动改偏高级参数后显示「自定义」。
- **最新层不填表**（默认关闭）：开启后最新 1 条 AI 回复暂不入表，等下一条生成后再补填上一层。**经常重 roll 或改最新楼层时强烈建议开启**。
- **原生工具提交**（默认关闭）：让填表模型分批调用工具提交并收到校验回执、查漏补缺后统一落盘，无修改可直接结束。**两条硬性限制**：
  1. **仅非流式请求生效**：填表所用 API 预设必须关闭「流式输出」，否则自动退回正文提取。
  2. **必须使用默认填表提示词**：若在「填表规则 → 填表提示词」保存过自定义提示词，本开关会自动关闭并置灰锁定，需「载入默认提示词」并保存才能重新启用。
- **高级参数（默认折叠）**：填表上下文层数（默认 3）、自动填表频率（默认 1）、批处理层数（默认 3）、最大并发更新组数（默认 1，调大增快但增大限流压力）、跳过最新回复数（默认 0，设 1 等同「最新层不填表」）、正文回复最小长度（默认 500，0 不限，正文太短会跳过自动填表）、填表 AI 回复最小长度（默认 500，仅正文提取模式生效）、填表最大重试（默认 3）。

### 4. 「手动填表」：一键追平 vs 执行手动填表（关键区分）
- 先可配置「手动处理最近 N 条 AI 回复（0 表示从头）」「每 N 条合并为一次填表」、勾选「要处理的表」以及仅生效一次的「本次填表附加要求」。
- **方式一：「一键追平还没填的内容」（日常补漏首选，安全）**：
  - 只补齐所选表上次更新之后漏填的新楼层，**绝不修改已填好的历史**。
  - 执行前展示分批计划，中途点「终止」会安全保留已提交批次。若数据已存聊天但世界书刷新失败，会出现**「仅同步重试」**按钮只重同步世界书不重烧 AI。
- **方式二：「执行手动填表」（推倒重填，高风险）**：
  - 会先**删除重填范围内所选表的存档进度与增量**再重写（范围外和未选中的表不受影响）。
  - **回滚与续传**：失败或中止时，**仅在尚未提交任何批次时**才自动回滚旧数据；一旦提交过任意批次则不自动回滚。中断后面板提供**「继续上次重填」**接着跑完，若尚未提交过批次还提供**「恢复重填前状态」**一键还原。
- 开启交火模式时，手动填表区会有黄色提醒（常规不建议反复重填）。

### 5. 「表格模板预设」与可视化表格编辑器
- 右上角标注「跟随全局」或「已覆盖全局」；下拉切当前聊天模板，点星标设全局默认；覆盖后可点「跟随全局」恢复联动。
- 支持导入/导出 JSON、恢复归档模板，以及点「管理预设」进行重命名、编辑、删除（**内置默认预设不可直接改，需点「从默认新建」**）。
- 点击**「打开可视化表格编辑器」**可进入全屏工作台，顶部切换「数据（手改表内容）」「结构（改表/列/单表频率与说明）」「AI 助手（让 AI 改结构）」。`,
  },
  {
    id: 'table-worldbook',
    title: '填表规则与世界书',
    summary: '附加世界书（读取侧）与写入目标世界书（写入侧）区分、填表提示词编辑与主插槽、标签筛选与越权 SQL 防护。',
    keywords: [
      '填表规则', '附加世界书', '参考世界书', '世界书来源', '跟随角色卡', '正文接收', '手动选择',
      '常量', '蓝灯', '绿灯', '写入目标世界书', '角色卡绑定世界书', '主世界书', '两份表格数据',
      '填表提示词', '默认提示词', '自定义提示词', '主插槽', '导入提示词', '导出提示词',
      '标签筛选', '越权', '丢弃纯越权', 'tableedit', '最后一对', '提取规则', '排除规则', '思维链',
    ],
    content: `### 1. 界面路径与最核心区分
- **路径**：高手模式「配置 → 填表规则」，含 4 个区块：附加世界书条目、写入目标世界书、填表提示词、标签筛选。
- **核心区分（防混淆）**：
  - **附加世界书条目 = 读取侧**：决定填表时把哪些设定发给填表 AI 参考。
  - **写入目标世界书 = 写入侧**：决定填完表后把表格存到哪本世界书供正文读取。
  - 两者完全独立，修改一侧不会改变另一侧。

### 2. 「附加世界书条目」（读取侧）
- **三种来源**：
  1. **跟随角色卡（默认）**：读取角色卡绑定的主世界书与附加世界书。
  2. **正文接收**：自动同步正文生成时实际收到的世界书（全局激活书 + 角色卡绑定书 + Agent 放行书）。此模式下非 Skill 化蓝灯条目默认全发、普通绿灯按关键词触发、Skill 化条目仅在正文放行或手动勾选时送入、下方手动勾选条目强制送入。
  3. **手动选择**：自行搜索并勾选任意世界书。
- **筛选勾选技巧**：常驻条目标注「常量」；单书超 200 条分页加载。搜索框有关键词时，点「全选 / 全不选」**仅作用于当前筛出的条目**。

### 3. 「写入目标世界书」（写入侧）
- 默认选择「角色卡绑定世界书」（主世界书），也可手动指定其他世界书。
- **若角色卡未绑定主世界书**：表格将无法写入世界书供正文读取——需在 TauriTavern 新建并绑定主世界书，或在此手动指定一本已启用的世界书。
- **切换写入目标时的自动迁移**：会先自动清除旧目标书里由数据库生成的表格条目，再写入新书。若旧书清理失败会弹窗警告，需手动去旧书删除残留数据库条目，防止正文同时看到两份表格。

### 4. 「填表提示词」
- 普通用户建议保持默认或导入验证过的 JSON。
- 点击「编辑提示词」可按段编辑（SYSTEM / USER / ASSISTANT），「主插槽 A」与「主插槽 B」唯一且不可删除；若缺主插槽会弹黄色警告。**载入默认或导入后必须点击「保存提示词」才生效**。
- 与「原生工具提交」互斥：保存自定义提示词后会自动关闭并锁定原生工具提交；重新「载入默认提示词」并保存即可解锁。

### 5. 「标签筛选」与越权防护
- **丢弃纯越权 SQL 语句（默认开启）**：按组更新或局部手动填表时，自动丢弃明确只影响非目标表的独立语句，避免白白重试；若语句跨表、无法归属或全部被丢弃，仍拒绝执行并触发重试。
- **仅识别最后一对 <tableEdit> 标签（默认开启）**：只采纳回复中最后一对标签内的指令，忽略思维链或草稿里的示例标签。
- **提取规则 / 排除规则**：填表读聊天正文前按起止边界仅保留（提取）或移除（排除）内容，常用于剔除思维链标签（如 <thinking>...</thinking>）、旧状态栏或美化卡片，避免污染表格并省 Token。配置时注意核对边界拼写，避免把整段正文筛空。`,
  },
];

const SUPPORT_KB_FEATURE_TOPICS: readonly SupportKbTopic[] = [
  {
    id: 'plot',
    title: '剧情推进',
    summary: '剧情推进开关与灰显暂停、时间召回与多任务阶段号流水线、标签摘取、伪装发送楼层、剧情世界书及联动规则。',
    keywords: [
      '剧情推进', 'plot', '时间召回', '剧情规划', '剧情预设', '推进预设', '推进任务', '多任务',
      '并发任务', '串行阶段', '阶段号', '标签摘取', '提取写入标签', '允许空标签', '最终注入指令',
      '匹配替换', '伪装发送楼层', '思考中楼层', '发送体验', '剧情推进世界书', '剧情推进暂停',
      '剧情推进灰了', '变灰', 'recall 任务',
    ],
    content: `### 1. 开启与进入
- **基础模式**：「基础配置」页提供「剧情推进」预设快捷切换。
- **高手模式**：「仪表盘 → 功能与进阶」开启「剧情推进」（**默认开启**）后，侧栏「配置 → 剧情推进」可见。
- **灰显暂停状态**：当「纪要召回」设为「单独召回」时，侧栏「剧情推进」入口会变灰并提示暂停；点进页面仍可调整「发送体验 → 伪装发送楼层」，其余区域暂锁（原开关保留）。

### 2. 工作原理与多任务流水线
- 在**你发送消息之后、主 AI 生成正文之前**自动介入：按预设任务清单将近期对话、表格纪要与命中的剧情推进世界书发给规划 AI，再从回复里按「标签摘取」抽取内容，最后按「最终注入指令」拼入主 AI 上下文。
- **阶段号规则**：**同阶段号的任务并发执行，不同阶段号按顺序串行执行**（后阶段可承接前阶段摘取的标签）。
- 内置默认预设为「时间召回」（偏重记忆召回），进阶预设可同时规划剧情；内置预设不可直接改，需点「从默认新建」或导入 JSON。

### 3. 核心参数与优先级
- **API 优先级**：单任务 API 预设 > 剧情推进页 API 预设 > 当前活动 API。
- **预设编辑抽屉**：可配上下文提取/排除规则、匹配替换（需开发者选项开启才显示）、各任务参数（启用、阶段号、最大重试、最小回复长度、标签摘取、提取写入标签、允许空标签——聊天 AI 回复 ≤ 1 条时自动放行空 recall 防开局卡死、Agent 任务控制条件与依赖/阻塞）、任务提示词段与最终注入指令。编辑后记得点「保存预设」。
- **伪装发送楼层**（纯展示）：等待期间显示伪装用户楼层与“思考中”楼层并防重复发送，暂停期间仍作用于纪要召回。
- **剧情推进世界书**：默认跟随角色卡绑定书，也可手动指定并勾选条目。

### 4. 联动与互斥
- **飞行模式**：当前聊天开飞行模式时会直接抑制剧情推进。
- **纪要召回**：「单独召回」暂停整套剧情推进；「替换剧情推进的任务」+ 开启接管开关后，只接管标签摘取仅为 recall 且无额外写入标签的已启用任务（不读剧情推进世界书），其余任务照常跑原模型。
- **Agent**：Agent 接管运行在剧情推进流程内，剧情推进关闭或暂停时 Agent 不会触发。`,
  },
  {
    id: 'decision-recall',
    title: '纪要召回（本地召回 / 决策模型）',
    summary: '本地零成本召回 vs 决策模型打分、单独召回与替换剧情推进任务、各服务商配置、与交火模式及 Agent 的联动。',
    keywords: [
      '纪要召回', '决策召回', '本地召回', '决策模型', '单独召回', '替换剧情推进', '硅基流动',
      'openrouter', 'aihubmix', '自定义决策接口', '固定最近纪要', '打分时看什么', '每组条数',
      '判定次数', '测试召回', '纪要挑不准', '免费召回', '不用向量库', 'recall', 'kev-4b',
    ],
    content: `### 1. 开启与进入
- 高手模式「仪表盘 → 功能与进阶」开启「纪要召回」（**默认关闭**），侧栏「配置 → 纪要召回」出现。

### 2. 两种召回引擎（切换互不丢失配置）
- **本地召回（纯本地算法，零 API 成本）**：
  - 不需要向量库也不调任何模型接口。自动从当前聊天的全部数据库表提取人名、物品、地点、组织及其别名，结合剧情概念关联词、中英文词段对纪要概要、召回标签、地点、时间、关键对话与正文加权匹配；自动去重，相关性不足不强凑条数。
- **决策模型（专用小模型打分）**：
  - 将较早候选纪要分批交给决策模型，结合近期对话、本轮输入与附加世界书打五档相关性分并按时间顺序排列；固定保留最新 5 条纪要；候选少于目标条数时直接全带不浪费调用；配置不全时自动降级只带最新 5 条，绝不卡死发送。

### 3. 核心用法与参数
- **两种用法**：
  - **单独召回（默认）**：发送前直接挑纪要包裹进用户输入，**同时暂停剧情推进**（保留原开关）。下方「注入指令」区块仅在此模式生效（$8 为用户输入，{{recall}} 为召回块）。
  - **替换剧情推进的任务**：剧情推进照常运行，只接管「标签摘取」仅为 recall 且无额外写入标签的已启用任务，需同步打开「由本地召回/决策模型执行 recall 任务」开关。
- **决策模型服务商**：与正文替换的「替换前判定」完全独立。支持自定义（完整 URL、Key、模型名，本地免鉴权可留空 Key）及硅基流动、OpenRouter、AIHubMix 三家预设（各家 Key 和模型分开保存）。
- **召回规则**：
  - 本地模式：召回条数（1–45，默认 20）、固定最近纪要（0–5，默认 5）、参考最近 AI 回复（0–10，默认 2）。
  - 决策模型模式：打分看什么（「概要 + 纪要正文」或「只看概要」）、失败重试（0–5，默认 2，总超时 90 秒 × 判定次数，失败组跳过不卡死）、高级设置（每组条数、判定次数、并发数默认 3——限流服务商勿设过高）。
- **附加世界书（仅决策模型显示）**：默认「正文接收」，条目过多会显著增加输入长度；不想带可切「手动选择」且一本都不选。
- **测试召回**：输入模拟消息预览命中纪要与分数，不写入聊天（决策模型测试会正常计费，本地召回免费）。

### 4. 联动与建议
- **与交火模式**：
  - **本地召回生效期间**，自动**暂停交火模式的自动检索与索引更新**（保留原配置）。
  - **决策模型 + 交火模式**会形成**级联协同**：交火先粗筛，决策模型只从交火候选池里精排打分。
- **与 Agent**：同时用 Agent 世界书接管时，用法请选「替换剧情推进的任务」，不要选「单独召回」。
- 硅基流动 Kev-4B 响应偏慢可调小每组条数；OpenRouter 单次超约 32KB 精度下降，建议切「只看概要」或调小每组条数。`,
  },
  {
    id: 'agent',
    title: 'Agent 世界书接管',
    summary: '仅观察/Agent 接管模式、一键 Skill 化与蓝灯转绿灯、常用世界书跨卡挂载副本、串行接管 vs 并发旁路与 TK 预算。',
    keywords: [
      'agent', '世界书接管', 'skill', 'skill 化', '一键 skill 化', '清除 skill 化', '仅观察',
      '接管模式', '运行时过滤', '清理并初始化', '常用世界书', '挂载世界书', '蓝灯转绿灯',
      '二合一', '串行接管', '并发旁路', '绿灯', 'tk 预算', 'agent 高级设置', '技能化',
    ],
    content: `### 1. 入口与工作原理
- 高手模式侧栏「配置 → Agent」**常驻显示**。
- 通过为世界书绿灯条目生成简洁的 **Skill 元数据**（描述 + 触发时机），在剧情推进阶段由决策 Agent 结合近期上下文与「绿灯 TK 预算」，按需在**运行时过滤**放行最相关的世界书条目，避免长剧情关键词误触或漏触。卡级配置优先保存在角色卡可写世界书内。

### 2. 核心模式与按钮
- **三种模式**：「关闭（默认）」「仅观察（运行观察但不拦截）」「Agent 接管（启用运行时过滤）」。
- **API 选择**：可分别指定「Agent 决策 API」和「Agent Skill 化 API」（默认跟随当前 API）。
- **一键 Skill 化**：只给尚未有 Skill 元数据的条目生成描述与触发时机（已有元数据自动跳过）；「清除 Skill 化」只删元数据块不删正文；「清理并初始化」按快照恢复旧状态并清理内部快照与配置。
- **常用世界书（跨卡复用）**：所有角色卡共用收藏夹。换新卡时勾选并点「挂载并启用 Agent 接管」或「仅挂载」，会自动复制为「原书名-角色卡名」的独立副本挂载到当前卡，修改互不污染原书。
- **世界书编辑（仅 Agent 接管关闭时可用）**：提供「启用关闭的 Skill 世界书」「蓝灯 Skill 转绿灯」「二合一」三个批处理工具。

### 3. Agent 高级设置与联动
- **与剧情推进执行方式**：「串行接管（默认）」同时接管剧情任务调度、剧情绿灯与正文绿灯；「并发旁路」只判断正文通道绿灯、不干预剧情任务以降低延迟。
- **上下文与并发参数**：可调最近上下文层数、候选条目数、单次 Skill 化最大条目数、绿灯最小/最大 TK 预算、决策并发数（默认 1，调大成倍增费）、Skill 化并发数（默认 3），以及编辑/保存当前世界书或全局提示词模板。
- **依赖关系**：Agent 决策在剧情推进中触发——若剧情推进被关、被飞行模式抑制或被纪要召回「单独召回」暂停，Agent 不会触发。换新卡若无法保存卡级配置，请检查是否绑定了至少一本可写世界书。`,
  },
  {
    id: 'continuation',
    title: '智能续写',
    summary: '多 Agent 自动续写工作流、阶段大纲与本地资料编辑、各 Agent 渠道分流、预算重试及 TT 下百科检索支持范围。',
    keywords: [
      '智能续写', '自动续写', '挂机续写', '主 agent', '子代理', '阶段大纲', '故事总纲',
      '伏笔账本', '信息差', '长期约束', '年代学', '百科检索', '萌娘百科', '维基百科', 'searxng',
      '百度百科', 'duckduckgo', '大纲预览', '世界书终审', '各 agent 渠道', '循环标签',
      '连续高压轮', '一键清空', '定向补足', '自动修复',
    ],
    content: `### 1. 开启与进入
- 高手模式「仪表盘 → 功能与进阶」确认「智能续写」开启（**默认开启**），侧栏「功能 → 智能续写」进入。

### 2. 工作原理与界面区块
- 多 Agent 协同自动写作系统：你在「Agent 会话」里提出方向，主 Agent 规划阶段大纲并派工专业子代理（大纲、总纲、伏笔与认知维护、场景策划、连续性审查、可选世界书终审、可选百科检索、写作指令编排等），每轮编排好指令后发给**酒馆当前主模型生成最终正文**，完成后按延迟进入下一轮。运行中或暂停时都可随时对话加要求或手动停止。
- **已有资料（5 个可编辑标签页）**：阶段大纲（已完成与进行中轮次不可删改）、本地资料（伏笔账本、信息差时间线、长期约束、故事年代学，支持对残缺模块「定向补足」）、故事总纲、百科资料（外部参考，冲突时以世界书和正文为准）、用户要求。
- **一键清空**：仅删当前聊天的续写任务、会话与本地资料，**绝不动小说正文楼层**。

### 3. 核心设置与注意事项
- **基础设置**：阶段规模（短 3–5 / 标准 6–10 / 长 11–20 / 自定义 1–50 轮）、总纲卷数、全局默认 API 预设（可在「各 Agent 渠道」为 11 个角色分别指定模型以控成本）、总时长上限（分钟，0 不限）、大纲产出后先预览再执行（首次建议开）、发送前世界书终审、自动修复违规模块、开场百科检索（同人推荐）、缓存优化（中转网关不兼容可关）。
- **高级分组**：自动阶段上限、正文最低 token 与循环标签校验（不达标自动重试）、轮次与重试延迟（遇 429 可调大）、连续高压轮上限、正文可读窗口与自动总结阈值、并发派工上限、提示词管理（含占位符速查）。
- **网页检索在 TT 下的支持范围**：**萌娘百科、中文/英文维基百科支持直连**；通用兜底搜索**仅支持自填根地址的 SearXNG**；百度百科、DuckDuckGo、Serper、Tavily 依赖传统酒馆服务端转发，**TT 暂不支持，请勿勾选**。
- **API 要求**：智能续写连续请求量大，请使用稳定高 RPM 的 API，**不要使用公益站**。手动中止酒馆正文生成不会消耗正文重试次数。`,
  },
  {
    id: 'vector-index',
    title: '交火模式（向量索引）',
    summary: 'Embedding/Rerank 配置、BM25 混合召回、触发阈值/TopK/固定写入、重建索引及与纪要召回的暂停/级联关系。',
    keywords: [
      '交火模式', '向量索引', '交火', 'embedding', 'rerank', '重排', '混合召回', 'bm25',
      '向量召回', '关键词生成', 'ai 补充关键词', '重建索引', '构建交火纪要索引', '清缓存',
      '删除索引', 'topk', '预筛最低分', '固定写入', '触发阈值', '按句切分', '归档分块',
      '命名空间', '向量方案',
    ],
    content: `### 1. 开启与进入
- 高手模式「仪表盘 → 功能与进阶」开启「交火模式」（**默认关闭**），侧栏「功能 → 交火模式」出现；仪表盘「交火向量」状态卡实时校检配置完整性。

### 2. 工作原理
- 面向长篇对话（数百至数千条纪要）。纪要有效行数达到「触发阈值」（默认 200 行）后，发消息前自动执行：可选 AI 补充关键词（默认关以省往返）→ Embedding 向量化与混合召回（默认融合 BM25 稀疏检索，低于「预筛最低分」过滤）→ 可选 Rerank 重排（仅候选超 TopK 时触发，失败回退向量排序）→ 与最近 N 条「固定写入」纪要合并，按原时间顺序写入纪要索引。平时填表新增/修改纪要时后台增量归档。

### 3. 核心配置项
- **索引状态**：查看已索引数、后台队列与最近错误；提供「立即构建交火纪要索引」「清空临时缓存」「删除当前索引」。更换 Embedding 模型或改动「按句切分」后必须重建索引。
- **向量服务（修改后点「保存向量服务」）**：
  - **Embedding（必填）**：URL、模型名、API 密钥（填错只影响交火，不影响基础填表）。
  - **Rerank（可选）**：URL 与模型名必须**成对填写或同时留空**；若服务商不支持重排指令，清空「重排指令」框即可；可设每批条数（10–500，默认 300）。
- **召回与归档参数**：混合召回（默认开）、触发阈值（默认 200）、TopK（默认 200）、预筛最低分（0–1，默认 0.35）、候选上限（默认 1000，不小于 TopK）、固定写入（默认 50，计入触发阈值不计入 TopK）、按句切分（默认关，开启召回更细但分片大增）、单请求行数/字符预算/同时请求数（遇 429 或请求过大时调小）。

### 4. 联动与建议
- **本地纪要召回生效时**：自动**暂停交火模式的自动检索与索引更新**（原配置保留）。
- **决策模型纪要召回开启时**：与交火模式级联协同（交火粗筛 + 决策模型精排）。
- 建议保持「触发阈值 ≥ 固定写入 + TopK」；短中篇聊天通常无需开启。`,
  },
  {
    id: 'content-replace',
    title: '正文替换（正文优化与润色）',
    summary: '无感替换与对比确认、替换前判定门槛、忽略 MVU 更新、重新优化/叠加优化、$CONTENT 占位符与手动测试。',
    keywords: [
      '正文替换', '正文优化', '润色', '无感替换', '无感模式', '自动应用', '显示优化对比',
      '并行执行', '忽略mvu', 'mvu', '替换前判定', '判定门槛', '从原文重来', '重新优化',
      '优化当前正文', '提取标签', '排除标签', '手动测试', '$content',
    ],
    content: `### 1. 开启与进入
- 高手模式「仪表盘 → 功能与进阶」开启「正文替换」（**默认关闭**），侧栏「功能 → 正文替换」出现，每轮 AI 正文生成后自动检查并润色。

### 2. 工作原理与核心开关
- 校验「最小正文长度」（默认 100）并按标签筛选（建议排除思考标签如 think/thinking 与状态栏）→ 可选「替换前判定」先由决策模型评估是否值得改 → 调用指定 API 生成修改项（最多「最大替换项数」，可循环复查）→ 应用写回或弹对比确认。始终保留替换前原文。
- **替换模式**：
  - 「无感替换模式」「自动应用替换结果」默认开启；排查误替换时建议先关这两项，只保留「显示优化对比」（即使开了静默提示框对比入口也照常显示）。
  - 「填表与正文替换并行执行」（默认关）：开启更快、关闭更稳。
  - 「忽略MVU更新」（默认关）：用 MVU 变量扩展时开启可不等 MVU 提前开始，并安全保留末尾变量块且不重复触发。
  - 快捷按钮：「重新优化」从最初原文重来；「优化当前正文」在当前已显示正文上叠加润色（两者均跳过替换前判定）。
- **替换前判定（与纪要召回完全独立）**：支持 OpenRouter 与硅基流动，设置「判定门槛（%）」（默认 50，调高更保守）；未填 Key 或超时失败时自动回退照常替换。
- **正文替换预设与手动测试**：内置预设不可直改，需「管理预设 → 从默认新建」。自定义提示词**必须包含 $CONTENT 占位符**；建议先用页面底部「手动测试」验证（绝不写回聊天）再开无感模式。`,
  },
  {
    id: 'token-savings',
    title: 'Token 节省（纪要与世界书压缩）',
    summary: '有损压缩与独立核验机制、自动压缩纪要表、手动压缩预览与确认替换、含脚本/变量条目的自动保护。',
    keywords: [
      'token 节省', '省 token', '压缩纪要', '压缩世界书', '自动压缩纪要表', '有损压缩',
      '手动压缩', '压缩预览', '核验预设', '压缩预设', '压缩并发数', 'babeltele',
      '确认替换压缩', '脚本保护',
    ],
    content: `### 1. 开启与重要风险声明
- 高手模式「仪表盘 → 功能与进阶」开启「Token 节省」（**默认关闭**），侧栏「功能 → Token 节省」出现。关闭此总开关会同时关闭「自动压缩纪要表」并中止在途任务。
- **有损压缩声明**：面向模型阅读进行高密度改写以省 Token，通过程序硬锚点校验（保留 YAML/标签/数字/标识符且 Token 严格变少）与独立「核验 API 预设」语义复核，未通过会保守重试一次，两轮都不过则保留原文。**但一旦确认替换或自动写入，无法通过本功能撤销**，重要世界书请先备份。

### 2. 设置与手动压缩流程
- **压缩设置**：可分别指定「压缩 API 预设」与「核验 API 预设」（建议核验用逻辑严谨的模型交叉把关）、设置「压缩并发数」（默认 2），以及按需开启「自动压缩纪要表」（填表提交后在后台压缩本次新增/改写行，切聊或新填表会安全中止防覆盖）。
- **手动压缩**：选择「当前纪要」或某本「世界书」，筛选勾选条目 → 点「压缩并预览」对比原文、压缩稿与节省百分比 → 取消不想替换的条目 → 点红色「确认替换压缩」写入。
- **自动保护机制**：含脚本、模板变量（EJS / {{...}} / \${...}）、代码块、<script>、MVU 标签、自动化绑定、数据库生成条目或纯结构化 JSON 的世界书条目会被自动锁定不可勾选，防止压坏功能。
- 强烈建议初次先手动预览满意后再决定是否开启自动压缩。`,
  },
];

const SUPPORT_KB_TOOLS_TOPICS: readonly SupportKbTopic[] = [
  {
    id: 'data-mgmt',
    title: '数据管理（备份还原、休眠数据、清理与重置）',
    summary: '存储与隔离域机制、Checkpoint 导入导出、历史恢复诊断、休眠表/列唤醒、自动保留层数、限定删除/硬清空与恢复默认。',
    keywords: [
      '数据管理', '导入', '导出', '备份', '还原', '恢复', 'checkpoint', '存档', '检查点',
      '迁移', '换聊天', '休眠数据', '沉睡数据', '唤醒', '休眠表', '休眠列', '切模板丢数据',
      '删除本地数据', '清空', '硬清空', '重置', '恢复默认', '恢复默认配置', '保留数据层数',
      '清理旧楼层', '限定表格删除', '隔离', '隔离标识', '隔离域', '混合存储', '历史恢复诊断',
      'v2 恢复', '原始 frame', 'sqlite', '原生模式', '数据存哪',
    ],
    content: `### 1. 入口与数据存储/隔离机制
- **入口**：高手模式 → 侧栏「工具 → 数据管理」。
- **存储位置**：表格数据以隐藏字段保存在当前聊天的 AI 回复楼层里（不改聊天正文），**同一楼层的所有重 roll（swipe）分支共享同一份表格历史**。默认跑 SQLite 模式，引擎加载失败时自动回退原生模式（基础表格可用但 SQL 控制台不可用）。
- **隔离域作用范围**：
  - 仅作用于当前隔离标识：导出 Checkpoint、限定表格删除、休眠数据查看与唤醒、V2 恢复提交。
  - 作用于当前聊天全部隔离标识：导入 Checkpoint、不限表的局部楼层删除、全部楼层硬清空。
- 提示：模板预设导入导出在「填表工作台 / 基础配置」；填表提示词导入导出在「填表规则 → 编辑提示词」。

### 2. Checkpoint 备份与恢复
- **导出**：打包下载当前隔离标识的表格快照、聊天模板、指导表与校验值 JSON。
- **导入**：
  1. 可选填写「这份数据覆盖到第几楼」（按 AI 楼层）：留空表示前沿取最新楼层；填 N 则后续一键追平与自动填表从第 N+1 楼接续。
  2. 危险操作二次确认后，会清空当前聊天全部楼层与所有隔离标识的旧表数据，在当前隔离标识最新 AI 楼层重建数据，并将该聊天模板切为文件自带模板（不改全局模板与聊天正文；确认期间切聊自动取消）。

### 3. 历史恢复诊断（只读先检，有异常才显示修复）
- 提示「请在数据管理中检查并恢复历史」时，在「备份与恢复」点「历史恢复诊断 → 诊断」。
- 按异常类型可能出现：混合存储决议（同时有 legacy-v1 和 V2，可先分别导出快照再选保留 V2 或受限合并）、V2 数据恢复诊断（可先导出原始 frame 备份再应用 Checkpoint 修复或双确认无锚点恢复）、V2 隔离域恢复诊断（不跨隔离域提交，异常在别的域需先切换过去）。

### 4. 休眠数据（切模板防丢数据）
- 切换表格模板时，旧模板有而新模板没有的表或列会进入「休眠」保留在聊天历史中（不参与填表）。
- 点「刷新休眠清单」查看并做完整性自检，点「唤醒」可连同数据一起恢复。
- **无法唤醒的常见原因**：休眠快照缺失/损坏、休眠前后改过表名、当前模板已有同名现役表（先改现役表名再唤醒）、或当前模板不可用。

### 5. 自动清理、手动删除与恢复默认配置
- **保留数据层数**（默认 100，0 不自动清理）：仅在自动更新结束后清理更早楼层的插件数据，绝不动正文，但更早楼层无法回溯当时表格快照。
- **手动删除本地数据（三种模式）**：
  1. **限定表格删除**：勾选部分表后只删这些表在指定楼层的数据，哪怕覆盖全部楼层也不会触发硬清空。
  2. **局部楼层删除**：不限表但只选部分楼层，删该范围内所有隔离标识的填表数据，保留模板与未覆盖楼层。
  3. **全部楼层硬清空（双确认，不可恢复）**：不限表且覆盖全部楼层，清掉全部隔离标识数据、聊天模板覆盖、外置向量索引、热缓存与派生世界书条目，回落为全局空表（绝不动聊天正文、角色卡、全局模板/预设、用户设置与剧情推进独立数据）。
- **恢复默认配置**：弹窗多选（默认模板与提示词、当前聊天模板快照、剧情推进快照、表格锁、顺序缓存），不删正文、本地楼层数据、API 配置或全局预设库。`,
  },
  {
    id: 'advanced-tools',
    title: '高级工具与开发者选项',
    summary: 'SQL 控制台、API 调用日志、运行日志与报错建议、Debug 隐藏正文/保留正文上报流程，以及开发者选项 3 个开关。',
    keywords: [
      '高级工具', 'sql 控制台', 'sql', '查表', '改表', '查看表结构', '查看所有表',
      'api 调用日志', 'api 日志', '看请求', '看回复', '看提示词', 'token 用量', '持久保存',
      '运行日志', '报错日志', '怎么处理', '日志导出', 'debug', '调试报告', '问题上报',
      '隐私模式', '隐藏正文', '保留正文', '提交 issue', 'github', '开发者选项',
      '启用开发者选项', 'warn 日志', 'api二次确认', '剧情推进匹配替换',
    ],
    content: `### 1. 入口
- **高级工具**：高手模式 → 侧栏「工具 → 高级工具」（含 SQL 控制台、API 调用日志、运行日志、Debug 问题上报）。
- **开发者选项**：默认隐藏，在「仪表盘 → 功能与进阶」开启「启用开发者选项」后出现在侧栏底部。

### 2. SQL 控制台
- 右上角显示「SQLite 模式」时可用（回退原生模式显示「SQL 不可用」）。
- 快捷按钮：「查看所有表」「查看表结构」；快捷键 Ctrl/⌘ + Enter 执行。SELECT 结果每页 100 行翻页；UPDATE/INSERT/DELETE 通过安全事务写回聊天。保留当前聊天当前隔离域最近 50 条历史；切聊自动清空防串台。

### 3. API 调用日志（常驻记录，无需开 Debug）
- 自动覆盖「经酒馆转接发送」与「数据库直接发送」全部功能的外部请求。
- 支持按发送方式、状态、功能来源筛选与关键词搜索；内存保留最近 100 条，底部可调「持久保存」（1/3/5/10/20 条，默认 5 条，刷新不丢）。
- 点击任意条目打开详情抽屉，4 个标签页查看：**回复内容（含折叠思考内容与原生工具调用）、提示词（逐条角色消息与字数）、原始请求、原始响应（SSE 或 JSON）**；支持单条/批量导出 JSON。所有 API Key、鉴权头、Cookie 与网址密钥均自动脱敏。

### 4. 运行日志与 Debug 问题上报
- **运行日志采集规则**：Error 常驻写入；Warn 需开开发者选项「WARN 日志」或处于 Debug 采集中；Debug 仅在 Debug 采集中写入。每条 Error 下方附一句话摘要，点「怎么处理」直接看排查步骤。列表渲染最近 300 条防卡顿，导出可导全部匹配记录（上限 50,000 条）。
- **Debug 问题上报流程**：点「开始 Debug」选隐私模式 → 复现问题 → 点「导出 Debug 数据」得 .json（不清空缓冲，可多次导）→ 点「前往 GitHub 提交 issue」附文件反馈 → 点「停止 Debug」（停止时自动再导一次防忘，成功后清空缓冲）。
- **两种隐私模式**：
  - **隐藏正文（推荐）**：不含聊天正文、世界书原文、表格数据与日志原文（仅保留环境版本、核心数值开关、匿名化表行列数、报错类型 ID 与状态码）。
  - **保留正文**：保留完整设置（密钥全打码）、日志原文、表格前 3 行样本与近期请求体，适合疑难排障。报告仅下载到本地，不会自动上传。

### 5. 开发者选项（3 个专属开关）
- **剧情推进**（默认关）：在剧情推进预设编辑器里额外显示「匹配替换」字段。
- **API二次确认**（默认开）：预设在别处修改后，引用处标黄提醒重新确认。
- **WARN 日志**（默认关）：常驻采集 Warn 日志，与 Debug 临时采集互不干扰。`,
  },
  {
    id: 'troubleshooting',
    title: '全量故障排查手册',
    summary: '启动白屏与 TT 2.4.0 门槛、HTTP 400/401/403/404/429/5xx、CORS、流式中断、JSON 失败、不填表、SQLite/回放与世界书排错。',
    keywords: [
      '报错', '错误', '失败', '故障', '排查', '修不好', '问题', '异常', '为什么', '怎么办',
      '400', '401', '402', '403', '404', '408', '429', '500', '502', '503', '504', '5xx',
      'cors', '跨域', '超时', 'timeout', '连不上', '网络错误', 'failed to fetch', '白屏',
      '打不开', '没反应', '菜单不见', '找不到入口', '版本提醒', '2.4.0', '确认框不弹',
      '不填表', '没更新', '跳过', '世界书写入失败', '世界书不同步', '剧情推进暂停', '变灰',
      'json 解析失败', '格式错误', '严格 json', '流式中断', '截断', '空响应', '返回为空',
      '内容审查', '被拦截', '上下文超限', 'token 超限', 'sqlite 不可用', '回退原生',
      '表不存在', '找不到列', '主键冲突', '身份冲突', '宽容回放', '兼容只读', '历史恢复',
      '直连失败', '交火模式失败', '存储空间不足', '配额',
    ],
    content: `### 排查总则（先做这三步）
1. 看「仪表盘 → 运行概览」红/黄卡片，直接点跳转按钮。
2. 看「高级工具 → API 调用日志」（查 HTTP 状态码、地址、发送方式、原始响应）与「运行日志」（筛 Error，点「怎么处理」）。
3. 反复复现无法自解时，用「高级工具 → Debug 问题上报」导出 .json 反馈。

### 一、启动、白屏与宿主版本问题
- **提示「建议升级 TauriTavern」（基线 2.4.0）**：升级的是 TT 宿主而非扩展。2.4.0 修复了旧版确认框不弹直接当确定、Android 证书漏洞及楼层识别兼容问题；升级后完全重启 TT。
- **插件打不开 / 入口不见 / 白屏**：确认 TT 扩展面板已启用 UnbirthDB 且版本 ≥ 2.4.0；关闭重开面板或重启 TT；扩展装得多时等宿主完全加载后再点开。
- **提示「酒馆助手缺失 / 连接预设无效」**：本扩展零依赖酒馆助手，偶发可忽略；前往本插件「API」页配好自定义预设并保存设为默认即可。
- **存储空间不足 / 设置保存失败刷新还原**：去「数据管理」清理旧楼层并检查「保留数据层数」、在「API 调用日志」调小持久保存条数或清空旧日志、检查本机磁盘空间后刷新重存。

### 二、HTTP 状态码与 API 连接故障
- **配置不完整**：检查「API」页端点、密钥、模型并点「测试连接」保存；核对对应功能绑定的预设（交火模式核查 Embedding 与成对填写的 Rerank）。
- **400（参数无效）**：核对接口协议与模型名（尽量用「加载模型」选）；把温度/思考强度/附加主体参数恢复默认（思考强度试切 Auto）；若指向 response_format，关闭「需要时格式化输出」或在排除参数填 response_format（注：旧版「严格 JSON」开关已移除）；不支持预填充则开「非预填充支持」。
- **401（密钥无效）**：重贴 API Key 检查无空格换行，核对端点、协议与密钥属同一服务商，查后台令牌是否过期或停用。
- **403（无权访问）**：查后台是否开通该模型权限、代理节点地区是否受限；若用「数据库直接发送」先切回「经酒馆转接发送」。
- **404（地址或模型不存在）**：检查端点末尾是否多/少 /v1、接口协议是否选错拼错路径、手写模型名是否拼错或已下线。
- **429 / 402（限流或余额不足）**：先停 1–2 分钟勿连点重试；查余额；低限速或公益站开「公益站兼容」（每分钟最多 3 次）或设「并发限制=1」，并把「最大并发更新组数」保持为 1；智能续写不要用公益站。
- **500 / 502 / 503 / 504（上游服务错误）**：服务商或中转站临时波动，稍等重试或切备用渠道。
- **上下文超限**：填表调小上下文层数/批处理层数或精简附加世界书；给 API 预设设「上下文上限」自动削减世界书；续写调小可读窗口与读取预算；或开「Token 节省」/换大窗口模型。
- **跨域（CORS）与直连失败**：「数据库直接发送」连不上或报 CORS 时，首选改回**「经酒馆转接发送」**；直连报错提示 YAML 或标头无效时，检查附加主体参数是否为合法 YAML 对象、标头是否为每行 Header: Value。
- **网络连接失败 / 超时 / 中止**：查运行 TT 的设备网络、代理/VPN 与防火墙；超时可换更快模型或调小批处理层数；手动点停止或切聊产生的中止属正常保护。

### 三、AI 回复异常：流式中断、空响应、审查与解析失败
- **流式中断 / 不完整**：去「API 调用日志 → 原始响应」看是被截断还是断流；调大「最大回复长度」、调小「批处理层数」，或直接**关闭该预设的「流式输出」**改非流式。
- **返回空内容 / 非标准格式**：重试一次；看「原始响应」是否返回了 HTML 拦截页（说明地址错或被防火墙挡）；关流式重试；若疑静默内容审查则换审查宽松渠道。
- **内容审查拦截（content_filter / safety）**：换宽松模型/渠道，调整敏感措辞，单楼被拦可手动跳过或手动改表。
- **JSON / 填表指令解析失败**：确认「填表规则 → 仅识别最后一对 <tableEdit> 标签」已开；在 API 页降低温度（0.1–0.3）或小模型调高思考强度；非流式+默认提示词可试开「原生工具提交」；改过提示词请检查主插槽或载入默认提示词。导入文件报 JSON 错误时确认文件来自同功能导出且未混用/截断。

### 四、自动填表不触发、表格与历史回放故障
- **自动填表不触发（逐项核对）**：
  1. 「仪表盘 → 常用开关 → 自动更新」是否开启？
  2. API 预设（或填表专用预设）端点和模型是否齐全？
  3. 聊天是否已加载且有完整 AI 回复？
  4. 「填表工作台 → 表格状态」查看频率与下次触发——是否未满间隔或单表频率设为 0？
  5. 是否开启了「最新层不填表」或「跳过最新回复数 > 0」（故意延后一层）？
  6. 高级参数「正文回复最小长度」是否高于当前正文长度（设 0 不限）？
  7. 本楼是否已自动填过（防重复）或有在途任务？补漏直接点「一键追平还没填的内容」。
- **原生工具提交置灰或没走工具**：置灰是因为保存过自定义填表提示词（去「填表规则 → 编辑提示词 → 载入默认提示词并保存」解锁）；开了但没走工具是因为填表预设开了「流式输出」（需关流式）。
- **找不到表/列、行号越界、主键冲突**：去「SQL 控制台」点「查看所有表 / 查看表结构」核对准确名称；第 0 行是表头不可改删；刚改模板需在可视化编辑器重新保存；确认「丢弃纯越权 SQL 语句」已开启。
- **SQLite 引擎加载失败 vs 模板不适配 vs 表身份冲突**：
  - 引擎加载失败（.wasm 被拦或损坏）：重启 TT、查代理/杀软、必要时重装扩展（回退原生期间基础表格可用）。
  - 模板未适配/DDL 失败：去「表格模板预设」校准结构或「数据管理 → 历史恢复诊断」重建。
  - 表身份冲突：**切勿手工删表**，去「数据管理 → 历史恢复诊断」优先选保留双方数据的方案。
- **写入被拦截 / 进入「兼容只读模式」**：单次写入被拦多因模型重复插行号，自动重试即可；若进入兼容只读模式（旧历史严格回放失败），不含表身份归并的历史在**切出再切回聊天或刷新页面**后会自动固化恢复写入，也可去「数据管理 → 历史恢复诊断」查状态并导出原始 frame 备份。

### 五、世界书、剧情推进、交火模式及其他模块
- **世界书读写失败 / 填表成功但世界书未同步**：确认角色卡已绑定主世界书且未被删改名，在「填表规则 → 写入目标世界书」重选；数据已入表仅世界书失败时，点手动填表区的**「仅同步重试」**即可，无需重烧 AI。
- **剧情推进变灰暂停 / 不触发**：多半因「纪要召回」选了「单独召回」（切回「替换剧情推进的任务」或关纪要召回即恢复），或当前聊天开了「飞行模式」。
- **交火模式报错或没生效**：核查 Embedding 必填项与 Rerank 成对填写；若开了「纪要召回（本地召回）」生效中，交火自动检索与索引更新会被故意暂停属正常设计。
- **模板变量/条件表达式报错**：核对世界书或提示词里的 {{db.xxx}} 括号、引号与表/列名。
- **第三方/角色卡脚本报错**：多为外部脚本调用弃用接口或传参错误，不破坏本插件表格；提示找不到预设时核对预设名大小写与空格。`,
  },
];

export const SUPPORT_KB_TOPICS: readonly SupportKbTopic[] = [
  ...SUPPORT_KB_CORE_TOPICS,
  ...SUPPORT_KB_FEATURE_TOPICS,
  ...SUPPORT_KB_TOOLS_TOPICS,
];

const TOPIC_BY_ID = new Map<string, SupportKbTopic>(
  SUPPORT_KB_TOPICS.map((topic) => [topic.id, topic]),
);

export function getSupportKbTopic(id: string): SupportKbTopic | null {
  const key = String(id || '').trim().toLowerCase();
  return TOPIC_BY_ID.get(key) ?? null;
}

export function getSupportOverviewTopic(): SupportKbTopic {
  return TOPIC_BY_ID.get('overview') ?? SUPPORT_KB_TOPICS[0];
}

export function getSupportDetailTopics(): SupportKbTopic[] {
  return SUPPORT_KB_TOPICS.filter((topic) => !topic.alwaysInclude);
}

export function getSupportDetailTopicIds(): string[] {
  return getSupportDetailTopics().map((topic) => topic.id);
}

export function formatSupportKbCatalog(): string {
  return getSupportDetailTopics()
    .map((topic) => `- \`${topic.id}\` | ${topic.title}：${topic.summary}`)
    .join('\n');
}

export function formatSupportKbTopicDoc(topic: SupportKbTopic): string {
  return `=== 专题：${topic.title}（${topic.id}）===\n${topic.content}`;
}

export interface SupportKbSearchHit {
  topic: SupportKbTopic;
  score: number;
  snippet: string;
}

function buildKbSnippet(content: string, query: string, terms: readonly string[], maxLength = 180): string {
  const normalized = String(content ?? '').replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  const lower = normalized.toLowerCase();
  let pos = query ? lower.indexOf(query) : -1;
  if (pos < 0) {
    for (const term of terms) {
      const index = lower.indexOf(term);
      if (index >= 0) {
        pos = index;
        break;
      }
    }
  }
  if (pos < 0) return normalized.length > maxLength ? `${normalized.slice(0, maxLength - 1)}…` : normalized;
  const start = Math.max(0, pos - 60);
  const end = Math.min(normalized.length, pos + 110);
  return `${start > 0 ? '…' : ''}${normalized.slice(start, end)}${end < normalized.length ? '…' : ''}`;
}

/** Searches detail topics (overview is always preloaded) by id, title, keywords and content. */
export function searchSupportKb(query: string, limit = 5): SupportKbSearchHit[] {
  const rawQuery = String(query ?? '').trim();
  if (!rawQuery) return [];
  const q = rawQuery.toLowerCase();
  const compactQuery = q.replace(/\s+/g, '-');
  const terms = q.split(/[\s,，、;；]+/).filter(Boolean);
  const max = clampInt(limit, 5, 1, 10);
  const hits: SupportKbSearchHit[] = [];

  for (const topic of getSupportDetailTopics()) {
    const title = topic.title.toLowerCase();
    const summary = topic.summary.toLowerCase();
    const content = topic.content.toLowerCase();
    const id = topic.id.toLowerCase();
    const keywords = topic.keywords.map((keyword) => String(keyword || '').trim().toLowerCase()).filter(Boolean);

    let score = 0;
    if (id === q || id === compactQuery) score += 12;
    if (title.includes(q)) score += 6;
    if (summary.includes(q)) score += 3;
    if (keywords.some((keyword) => keyword === q)) score += 8;
    else if (keywords.some((keyword) => keyword.includes(q) || (keyword.length >= 2 && q.includes(keyword)))) score += 4;
    for (const term of terms) {
      if (title.includes(term)) score += 2;
      if (summary.includes(term)) score += 1;
      if (keywords.some((keyword) => keyword.includes(term) || (keyword.length >= 2 && term.includes(keyword)))) score += 2;
      if (content.includes(term)) score += 1;
    }
    if (score <= 0) continue;
    hits.push({ topic, score, snippet: buildKbSnippet(topic.content, q, terms) });
  }

  hits.sort((left, right) => right.score - left.score || left.topic.id.localeCompare(right.topic.id));
  return hits.slice(0, max);
}

// ─── Settings normalization ─────────────────────────────────────────────────

export function isSupportApiFormat(value: unknown): value is CustomApiFormat {
  return typeof value === 'string' && (SUPPORT_API_FORMATS as readonly string[]).includes(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function clampFiniteNumber(value: unknown, fallback: number, min: number, max: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(num)));
}

function normalizePositiveInt(value: unknown, fallback: number): number {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.trunc(num) : fallback;
}

export function normalizeSupportAssistantSettings(raw: unknown): SupportAssistantSettings {
  const defaults = createDefaultSupportAssistantSettings();
  if (!isRecord(raw)) return defaults;
  const custom = isRecord(raw.customApiConfig) ? raw.customApiConfig : {};
  const customApiConfig: SupportCustomApiConfig = {
    url: typeof custom.url === 'string' ? custom.url.trim() : '',
    apiKey: typeof custom.apiKey === 'string' ? custom.apiKey.trim() : '',
    model: typeof custom.model === 'string' ? custom.model.trim() : '',
    customApiFormat: isSupportApiFormat(custom.customApiFormat) ? custom.customApiFormat : 'openai_compat',
    sendChannel: custom.sendChannel === 'direct' ? 'direct' : 'tavern',
    maxTokens: Math.trunc(clampFiniteNumber(custom.maxTokens, defaults.customApiConfig.maxTokens, 256, 65536)),
    temperature: Number(clampFiniteNumber(custom.temperature, defaults.customApiConfig.temperature, 0, 2).toFixed(2)),
  };
  return {
    apiSource: raw.apiSource === 'custom' ? 'custom' : 'preset',
    apiPresetName: typeof raw.apiPresetName === 'string' ? raw.apiPresetName.trim() : '',
    customApiConfig,
    includeDiagnostics: raw.includeDiagnostics === true,
  };
}

function cloneSupportSettings(settings: SupportAssistantSettings): SupportAssistantSettings {
  return {
    apiSource: settings.apiSource,
    apiPresetName: settings.apiPresetName,
    customApiConfig: { ...settings.customApiConfig },
    includeDiagnostics: settings.includeDiagnostics,
  };
}

// ─── Endpoint safety ────────────────────────────────────────────────────────

function canonicalizeNonCanonicalIpv4(host: string): string | null {
  const parsePart = (part: string): number | null => {
    if (/^0x[0-9a-f]{1,8}$/i.test(part)) return parseInt(part, 16);
    if (/^\d{1,10}$/.test(part)) return parseInt(part, 10);
    return null;
  };
  const segments = host.split('.');
  if (segments.length < 1 || segments.length > 4) return null;
  const values: number[] = [];
  for (const segment of segments) {
    const value = parsePart(segment);
    if (value === null || value < 0) return null;
    values.push(value);
  }
  let num = -1;
  if (segments.length === 4) {
    if (values.some((value) => value > 255)) return null;
    num = (((values[0] << 24) | (values[1] << 16) | (values[2] << 8) | values[3])) >>> 0;
  } else if (segments.length === 3) {
    if (values[0] > 255 || values[1] > 255 || values[2] > 0xffff) return null;
    num = (((values[0] << 24) >>> 0) + (values[1] << 16) + values[2]) >>> 0;
  } else if (segments.length === 2) {
    if (values[0] > 255 || values[1] > 0xffffff) return null;
    num = (((values[0] << 24) >>> 0) + values[1]) >>> 0;
  } else {
    if (values[0] > 0xffffffff) return null;
    num = values[0] >>> 0;
  }
  return `${(num >>> 24) & 255}.${(num >>> 16) & 255}.${(num >>> 8) & 255}.${num & 255}`;
}

function expandIpv6Groups(addr: string): number[] | null {
  if (!addr || /[^0-9a-f:]/i.test(addr)) return null;
  const doubleColonCount = (addr.match(/::/g) || []).length;
  if (doubleColonCount > 1) return null;
  let head: string[] = [];
  let tail: string[] = [];
  if (doubleColonCount === 1) {
    const [left, right] = addr.split('::');
    head = left ? left.split(':') : [];
    tail = right ? right.split(':') : [];
  } else {
    head = addr.split(':');
  }
  const groupOk = (group: string): boolean => /^[0-9a-f]{1,4}$/i.test(group);
  if (!head.every(groupOk) || !tail.every(groupOk)) return null;
  const total = head.length + tail.length;
  if (total > 8 || (doubleColonCount === 0 && total !== 8)) return null;
  return [
    ...head.map((group) => parseInt(group, 16)),
    ...new Array(8 - total).fill(0),
    ...tail.map((group) => parseInt(group, 16)),
  ];
}

function isPrivateNetworkHost(host: string): boolean {
  const normalized = host.replace(/^::ffff:/, '').toLowerCase();
  if (!/^[\d.]+$/.test(normalized) && !/^[0-9a-f:]+(%[0-9a-z]+)?$/i.test(normalized)) return false;
  if (normalized.includes(':')) {
    const bare = normalized.split('%')[0];
    const groups = expandIpv6Groups(bare);
    if (groups) {
      if (groups.every((group) => group === 0)) return true;
      if (groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1) return true;
      const hi = groups[0];
      if (hi >= 0xfe80 && hi <= 0xfebf) return true;
      if (hi >= 0xfc00 && hi <= 0xfdff) return true;
      return false;
    }
    const first = bare.split(':')[0];
    if (first.startsWith('fe8') || first.startsWith('fe9') || first.startsWith('fea') || first.startsWith('feb')) return true;
    if (first.startsWith('fc') || first.startsWith('fd')) return true;
    return false;
  }
  const canonicalV4 = canonicalizeNonCanonicalIpv4(normalized);
  if (!canonicalV4) return false;
  const [a, b] = canonicalV4.split('.').map(Number);
  if (a === 10) return true;
  if (a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 0) return true;
  if (a >= 224) return true;
  return false;
}

/** Port of the legacy SSRF guard for custom support API endpoints. */
export function assertSafeHttpEndpoint(endpoint: string): void {
  const raw = String(endpoint || '').trim();
  if (!raw) throw new Error('端点地址为空。');
  if (raw.includes('\\')) throw new Error('端点不能包含反斜杠，请使用正斜杠。');
  if (raw.startsWith('//') || raw.startsWith('/\\')) throw new Error('端点不能使用协议相对 URL（//host），请使用完整 http(s):// 地址。');
  if (!/^https?:/i.test(raw)) {
    const schemeMatch = raw.match(/^([a-z][a-z0-9+.-]*):/i);
    if (schemeMatch) throw new Error(`端点仅支持 http:// 或 https://，检测到不支持的协议「${schemeMatch[1]}」。`);
    return;
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('端点地址无法解析。');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (url.protocol === 'http:' && !['localhost', '127.0.0.1', '::1'].includes(host)) {
    throw new Error('端点使用 http:// 时仅允许 localhost；远程地址请使用 https://。');
  }
  let numericHost = host.replace(/^::ffff:/i, '').toLowerCase();
  if (host.toLowerCase().startsWith('::ffff:')) {
    const hexPart = host.replace(/^::ffff:/i, '').toLowerCase();
    if (/^[0-9a-f:]+$/i.test(hexPart) && hexPart.includes(':')) {
      const hexGroups = hexPart.split(':').filter(Boolean);
      if (hexGroups.length === 2) {
        const hi = parseInt(hexGroups[0], 16);
        const lo = parseInt(hexGroups[1], 16);
        if (!isNaN(hi) && !isNaN(lo)) {
          numericHost = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
        }
      } else if (hexGroups.length === 1 && hexGroups[0].length === 8) {
        const value = parseInt(hexGroups[0], 16);
        if (!isNaN(value)) {
          numericHost = `${(value >> 24) & 0xff}.${(value >> 16) & 0xff}.${(value >> 8) & 0xff}.${value & 0xff}`;
        }
      }
    }
  }
  if (isPrivateNetworkHost(numericHost) && !['localhost', '127.0.0.1', '::1'].includes(numericHost)) {
    throw new Error('端点指向私网/环回/链路本地地址，存在 SSRF 风险，请使用公网 https 地址。');
  }
}

// ─── API resolution ─────────────────────────────────────────────────────────

export interface SupportPresetTarget {
  api?: Partial<ApiEndpointConfig> & {
    max_tokens?: number;
    maxTokens?: number;
    maxConcurrency?: number;
    streamingEnabled?: boolean;
    [key: string]: unknown;
  };
  nonPrefillSupport?: boolean;
  publicServiceMode?: boolean;
  jsonFormatOutput?: boolean;
  maxConcurrency?: number;
  presetName?: string;
  found?: boolean;
}

export interface SupportPresetResolverPort {
  resolve(presetName: string): SupportPresetTarget | null | undefined | Promise<SupportPresetTarget | null | undefined>;
}

export type SupportPresetResolver =
  | SupportPresetResolverPort
  | ((presetName: string) => SupportPresetTarget | null | undefined | Promise<SupportPresetTarget | null | undefined>);

export interface ResolvedSupportApiTarget {
  apiLabel: string;
  model: string;
  api: ApiEndpointConfig;
  maxTokens: number;
  temperature?: number;
  presetName: string;
  nonPrefillSupport: boolean;
  publicServiceMode: boolean;
  jsonFormatOutput: boolean;
  maxConcurrency?: number;
}

export interface SupportApiResolution {
  ok: boolean;
  label: string;
  model: string;
  error?: string;
  target?: ResolvedSupportApiTarget;
}

async function invokePresetResolver(
  resolver: SupportPresetResolver,
  presetName: string,
): Promise<SupportPresetTarget | null | undefined> {
  if (typeof resolver === 'function') return resolver(presetName);
  return resolver.resolve(presetName);
}

/**
 * Resolves the API endpoint used for one support turn.
 * Custom sources require a safe HTTP endpoint and model; a named preset that
 * cannot be resolved errors instead of silently falling back to the active preset.
 */
export async function resolveSupportApiTarget(
  rawSettings: unknown,
  presetResolver?: SupportPresetResolver,
): Promise<SupportApiResolution> {
  const settings = normalizeSupportAssistantSettings(rawSettings);

  if (settings.apiSource === 'custom') {
    const custom = settings.customApiConfig;
    const label = '独立 API';
    if (!custom.url) {
      return { ok: false, label, model: '', error: '请先在 AI 客服中填写独立 API 的端点地址（基础 URL）。' };
    }
    try {
      assertSafeHttpEndpoint(custom.url);
    } catch (error) {
      return {
        ok: false,
        label,
        model: '',
        error: error instanceof Error && error.message ? error.message : '独立 API 端点地址无效，请检查后重试。',
      };
    }
    if (!custom.model) {
      return { ok: false, label, model: '', error: '请先在 AI 客服中填写或拉取选择独立 API 的模型名。' };
    }
    const api: ApiEndpointConfig = {
      url: custom.url,
      apiKey: custom.apiKey,
      model: custom.model,
      customApiFormat: custom.customApiFormat,
      sendChannel: custom.sendChannel,
      max_tokens: custom.maxTokens,
      temperature: custom.temperature,
    };
    return {
      ok: true,
      label,
      model: custom.model,
      target: {
        apiLabel: label,
        model: custom.model,
        api,
        maxTokens: custom.maxTokens,
        temperature: custom.temperature,
        presetName: 'AI 客服独立 API',
        nonPrefillSupport: false,
        publicServiceMode: false,
        jsonFormatOutput: false,
      },
    };
  }

  const presetName = settings.apiPresetName;
  const fallbackLabel = presetName || '当前活动 API';
  let resolved: SupportPresetTarget | null | undefined = null;
  if (presetResolver) {
    try {
      resolved = await invokePresetResolver(presetResolver, presetName);
    } catch (error) {
      return {
        ok: false,
        label: fallbackLabel,
        model: '',
        error: error instanceof Error && error.message ? error.message : '解析 API 预设失败。',
      };
    }
  }

  if (!resolved || resolved.found === false) {
    return {
      ok: false,
      label: fallbackLabel,
      model: '',
      error: presetName
        ? `所选 API 预设「${presetName}」已不存在，请在上方重新选择预设或改用独立 API。`
        : '当前 API 预设未填写端点地址或模型名，请先到「API」页完善配置，或切换到「单独配置 API」。',
    };
  }

  const rawApi = resolved.api ?? {};
  const url = String(rawApi.url ?? '').trim();
  const model = String(rawApi.model ?? '').trim();
  const effectiveLabel = presetName || String(resolved.presetName ?? '').trim() || '当前活动 API';
  if (!url || !model) {
    return {
      ok: false,
      label: effectiveLabel,
      model: '',
      error: '当前 API 预设未填写端点地址或模型名，请先到「API」页完善配置，或切换到「单独配置 API」。',
    };
  }

  const maxTokens = normalizePositiveInt(rawApi.max_tokens ?? rawApi.maxTokens, SUPPORT_DEFAULT_MAX_TOKENS);
  const rawTemperature = Number(rawApi.temperature);
  const temperature = Number.isFinite(rawTemperature) ? rawTemperature : undefined;
  const api: ApiEndpointConfig = {
    url,
    apiKey: String(rawApi.apiKey ?? ''),
    model,
    customApiFormat: isSupportApiFormat(rawApi.customApiFormat) ? rawApi.customApiFormat : 'openai_compat',
    sendChannel: rawApi.sendChannel === 'direct' ? 'direct' : 'tavern',
    max_tokens: maxTokens,
  };
  if (temperature !== undefined) api.temperature = temperature;
  const maxConcurrency = normalizePositiveInt(rawApi.maxConcurrency ?? resolved.maxConcurrency, 0) || undefined;

  return {
    ok: true,
    label: effectiveLabel,
    model,
    target: {
      apiLabel: effectiveLabel,
      model,
      api,
      maxTokens,
      temperature,
      presetName: effectiveLabel,
      nonPrefillSupport: resolved.nonPrefillSupport === true,
      publicServiceMode: resolved.publicServiceMode === true,
      jsonFormatOutput: resolved.jsonFormatOutput === true,
      maxConcurrency,
    },
  };
}

// ─── Completion port ────────────────────────────────────────────────────────

/** One support assistant model turn; callers wire this to the shared AI service. */
export interface SupportCompletionRequest {
  messages: readonly ChatCompletionMessage[];
  /** Minimal endpoint descriptor (`streamingEnabled` is always forced off). */
  api: ApiEndpointConfig;
  presetName: string;
  nonPrefillSupport: boolean;
  publicServiceMode: boolean;
  maxConcurrency?: number;
  maxTokens: number;
  temperature?: number;
  tools?: readonly AiToolDefinition[];
  toolChoice?: AiToolChoice;
  stream: false;
  source: string;
  signal?: AbortSignal | null;
}

export interface AiCompletionPort {
  complete(request: SupportCompletionRequest): Promise<AiCompletionResponse>;
}

// ─── Diagnostics ────────────────────────────────────────────────────────────

export interface SupportDiagnosticsSnapshot {
  text: string;
  errorCount?: number;
  warnCount?: number;
}

export interface SupportDiagnosticsContext {
  uiModeLabel?: string;
  settings?: SupportAssistantSettings;
  apiLabel?: string;
  model?: string;
  endpoint?: string;
  protocol?: string;
  sendChannel?: string;
  streamingEnabled?: boolean;
  nonPrefillSupport?: boolean;
  publicServiceMode?: boolean;
  featureFlags?: Record<string, unknown>;
  maxLogs?: number;
}

export interface SupportDiagnosticsPort {
  collect(context?: SupportDiagnosticsContext): SupportDiagnosticsSnapshot | string | Promise<SupportDiagnosticsSnapshot | string>;
}

/** Keeps only protocol + host + short path; never credentials, query strings or tokens. */
export function sanitizeEndpointForDiagnostics(rawUrl: unknown): string {
  const raw = String(rawUrl ?? '').trim();
  if (!raw) return '未配置';
  try {
    const parsed = new URL(raw);
    const cleanPath = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname.slice(0, 64) : '';
    return `${parsed.protocol}//${parsed.host}${cleanPath}`;
  } catch {
    return '格式待检查';
  }
}

export function scrubDiagnosticText(raw: unknown, maxLen = 280): string {
  const prepared = String(raw ?? '')
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)([^\s/@:]+)(?::[^\s/@]*)?@/gi, '$1***@')
    .replace(/\b((?:proxy-)?authorization\s*:\s*)(?:(?:bearer|basic|token|digest|negotiate)\s+)?[^\s,;"']+/gi, '$1***');
  const masked = maskSensitiveText(prepared)
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, '$1***')
    .replace(/\b(sk|rk|pk|gsk|xai)-[A-Za-z0-9_-]{8,}\b/g, '$1-***')
    .replace(/\bAIza[0-9A-Za-z_-]{16,}\b/g, 'AIza***')
    .replace(/([?&](?:key|api_key|apikey|token|secret|access_token)=)[^&\s]+/gi, '$1***')
    .replace(/\s+/g, ' ')
    .trim();
  if (masked.length <= maxLen) return masked;
  return `${masked.slice(0, maxLen)}…`;
}

function readExtensionVersion(): string {
  try {
    const globals = globalThis as unknown as Record<string, unknown>;
    const value = globals[EXTENSION_VERSION_GLOBAL];
    return typeof value === 'string' && value.trim() ? value.trim() : '未知';
  } catch {
    return '未知';
  }
}

function formatClock(timestamp: number): string {
  try {
    const date = new Date(timestamp);
    const pad = (value: number): string => String(value).padStart(2, '0');
    return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  } catch {
    return '--:--:--';
  }
}

/** Default sanitized diagnostics: environment, support endpoint summary and recent warn/error logs. */
export function buildSupportDiagnostics(context: SupportDiagnosticsContext = {}): SupportDiagnosticsSnapshot {
  const counts = getLogCountsByLevel();
  const maxLogs = clampInt(context.maxLogs, 12, 1, 30);
  const recentLogs = getRecentLogs(250)
    .filter((entry) => entry.level === 'error' || entry.level === 'warn')
    .slice(-maxLogs);

  const lines: string[] = [
    '【环境与界面状态】',
    `- 插件版本：UnbirthDB ${readExtensionVersion()}`,
    `- 宿主环境：${detectHostEnvironment()}`,
    `- 界面模式：${context.uiModeLabel || '未知'}`,
    '',
    '【当前客服 API 摘要（已脱敏）】',
    `- API 来源：${scrubDiagnosticText(context.apiLabel || '未知', 80)}`,
    `- 端点摘要：${sanitizeEndpointForDiagnostics(context.endpoint)}`,
    `- 模型名称：${scrubDiagnosticText(context.model || '未配置', 80)}`,
    `- 接口协议：${context.protocol || 'openai_compat'}`,
    `- 发送方式：${context.sendChannel === 'direct' ? '数据库直接发送' : '经酒馆转接发送'}`,
    `- 流式输出：${context.streamingEnabled === true ? '开启' : '关闭'}`,
    `- 非预填充支持：${context.nonPrefillSupport === true ? '开启' : '关闭'}`,
    `- 公益站兼容：${context.publicServiceMode === true ? '开启' : '关闭'}`,
  ];

  if (context.featureFlags && Object.keys(context.featureFlags).length > 0) {
    lines.push('', '【核心功能开关状态】');
    for (const [key, rawValue] of Object.entries(context.featureFlags)) {
      const valueText = typeof rawValue === 'string' || typeof rawValue === 'number' || typeof rawValue === 'boolean'
        ? String(rawValue)
        : JSON.stringify(rawValue);
      lines.push(`- ${scrubDiagnosticText(key, 60)}：${scrubDiagnosticText(valueText ?? '未知', 160)}`);
    }
  }

  lines.push('', `【近期运行日志（累计 Error=${counts.error || 0}，Warn=${counts.warn || 0}）】`);
  if (recentLogs.length === 0) {
    lines.push('- 近期无 Error 或 Warn 记录。');
  } else {
    for (const entry of recentLogs) {
      const level = entry.level.toUpperCase();
      const tag = scrubDiagnosticText(entry.tag || '通用', 32);
      const message = scrubDiagnosticText(entry.message, 200);
      lines.push(`- [${formatClock(entry.timestamp)}] [${level}] [${tag}] ${message}`);
    }
  }

  return {
    text: lines.join('\n'),
    errorCount: counts.error || 0,
    warnCount: counts.warn || 0,
  };
}

export const defaultSupportDiagnosticsPort: SupportDiagnosticsPort = {
  collect: (context) => buildSupportDiagnostics(context),
};

// ─── Prompt / history / tool parsing ────────────────────────────────────────

export interface SupportSystemPromptParams {
  uiModeLabel?: string;
  diagnosticsAuthorized?: boolean;
}

export function buildSupportSystemPrompt(params: SupportSystemPromptParams = {}): string {
  const overview = getSupportOverviewTopic();
  const catalog = formatSupportKbCatalog();
  const modeHint = params.uiModeLabel ? `用户当前界面模式：${params.uiModeLabel}。` : '';
  const diagnosticsHint = params.diagnosticsAuthorized
    ? `用户已授权附带脱敏诊断信息：若问题涉及报错、接口或配置排查，可调用工具 \`${SUPPORT_KB_TOOL_NAMES.inspectDiagnostics}\` 获取当前环境、功能开关与近期 Warn/Error 日志（其中不含 API Key 与聊天正文）。`
    : '';

  const sections: string[] = [
    '你是 UnbirthDB（TauriTavern 专用数据库扩展）的内置智能客服与故障排查助手。',
    SUPPORT_JPL_SPEC_DIRECTIVE,
    '',
    '【Agent 查证流程】',
    '1. 先阅读下方「产品概览」与「知识库专题目录」，结合用户输入判断需要哪部分详细知识。',
    '2. 若仅凭「产品概览」即可完整准确回答简单问题，直接回复用户即可。',
    `3. 若问题涉及具体配置项、联动规则、操作步骤或报错排查，优先调用工具 \`${SUPPORT_KB_TOOL_NAMES.readTopic}\`（传入 1～4 个专题 ID）调阅详细文档后再作答；不确定专题时可先用 \`${SUPPORT_KB_TOOL_NAMES.search}\` 搜索或 \`${SUPPORT_KB_TOOL_NAMES.listTopics}\` 查看目录；如果当前接口不支持原生工具，则只输出 \`<kb_lookup>["专题ID1","专题ID2"]</kb_lookup>\` 触发调阅。`,
    '4. 收到调阅返回的专题详文后，若仍有缺口可继续调阅其他专题；资料充分后直接输出最终回复（最终回复中不要再出现 `<kb_lookup>` 标签）。',
    '',
    '【答疑准则】',
    '1. 严格以「产品概览」、已调阅的知识库专题以及「脱敏诊断信息（如提供）」为事实依据；知识库未覆盖的内容直接说明资料未覆盖，并建议通过「高级工具 → Debug 问题上报」导出报告排查，严禁编造不存在的菜单、按钮、开关或参数。',
    '2. 你只提供排查思路与操作步骤，绝不宣称自己已经帮用户修改了设置、世界书或表格数据。',
    '3. 指引界面路径时，结合用户当前所处模式给出清晰的页面名、区块名和开关名（若功能在基础模式不可见，先提醒如何切换到高手模式）。',
    '4. 当附带了脱敏诊断信息时，优先结合近期报错日志与开关状态定位最可能原因，再按优先级给出可立即验证的排查步骤。',
    '5. 严禁暴露或猜测任何内部源码文件名、函数名或行号，只使用用户界面可见的术语。',
  ];
  if (modeHint) sections.push('', modeHint);
  if (diagnosticsHint) sections.push('', diagnosticsHint);
  sections.push(
    '',
    '【产品概览】',
    formatSupportKbTopicDoc(overview),
    '',
    '【知识库专题目录（按需调用 read_kb_topic 调阅详文）】',
    catalog,
  );
  return sections.join('\n');
}

/** Trims history to the last 20 valid turns with a 4000-char cap per turn. */
export function sanitizeSupportHistory(history: readonly SupportChatTurn[] | null | undefined): SupportChatTurn[] {
  if (!Array.isArray(history)) return [];
  return history
    .filter((item) => item && (item.role === 'user' || item.role === 'assistant') && String(item.content || '').trim().length > 0)
    .slice(-SUPPORT_MAX_HISTORY_TURNS)
    .map((item) => {
      const content = String(item.content).trim();
      return {
        role: item.role,
        content: content.length > SUPPORT_MAX_HISTORY_TURN_CHARS
          ? `${content.slice(0, SUPPORT_MAX_HISTORY_TURN_CHARS)}…`
          : content,
      };
    });
}

export function normalizeTopicIdList(raw: unknown): string[] {
  const list: string[] = [];
  const push = (value: unknown): void => {
    const id = String(value ?? '').trim().toLowerCase();
    if (id && !list.includes(id) && list.length < SUPPORT_MAX_TOPICS_PER_LOOKUP) list.push(id);
  };
  if (Array.isArray(raw)) {
    for (const item of raw) push(item);
  } else if (typeof raw === 'string') {
    for (const token of raw.split(/[\s,，、;；]+/)) {
      push(token.replace(/^["'`[\]]+|["'`[\]]+$/g, '').trim());
    }
  }
  return list;
}

function parseTopicIdsFromPayload(payload: unknown): string[] {
  if (Array.isArray(payload)) return normalizeTopicIdList(payload);
  if (typeof payload === 'string') return normalizeTopicIdList(payload);
  if (isRecord(payload)) {
    return normalizeTopicIdList(
      payload.topic_ids
      ?? payload.topicIds
      ?? payload.topics
      ?? payload.topic_id
      ?? payload.topicId
      ?? payload.ids
      ?? payload.id,
    );
  }
  return [];
}

export function parseKbTopicToolArgs(rawArgs: unknown): string[] {
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim();
    if (!trimmed) return [];
    try {
      return parseTopicIdsFromPayload(JSON.parse(trimmed));
    } catch {
      return normalizeTopicIdList(trimmed);
    }
  }
  return parseTopicIdsFromPayload(rawArgs);
}

export function parseKbLookupTag(content: string): string[] {
  const source = String(content || '');
  const ids: string[] = [];
  for (const match of source.matchAll(/<kb_lookup>([\s\S]*?)<\/kb_lookup>/gi)) {
    const inner = match[1].trim();
    if (!inner) continue;
    let parsedIds: string[] = [];
    try {
      const parsed: unknown = JSON.parse(inner);
      if (Array.isArray(parsed)) parsedIds = normalizeTopicIdList(parsed);
      else if (isRecord(parsed)) parsedIds = parseTopicIdsFromPayload(parsed);
    } catch {
      // Non-JSON tags fall back to comma/whitespace splitting.
      parsedIds = normalizeTopicIdList(inner.replace(/^\[|\]$/g, ''));
    }
    for (const id of parsedIds) {
      if (ids.length >= SUPPORT_MAX_TOPICS_PER_LOOKUP) break;
      if (!ids.includes(id)) ids.push(id);
    }
  }
  return ids;
}

export function stripKbLookupTags(content: string): string {
  return String(content || '').replace(/<kb_lookup>[\s\S]*?<\/kb_lookup>/gi, '').trim();
}

function parseToolArgsObject(rawArgs: unknown): Record<string, unknown> | null {
  if (rawArgs === undefined || rawArgs === null) return {};
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim();
    if (!trimmed) return {};
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return isRecord(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return isRecord(rawArgs) ? rawArgs : null;
}

export function buildSupportKbTools(): AiToolDefinition[] {
  const detailIds = getSupportDetailTopicIds();
  return [
    {
      type: 'function',
      function: {
        name: SUPPORT_KB_TOOL_NAMES.listTopics,
        description: '列出 UnbirthDB 产品知识库的全部专题目录（专题 ID、标题与摘要）。',
        parameters: {
          type: 'object',
          properties: {},
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: SUPPORT_KB_TOOL_NAMES.readTopic,
        description: '按专题 ID 调阅 UnbirthDB 产品知识库的详细文档。可一次调阅 1～4 个相关专题；拿到详文后再整理回答。',
        parameters: {
          type: 'object',
          properties: {
            topic_ids: {
              type: 'array',
              items: {
                type: 'string',
                enum: detailIds,
              },
              minItems: 1,
              maxItems: SUPPORT_MAX_TOPICS_PER_LOOKUP,
              description: '需要查阅的专题 ID 列表，例如 ["api", "troubleshooting"]。',
            },
            reason: {
              type: 'string',
              description: '简述为什么需要查阅这些专题（可选）。',
            },
          },
          required: ['topic_ids'],
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: SUPPORT_KB_TOOL_NAMES.search,
        description: '在 UnbirthDB 产品知识库中按关键词搜索相关专题，返回可能相关的专题与内容摘录，便于确定需要调阅的专题 ID。',
        parameters: {
          type: 'object',
          properties: {
            query: {
              type: 'string',
              description: '搜索关键词或问题短语，例如「token 节省」「429 限流」。',
            },
            limit: {
              type: 'integer',
              minimum: 1,
              maximum: 10,
              description: '最多返回条数，默认 5。',
            },
          },
          required: ['query'],
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: SUPPORT_KB_TOOL_NAMES.inspectDiagnostics,
        description: '获取脱敏后的当前运行环境、功能开关与近期 Warn/Error 日志（仅在用户已授权附带诊断时可用，不含 API Key 与聊天正文）。',
        parameters: {
          type: 'object',
          properties: {},
          additionalProperties: false,
        },
      },
    },
  ];
}

// ─── KB tool execution ──────────────────────────────────────────────────────

interface SupportToolState {
  loadedTopics: Map<string, SupportKbTopic>;
  usedDiagnostics: boolean;
}

interface SupportToolContext {
  state: SupportToolState;
  diagnosticsAuthorized: boolean;
  getDiagnostics: () => Promise<SupportDiagnosticsSnapshot>;
}

interface SupportToolOutcome {
  receipt: string;
  newlyLoaded: SupportKbTopic[];
}

function canonicalSupportToolName(name: string): string | null {
  switch (String(name || '').trim()) {
    case SUPPORT_KB_TOOL_NAMES.listTopics:
      return SUPPORT_KB_TOOL_NAMES.listTopics;
    case SUPPORT_KB_TOOL_NAMES.readTopic:
    case SUPPORT_LEGACY_READ_TOOL_NAME:
      return SUPPORT_KB_TOOL_NAMES.readTopic;
    case SUPPORT_KB_TOOL_NAMES.search:
      return SUPPORT_KB_TOOL_NAMES.search;
    case SUPPORT_KB_TOOL_NAMES.inspectDiagnostics:
      return SUPPORT_KB_TOOL_NAMES.inspectDiagnostics;
    default:
      return null;
  }
}

function executeTopicLookup(requestedIds: readonly string[], loadedTopicMap: Map<string, SupportKbTopic>): SupportToolOutcome {
  const newlyLoaded: SupportKbTopic[] = [];
  const parts: string[] = [];
  const invalidIds: string[] = [];
  const validIds = getSupportDetailTopicIds();

  for (const id of requestedIds) {
    if (id === 'overview') {
      parts.push('专题 overview 已包含在系统提示词「产品概览」中，无需重复调阅。');
      continue;
    }
    const topic = getSupportKbTopic(id);
    if (!topic) {
      invalidIds.push(id);
      continue;
    }
    if (loadedTopicMap.has(topic.id)) {
      parts.push(`专题「${topic.title}」（${topic.id}）此前已调阅并位于上下文中，请直接参考已有内容或改查其他未读专题。`);
      continue;
    }
    loadedTopicMap.set(topic.id, topic);
    newlyLoaded.push(topic);
    parts.push(formatSupportKbTopicDoc(topic));
  }

  if (invalidIds.length > 0) {
    parts.push(`未找到专题 ID：${invalidIds.join(', ')}。有效专题 ID 为：${validIds.join(', ')}。`);
  }
  if (parts.length === 0) {
    parts.push(`未指定有效专题 ID。有效专题 ID 为：${validIds.join(', ')}。`);
  }
  return { receipt: parts.join('\n\n'), newlyLoaded };
}

async function executeSupportTool(
  toolName: string,
  rawArgs: unknown,
  context: SupportToolContext,
): Promise<SupportToolOutcome> {
  const canonical = canonicalSupportToolName(toolName);
  if (!canonical) {
    return {
      receipt: `未知工具「${String(toolName || '').trim()}」。可用工具：${Object.values(SUPPORT_KB_TOOL_NAMES).join('、')}。`,
      newlyLoaded: [],
    };
  }

  if (canonical === SUPPORT_KB_TOOL_NAMES.readTopic) {
    const ids = parseKbTopicToolArgs(rawArgs);
    return executeTopicLookup(ids, context.state.loadedTopics);
  }

  if (canonical === SUPPORT_KB_TOOL_NAMES.listTopics) {
    return {
      receipt: [
        '【知识库专题目录】',
        formatSupportKbCatalog(),
        '',
        `可调用 ${SUPPORT_KB_TOOL_NAMES.readTopic} 传入 1～4 个专题 ID 调阅详细文档。`,
      ].join('\n'),
      newlyLoaded: [],
    };
  }

  if (canonical === SUPPORT_KB_TOOL_NAMES.inspectDiagnostics) {
    if (!context.diagnosticsAuthorized) {
      return {
        receipt: '当前未获得附带脱敏诊断信息的授权（用户未勾选「附带脱敏诊断与最近报错」），无法查看运行诊断。请仅依据知识库作答，或请用户在 AI 客服页面开启该选项后重试。',
        newlyLoaded: [],
      };
    }
    let snapshot: SupportDiagnosticsSnapshot;
    try {
      snapshot = await context.getDiagnostics();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error ?? '');
      return {
        receipt: `读取脱敏运行诊断失败：${scrubDiagnosticText(message, 160) || '未知错误'}。请仅依据知识库继续回答。`,
        newlyLoaded: [],
      };
    }
    context.state.usedDiagnostics = true;
    return {
      receipt: ['【脱敏诊断信息（不含 API Key 与聊天正文）】', snapshot.text || '（暂无诊断信息）'].join('\n'),
      newlyLoaded: [],
    };
  }

  // search_kb
  const args = parseToolArgsObject(rawArgs);
  if (!args) {
    return { receipt: `错误：${SUPPORT_KB_TOOL_NAMES.search} 的参数必须是合法的 JSON 对象。`, newlyLoaded: [] };
  }
  const query = typeof args.query === 'string' ? args.query.trim() : '';
  if (!query) {
    return { receipt: `搜索关键词不能为空。可调用 ${SUPPORT_KB_TOOL_NAMES.listTopics} 查看全部专题目录。`, newlyLoaded: [] };
  }
  const hits = searchSupportKb(query, clampInt(args.limit, 5, 1, 10));
  if (hits.length === 0) {
    return {
      receipt: `未找到与「${query}」相关的专题。可调用 ${SUPPORT_KB_TOOL_NAMES.listTopics} 查看全部专题目录。`,
      newlyLoaded: [],
    };
  }
  const lines = [`找到 ${hits.length} 个可能相关的专题：`];
  for (const hit of hits) {
    lines.push(`- \`${hit.topic.id}\` | ${hit.topic.title}：${hit.topic.summary}`);
    if (hit.snippet) lines.push(`  摘录：${hit.snippet}`);
  }
  lines.push('', `可调用 ${SUPPORT_KB_TOOL_NAMES.readTopic} 调阅上述专题 ID 的详细文档。`);
  return { receipt: lines.join('\n'), newlyLoaded: [] };
}

// ─── Service ────────────────────────────────────────────────────────────────

export interface SupportAssistantServiceOptions {
  completion: AiCompletionPort;
  presetResolver?: SupportPresetResolver;
  diagnostics?: SupportDiagnosticsPort;
  settings?: SupportAssistantSettings | Record<string, unknown>;
}

export interface SupportChatOptions {
  settings?: SupportAssistantSettings | Record<string, unknown>;
  uiModeLabel?: string;
  includeDiagnostics?: boolean;
  signal?: AbortSignal | null;
  onProgress?: (progress: SupportAgentProgress) => void;
}

function mergeTokenUsage(base: AiTokenUsage | undefined, next: AiTokenUsage | undefined): AiTokenUsage | undefined {
  if (!next) return base;
  if (!base) return { ...next };
  const add = (left?: number, right?: number): number | undefined => (
    left === undefined && right === undefined ? undefined : (left ?? 0) + (right ?? 0)
  );
  return {
    promptTokens: add(base.promptTokens, next.promptTokens),
    completionTokens: add(base.completionTokens, next.completionTokens),
    cachedTokens: add(base.cachedTokens, next.cachedTokens),
    cacheWriteTokens: add(base.cacheWriteTokens, next.cacheWriteTokens),
  };
}

function isHttpStatusError(error: unknown, status: number): boolean {
  if (error instanceof AiGatewayError) return error.httpStatus === status;
  if (isRecord(error)) {
    return error.httpStatus === status || error.status === status;
  }
  return false;
}

function cloneSupportMessage(message: SupportMessage): SupportMessage {
  return {
    ...message,
    ...(message.matchedTopics ? { matchedTopics: message.matchedTopics.map((topic) => ({ ...topic })) } : {}),
    ...(message.usage ? { usage: { ...message.usage } } : {}),
  };
}

export class SupportAssistantService {
  private readonly completion: AiCompletionPort;
  private readonly presetResolver?: SupportPresetResolver;
  private readonly diagnostics: SupportDiagnosticsPort;
  private settings: SupportAssistantSettings;
  private messages: SupportMessage[] = [];
  private messageSeq = 0;

  constructor(options: SupportAssistantServiceOptions) {
    if (!options || typeof options.completion?.complete !== 'function') {
      throw new Error('SupportAssistantService 需要提供实现 complete() 的 AiCompletionPort。');
    }
    this.completion = options.completion;
    this.presetResolver = options.presetResolver;
    this.diagnostics = options.diagnostics ?? defaultSupportDiagnosticsPort;
    this.settings = normalizeSupportAssistantSettings(options.settings ?? createDefaultSupportAssistantSettings());
  }

  getSettings(): SupportAssistantSettings {
    return cloneSupportSettings(this.settings);
  }

  setSettings(raw: SupportAssistantSettings | Record<string, unknown>): SupportAssistantSettings {
    this.settings = normalizeSupportAssistantSettings(raw);
    return cloneSupportSettings(this.settings);
  }

  getMessages(): SupportMessage[] {
    return this.messages.map(cloneSupportMessage);
  }

  clearConversation(): void {
    this.messages = [];
  }

  getHistoryTurns(): SupportChatTurn[] {
    return this.messages.map((message) => ({ role: message.role, content: message.content }));
  }

  /** Stateless answer for one question with caller-supplied history. */
  async ask(request: SupportAssistantRequest): Promise<SupportAssistantResponse> {
    const question = String(request?.question ?? '').trim();
    if (!question) throw new Error('请输入你想咨询的问题。');
    const signal = request.signal ?? null;
    throwIfAborted(signal);

    const settings = normalizeSupportAssistantSettings(request.settings);
    const resolution = await resolveSupportApiTarget(settings, this.presetResolver);
    if (!resolution.ok || !resolution.target) {
      throw new Error(resolution.error || 'AI 客服 API 配置未就绪。');
    }
    const target = resolution.target;
    const diagnosticsAuthorized = Boolean(request.includeDiagnostics ?? settings.includeDiagnostics);

    const systemPrompt = buildSupportSystemPrompt({
      uiModeLabel: request.uiModeLabel,
      diagnosticsAuthorized,
    });
    const messages: ChatCompletionMessage[] = [
      { role: 'system', content: systemPrompt },
      ...sanitizeSupportHistory(request.history).map((turn) => ({ role: turn.role, content: turn.content })),
      { role: 'user', content: question },
    ];

    let diagnosticsSnapshot: SupportDiagnosticsSnapshot | null = null;
    const getDiagnostics = async (): Promise<SupportDiagnosticsSnapshot> => {
      if (!diagnosticsSnapshot) {
        const raw = await this.diagnostics.collect({
          uiModeLabel: request.uiModeLabel,
          settings: cloneSupportSettings(settings),
          apiLabel: target.apiLabel,
          model: target.model,
          endpoint: target.api.url,
          protocol: target.api.customApiFormat,
          sendChannel: target.api.sendChannel,
          streamingEnabled: false,
          nonPrefillSupport: target.nonPrefillSupport,
          publicServiceMode: target.publicServiceMode,
        });
        diagnosticsSnapshot = typeof raw === 'string' ? { text: raw } : { text: String(raw?.text ?? ''), ...raw };
      }
      return diagnosticsSnapshot;
    };

    const toolState: SupportToolState = { loadedTopics: new Map(), usedDiagnostics: false };
    const toolContext: SupportToolContext = { state: toolState, diagnosticsAuthorized, getDiagnostics };

    const tools = buildSupportKbTools();
    const structuredHistory = target.api.customApiFormat === 'openai_compat';
    const seenCallIds = new Set<string>();
    let nativeToolsEnabled = true;
    let lookupRounds = 0;
    let totalUsage: AiTokenUsage | undefined;

    const reportProgress = (progress: SupportAgentProgress): void => {
      try {
        request.onProgress?.(progress);
      } catch {
        // Progress callback failures must not interrupt the answer.
      }
    };

    reportProgress({ phase: 'analyzing', message: 'AI 客服正在分析问题并判断需要查阅的知识专题…' });

    const requestTurn = (attachTools: boolean): Promise<AiCompletionResponse> => (
      this.completion.complete({
        messages,
        api: target.api,
        presetName: target.presetName,
        nonPrefillSupport: target.nonPrefillSupport,
        publicServiceMode: target.publicServiceMode,
        maxConcurrency: target.maxConcurrency,
        maxTokens: target.maxTokens,
        temperature: target.temperature,
        ...(attachTools ? { tools, toolChoice: 'auto' as const } : {}),
        stream: false,
        source: SUPPORT_CALL_SOURCE,
        signal,
      })
    );

    for (let round = 0; round < SUPPORT_MAX_AGENT_ROUNDS; round += 1) {
      throwIfAborted(signal);
      const isFinalRound = round === SUPPORT_MAX_AGENT_ROUNDS - 1;
      const attachTools = nativeToolsEnabled && !isFinalRound;

      let turn: AiCompletionResponse;
      try {
        turn = await requestTurn(attachTools);
      } catch (error) {
        // Strict relays may reject the tools field with HTTP 400; retry the same turn without tools.
        if (attachTools && isHttpStatusError(error, 400)) {
          nativeToolsEnabled = false;
          turn = await requestTurn(false);
        } else {
          throw error;
        }
      }

      throwIfAborted(signal);
      totalUsage = mergeTokenUsage(totalUsage, turn.usage);
      const content = String(turn?.text ?? '').trim();
      const nativeCalls: AiToolCall[] = Array.isArray(turn?.toolCalls) ? turn.toolCalls : [];
      const tagLookupIds = !isFinalRound && nativeCalls.length === 0 ? parseKbLookupTag(content) : [];

      if (isFinalRound || (nativeCalls.length === 0 && tagLookupIds.length === 0)) {
        const finalReply = stripKbLookupTags(content);
        if (!finalReply) {
          throw new Error('AI 客服未返回正文内容，请检查模型配置或稍后重试。');
        }
        const overview = getSupportOverviewTopic();
        return {
          reply: finalReply,
          matchedTopics: [
            { id: overview.id, title: overview.title },
            ...Array.from(toolState.loadedTopics.values()).map((topic) => ({ id: topic.id, title: topic.title })),
          ],
          lookupRounds,
          usedDiagnostics: toolState.usedDiagnostics,
          apiLabel: target.apiLabel,
          model: target.model,
          ...(totalUsage ? { usage: totalUsage } : {}),
        };
      }

      lookupRounds += 1;

      if (nativeCalls.length > 0) {
        const receipts: string[] = [];
        const roundNewlyLoaded: SupportKbTopic[] = [];
        for (const call of nativeCalls) {
          const outcome = await executeSupportTool(call.name, call.arguments, toolContext);
          receipts.push(outcome.receipt);
          roundNewlyLoaded.push(...outcome.newlyLoaded);
        }
        throwIfAborted(signal);

        if (roundNewlyLoaded.length > 0) {
          const titles = roundNewlyLoaded.map((topic) => topic.title);
          reportProgress({
            phase: 'reading_kb',
            message: `已查阅知识专题：${titles.join('、')}，正在整理回答…`,
            topicTitles: titles,
          });
        } else {
          reportProgress({ phase: 'answering', message: '正在结合已查阅资料整理最终回复…' });
        }

        const callIds = nativeCalls.map((call) => (typeof call.id === 'string' ? call.id : ''));
        const canUseStructured = structuredHistory
          && callIds.every((id) => id !== '' && !seenCallIds.has(id))
          && new Set(callIds).size === callIds.length;

        if (canUseStructured) {
          callIds.forEach((id) => seenCallIds.add(id));
          const toolCalls: ChatCompletionToolCall[] = nativeCalls.map((call, index) => ({
            id: callIds[index],
            type: 'function',
            function: { name: call.name, arguments: call.arguments || '{}' },
          }));
          const assistantMessage: ChatCompletionMessage = {
            role: 'assistant',
            content: turn.text || '',
            tool_calls: toolCalls,
          };
          if (turn.reasoningText !== undefined) assistantMessage.reasoning_content = turn.reasoningText;
          messages.push(assistantMessage);
          nativeCalls.forEach((call, index) => {
            const suffix = round === SUPPORT_MAX_AGENT_ROUNDS - 2 && index === nativeCalls.length - 1
              ? '\n\n（请直接根据以上已调阅的全部资料向用户输出最终回答。）'
              : '';
            messages.push({
              role: 'tool',
              tool_call_id: callIds[index],
              content: `${receipts[index]}${suffix}`,
            });
          });
        } else {
          messages.push({
            role: 'assistant',
            content: content || `调用 ${nativeCalls[0]?.name || SUPPORT_KB_TOOL_NAMES.readTopic} 查阅知识库。`,
          });
          messages.push({
            role: 'user',
            content: [
              '【知识库调阅结果】',
              ...receipts,
              round === SUPPORT_MAX_AGENT_ROUNDS - 2
                ? '请根据以上已调阅的全部资料直接向用户输出最终回答，不要再继续调阅。'
                : '请结合以上资料回答用户；若仍需补充其他专题可继续调阅，信息充分则直接回复用户。',
            ].join('\n\n'),
          });
        }
        continue;
      }

      // Text `<kb_lookup>` fallback protocol.
      const outcome = await executeSupportTool(SUPPORT_KB_TOOL_NAMES.readTopic, { topic_ids: tagLookupIds }, toolContext);
      throwIfAborted(signal);
      if (outcome.newlyLoaded.length > 0) {
        const titles = outcome.newlyLoaded.map((topic) => topic.title);
        reportProgress({
          phase: 'reading_kb',
          message: `已查阅知识专题：${titles.join('、')}，正在整理回答…`,
          topicTitles: titles,
        });
      } else {
        reportProgress({ phase: 'answering', message: '正在结合已查阅资料整理最终回复…' });
      }
      messages.push({ role: 'assistant', content });
      messages.push({
        role: 'user',
        content: [
          '【知识库调阅结果】',
          outcome.receipt,
          round === SUPPORT_MAX_AGENT_ROUNDS - 2
            ? '请直接向用户输出最终回答，不要再输出 <kb_lookup> 标签。'
            : '请结合以上资料直接回答用户（最终回答不要包含 <kb_lookup> 标签）；如确有遗漏再继续调阅其他专题。',
        ].join('\n\n'),
      });
    }

    throw new Error('AI 客服查证轮次已达上限，请简化问题后重试。');
  }

  /**
   * Stateful multi-turn Q&A. Commits the user/assistant pair to conversation
   * history only after a successful turn; aborted or failed turns leave state untouched.
   */
  async chat(question: string, options: SupportChatOptions = {}): Promise<SupportMessage> {
    const trimmed = String(question ?? '').trim();
    if (!trimmed) throw new Error('请输入你想咨询的问题。');
    const settings = normalizeSupportAssistantSettings(options.settings ?? this.settings);
    const response = await this.ask({
      question: trimmed,
      history: this.getHistoryTurns(),
      settings,
      uiModeLabel: options.uiModeLabel,
      includeDiagnostics: options.includeDiagnostics,
      signal: options.signal ?? null,
      onProgress: options.onProgress,
    });
    const createdAt = Date.now();
    const userMessage: SupportMessage = {
      id: this.nextMessageId('u'),
      role: 'user',
      content: trimmed,
      createdAt,
    };
    const assistantMessage: SupportMessage = {
      id: this.nextMessageId('a'),
      role: 'assistant',
      content: response.reply,
      createdAt,
      matchedTopics: response.matchedTopics.map((topic) => ({ ...topic })),
      lookupRounds: response.lookupRounds,
      usedDiagnostics: response.usedDiagnostics,
      apiLabel: response.apiLabel,
      model: response.model,
      ...(response.usage ? { usage: { ...response.usage } } : {}),
    };
    this.messages.push(userMessage, assistantMessage);
    return cloneSupportMessage(assistantMessage);
  }

  private nextMessageId(prefix: string): string {
    this.messageSeq += 1;
    return `${prefix}-${this.messageSeq}`;
  }
}

/** One-shot helper for callers that do not need persistent conversation state. */
export async function askSupportAssistant(
  request: SupportAssistantRequest,
  options: Omit<SupportAssistantServiceOptions, 'settings'>,
): Promise<SupportAssistantResponse> {
  return new SupportAssistantService(options).ask(request);
}

export function createSupportAssistantService(options: SupportAssistantServiceOptions): SupportAssistantService {
  return new SupportAssistantService(options);
}

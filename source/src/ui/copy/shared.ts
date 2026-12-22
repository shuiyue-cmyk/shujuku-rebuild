/**
 * Shared UI copy for UnbirthDB: brand, navigation metadata, common actions and
 * labels, statuses, error hints, and cross-page worldbook/tag-filter snippets.
 * Pure data: no imports, no runtime behavior.
 */

export type CopyPageGroup = 'overview' | 'config' | 'feature' | 'tool' | 'developer';

export type CopyPageId =
  | 'basic-config'
  | 'dashboard'
  | 'form-fill'
  | 'table'
  | 'templates'
  | 'plot'
  | 'agent'
  | 'api'
  | 'continuation'
  | 'vector-index'
  | 'optimization'
  | 'data-mgmt'
  | 'ai-support'
  | 'developer';

export interface CopyPageMeta {
  readonly id: CopyPageId;
  readonly title: string;
  readonly subtitle: string;
  readonly icon: string;
  readonly group: CopyPageGroup;
}

export interface CopyOption {
  readonly value: string;
  readonly label: string;
}

export interface CopyGroupOption {
  readonly id: CopyPageGroup;
  readonly title: string;
}

// ── Brand & shell ───────────────────────────────────────────────────────────

export const BRAND_COPY = {
  name: 'UnbirthDB',
  badge: 'UB',
  productSubtitle: '酒馆数据库',
  pageLead: '统一管理表格、世界书、剧情推进与记忆召回。',
  menuTitle: '打开 UnbirthDB',
  menuLabel: 'UnbirthDB',
  menuIconClass: 'fa-fw fa-solid fa-database extensionsMenuExtensionButton',
  openPanel: '打开面板',
  closePanel: '关闭面板',
  buildStampPrefix: '构建',
} as const;

export const NAV_GROUPS: readonly CopyGroupOption[] = [
  { id: 'overview', title: '概览' },
  { id: 'config', title: '配置' },
  { id: 'feature', title: '功能' },
  { id: 'tool', title: '工具' },
  { id: 'developer', title: '开发者' },
];

export const PAGE_LIST: readonly CopyPageMeta[] = [
  {
    id: 'basic-config',
    title: '基础配置',
    subtitle: '上手只需要这一页：API、更新节奏、表格模板与剧情推进。',
    icon: 'fa-solid fa-sliders',
    group: 'overview',
  },
  {
    id: 'dashboard',
    title: '仪表盘',
    subtitle: '运行状态一眼看完，常用开关就在这里。',
    icon: 'fa-solid fa-house',
    group: 'overview',
  },
  {
    id: 'form-fill',
    title: '填表工作台',
    subtitle: '表格进度、自动更新节奏、手动填表与模板。',
    icon: 'fa-solid fa-table-list',
    group: 'config',
  },
  {
    id: 'table',
    title: '填表规则',
    subtitle: '填表时参考哪些世界书、写到哪里、提示词与标签筛选。',
    icon: 'fa-solid fa-book-open',
    group: 'config',
  },
  {
    id: 'templates',
    title: '模板',
    subtitle: '管理表格模板、剧情预设与共享提示词段。',
    icon: 'fa-solid fa-layer-group',
    group: 'config',
  },
  {
    id: 'plot',
    title: '剧情推进',
    subtitle: '剧情推进预设、任务流程与参考世界书。',
    icon: 'fa-solid fa-route',
    group: 'config',
  },
  {
    id: 'agent',
    title: 'Agent',
    subtitle: '让 Agent 接管世界书条目，按需召回。',
    icon: 'fa-solid fa-robot',
    group: 'config',
  },
  {
    id: 'api',
    title: 'API',
    subtitle: '数据库各功能调用的模型连接。',
    icon: 'fa-solid fa-plug',
    group: 'config',
  },
  {
    id: 'continuation',
    title: '智能续写',
    subtitle: '交给 AI 自动续写剧情。',
    icon: 'fa-solid fa-feather-pointed',
    group: 'feature',
  },
  {
    id: 'vector-index',
    title: '交火模式',
    subtitle: '向量召回增强记忆（交火模式）。',
    icon: 'fa-solid fa-bolt',
    group: 'feature',
  },
  {
    id: 'optimization',
    title: '正文优化',
    subtitle: '正文生成后自动润色，并压缩纪要节省 Token。',
    icon: 'fa-solid fa-wand-magic-sparkles',
    group: 'feature',
  },
  {
    id: 'data-mgmt',
    title: '数据管理',
    subtitle: '导入导出、备份与清理数据。',
    icon: 'fa-solid fa-box-archive',
    group: 'tool',
  },
  {
    id: 'ai-support',
    title: 'AI 客服',
    subtitle: '配置专用或复用 API，结合产品知识库与脱敏诊断排查使用问题。',
    icon: 'fa-solid fa-headset',
    group: 'tool',
  },
  {
    id: 'developer',
    title: '开发者选项',
    subtitle: '面向开发与排障的选项。',
    icon: 'fa-solid fa-flask',
    group: 'developer',
  },
];

export const PAGE_BY_ID: Readonly<Record<CopyPageId, CopyPageMeta>> = Object.fromEntries(
  PAGE_LIST.map(page => [page.id, page]),
) as Record<CopyPageId, CopyPageMeta>;

export const SHELL_COPY = {
  navLabel: '页面导航',
  navGroupsLabel: '页面分组',
  launcherTitle: '全部页面',
  launcherLead: '选择要打开的页面',
  close: '关闭面板',
  closeTitle: '关闭 UnbirthDB',
  appearance: '外观',
  appearanceTitle: '外观与界面',
  back: '返回',
  pageLoading: '正在加载页面…',
  pageLoadFailed: '页面加载失败，请重试。',
  noVisiblePages: '当前没有可显示的页面。',
  modeLabel: '界面模式',
  basicMode: '基础模式',
  advancedMode: '高手模式',
  basicModeHint: '只显示最常用的设置，适合快速上手。',
  advancedModeHint: '显示全部功能页面与高级选项。',
  railCollapse: '收起侧栏',
  railExpand: '展开侧栏',
  plotPausedHint: '纪要召回正在单独召回，剧情推进已暂停',
  saveErrorBanner: '设置保存失败，请检查运行日志。',
  updaterRunningBanner: '正在更新表格，请耐心等待…',
  greeting: {
    morning: '早上好',
    noon: '中午好',
    afternoon: '下午好',
    evening: '晚上好',
    lateNight: '夜深了',
  },
  greetingSubtitle: '今天想推进哪一段故事？',
} as const;

// ── Common actions & labels ─────────────────────────────────────────────────

export const COMMON_ACTIONS = {
  save: '保存',
  saveAll: '保存全部',
  saveSettings: '保存设置',
  cancel: '取消',
  reset: '重置',
  resetDefault: '恢复默认',
  restoreDefault: '恢复默认设置',
  export: '导出',
  exportJson: '导出 JSON',
  import: '导入',
  importJson: '导入 JSON',
  run: '立即执行',
  stop: '停止',
  delete: '删除',
  create: '新建',
  add: '添加',
  remove: '移除',
  search: '搜索',
  refresh: '刷新',
  reload: '重新加载',
  close: '关闭',
  confirm: '确认',
  apply: '应用',
  edit: '编辑',
  rename: '重命名',
  duplicate: '复制',
  copy: '复制',
  clear: '清空',
  back: '返回',
  test: '测试',
  retry: '重试',
  view: '查看',
  manage: '管理',
  enable: '启用',
  disable: '关闭',
  upload: '上传',
  download: '下载',
  setDefault: '设为全局默认',
  saveAsGlobal: '保存为全局模板',
  saveCurrent: '保存到当前',
  manageAll: '管理全部',
  importPreset: '导入预设',
  exportPreset: '导出预设',
  moveUp: '上移',
  moveDown: '下移',
  moveLeft: '左移',
  moveRight: '右移',
  prevPage: '上一页',
  nextPage: '下一页',
  expand: '展开',
  collapse: '收起',
  preview: '预览',
  selectAll: '全选',
  deselectAll: '取消全选',
  done: '完成',
  continue: '继续',
} as const;

export const COMMON_LABELS = {
  name: '名称',
  title: '标题',
  description: '说明',
  status: '状态',
  type: '类型',
  value: '值',
  default: '默认',
  enabled: '启用',
  settings: '设置',
  apiPreset: 'API 预设',
  currentApi: '当前 API',
  followCurrentApi: '跟随当前 API',
  model: '模型',
  endpoint: '端点',
  apiKey: 'API 密钥',
  sendChannel: '发送方式',
  protocol: '接口协议',
  temperature: '温度',
  maxTokens: '最大回复长度',
  prompt: '提示词',
  actions: '操作',
  createdAt: '创建时间',
  updatedAt: '更新时间',
  count: '数量',
  total: '合计',
  empty: '暂无内容',
  none: '无',
  notSelected: '未选择',
  all: '全部',
  custom: '自定义',
  builtin: '内置',
  global: '全局',
  currentChat: '当前聊天',
  globalDefault: '全局默认',
  yes: '是',
  no: '否',
  loading: '加载中…',
  noData: '暂无数据',
  optional: '可选',
  required: '必填',
  unsaved: '未保存',
  saved: '已保存',
  locked: '已锁定',
  progress: '进度',
  unit: '单位',
  result: '结果',
  details: '详情',
} as const;

export const DIALOG_DEFAULTS = {
  confirm: '确认',
  cancel: '取消',
  delete: '删除',
  deleteConfirm: '确认删除',
  save: '保存',
  discard: '放弃',
  close: '关闭',
  closeAnyway: '仍然关闭',
  ok: '确定',
  gotIt: '知道了',
  retry: '重试',
  overwrite: '覆盖',
  keepEditing: '继续编辑',
  unsavedTitle: '有未保存的修改',
  unsavedMessage: '当前页面有未保存的修改，离开后将丢失。',
  discardLabel: '放弃修改',
  keepLabel: '留下',
  emptyInputError: '请输入内容。',
  requiredSelectionError: '请至少选择一项。',
  countdownHint: '请等待倒计时结束后确认。',
} as const;

// ── Status labels ───────────────────────────────────────────────────────────

export const STATUS_LABELS = {
  idle: '空闲',
  ready: '就绪',
  loading: '加载中',
  running: '运行中',
  busy: '处理中',
  saving: '保存中',
  saved: '已保存',
  success: '成功',
  failed: '失败',
  error: '错误',
  warning: '警告',
  info: '提示',
  stopped: '已停止',
  stopping: '正在停止',
  paused: '已暂停',
  pending: '待处理',
  queued: '排队中',
  disabled: '已关闭',
  enabled: '已开启',
  active: '生效中',
  inactive: '未启用',
  configured: '已配置',
  unconfigured: '未配置',
  available: '可用',
  unavailable: '不可用',
  loaded: '已加载',
  notLoaded: '未加载',
  completed: '已完成',
  aborted: '已取消',
  skipped: '已跳过',
  partial: '部分完成',
  syncing: '同步中',
  synced: '已同步',
  stale: '已过期',
  retrying: '重试中',
  testing: '测试中',
  waiting: '等待中',
  unknown: '未知',
  empty: '暂无数据',
  none: '无',
  builtin: '内置',
  custom: '自定义',
  defaultBadge: '默认',
  globalDefault: '全局默认',
  newBadge: '新建',
  draft: '草稿',
  readonly: '只读',
  locked: '已锁定',
  dirty: '有未保存的修改',
  clean: '已保存',
  noChat: '未加载聊天',
  needsAction: '需要处理',
  ok: '正常',
  notReady: '待准备',
  overdue: '待更新',
} as const;

// ── Error hints ─────────────────────────────────────────────────────────────

export const ERROR_HINTS = {
  settingsLoading: '设置仍在加载，请稍后再试。',
  saveFailed: '保存失败，请检查设置状态后重试。',
  staleRevision: '模板或配置已被其他操作修改，请刷新后重试本次操作。',
  chatChanged: '聊天已切换，当前操作已取消，请重新确认。',
  apiMissing: '尚未选择可用的 API 预设，请先前往 API 页面完成配置。',
  apiConnection: '连接失败，请检查端点、API 密钥、模型名与接口协议。',
  apiTimeout: '请求超时，请检查网络或服务状态后重试。',
  networkError: '网络请求失败，请检查连接后重试。',
  copyFailed: '复制失败，请手动选择文本复制。',
  clipboardUnavailable: '当前环境不支持写入剪贴板。',
  importInvalidJson: '导入文件不是有效的 JSON。',
  importInvalidFormat: '导入文件格式不正确或缺少必要字段。',
  exportFailed: '导出失败，请检查运行日志。',
  templateInvalid: '表格模板格式不正确，请检查表结构与 SQL 定义。',
  plotPresetInvalid: '剧情推进预设格式不正确，请检查任务与提示词字段。',
  themeInvalid: '主题文件校验失败：请确认包含完整的 25 个颜色令牌，且不含外部资源或非法字符。',
  themeLimitReached: '自定义主题数量已达上限（24 个），请先删除不用的主题。',
  worldbookUnavailable: '未找到可用的世界书，请先选择或创建世界书。',
  characterWorldbookMissing: '未解析到角色卡世界书，请手动选择一本。',
  noChatLoaded: '当前没有加载聊天，暂时无法执行该操作。',
  storageUnavailable: '本地存储不可用，本次修改仅在当前页面会话生效。',
  hostUnavailable: '宿主接口尚未就绪，请稍后重试。',
  unknown: '发生未知错误，请查看运行日志了解详情。',
  logHints: {
    apiIssue: '最近日志指向 API 配置或连接问题，填表请求可能没有成功发出。',
    outputFormatIssue: '最近日志指向填表输出格式问题，模型返回内容可能没有被识别为有效表格修改。',
    commandParseIssue: '最近日志指向填表指令解析问题，部分修改可能没有应用。',
    sqlIssue: '最近日志指向 SQL 或表结构问题，请检查表格模板、列名和 SQL 填表提示词。',
    saveIssue: '最近日志指向保存失败，表格可能生成了修改但没有写回聊天记录。',
    genericError: '运行日志中有报错，请去运行日志查看具体内容。',
    genericWarning: '运行日志中有警告，请去运行日志确认是否需要处理。',
  },
} as const;

// ── Cross-page snippets ─────────────────────────────────────────────────────

export const WORLDBOOK_ENTRIES_COPY = {
  title: '世界书条目',
  emptyDefault: '所选世界书中无可显示的条目。',
  emptyCharacter: '未解析到角色卡世界书。打开聊天后会显示条目；也可手动选择一本。',
  emptyManual: '请先选择一本世界书。',
  loading: '正在读取世界书条目…',
  loadFailed: '世界书条目读取失败，请稍后重试。',
  searchPlaceholder: '搜索条目名称或关键词',
  selectAll: '全选',
  deselectAll: '取消全选',
  enabledOnly: '仅显示已启用',
  countLabel: '条目数',
  selectedLabel: '已选条目',
} as const;

export const LABEL_FILTER_COPY = {
  title: '标签筛选',
  description: '按标签提取内容，提升填表准确性。提取仅保留指定范围，排除移除指定范围。',
  extractLabel: '提取标签',
  extractHint: '逗号分隔；只保留匹配到的标签内容。',
  excludeLabel: '排除标签',
  excludeHint: '逗号分隔；匹配到的标签内容会被移除。',
  extractRulesLabel: '提取标签对',
  excludeRulesLabel: '排除标签对',
  startPlaceholder: '开始标签',
  endPlaceholder: '结束标签',
  addExtractRule: '添加提取规则',
  addExcludeRule: '添加排除规则',
  removeRule: '删除规则',
  empty: '还没有添加规则。',
} as const;

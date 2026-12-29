import type { FrontendDetailRoute, FrontendNavTab } from '../state/ui-store';

export interface LegacyRouteMapping {
  legacyId: string;
  legacyTitle: string;
  keywords: readonly string[];
  tab: FrontendNavTab;
  detail: FrontendDetailRoute | null;
  actionLabel: string;
}

export const LEGACY_ROUTE_MAPPINGS: readonly LegacyRouteMapping[] = Object.freeze([
  {
    legacyId: 'basic-config',
    legacyTitle: '基础配置',
    keywords: ['引导', '新手', '上手', '基础'],
    tab: 'chat',
    detail: null,
    actionLabel: '前往当前聊天',
  },
  {
    legacyId: 'dashboard',
    legacyTitle: '仪表盘',
    keywords: ['首页', '状态', '概览', '开关'],
    tab: 'chat',
    detail: null,
    actionLabel: '查看故事状态',
  },
  {
    legacyId: 'form-fill',
    legacyTitle: '填表工作台',
    keywords: ['追平', '补填', '手动填表', '更新', '进度'],
    tab: 'chat',
    detail: { kind: 'catchup', title: '追平未记录内容' },
    actionLabel: '打开追平范围预览',
  },
  {
    legacyId: 'table',
    legacyTitle: '填表规则',
    keywords: ['表格', '模板', '世界书', '提示词', '规则', 'DDL'],
    tab: 'tables',
    detail: { kind: 'table-rules', title: '更新规则与来源' },
    actionLabel: '管理表格与规则',
  },
  {
    legacyId: 'plot',
    legacyTitle: '剧情推进',
    keywords: ['规划', '预设', '暂停', '剧情'],
    tab: 'plot',
    detail: { kind: 'plot-planning', title: '剧情推进' },
    actionLabel: '查看剧情推进',
  },
  {
    legacyId: 'decision-recall',
    legacyTitle: '纪要召回',
    keywords: ['召回', '单独召回', '决策模型', '纪要'],
    tab: 'plot',
    detail: { kind: 'decision-recall', title: '纪要召回' },
    actionLabel: '查看召回规则',
  },
  {
    legacyId: 'agent',
    legacyTitle: 'Agent',
    keywords: ['世界书 Agent', '选书', '技能化', '双引擎'],
    tab: 'plot',
    detail: { kind: 'agent', title: '世界书 Agent' },
    actionLabel: '查看世界书 Agent',
  },
  {
    legacyId: 'vector-index',
    legacyTitle: '交火模式',
    keywords: ['向量', '交火', '嵌入', 'rerank'],
    tab: 'plot',
    detail: { kind: 'vector', title: '交火模式' },
    actionLabel: '查看交火模式',
  },
  {
    legacyId: 'content-replace',
    legacyTitle: '正文替换',
    keywords: ['优化', '替换', '润色', '正文'],
    tab: 'plot',
    detail: { kind: 'content-replace', title: '正文替换' },
    actionLabel: '查看正文替换',
  },
  {
    legacyId: 'token-savings',
    legacyTitle: 'Token 节省',
    keywords: ['压缩', '节省', 'token', '纪要压缩'],
    tab: 'plot',
    detail: { kind: 'token-savings', title: 'Token 节省' },
    actionLabel: '查看 Token 节省',
  },
  {
    legacyId: 'continuation',
    legacyTitle: '智能续写',
    keywords: ['续写', '大纲', '会话'],
    tab: 'plot',
    detail: { kind: 'continuation', title: '智能续写' },
    actionLabel: '打开智能续写',
  },
  {
    legacyId: 'api',
    legacyTitle: 'API',
    keywords: ['模型', '连接', '密钥', '预设', '决策预设'],
    tab: 'settings',
    detail: { kind: 'models', title: '模型与 API 预设' },
    actionLabel: '配置模型连接',
  },
  {
    legacyId: 'data-mgmt',
    legacyTitle: '数据管理',
    keywords: ['备份', '导出', '导入', '恢复', '清空', '休眠'],
    tab: 'settings',
    detail: { kind: 'backup', title: '备份与恢复' },
    actionLabel: '管理备份与数据',
  },
  {
    legacyId: 'advanced-tools',
    legacyTitle: '高级工具',
    keywords: ['日志', '诊断', '导出日志', '调试', 'SQL'],
    tab: 'settings',
    detail: { kind: 'diagnostics', title: '诊断与日志' },
    actionLabel: '打开诊断与日志',
  },
  {
    legacyId: 'developer',
    legacyTitle: '开发者选项',
    keywords: ['开发', '警告日志', '开发者'],
    tab: 'settings',
    detail: { kind: 'developer', title: '开发者选项' },
    actionLabel: '打开开发者选项',
  },
  {
    legacyId: 'ai-support',
    legacyTitle: 'AI 客服',
    keywords: ['客服', '帮助', '报错', '故障', '问答'],
    tab: 'settings',
    detail: { kind: 'support', title: 'AI 客服' },
    actionLabel: '打开 AI 客服',
  },
]);

export function resolveLegacyRoute(legacyIdOrTitle: string): LegacyRouteMapping | null {
  const normalized = String(legacyIdOrTitle || '').trim().toLowerCase();
  if (!normalized) return null;
  return LEGACY_ROUTE_MAPPINGS.find(
    item => item.legacyId.toLowerCase() === normalized || item.legacyTitle.toLowerCase() === normalized,
  ) ?? null;
}

export function searchLegacyRoutes(query: string): LegacyRouteMapping[] {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return [...LEGACY_ROUTE_MAPPINGS];
  return LEGACY_ROUTE_MAPPINGS.filter((item) => {
    if (item.legacyTitle.toLowerCase().includes(q)) return true;
    if (item.legacyId.toLowerCase().includes(q)) return true;
    return item.keywords.some(k => k.toLowerCase().includes(q));
  });
}

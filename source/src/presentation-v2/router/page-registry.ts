/**
 * page-registry — 一级页与功能可见性的唯一登记表
 *
 * 每个页面只在这里登记一次（id / 标题 / 分组 / 图标 / 一句话说明 / 可见性与暂停原因）。
 * 桌面侧栏、手机目录、仪表盘与页内跳转统一消费此表；功能开关的初始化和运行时计算也共用
 * evaluateFeatureGatesFromSettings_ACU，避免多处维护漂移或读取失败被误判为关闭。
 */
import type { AcuV2Page } from './page-types';

import { dashboardCopy } from '../copy/dashboard-copy';
import { useDevOptionsStore } from '../stores/dev-options-store';
import { syncContentReplaceAvailability } from '../stores/content-replace-gate';
import { settings_ACU } from '../../service/runtime/state-manager';
import {
  isDecisionRecallStandaloneActive_ACU,
  normalizeDecisionRecallSettings_ACU,
} from '../../service/decision-recall/decision-recall-settings';
import { readTokenSavingsSettings_ACU } from '../../service/optimization/token-savings-settings';

/** 正文替换页对应的 feature gate key；页面可见性由仪表盘常驻的正文替换启用开关控制。 */
export const FEATURE_GATE_CONTENT_REPLACE = 'content-replace';
export const FEATURE_GATE_TOKEN_SAVINGS = 'token-savings';
export const FEATURE_GATE_PLOT = 'plot';
export const FEATURE_GATE_CONTINUATION = 'continuation';
export const FEATURE_GATE_VECTOR_INDEX = 'vector-index';
/** 决策召回总开关：关着时侧栏不显示决策召回页。 */
export const FEATURE_GATE_DECISION_RECALL = 'decision-recall';
/** 决策召回「单独召回」生效中：剧情推进暂停，侧栏的剧情推进入口灰显。 */
export const FEATURE_FLAG_PLOT_PAUSED = 'plot-paused-by-decision-recall';
export const PLOT_PAUSED_HINT = '纪要召回正在单独召回，剧情推进已暂停';
export const ACU_V2_BASIC_PAGE_ID = 'basic-config';
export const ACU_V2_SUPPORT_PAGE_ID = 'ai-support';

export const ACU_V2_PAGE_REGISTRY: readonly AcuV2Page[] = Object.freeze([
  // 基础模式
  {
    id: ACU_V2_BASIC_PAGE_ID,
    title: '基础配置',
    group: 'overview',
    icon: 'fa-solid fa-sliders',
    blurb: '上手只需要这一页：API、更新节奏、表格模板与剧情推进。',
  },

  // 概览
  {
    id: 'dashboard',
    title: dashboardCopy.pageTitle,
    group: 'overview',
    icon: 'fa-solid fa-house',
    blurb: '运行状态一眼看完，常用开关就在这里。',
  },

  // 配置
  {
    id: 'form-fill',
    title: '填表工作台',
    group: 'config',
    icon: 'fa-solid fa-table-list',
    blurb: '表格进度、自动更新节奏、手动填表与模板。',
  },
  {
    id: 'table',
    title: '填表规则',
    group: 'config',
    icon: 'fa-solid fa-book-open',
    blurb: '填表时参考哪些世界书、写到哪里、提示词与标签筛选。',
  },
  {
    id: 'plot',
    title: '剧情推进',
    group: 'config',
    icon: 'fa-solid fa-route',
    blurb: '剧情推进预设、任务流程与参考世界书。',
    featureGate: FEATURE_GATE_PLOT,
    dimmedByGate: FEATURE_FLAG_PLOT_PAUSED,
    dimmedHint: PLOT_PAUSED_HINT,
  },
  {
    id: 'decision-recall',
    title: '纪要召回',
    group: 'config',
    icon: 'fa-solid fa-ranking-star',
    blurb: '用本地算法或决策模型挑选与本轮有关的纪要。',
    featureGate: FEATURE_GATE_DECISION_RECALL,
  },
  {
    id: 'agent',
    title: 'Agent',
    group: 'config',
    icon: 'fa-solid fa-robot',
    blurb: '让 Agent 接管世界书条目，按需召回。',
  },
  {
    id: 'api',
    title: 'API',
    group: 'config',
    icon: 'fa-solid fa-plug',
    blurb: '数据库各功能调用的模型连接。',
  },

  // 功能
  {
    id: 'continuation',
    title: '智能续写',
    group: 'feature',
    icon: 'fa-solid fa-feather-pointed',
    blurb: '交给 AI 自动续写剧情。',
    featureGate: FEATURE_GATE_CONTINUATION,
  },
  {
    id: 'vector-index',
    title: '交火模式',
    group: 'feature',
    icon: 'fa-solid fa-bolt',
    blurb: '向量召回增强记忆（交火模式）。',
    featureGate: FEATURE_GATE_VECTOR_INDEX,
  },
  {
    id: 'content-replace',
    title: '正文替换',
    group: 'feature',
    icon: 'fa-solid fa-wand-magic-sparkles',
    blurb: '正文生成后自动检查并润色。',
    featureGate: FEATURE_GATE_CONTENT_REPLACE,
  },
  {
    id: 'token-savings',
    title: 'Token 节省',
    group: 'feature',
    icon: 'fa-solid fa-compress',
    blurb: '压缩纪要和世界书条目，减少模型读入的 Token。',
    featureGate: FEATURE_GATE_TOKEN_SAVINGS,
  },

  // 工具
  {
    id: 'data-mgmt',
    title: '数据管理',
    group: 'tool',
    icon: 'fa-solid fa-box-archive',
    blurb: '导入导出、备份与清理数据。',
  },
  {
    id: 'advanced-tools',
    title: '高级工具',
    group: 'tool',
    icon: 'fa-solid fa-screwdriver-wrench',
    blurb: 'SQL 控制台、运行日志与诊断。',
  },
  {
    id: 'ai-support',
    title: 'AI 客服',
    group: 'tool',
    icon: 'fa-solid fa-headset',
    blurb: '配置专用或复用 API，结合产品知识库与脱敏诊断排查使用问题。',
  },

  // 开发者（plan §D24：仪表盘"启用开发者选项"总开关 gate）
  {
    id: 'developer',
    title: '开发者选项',
    group: 'developer',
    icon: 'fa-solid fa-flask',
    blurb: '面向开发与排障的选项。',
    visibleWhen: () => useDevOptionsStore().developerOptionsEnabled,
  },
]);

export const ACU_V2_DEFAULT_PAGE_ID = 'dashboard';

const PAGE_BY_ID = new Map<string, AcuV2Page>(ACU_V2_PAGE_REGISTRY.map(page => [page.id, page]));

export function findAcuV2Page(id: string | null | undefined): AcuV2Page | null {
  return (id && PAGE_BY_ID.get(id)) || null;
}

export interface FeatureGateOverrides_ACU {
  contentReplaceEnabled?: boolean;
  plotEnabled?: boolean;
  tokenSavingsEnabled?: boolean;
}

function readSafeBoolean(reader: () => boolean, fallback: boolean): boolean {
  try {
    return reader();
  } catch {
    return fallback;
  }
}

/**
 * 统一计算各功能页的可见性及暂停标记。
 * 读取单项设置异常时保留上一次状态（fallback），禁止把读取失败误判为「功能已关闭」。
 */
export function evaluateFeatureGatesFromSettings_ACU(
  previous: Readonly<Record<string, boolean>> = {},
  overrides: FeatureGateOverrides_ACU = {},
): Record<string, boolean> {
  return {
    [FEATURE_GATE_CONTENT_REPLACE]: overrides.contentReplaceEnabled !== undefined
      ? overrides.contentReplaceEnabled
      : readSafeBoolean(() => syncContentReplaceAvailability(), previous[FEATURE_GATE_CONTENT_REPLACE] === true),
    [FEATURE_GATE_TOKEN_SAVINGS]: overrides.tokenSavingsEnabled !== undefined
      ? overrides.tokenSavingsEnabled
      : readSafeBoolean(() => readTokenSavingsSettings_ACU().enabled, previous[FEATURE_GATE_TOKEN_SAVINGS] === true),
    [FEATURE_GATE_CONTINUATION]: readSafeBoolean(
      () => settings_ACU?.continuationPageEnabled !== false,
      previous[FEATURE_GATE_CONTINUATION] ?? true,
    ),
    [FEATURE_GATE_PLOT]: overrides.plotEnabled !== undefined
      ? overrides.plotEnabled
      : readSafeBoolean(() => settings_ACU?.plotSettings?.enabled === true, previous[FEATURE_GATE_PLOT] === true),
    [FEATURE_GATE_VECTOR_INDEX]: readSafeBoolean(
      () => settings_ACU?.summaryVectorIndexModeDefault === true,
      previous[FEATURE_GATE_VECTOR_INDEX] === true,
    ),
    [FEATURE_GATE_DECISION_RECALL]: readSafeBoolean(
      () => normalizeDecisionRecallSettings_ACU(settings_ACU?.decisionRecallSettings).enabled,
      previous[FEATURE_GATE_DECISION_RECALL] === true,
    ),
    [FEATURE_FLAG_PLOT_PAUSED]: readSafeBoolean(
      () => isDecisionRecallStandaloneActive_ACU(settings_ACU?.decisionRecallSettings),
      previous[FEATURE_FLAG_PLOT_PAUSED] === true,
    ),
  };
}

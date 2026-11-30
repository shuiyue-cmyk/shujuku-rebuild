import type { AcuV2Page } from './page-types';

import { dashboardCopy } from '../copy/dashboard-copy';
import { useDevOptionsStore } from '../stores/dev-options-store';

export const FEATURE_GATE_CONTENT_REPLACE = 'content-replace';
export const FEATURE_GATE_TOKEN_SAVINGS = 'token-savings';
export const FEATURE_GATE_PLOT = 'plot';
export const FEATURE_GATE_CONTINUATION = 'continuation';
export const FEATURE_GATE_VECTOR_INDEX = 'vector-index';
export const FEATURE_GATE_DECISION_RECALL = 'decision-recall';
export const FEATURE_FLAG_PLOT_PAUSED = 'plot-paused-by-decision-recall';
export const PLOT_PAUSED_HINT = '决策召回正在单独召回，剧情推进已暂停';
export const ACU_V2_BASIC_PAGE_ID = 'basic-config';

export const ACU_V2_PAGE_REGISTRY: readonly AcuV2Page[] = Object.freeze([
  { id: ACU_V2_BASIC_PAGE_ID, title: '基础配置', group: 'overview' },

  { id: 'dashboard', title: dashboardCopy.pageTitle, group: 'overview' },

  { id: 'form-fill', title: '填表工作台', group: 'config' },
  { id: 'table', title: '填表规则', group: 'config' },
  { id: 'plot', title: '剧情推进', group: 'config', featureGate: FEATURE_GATE_PLOT, dimmedByGate: FEATURE_FLAG_PLOT_PAUSED, dimmedHint: PLOT_PAUSED_HINT },
  { id: 'decision-recall', title: '决策召回', group: 'config', featureGate: FEATURE_GATE_DECISION_RECALL },
  { id: 'agent', title: 'Agent', group: 'config' },
  { id: 'api', title: 'API', group: 'config' },

  { id: 'continuation', title: '智能续写', group: 'feature', featureGate: FEATURE_GATE_CONTINUATION },
  { id: 'vector-index', title: '交火模式', group: 'feature', featureGate: FEATURE_GATE_VECTOR_INDEX },
  {
    id: 'content-replace',
    title: '正文替换',
    group: 'feature',
    featureGate: FEATURE_GATE_CONTENT_REPLACE,
  },
  { id: 'token-savings', title: 'Token 节省', group: 'feature', featureGate: FEATURE_GATE_TOKEN_SAVINGS },

  { id: 'data-mgmt', title: '数据管理', group: 'tool' },
  { id: 'advanced-tools', title: '高级工具', group: 'tool' },

  {
    id: 'developer',
    title: '开发者选项',
    group: 'developer',
    visibleWhen: () => useDevOptionsStore().developerOptionsEnabled,
  },
]);

export const ACU_V2_DEFAULT_PAGE_ID = 'dashboard';

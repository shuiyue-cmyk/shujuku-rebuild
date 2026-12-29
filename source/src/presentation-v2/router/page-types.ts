/**
 * 页面标识全局唯一。路由保存活动页面时依赖该标识的稳定性。
 * 可见性先检查 featureGate，再检查 visibleWhen。未注册的开关视为关闭；省略 visibleWhen 时视为可见。
 * dimmedByGate 只控制入口灰显，页面仍可进入。悬停文案由 dimmedHint 提供。
 */
export type AcuV2PageGroup = 'overview' | 'config' | 'feature' | 'tool' | 'developer';

export interface AcuV2Page {
  id: string;
  title: string;
  group: AcuV2PageGroup;
  icon: string;
  blurb: string;
  featureGate?: string;
  visibleWhen?: () => boolean;
  dimmedByGate?: string;
  dimmedHint?: string;
}

export interface AcuV2PageGroupMeta {
  id: AcuV2PageGroup;
  title: string;
}

export const ACU_V2_PAGE_GROUPS: readonly AcuV2PageGroupMeta[] = [
  { id: 'overview', title: '概览' },
  { id: 'config', title: '配置' },
  { id: 'feature', title: '功能' },
  { id: 'tool', title: '工具' },
  { id: 'developer', title: '开发者' },
];

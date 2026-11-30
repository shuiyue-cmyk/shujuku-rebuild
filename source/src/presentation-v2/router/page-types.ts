export type AcuV2PageGroup = 'overview' | 'config' | 'feature' | 'tool' | 'developer';

export interface AcuV2Page {
  id: string;
  title: string;
  group: AcuV2PageGroup;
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

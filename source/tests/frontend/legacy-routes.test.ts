import { describe, expect, it } from 'vitest';
import { LEGACY_ROUTE_MAPPINGS, resolveLegacyRoute, searchLegacyRoutes } from '../../src/frontend/runtime/legacy-routes';

const ALL_LEGACY_IDS = [
  'basic-config',
  'dashboard',
  'form-fill',
  'table',
  'plot',
  'decision-recall',
  'agent',
  'vector-index',
  'content-replace',
  'token-savings',
  'continuation',
  'api',
  'data-mgmt',
  'advanced-tools',
  'developer',
  'ai-support',
];

describe('旧 16 页入口映射', () => {
  it('全部 16 个旧页面 ID 都可直达四个新入口之一', () => {
    expect(LEGACY_ROUTE_MAPPINGS).toHaveLength(16);
    for (const id of ALL_LEGACY_IDS) {
      const target = resolveLegacyRoute(id);
      expect(target, `missing mapping for ${id}`).not.toBeNull();
      expect(['chat', 'tables', 'plot', 'settings']).toContain(target!.tab);
    }
  });

  it('支持按旧中文名与关键词检索', () => {
    expect(searchLegacyRoutes('纪要召回')[0]?.legacyId).toBe('decision-recall');
    expect(searchLegacyRoutes('交火')[0]?.legacyId).toBe('vector-index');
    expect(searchLegacyRoutes('备份').some((x) => x.legacyId === 'data-mgmt')).toBe(true);
    expect(searchLegacyRoutes('API')[0]?.tab).toBe('settings');
  });
});

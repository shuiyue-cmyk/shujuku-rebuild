import { describe, it, expect } from 'vitest';
import * as service from '../../../src/service/worldbook/worldbook-service';
import * as gateway from '../../../src/data/gateways/worldbook-gateway';

const RE_EXPORTED_ACU = [
  'isWorldbookApiAvailable_ACU',
  'getLorebookEntries_ACU',
  'setLorebookEntries_ACU',
  'createLorebookEntries_ACU',
  'deleteLorebookEntries_ACU',
  'listLorebooks_ACU',
  'getWorldBooks_ACU',
  'getCurrentCharPrimaryLorebook_ACU',
  'getCurrentCharacterWorldbookBinding_ACU',
  'getCharLorebooks_ACU',
  'getActiveWorldbookNamesForFill_ACU',
] as const;

describe('worldbook-service barrel 契约', () => {
  it.each(RE_EXPORTED_ACU)('%s 与 gateway 同名导出为同一引用', (name) => {
    expect(typeof (service as Record<string, unknown>)[name]).toBe('function');
    expect((service as Record<string, unknown>)[name]).toBe((gateway as Record<string, unknown>)[name]);
  });

  it('对外符号集与声明的 re-export 清单一致（无遗漏、无擅自新增）', () => {
    const serviceKeys = Object.keys(service).sort();
    expect(serviceKeys).toEqual([...RE_EXPORTED_ACU].sort());
  });
});

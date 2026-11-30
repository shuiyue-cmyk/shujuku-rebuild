import { describe, it, expect, vi, beforeEach } from 'vitest';

let mockSettings: any = {};
vi.mock('../../../src/service/runtime/state-manager', () => ({
  get settings_ACU() { return mockSettings; },
}));

import {
  getCurrentStorageMode,
  isSqliteMode,
} from '../../../src/service/table/storage-mode';

describe('storage-mode', () => {
  beforeEach(() => {
    mockSettings = {};
  });

  describe('getCurrentStorageMode', () => {

    it('settings 标记为 native 时仍返回 "sqlite"', () => {
      mockSettings = { storageMode: 'native' };
      expect(getCurrentStorageMode()).toBe('sqlite');
    });
  });

  describe('isSqliteMode', () => {

    it('settings 标记为 native 时仍返回 true', () => {
      mockSettings = { storageMode: 'native' };
      expect(isSqliteMode()).toBe(true);
    });
  });
});

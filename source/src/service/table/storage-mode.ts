
import type { StorageMode } from '../../shared/table-storage-provider';

export function getCurrentStorageMode(): StorageMode {
  return 'sqlite';
}

export function isSqliteMode(): boolean {
  return true;
}

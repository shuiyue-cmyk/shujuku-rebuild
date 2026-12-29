import { readdirSync, readFileSync, statSync } from 'fs';
import { join, resolve } from 'path';
import { describe, expect, it } from 'vitest';

const SOURCE_ROOT = resolve(__dirname, '../..');
const FRONTEND_DIR = join(SOURCE_ROOT, 'src', 'frontend');
const ENTRY_FILE = join(SOURCE_ROOT, 'src', 'entry-frontend.ts');

function collectFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...collectFiles(full));
    else if (/\.(ts|js|vue)$/.test(entry)) out.push(full);
  }
  return out;
}

const LEGACY_IMPORT_RE = /(?:from\s+['"]|import\s*\(\s*['"]|import\s+['"])[^'"]*presentation(?:-v2|-v3)?(?:\/|['"])/g;

describe('新前端架构隔离门禁', () => {
  it('src/frontend 与 src/entry-frontend.ts 不得引用任何旧三代前端目录', () => {
    const files = [ENTRY_FILE, ...collectFiles(FRONTEND_DIR)];
    const violations: string[] = [];

    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      const matches = text.match(LEGACY_IMPORT_RE);
      if (matches?.length) {
        violations.push(`${file}: ${matches.join(', ')}`);
      }
    }

    expect(violations).toEqual([]);
  });
});

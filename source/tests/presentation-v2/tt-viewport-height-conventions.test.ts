import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const UI_ROOT = join(process.cwd(), 'src/presentation-v3');

function listVueFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return listVueFiles(full);
    return entry.name.endsWith('.vue') ? [full] : [];
  });
}

function viewportHeightDecls(source: string): string[] {
  const styles = Array.from(source.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)).map(m => m[1].replace(/\/\*[\s\S]*?\*\//g, ''));
  return styles.flatMap(css => css.match(/(?:min-|max-)?height\s*:[^;]+/g) ?? [])
    .filter(decl => /\d(?:d|s|l)?vh(?![a-z])/.test(decl));
}

describe('TT viewport 高度基线：视口高度声明首选 --tt-base-viewport-height', () => {
  const files = listVueFiles(UI_ROOT);
  const withDecls = files
    .map(file => ({ file: relative(UI_ROOT, file), decls: viewportHeightDecls(readFileSync(file, 'utf8')) }))
    .filter(item => item.decls.length > 0);

  it('能扫到含视口单位的高度声明（外壳本身就有一处），否则本约定测不到东西', () => {
    expect(withDecls.map(item => item.file.replace(/\\/g, '/'))).toContain('App.vue');
  });

  it.each(withDecls)('$file 的视口高度声明都走宿主基线变量', ({ file, decls }) => {
    for (const decl of decls) {
      expect(decl, `${file} 的"${decl.trim()}"必须首选 var(--tt-base-viewport-height, …)，否则 Android 键盘场景下高度抖动`)
        .toMatch(/var\(--tt-base-viewport-height,/);
    }
  });
});

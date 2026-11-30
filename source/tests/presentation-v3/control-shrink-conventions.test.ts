import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

function readComponent(relativePath: string): string {
  return readFileSync(join(process.cwd(), 'src/presentation-v3', relativePath), 'utf8');
}

function ruleBody(source: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = source.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`));
  return match ? match[1].replace(/\/\*[\s\S]*?\*\//g, '') : '';
}

function declaredShrink(body: string): string | null {
  const explicit = body.match(/(?:^|;|\s)flex-shrink:\s*([\d.]+)/);
  if (explicit) return explicit[1];
  const shorthand = body.match(/(?:^|;|\s)flex:\s*[\d.]+\s+([\d.]+)/);
  return shorthand ? shorthand[1] : null;
}

const cases = [
  { file: 'ui/UbButton.vue', selector: '.ub-btn', shrink: '0' },
  { file: 'ui/UbButton.vue', selector: '.ub-btn--block', shrink: '1' },
  { file: 'ui/UbFileButton.vue', selector: '.ub-file', shrink: '0' },
  { file: 'ui/UbFileButton.vue', selector: '.ub-file--block', shrink: '1' },
  { file: 'ui/UbRow.vue', selector: '.ub-row__control', shrink: '0' },
];

describe('新版界面：按钮与设置行控件区不被 flex 挤压', () => {
  it.each(cases)('$file 的 $selector 声明 flex-shrink: $shrink', ({ file, selector, shrink }) => {
    const body = ruleBody(readComponent(file), selector);
    expect(body, `${selector} 规则必须存在（选择器改名会让本约定静默失效）`).not.toBe('');
    expect(declaredShrink(body)).toBe(shrink);
  });
});

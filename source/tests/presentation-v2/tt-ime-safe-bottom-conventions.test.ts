import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const inputBearingOverlays = [
  { file: 'ui/UbSheet.vue', selector: '.ub-sheet-layer' },
  { file: 'ui/UbDialogHost.vue', selector: '.ub-dialog-layer' },
  { file: 'App.vue', selector: '.ub-launcher' },
];

function readComponent(relativePath: string): string {
  return readFileSync(join(process.cwd(), 'src/presentation-v3', relativePath), 'utf8');
}

function ruleBody(source: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = source.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
  return match ? match[1].replace(/\/\*[\s\S]*?\*\//g, '') : '';
}

describe('TT IME 键盘避让：承载输入框的 backdrop 浮层就地重算底部安全区', () => {
  it.each(inputBearingOverlays)('$file 的 $selector 自己消费 --tt-ime-bottom', ({ file, selector }) => {
    const body = ruleBody(readComponent(file), selector);

    expect(body, `${selector} 规则必须存在（选择器改名会让本约定静默失效）`).not.toBe('');
    expect(body, `${selector} 必须就地用 --tt-ime-bottom 重算底部安全区，否则继承到的是不含键盘高度的旧值`)
      .toMatch(/--ub-safe-bottom:\s*max\([^;]*var\(--tt-ime-bottom/);
  });

  it('这些浮层保持 backdrop 打标（改标会被宿主接管几何，与自绘 padding 双重 inset）', () => {
    for (const { file } of inputBearingOverlays) {
      expect(readComponent(file), file).toContain('data-tt-mobile-surface="backdrop"');
    }
  });
});

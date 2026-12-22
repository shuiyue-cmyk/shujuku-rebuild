export interface ClientHeaderPreset_ACU {
  id: string;
  label: string;
  headers: string[];
}

// 2026-12-01 核对。版本优先取官方默认发行渠道，身份键值以对应源码或发行包为准。
export const CLIENT_HEADER_PRESETS_ACU: ClientHeaderPreset_ACU[] = [
  {
    id: 'claude-code',
    label: 'Claude Code CLI',
    headers: [
      'x-app: cli',
      'User-Agent: claude-cli/2.1.332 (external, cli)',
    ],
  },
  {
    id: 'zcode',
    label: 'Z Code',
    headers: [
      'HTTP-Referer: https://zcode.z.ai/',
      'X-Title: Z Code@electron',
      'User-Agent: ZCode/4.0.0',
    ],
  },
  {
    id: 'codex-cli',
    label: 'OpenAI Codex CLI',
    headers: [
      'originator: codex_cli_rs',
      'User-Agent: codex_cli_rs/0.172.0 (Windows 10.0; x86_64) WindowsTerminal',
    ],
  },
  {
    id: 'gemini-cli',
    label: 'Gemini CLI',
    headers: [
      // 上游标识包含所选模型，这里用默认 Pro 模型作为示例。
      'User-Agent: GeminiCLI/0.71.1/gemini-2.5-pro (win32; x64; terminal)',
    ],
  },
  {
    id: 'qwen-code',
    label: 'Qwen Code',
    headers: [
      'User-Agent: QwenCode/0.29.1 (win32; x64)',
    ],
  },
  {
    id: 'roo-code',
    label: 'Roo Code',
    headers: [
      'HTTP-Referer: https://github.com/RooVetGit/Roo-Cline',
      'X-Title: Roo Code',
      'User-Agent: RooCode/3.54.0',
    ],
  },
  {
    id: 'opencode',
    label: 'OpenCode',
    headers: [
      'HTTP-Referer: https://opencode.ai/',
      'X-Title: opencode',
    ],
  },
  {
    id: 'kilo-code',
    label: 'Kilo Code',
    headers: [
      'HTTP-Referer: https://kilo.ai/',
      'X-Title: Kilo Code',
    ],
  },
  {
    id: 'grok-build',
    label: 'Grok Build',
    headers: [
      'User-Agent: grok-shell/1.0.92 (windows; x86_64)',
    ],
  },
  {
    id: 'mimo-code',
    label: 'MiMo Code',
    headers: [
      'User-Agent: mimocode/latest/0.1.18/cli',
      'HTTP-Referer: https://mimo.xiaomi.com/coder/',
      'X-Title: mimocode',
    ],
  },
  {
    id: 'deepseek-harness',
    label: 'DeepSeek Harness',
    headers: [
      'User-Agent: deepseek-harness/0.2.2-rc.5 (+https://github.com/deepseek-ai/deepseek-harness)',
    ],
  },
  {
    id: 'openclaw',
    label: 'OpenClaw',
    headers: [
      'User-Agent: openclaw/2026.11.12',
      'HTTP-Referer: https://openclaw.ai',
      'X-OpenRouter-Title: OpenClaw',
    ],
  },
  {
    id: 'open-design',
    label: 'OpenDesign',
    headers: [
      'APP-Code: DMCY9912',
    ],
  },
  {
    id: 'cline',
    label: 'Cline',
    headers: [
      'HTTP-Referer: https://cline.bot',
      'X-Title: Cline',
      'User-Agent: Cline/3.0.76',
    ],
  },
  {
    id: 'iflow',
    label: 'iFlow CLI',
    headers: [
      'User-Agent: iFlowCLI/0.5.19 (win32; x64)',
    ],
  },
  {
    id: 'cherry-studio',
    label: 'Cherry Studio',
    headers: [
      'HTTP-Referer: https://cherry-ai.com',
      'X-Title: Cherry Studio',
    ],
  },
  {
    id: 'lobehub',
    label: 'LobeHub',
    headers: [
      'HTTP-Referer: https://lobehub.com',
      'X-OpenRouter-Title: LobeHub',
    ],
  },
  {
    id: 'goose',
    label: 'Goose',
    headers: [
      'HTTP-Referer: https://goose-docs.ai',
      'X-Title: goose',
    ],
  },
  {
    id: 'continue',
    label: 'Continue',
    headers: [
      'HTTP-Referer: https://www.continue.dev/',
      'X-OpenRouter-Title: Continue',
    ],
  },
  {
    id: 'librechat',
    label: 'LibreChat',
    headers: [
      'HTTP-Referer: https://librechat.ai',
      'X-Title: LibreChat',
      'X-OpenRouter-Title: LibreChat',
    ],
  },
  {
    id: 'hermes-agent',
    label: 'Hermes Agent',
    headers: [
      'HTTP-Referer: https://hermes-agent.nousresearch.com',
      'X-Title: Hermes Agent',
    ],
  },
];

/** 提取一行头的键（冒号前），小写化用于不区分大小写比较 */
function headerKeyOf(line: string): string {
  const idx = line.indexOf(':');
  return (idx === -1 ? line : line.slice(0, idx)).trim().toLowerCase();
}

/** 所有预设管理的身份键并集（小写）：这些键由客户端伪装预设统一接管 */
const MANAGED_KEYS_ACU: ReadonlySet<string> = new Set(
  CLIENT_HEADER_PRESETS_ACU.flatMap((p) => p.headers.map(headerKeyOf)),
);

/**
 * 把预设头合并进现有附加请求标头文本：
 * - 所有被任一预设管理的身份键旧行先移除（切换预设时旧预设的独有键不留残留）
 * - 再追加新预设的全部行
 * - 与预设无关的行（含 Authorization 等敏感行）原样保留
 */
export function applyClientHeaderPreset_ACU(currentHeaders: string, preset: ClientHeaderPreset_ACU): string {
  const existingLines = String(currentHeaders || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const presetLines = preset.headers.map((l) => l.trim()).filter(Boolean);

  const kept = existingLines.filter((line) => !MANAGED_KEYS_ACU.has(headerKeyOf(line)));
  return [...kept, ...presetLines].join('\n');
}

/** 行的值（冒号后）小写化，用于键+值精确匹配 */
function headerValueOf(line: string): string {
  const idx = line.indexOf(':');
  return (idx === -1 ? '' : line.slice(idx + 1)).trim().toLowerCase();
}

/**
 * 从文本框内容反查当前命中的预设 id，供回显选中态。
 * 键+值双匹配（值不区分大小写、去首尾空白后比较）：任一预设的某行在文本中找不到同键同值即不命中。
 * 只按键匹配会把「键集相同但值不同」的预设误回显（如 OpenCode/Kilo Code）。
 */
export function matchClientHeaderPreset_ACU(currentHeaders: string): string {
  const lines = String(currentHeaders || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const byKey = new Map<string, Set<string>>();
  for (const line of lines) {
    const key = headerKeyOf(line);
    if (!byKey.has(key)) byKey.set(key, new Set());
    byKey.get(key)!.add(headerValueOf(line));
  }
  for (const preset of CLIENT_HEADER_PRESETS_ACU) {
    const allMatch = preset.headers.every((h) => byKey.get(headerKeyOf(h))?.has(headerValueOf(h)));
    if (allMatch) return preset.id;
  }
  return '';
}

/** 「不使用预设」下拉哨兵值：选中后清除全部受管身份键 */
export const CLIENT_HEADER_PRESET_NONE_ACU = '__none__';

/** 移除文本中全部受管身份键的行（「不使用预设」的实现），无关行保留 */
export function stripManagedClientHeaders_ACU(currentHeaders: string): string {
  const kept = String(currentHeaders || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !MANAGED_KEYS_ACU.has(headerKeyOf(l)));
  return kept.join('\n');
}

/** 文本中是否还残留任一受管身份键（区分「未使用」与「部分残留」两种回显态） */
export function hasManagedClientKeys_ACU(currentHeaders: string): boolean {
  return String(currentHeaders || '')
    .split(/\r?\n/)
    .some((l) => l.trim() && MANAGED_KEYS_ACU.has(headerKeyOf(l)));
}

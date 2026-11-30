
export interface ClientHeaderPreset_ACU {
  id: string;
  label: string;
  headers: string[];
}

export const CLIENT_HEADER_PRESETS_ACU: ClientHeaderPreset_ACU[] = [
  {
    id: 'claude-code',
    label: 'Claude Code CLI',
    headers: [
      'x-app: cli',
      'User-Agent: claude-cli/2.1.283 (external, cli)',
    ],
  },
  {
    id: 'zcode',
    label: 'Z Code',
    headers: [
      'HTTP-Referer: https://zcode.z.ai/',
      'X-Title: Z Code@electron',
      'User-Agent: ZCode/3.14.3',
    ],
  },
  {
    id: 'codex-cli',
    label: 'OpenAI Codex CLI',
    headers: [
      'originator: codex_cli_rs',
      'User-Agent: codex_cli_rs/0.157.1 (Windows 10.0; x86_64) WindowsTerminal',
    ],
  },
  {
    id: 'gemini-cli',
    label: 'Gemini CLI',
    headers: [
      'User-Agent: GeminiCLI/0.61.0/gemini-pro (win32; x64; terminal)',
    ],
  },
  {
    id: 'qwen-code',
    label: 'Qwen Code',
    headers: [
      'User-Agent: QwenCode/0.24.6 (win32; x64)',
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
      'User-Agent: grok-shell/1.0.41 (windows; x86_64)',
    ],
  },
  {
    id: 'mimo-code',
    label: 'MiMo Code',
    headers: [
      'User-Agent: mimocode/latest/0.1.15/cli',
      'HTTP-Referer: https://mimo.xiaomi.com/coder/',
      'X-Title: mimocode',
    ],
  },
  {
    id: 'deepseek-harness',
    label: 'DeepSeek Harness',
    headers: [
      'User-Agent: deepseek-harness/0.1.7-rc.2 (+https://github.com/deepseek-ai/deepseek-harness)',
    ],
  },
  {
    id: 'openclaw',
    label: 'OpenClaw',
    headers: [
      'User-Agent: openclaw/2026.9.6',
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
      'User-Agent: Cline/3.0.65',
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
      'X-Title: LobeHub',
    ],
  },
];

function headerKeyOf(line: string): string {
  const idx = line.indexOf(':');
  return (idx === -1 ? line : line.slice(0, idx)).trim().toLowerCase();
}

const MANAGED_KEYS_ACU: ReadonlySet<string> = new Set(
  CLIENT_HEADER_PRESETS_ACU.flatMap((p) => p.headers.map(headerKeyOf)),
);

export function applyClientHeaderPreset_ACU(currentHeaders: string, preset: ClientHeaderPreset_ACU): string {
  const existingLines = String(currentHeaders || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const presetLines = preset.headers.map((l) => l.trim()).filter(Boolean);

  const kept = existingLines.filter((line) => !MANAGED_KEYS_ACU.has(headerKeyOf(line)));
  return [...kept, ...presetLines].join('\n');
}

function headerValueOf(line: string): string {
  const idx = line.indexOf(':');
  return (idx === -1 ? '' : line.slice(idx + 1)).trim().toLowerCase();
}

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

export const CLIENT_HEADER_PRESET_NONE_ACU = '__none__';

export function stripManagedClientHeaders_ACU(currentHeaders: string): string {
  const kept = String(currentHeaders || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !MANAGED_KEYS_ACU.has(headerKeyOf(l)));
  return kept.join('\n');
}

export function hasManagedClientKeys_ACU(currentHeaders: string): boolean {
  return String(currentHeaders || '')
    .split(/\r?\n/)
    .some((l) => l.trim() && MANAGED_KEYS_ACU.has(headerKeyOf(l)));
}

/**
 * presentation-v2/composables/debug-issue-link.ts — Debug 面板「前往 GitHub 提交 issue」链接
 */

/** 本插件仓库的 issue 新建入口（与 manifest.json 的 homePage 同源）。 */
export const ACU_GITHUB_ISSUE_URL_ACU = 'https://github.com/shuiyue-cmyk/shujuku-rebuild/issues/new';

function readBuildVersion(): string {
  try {
    const raw = (globalThis as Record<string, unknown>).__ACU_BUILD_VERSION__;
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
  } catch {
    // Ignore global read errors in sandboxed runtimes.
  }
  return 'unknown';
}

/**
 * issue 正文模板（Markdown）。
 * @param version 插件版本；默认取构建期注入值，读不到为 'unknown'
 */
export function buildDebugIssueBody_ACU(version: string = readBuildVersion()): string {
  return [
    '> **先带上日志**：在插件「高级工具 → Debug 问题上报」点「开始 Debug」并选择隐私模式 → 复现问题 → 点「导出 Debug 数据」，',
    '> 把得到的 `acu-debug-*.json` 拖进本 issue 当附件（导出已对密钥全掩码）。没有这个文件基本无法定位。',
    '> 传不上附件时：把文件上传到你常用的网盘，把分享链接（有提取码一并写上）贴到下面。',
    '',
    '### Debug 日志',
    '- 附件或网盘分享链接：',
    '',
    '### 环境',
    `- 插件版本：${version}`,
    '- 宿主与版本：（请填写，例如 TauriTavern 2.4.0 / SillyTavern 1.19.x）',
    '- 平台：（请填写，Windows / macOS / Linux / Android / iOS）',
    '- 运行形态：（扩展 / 油猴脚本）',
    '',
    '### 复现步骤',
    '1. ',
    '2. ',
    '',
    '### 期望行为',
    '',
    '',
    '### 实际行为',
    '',
    '',
    '### 补充（可选）',
    '（截图、相关聊天/表格规模、是否只在某个预设下出现等）',
    '',
  ].join('\n');
}

/**
 * 组装带预填标题与正文的 issue 链接。
 * @param version 插件版本；默认取构建期注入值
 */
export function buildDebugIssueUrl_ACU(version: string = readBuildVersion()): string {
  const params = new URLSearchParams({
    title: `[Debug 上报] v${version}`,
    body: buildDebugIssueBody_ACU(version),
  });
  return `${ACU_GITHUB_ISSUE_URL_ACU}?${params.toString()}`;
}

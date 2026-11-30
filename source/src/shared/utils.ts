
import { TABLE_TEMPLATE_ACU } from './defaults-json.js';
import { DEBUG_MODE_ACU, SCRIPT_ID_PREFIX_ACU, TABLE_ORDER_FIELD_ACU } from './constants';
import { safeJsonParseWithJsoncComments_ACU } from './json-helpers';
import { pushLog, isDebugLogEnabled, isWarnLogEnabled } from './log-buffer';

export function cleanChatName_ACU(fileName: string): string {
  if (!fileName || typeof fileName !== 'string') return 'unknown_chat_source';
  let cleanedName = fileName;
  if (fileName.includes('/') || fileName.includes('\\')) {
    const parts = fileName.split(/[\\/]/);
    cleanedName = parts[parts.length - 1];
  }
  return cleanedName.replace(/\.jsonl$/, '').replace(/\.json$/, '');
}

export function deepMerge_ACU(target: any, source: any): any {
  const isObject = (obj: any) => obj && typeof obj === 'object' && !Array.isArray(obj);
  const isSafeKey = (key: string) => key !== '__proto__' && key !== 'constructor' && key !== 'prototype';
  let output = { ...target };
  if (isObject(target) && isObject(source)) {
    Object.keys(source).forEach(key => {
      if (!isSafeKey(key)) return;
      if (isObject(source[key])) {
        if (!isObject(target[key]))
          Object.assign(output, { [key]: source[key] });
        else
          output[key] = deepMerge_ACU(target[key], source[key]);
      } else {
        Object.assign(output, { [key]: source[key] });
      }
    });
  }
  return output;
}

export function escapeRegExp_ACU(string: string): string {
  return string.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function deepClone_ACU<T>(value: T): T {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

export function hashUserInput_ACU(text: string): string {
  if (!text) return '';
  const normalized = String(text).trim().replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  let hash = 2166136261;
  for (let i = 0; i < normalized.length; i++) {
    hash ^= normalized.charCodeAt(i);
    hash += (hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24);
  }
  return hash.toString(36);
}

export function normalizeNonNegativeInteger_ACU(value: any, fallbackValue: number = 0): number {
  const num = Number(value);
  if (Number.isFinite(num) && num >= 0) return Math.floor(num);
  const fallback = Number(fallbackValue);
  return Number.isFinite(fallback) && fallback >= 0 ? Math.floor(fallback) : 0;
}

export function normalizePositiveInteger_ACU(value: any, fallbackValue: number = 1): number {
  const num = Math.floor(Number(value));
  if (Number.isFinite(num) && num > 0) return num;
  const fallback = Math.floor(Number(fallbackValue));
  return Number.isFinite(fallback) && fallback > 0 ? fallback : 1;
}

export function isSummaryOrOutlineTable_ACU(tableName: string): boolean {
  if (!tableName || typeof tableName !== 'string') return false;
  const trimmedName = tableName.trim();
  return trimmedName === '总结表' || trimmedName === '总体大纲' || trimmedName === '纪要表';
}

const SUMMARY_SHEET_NAME_PRIORITY_ACU = ['纪要表', '总结表', '总体大纲'];

export function pickSummarySheetKeyByPriority_ACU(keys: string[], getName: (key: string) => unknown): string | null {
  let best: string | null = null;
  let bestRank = SUMMARY_SHEET_NAME_PRIORITY_ACU.length;
  for (const key of keys) {
    const rank = SUMMARY_SHEET_NAME_PRIORITY_ACU.indexOf(String(getName(key) ?? '').trim());
    if (rank >= 0 && rank < bestRank) {
      best = key;
      bestRank = rank;
    }
  }
  return best;
}

function parseTagList_ACU(input: string) {
    if (!input || typeof input !== 'string') return [];
    return input
        .split(/[,，\s]+/g)
        .map(t => t.trim())
        .filter(Boolean)
        .map(t => t.replace(/[<>]/g, ''));
}

export function buildBoundaryRulesFromLegacyTags_ACU(tagsText = '') {
    const tags = parseTagList_ACU(tagsText);
    return tags.map(tag => ({ start: `<${tag}`, end: `</${tag}>` }));
}

export   function normalizeExtractRules_ACU(extractRulesInput: any, legacyExtractTags = '') {
      return normalizeExcludeRules_ACU(extractRulesInput, legacyExtractTags);
  }


export   function normalizeExcludeRules_ACU(excludeRulesInput: any, legacyExcludeTags = '') {
      const normalized: any[] = [];
      const dedup = new Set();

      const pushRule = (startRaw: any, endRaw: any) => {
          const start = String(startRaw || '').trim();
          const end = String(endRaw || '').trim();
          if (!start || !end) return;
          const key = `${start}\u0000${end}`;
          if (dedup.has(key)) return;
          dedup.add(key);
          normalized.push({ start, end });
      };

      if (Array.isArray(excludeRulesInput)) {
          excludeRulesInput.forEach(rule => {
              if (!rule) return;
              if (typeof rule === 'string') {
                  const parts = rule.split('|');
                  if (parts.length >= 2) {
                      const start = parts.shift();
                      const end = parts.join('|');
                      pushRule(start, end);
                  }
                  return;
              }
              if (typeof rule === 'object') {
                  pushRule(rule.start ?? rule.begin ?? rule.open, rule.end ?? rule.close ?? rule.finish);
              }
          });
      }

      if (normalized.length === 0) {
          buildBoundaryRulesFromLegacyTags_ACU(legacyExcludeTags).forEach(rule => pushRule(rule.start, rule.end));
      }

      return normalized;
  }


export   function logDebug_ACU(...args: any[]) {
    if (DEBUG_MODE_ACU) console.log(`[${SCRIPT_ID_PREFIX_ACU}]`, ...args);
    if (isDebugLogEnabled()) {
      pushLog('debug', [`[${SCRIPT_ID_PREFIX_ACU}]`, ...args]);
    }
  }


export   function logError_ACU(...args: any[]) {
    console.error(`[${SCRIPT_ID_PREFIX_ACU}]`, ...args);
    pushLog('error', [`[${SCRIPT_ID_PREFIX_ACU}]`, ...args]);
  }


export   function logWarn_ACU(...args: any[]) {
    if (!isWarnLogEnabled()) return;
    console.warn(`[${SCRIPT_ID_PREFIX_ACU}]`, ...args);
    pushLog('warn', [`[${SCRIPT_ID_PREFIX_ACU}]`, ...args]);
  }


export   function stripSeedRowsFromTemplate_ACU(templateObj: any) {
      if (!templateObj || typeof templateObj !== 'object') return templateObj;
      Object.keys(templateObj).forEach(k => {
          if (!k.startsWith('sheet_')) return;
          const table = templateObj[k];
          if (!table || !Array.isArray(table.content) || table.content.length === 0) return;
          const headerRow = table.content[0];
          table.content = [headerRow];
      });
      return templateObj;
  }


function escapeStringForJson_ACU(str: string) {
    return str
        .replace(/\\/g, '\\\\')
        .replace(/"/g, '\\"')
        .replace(/\n/g, '\\n')
        .replace(/\r/g, '\\r')
        .replace(/\t/g, '\\t');
}

function tryParseQuotedTemplate_ACU(cleanTemplate: string, parseFn: (s: string) => any): any {
    if (!(cleanTemplate.startsWith('"') && cleanTemplate.endsWith('"'))) return null;
    try {
        try {
            const unquoted = JSON.parse(cleanTemplate);
            if (typeof unquoted === 'string') {
                const obj = parseFn(unquoted);
                if (obj) return obj;
            } else if (typeof unquoted === 'object' && unquoted !== null) {
                return unquoted;
            }
        } catch (e1) {
        }

        const innerContent = cleanTemplate.slice(1, -1);
        const escapedContent = escapeStringForJson_ACU(innerContent);
        const rewrapped = '"' + escapedContent + '"';
        try {
            const unquoted = JSON.parse(rewrapped);
            if (typeof unquoted === 'string') {
                const obj = parseFn(unquoted);
                if (obj) return obj;
            } else if (typeof unquoted === 'object' && unquoted !== null) {
                return unquoted;
            }
        } catch (e2) {
        }
    } catch (e) {
    }
    return null;
}

let templateParseFailureCount_ACU = 0;
const TEMPLATE_PARSE_LOG_SAMPLE_EVERY_ACU = 10;

export   function parseTableTemplateJson_ACU({ stripSeedRows = false, templateId = 'builtin-default', chatId = 'unknown' }: { stripSeedRows?: boolean; templateId?: string; chatId?: string } = {}) {
      try {
          let cleanTemplate = TABLE_TEMPLATE_ACU.trim();
          const parseTemplateJson = (str: string) => safeJsonParseWithJsoncComments_ACU(str, null);

          let obj = tryParseQuotedTemplate_ACU(cleanTemplate, parseTemplateJson);

          if (!obj) {
              obj = parseTemplateJson(cleanTemplate);
          }

          if (!obj) {
              templateParseFailureCount_ACU++;
              const templateFailureOccurrences = templateParseFailureCount_ACU;
              const shouldSampleTemplateFailure = templateFailureOccurrences === 1 || templateFailureOccurrences % TEMPLATE_PARSE_LOG_SAMPLE_EVERY_ACU === 0;
              if (shouldSampleTemplateFailure) {
                  logError_ACU('[模板解析] 所有解析方案均失败，模板长度:', cleanTemplate.length, '首字符:', JSON.stringify(cleanTemplate[0]), 'templateId:', templateId, 'chat:', chatId, '累计失败:', templateFailureOccurrences);
              } else {
                  logDebug_ACU('[模板解析] 解析失败（采样抑制） templateId:', templateId, 'chat:', chatId, '累计失败:', templateFailureOccurrences);
              }
              return null;
          }
          return stripSeedRows ? stripSeedRowsFromTemplate_ACU(obj) : obj;
      } catch (e) {
          logError_ACU('[模板解析] 解析异常:', e);
          return null;
      }
  }


export   function applySheetOrderNumbers_ACU(dataObj: Record<string, any>, orderedKeys: string[]) {
      if (!dataObj || typeof dataObj !== 'object') return false;
      const keys = Array.isArray(orderedKeys) ? orderedKeys : [];
      let changed = false;
      keys.forEach((k, idx) => {
          const sheet = dataObj[k];
          if (!sheet || typeof sheet !== 'object') return;
          if (sheet[TABLE_ORDER_FIELD_ACU] !== idx) {
              sheet[TABLE_ORDER_FIELD_ACU] = idx;
              changed = true;
          }
      });
      return changed;
  }


export   function ensureSheetOrderNumbers_ACU(dataObj: Record<string, any>, { baseOrderKeys = null as string[] | null, forceRebuild = false } = {}) {
      if (!dataObj || typeof dataObj !== 'object') return false;
      const sheetKeys = Array.isArray(baseOrderKeys) && baseOrderKeys.length
          ? baseOrderKeys.filter(k => k && k.startsWith('sheet_') && dataObj[k])
          : Object.keys(dataObj).filter(k => k.startsWith('sheet_'));
      if (sheetKeys.length === 0) return false;

      const seen = new Set();
      let needRebuild = !!forceRebuild;
      for (const k of sheetKeys) {
          const v = dataObj?.[k]?.[TABLE_ORDER_FIELD_ACU];
          if (!Number.isFinite(v)) { needRebuild = true; break; }
          const iv = Math.trunc(v);
          if (seen.has(iv)) { needRebuild = true; break; }
          seen.add(iv);
      }

      if (!needRebuild) return false;
      return applySheetOrderNumbers_ACU(dataObj, sheetKeys);
  }





export   function getChatFirstLayerMessage_ACU(chat: any[]) {
      if (!Array.isArray(chat) || chat.length === 0) return null;
      return chat[0] || null;
  }


export   function cloneScopedConfigData_ACU(value: any, fallback: any = null) {
      if (value === undefined) return fallback;
      try {
          return JSON.parse(JSON.stringify(value));
      } catch (e) {
          return fallback;
      }
  }

  export function formatPlotScopeUpdatedAt_ACU(updatedAt: any) {
    const ts = Number(updatedAt) || 0;
    if (!ts) return '';
    try {
      return new Date(ts).toLocaleString('zh-CN', { hour12: false });
    } catch (error) {
      return '';
    }
  }


  export function isEntryBlocked_ACU(entry: any) {
    if (!entry) return false;
    const name = String(entry.comment || entry.name || '');
    const blockedChineseKeywords = ["规则", "思维链", "变量", "状态", "检定", "判断", "叙事", "文风", "格式"];
    if (blockedChineseKeywords.some(keyword => name.includes(keyword))) return true;
    return /(?<![A-Za-z])(?:cot|mvu|status|rules?|initvar)(?![A-Za-z])/i.test(name);
  }

  function canonicalizeNonCanonicalIpv4_ACU(host: string): string | null {
    const parsePartValue_ACU = (part: string): number | null => {
      if (/^0x[0-9a-f]{1,8}$/i.test(part)) return parseInt(part, 16);
      if (/^\d{1,10}$/.test(part)) return parseInt(part, 10);
      return null;
    };
    const segs = host.split('.');
    if (segs.length < 1 || segs.length > 4) return null;
    const values: number[] = [];
    for (const seg of segs) {
      const v = parsePartValue_ACU(seg);
      if (v === null || v < 0) return null;
      values.push(v);
    }
    let num = -1;
    if (segs.length === 4) {
      if (values.some((v) => v > 255)) return null;
      num = (((values[0] << 24) | (values[1] << 16) | (values[2] << 8) | values[3])) >>> 0;
    } else if (segs.length === 3) {
      if (values[0] > 255 || values[1] > 255 || values[2] > 0xffff) return null;
      num = (((values[0] << 24) >>> 0) + (values[1] << 16) + values[2]) >>> 0;
    } else if (segs.length === 2) {
      if (values[0] > 255 || values[1] > 0xffffff) return null;
      num = (((values[0] << 24) >>> 0) + values[1]) >>> 0;
    } else {
      if (values[0] > 0xffffffff) return null;
      num = values[0] >>> 0;
    }
    return `${(num >>> 24) & 255}.${(num >>> 16) & 255}.${(num >>> 8) & 255}.${num & 255}`;
  }

  function expandIpv6Groups_ACU(addr: string): number[] | null {
    if (!addr || /[^0-9a-f:]/i.test(addr)) return null;
    const doubleColonCount = (addr.match(/::/g) || []).length;
    if (doubleColonCount > 1) return null;
    let head: string[] = [];
    let tail: string[] = [];
    if (doubleColonCount === 1) {
      const [left, right] = addr.split('::');
      head = left ? left.split(':') : [];
      tail = right ? right.split(':') : [];
    } else {
      head = addr.split(':');
    }
    const groupOk = (g: string) => /^[0-9a-f]{1,4}$/i.test(g);
    if (!head.every(groupOk) || !tail.every(groupOk)) return null;
    const total = head.length + tail.length;
    if (total > 8 || (doubleColonCount === 0 && total !== 8)) return null;
    return [
      ...head.map((g) => parseInt(g, 16)),
      ...new Array(8 - total).fill(0),
      ...tail.map((g) => parseInt(g, 16)),
    ];
  }

  function isPrivateNetworkHost_ACU(host: string): boolean {
    const normalized = host.replace(/^::ffff:/, '').toLowerCase();
    if (!/^[\d.]+$/.test(normalized) && !/^[0-9a-f:]+(%[0-9a-z]+)?$/i.test(normalized)) return false;
    if (normalized.includes(':')) {
      const bareV6 = normalized.split('%')[0];
      const groups = expandIpv6Groups_ACU(bareV6);
      if (groups) {
        if (groups.every((g) => g === 0)) return true;
        if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) return true;
        const hi = groups[0];
        if (hi >= 0xfe80 && hi <= 0xfebf) return true;
        if (hi >= 0xfc00 && hi <= 0xfdff) return true;
        return false;
      }
      const first = bareV6.split(':')[0];
      if (first.startsWith('fe8') || first.startsWith('fe9') || first.startsWith('fea') || first.startsWith('feb')) return true;
      if (first.startsWith('fc') || first.startsWith('fd')) return true;
      return false;
    }
    const canonicalV4 = canonicalizeNonCanonicalIpv4_ACU(normalized);
    if (!canonicalV4) return false;
    const [a, b] = canonicalV4.split('.').map(Number);
    if (a === 10) return true;
    if (a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 0) return true;
    if (a >= 224) return true;
    return false;
  }

  export function assertSafeHttpEndpoint_ACU(endpoint: string): void {
    const raw = String(endpoint || '').trim();
    if (!raw) throw new Error('端点地址为空。');
    if (raw.includes('\\')) throw new Error('端点不能包含反斜杠，请使用正斜杠。');
    if (raw.startsWith('//') || raw.startsWith('/\\')) throw new Error('端点不能使用协议相对 URL（//host），请使用完整 http(s):// 地址。');
    if (!/^https?:/i.test(raw)) {
      const schemeMatch = raw.match(/^([a-z][a-z0-9+.-]*):/i);
      if (schemeMatch) {
        throw new Error(`端点仅支持 http:// 或 https://，检测到不支持的协议「${schemeMatch[1]}」。`);
      }
      return;
    }
    let url: URL;
    try {
      url = new URL(raw);
    } catch (e) {
      throw new Error('端点地址无法解析。');
    }
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (url.protocol === 'http:' && !['localhost', '127.0.0.1', '::1'].includes(host)) {
      throw new Error('端点使用 http:// 时仅允许 localhost；远程地址请使用 https://。');
    }
    let numericHost = host.replace(/^::ffff:/i, '').toLowerCase();
    if (host.toLowerCase().startsWith('::ffff:')) {
      const hexPart = host.replace(/^::ffff:/i, '').toLowerCase();
      if (/^[0-9a-f:]+$/i.test(hexPart) && hexPart.includes(':')) {
        const hexGroups = hexPart.split(':').filter(Boolean);
        if (hexGroups.length === 2) {
          const hi = parseInt(hexGroups[0], 16);
          const lo = parseInt(hexGroups[1], 16);
          if (!isNaN(hi) && !isNaN(lo)) {
            const b0 = (hi >> 8) & 0xff;
            const b1 = hi & 0xff;
            const b2 = (lo >> 8) & 0xff;
            const b3 = lo & 0xff;
            numericHost = `${b0}.${b1}.${b2}.${b3}`;
          }
        } else if (hexGroups.length === 1 && hexGroups[0].length === 8) {
          const v = parseInt(hexGroups[0], 16);
          if (!isNaN(v)) {
            numericHost = `${(v >> 24) & 0xff}.${(v >> 16) & 0xff}.${(v >> 8) & 0xff}.${v & 0xff}`;
          }
        }
      }
    }
    if (isPrivateNetworkHost_ACU(numericHost) && !['localhost', '127.0.0.1', '::1'].includes(numericHost)) {
      throw new Error('端点指向私网/环回/链路本地地址，存在 SSRF 风险，请使用公网 https 地址。');
    }
  }

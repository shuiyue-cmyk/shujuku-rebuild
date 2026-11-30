import {
  TABLE_TEMPLATE_ACU,
  _set_TABLE_TEMPLATE_ACU
} from '../../../shared/defaults-json.js';
import {
  saveCurrentProfileTemplate_ACU
} from '../../../data/repositories/profile-repo';
import {
  getCurrentIsolationKey_ACU,
  settings_ACU
} from '../../runtime/state-manager';
import {
  TABLE_ORDER_FIELD_ACU
} from '../../../shared/constants';


import {
  ensureSheetOrderNumbers_ACU,
  logDebug_ACU,
  logWarn_ACU,
  parseTableTemplateJson_ACU
} from '../../../shared/utils';


import {
  ensureExportConfigDefaults_ACU
} from '../../worldbook/injection-engine';
import {
  normalizeGuideData_ACU
} from './chat-scope-base';
import {
  normalizeSheetGuideRowIds_ACU
} from './sheet-guide-row-id-normalizer';
import {
  getCurrentChatTemplateScopeState_ACU,
  buildChatTemplateScopeStateFromCurrent_ACU,
  setCurrentChatTemplateScopeState_ACU
} from './chat-scope-template';
import {
  migrateLegacyTemplateScopeForCurrentChat_ACU,
  getChatSheetGuideDataForIsolationKey_ACU,
  buildChatSheetGuideDataFromTemplateObj_ACU
} from './chat-scope-guide';

  export function getSortedSheetKeys_ACU(dataObj: any, { ignoreChatGuide = false, includeMissingFromGuide = false } = {}) {
      if (!dataObj || typeof dataObj !== 'object') return [];
      const existingKeys = Object.keys(dataObj).filter(k => k.startsWith('sheet_'));
      if (existingKeys.length === 0) return [];

      if (!ignoreChatGuide) {
          try {
              const isolationKey = (typeof getCurrentIsolationKey_ACU === 'function') ? getCurrentIsolationKey_ACU() : '';
              const guideData = getChatSheetGuideDataForIsolationKey_ACU(isolationKey);
              if (guideData && typeof guideData === 'object') {
                  const guideKeys = Object.keys(guideData).filter(k => k.startsWith('sheet_'));
                  if (guideKeys.length > 0) {
                      const sorted = guideKeys.sort((a, b) => {
                          const ao = Number.isFinite(guideData?.[a]?.[TABLE_ORDER_FIELD_ACU]) ? Math.trunc(guideData[a][TABLE_ORDER_FIELD_ACU]) : Infinity;
                          const bo = Number.isFinite(guideData?.[b]?.[TABLE_ORDER_FIELD_ACU]) ? Math.trunc(guideData[b][TABLE_ORDER_FIELD_ACU]) : Infinity;
                          if (ao !== bo) return ao - bo;
                          return String(a).localeCompare(String(b));
                      });
                      return includeMissingFromGuide ? sorted : sorted.filter(k => dataObj[k]);
                  }
              }
          } catch (e) {
          }
      }

      const templateObj = parseTableTemplateJson_ACU({ stripSeedRows: false });

      const baseKeys = (() => {
          const tk = templateObj && typeof templateObj === 'object'
              ? Object.keys(templateObj).filter(k => k.startsWith('sheet_'))
              : [];
          return tk.length ? tk : existingKeys;
      })();
      ensureSheetOrderNumbers_ACU(dataObj, { baseOrderKeys: baseKeys, forceRebuild: false });

      const orderValueOf = (k: string) => {
          const v = dataObj?.[k]?.[TABLE_ORDER_FIELD_ACU];
          if (Number.isFinite(v)) return Math.trunc(v);
          const tv = templateObj?.[k]?.[TABLE_ORDER_FIELD_ACU];
          if (Number.isFinite(tv)) return Math.trunc(tv);
          return Infinity;
      };

      return existingKeys.sort((a, b) => {
          const ao = orderValueOf(a);
          const bo = orderValueOf(b);
          if (ao !== bo) return ao - bo;
          const an = String(dataObj?.[a]?.name || templateObj?.[a]?.name || a);
          const bn = String(dataObj?.[b]?.name || templateObj?.[b]?.name || b);
          const c = an.localeCompare(bn);
          if (c !== 0) return c;
          return String(a).localeCompare(String(b));
      });
  }

  export function buildGuidedBaseDataFromSheetGuide_ACU(guideData: any) {
      if (!guideData) return { mate: { type: 'chatSheets', version: 1 } };
      const identityNormalized = normalizeSheetGuideRowIds_ACU(guideData);
      if (identityNormalized.blockers.length > 0) {
          throw new Error(`Sheet Guide row_id 结构无效：${identityNormalized.blockers.join('；')}`);
      }
      const normalized = normalizeGuideData_ACU(identityNormalized.guideData);
      if (!normalized) return { mate: { type: 'chatSheets', version: 1 } };
      try { return JSON.parse(JSON.stringify(normalized)); } catch (e) { return normalized; }
  }

  export function reorderDataBySheetKeys_ACU(dataObj: any, orderedSheetKeys: string[]) {
      if (!dataObj || typeof dataObj !== 'object') return dataObj;
      const out: any = {};
      Object.keys(dataObj).forEach(k => {
          if (!k.startsWith('sheet_')) out[k] = dataObj[k];
      });
      const keys = Array.isArray(orderedSheetKeys) ? orderedSheetKeys : getSortedSheetKeys_ACU(dataObj);
      keys.forEach(k => {
          if (dataObj[k]) out[k] = dataObj[k];
      });
      return out;
  }

  const SHEET_KEEP_KEYS_ACU = new Set([
      'uid',
      'name',
      'sourceData',
      'content',
      'updateConfig',
      'exportConfig',
      TABLE_ORDER_FIELD_ACU,
  ]);

  export function sanitizeSheetForStorage_ACU(sheet: any) {
      if (!sheet || typeof sheet !== 'object') return sheet;
      const out: any = {};
      SHEET_KEEP_KEYS_ACU.forEach(k => {
          if (sheet[k] !== undefined) out[k] = sheet[k];
      });
      if (!out.name && sheet.name) out.name = sheet.name;
      if (!out.content && Array.isArray(sheet.content)) out.content = sheet.content;
      if (!out.sourceData && sheet.sourceData) out.sourceData = sheet.sourceData;
      out.exportConfig = ensureExportConfigDefaults_ACU(out.exportConfig, out.name || sheet.name || sheet.uid || '');
      return out;
  }

  export function sanitizeChatSheetsObject_ACU(dataObj: any, { ensureMate = false } = {}) {
      if (!dataObj || typeof dataObj !== 'object') return dataObj;
      const out: any = {};
      Object.keys(dataObj).forEach(k => {
          if (k.startsWith('sheet_')) {
              out[k] = sanitizeSheetForStorage_ACU(dataObj[k]);
          } else if (k === 'mate') {
              out.mate = dataObj.mate;
          } else {
              out[k] = dataObj[k];
          }
      });
      if (ensureMate) {
          if (!out.mate || typeof out.mate !== 'object') out.mate = { type: 'chatSheets', version: 1 };
          if (!out.mate.type) out.mate.type = 'chatSheets';
          if (!out.mate.version) out.mate.version = 1;
      }
      return out;
  }




export function getTemplateSheetKeys_ACU() {
    const templateObj = parseTableTemplateJson_ACU({ stripSeedRows: false });
    if (!templateObj || typeof templateObj !== 'object') return [];

    const keys = Object.keys(templateObj).filter(k => k.startsWith('sheet_'));
    if (keys.length === 0) return [];

    const changed = ensureSheetOrderNumbers_ACU(templateObj, { baseOrderKeys: keys, forceRebuild: false });
    if (changed) {
        try {
            const normalizedTemplateStr = JSON.stringify(templateObj);
            _set_TABLE_TEMPLATE_ACU(normalizedTemplateStr);
            const currentChatTemplateScope = getCurrentChatTemplateScopeState_ACU() || migrateLegacyTemplateScopeForCurrentChat_ACU();
            if (currentChatTemplateScope?.templateStr) {
                const updatedGuideData = buildChatSheetGuideDataFromTemplateObj_ACU(templateObj, { stripSeedRows: false });
                const nextState = buildChatTemplateScopeStateFromCurrent_ACU({
                    isolationKey: currentChatTemplateScope.isolationKey,
                    presetName: currentChatTemplateScope.presetName,
                    source: currentChatTemplateScope.source || 'inherit',
                    originGlobalName: currentChatTemplateScope.originGlobalName,
                    originGlobalRevision: currentChatTemplateScope.originGlobalRevision,
                    updatedAt: currentChatTemplateScope.updatedAt || Date.now(),
                    templateSource: normalizedTemplateStr,
                    guideData: updatedGuideData || currentChatTemplateScope.guideData,
                });
                if (nextState) {
                    setCurrentChatTemplateScopeState_ACU(nextState, {
                        isolationKey: currentChatTemplateScope.isolationKey,
                        reason: 'template_scope_order_no_init',
                    });
                }
                logDebug_ACU('[OrderNo] Chat template order numbers initialized and persisted to current chat scope.');
            } else {
                saveCurrentProfileTemplate_ACU(TABLE_TEMPLATE_ACU, settings_ACU);
                logDebug_ACU('[OrderNo] Global template order numbers initialized and persisted.');
            }
        } catch (e) {
            logWarn_ACU('[OrderNo] Failed to persist initialized template order numbers:', e);
        }
    }

    return keys.sort((a, b) => {
        const ao = Number.isFinite(templateObj[a]?.[TABLE_ORDER_FIELD_ACU]) ? templateObj[a][TABLE_ORDER_FIELD_ACU] : Infinity;
        const bo = Number.isFinite(templateObj[b]?.[TABLE_ORDER_FIELD_ACU]) ? templateObj[b][TABLE_ORDER_FIELD_ACU] : Infinity;
        if (ao !== bo) return ao - bo;
        return String(templateObj[a]?.name || a).localeCompare(String(templateObj[b]?.name || b));
    });
}

import { deriveTemplatePresetNameForImport_ACU } from '../../shared/template-preset-utils';
import { TABLE_ORDER_FIELD_ACU } from '../../shared/constants';
import { currentJsonTableData_ACU, getCurrentIsolationKey_ACU, independentTableStates_ACU, settings_ACU, suppressWorldbookInjectionInGreeting_ACU, _set_suppressWorldbookInjectionInGreeting_ACU, _set_currentJsonTableData_ACU } from './state-manager';
import { isSqliteMode } from '../table/storage-mode';
import { getChatArray_ACU, saveChatToHost_ACU } from '../../data/gateways/chat-gateway';
import { applyTemplateScopeForCurrentChat_ACU, saveSettings_ACU } from '../settings/settings-service';
import { buildChatSheetGuideDataFromTemplateObj_ACU, ensureStableRowIdsForSheetContent_ACU, getChatSheetGuideDataForIsolationKey_ACU, getSortedSheetKeys_ACU, materializeDataFromSheetGuide_ACU, reorderDataBySheetKeys_ACU, sanitizeTemplateSnapshotForChat_ACU, setChatSheetGuideDataForIsolationKey_ACU } from '../template/chat-scope';
import { deleteAllGeneratedEntries_ACU } from '../worldbook/pipeline';
import { ensureSheetOrderNumbers_ACU, isSummaryOrOutlineTable_ACU, logDebug_ACU, logError_ACU, logWarn_ACU, parseTableTemplateJson_ACU } from '../../shared/utils';
import { getTemplateSheetKeys_ACU } from '../template/chat-scope';
import { upsertTemplatePreset_ACU } from '../template/template-preset-service';
import { readIsolatedTagData_ACU, readLegacyIndependentData_ACU, readLegacyStandardData_ACU, readLegacySummaryData_ACU, readModifiedKeys_ACU, readUpdateGroupKeys_ACU, readMessageIdentity_ACU, isLegacyMatchForIsolation_ACU } from '../../data/repositories/chat-message-data-repo';
import { applyTableDelta_ACU, isDeltaTagData_ACU, isCheckpointTagData_ACU } from '../table/table-delta';
import { isV2TagData_ACU, resolveTableStorageStrategy_ACU } from '../table/storage-strategy-resolver';
import { loadTableStateFromFramesV2_ACU } from '../table/storage-frame-v2-replay';
import { persistTableMutationLogV2_ACU } from '../table/storage-frame-v2-persist';
import { migrateLegacyStorageToV2OnLoad_ACU } from '../table/storage-v2-migration';
import { runTableWriteTransaction_ACU } from '../table/table-write-transaction';
import { normalizeCanonicalTableRows_ACU, restoreLegacyRowIdentity_ACU } from '../../shared/canonical-row-normalizer';
import { allocateStableRowId_ACU, createStableRowIdReservation_ACU } from '../../shared/stable-row-id-allocator';
import { getSheetColumnProjection_ACU } from '../../shared/ddl-utils';
import { canonicalizeDisplayName_ACU } from '../../shared/sheet-identity';
import { applyGuideMetadataToSheet_ACU, isSameSheetHeader_ACU } from '../template/guide-metadata-overlay';
import { repairLegacyAutoMergedRowTails_ACU, repairLegacyOrphanIdentityColumn_ACU } from '../../shared/canonical-row-normalizer';
import { isAiFloor_ACU, countAiFloors_ACU } from '../../shared/ai-floor';

export function migrateContentNullToRowId(data: Record<string, any> | null): Record<string, any> | null {
    restoreLegacyRowIdentity_ACU(data);
    normalizeCanonicalTableRows_ACU(data);
    return data;
}

  function hasUsableSheetGuide_ACU(sheetGuideData: any): boolean {
      return !!(sheetGuideData && typeof sheetGuideData === 'object' && Object.keys(sheetGuideData).some(k => k.startsWith('sheet_')));
  }

  function isSheetAllowedByGuide_ACU(sheetKey: string, sheet: any, guideData: any, allowedKeys: Set<string>): boolean {
      if (allowedKeys.has(sheetKey)) return true;
      const canonicalName = canonicalizeDisplayName_ACU(sheet?.name);
      if (!canonicalName || !guideData || typeof guideData !== 'object') return false;
      return Object.keys(guideData).some(key => key.startsWith('sheet_')
          && canonicalizeDisplayName_ACU(guideData[key]?.name) === canonicalName);
  }

  function sheetHasRealRows_ACU(sheet: any): boolean {
      return Array.isArray(sheet?.content) && sheet.content.length > 1;
  }

  function mergeSheetGuideStructureIntoData_ACU(
      mergedData: Record<string, any>,
      sheetGuideData: any,
      options: { structuralAuthority: 'data' | 'guide' } = { structuralAuthority: 'guide' },
  ): { data: Record<string, any>; quarantinedSheetKeys: string[]; warnings: string[] } {
      const guided = materializeDataFromSheetGuide_ACU(sheetGuideData, { includeSeedRows: false });
      const guideKeys = getSortedSheetKeys_ACU(guided, { ignoreChatGuide: true, includeMissingFromGuide: true });
      const historicalKeysByCanonicalName = new Map<string, string[]>();
      Object.entries(mergedData).forEach(([key, sheet]: [string, any]) => {
          if (!key.startsWith('sheet_') || !sheet || typeof sheet !== 'object') return;
          const canonicalName = canonicalizeDisplayName_ACU(sheet.name);
          if (!canonicalName) return;
          const keys = historicalKeysByCanonicalName.get(canonicalName) || [];
          keys.push(key);
          historicalKeysByCanonicalName.set(canonicalName, keys);
      });
      const quarantinedSheetKeys: string[] = [];
      const warnings: string[] = [];
      const consumedHistoricalKeys = new Set<string>();
      guideKeys.forEach(k => {
          if (!k || !k.startsWith('sheet_')) return;
          let consumedKeyThisGuide: string | null = null;
          try {
              const guideSheet = guided[k];
              const canonicalName = canonicalizeDisplayName_ACU(guideSheet?.name);
              const historicalKeys = canonicalName ? (historicalKeysByCanonicalName.get(canonicalName) || []) : [];
              const directKeyMatch = (mergedData[k] && typeof mergedData[k] === 'object') ? k : null;
              if (!directKeyMatch && historicalKeys.length > 1) {
                  logWarn_ACU(`[Merge] 指导表「${guideSheet?.name || k}」匹配多个历史 Sheet (${historicalKeys.join(', ')})，拒绝自动继承。`);
              }
              const historicalKey = directKeyMatch ?? (historicalKeys.length === 1 ? historicalKeys[0] : null);
              const hist = historicalKey ? mergedData[historicalKey] : undefined;
              if (hist && typeof hist === 'object') {
                  consumedHistoricalKeys.add(historicalKey);
                  consumedKeyThisGuide = historicalKey;
                  const next = JSON.parse(JSON.stringify(hist));
                  next.uid = k;

                  const guideHeader = (guideSheet && Array.isArray(guideSheet.content) && Array.isArray(guideSheet.content[0]))
                      ? guideSheet.content[0]
                      : null;
                  const histHeader = Array.isArray(next.content) && Array.isArray(next.content[0])
                      ? next.content[0]
                      : null;

                  if (options.structuralAuthority === 'data') {
                      if (!Array.isArray(next.content) || next.content.length === 0) {
                          next.content = [histHeader || ['row_id']];
                      }
                      const headerMatches = !!guideHeader && !!histHeader && isSameSheetHeader_ACU(guideHeader, histHeader);
                      if (guideHeader && histHeader && !headerMatches) {
                          const msg = `[Merge] 表「${String(next.name || guideSheet?.name || k)}」(${k}) 的 Sheet Guide 表头与历史权威数据不一致，`
                              + `已保留历史结构：guide=${guideHeader.length} 列, data=${histHeader.length} 列。`
                              + `如需变更列结构，请通过模板提交触发 schema migration。`;
                          logWarn_ACU(msg);
                          warnings.push(msg);
                      }
                      applyGuideMetadataToSheet_ACU(next, guideSheet, { inheritDdl: headerMatches });
                      if (Array.isArray(guideSheet?.seedRows)) next.seedRows = JSON.parse(JSON.stringify(guideSheet.seedRows));
                      guided[k] = next;
                  } else {
                      const guideHeaderValid = !guideHeader || String(guideHeader[0] ?? '') === 'row_id';
                      const hasOverwideRow = !!guideHeader && Array.isArray(next.content)
                          && next.content.slice(1).some((row: unknown) => Array.isArray(row) && row.length > guideHeader.length);
                      if (!guideHeaderValid || hasOverwideRow) {
                          if (!Array.isArray(next.content) || next.content.length === 0) {
                              next.content = [histHeader || ['row_id']];
                          }
                          applyGuideMetadataToSheet_ACU(next, guideSheet, { inheritDdl: false });
                          if (Array.isArray(guideSheet?.seedRows)) next.seedRows = JSON.parse(JSON.stringify(guideSheet.seedRows));
                          const reason = !guideHeaderValid
                              ? `Sheet Guide 表头缺少 row_id 首列`
                              : `历史行宽度（最大 ${Math.max(...next.content.slice(1).map((row: unknown) => Array.isArray(row) ? row.length : 0))} 列）超过 Sheet Guide 表头（${guideHeader!.length} 列）`;
                          const msg = `[Merge] 表「${String(next.name || guideSheet?.name || k)}」(${k}) ${reason}，`
                              + `已降级保留历史结构（数据行不截断、不丢弃）。如需变更列结构，请通过模板提交完成迁移。`;
                          logWarn_ACU(msg);
                          warnings.push(msg);
                          guided[k] = next;
                      } else {
                          if (guideSheet?.name) next.name = guideSheet.name;
                          if (guideSheet?.sourceData) next.sourceData = JSON.parse(JSON.stringify(guideSheet.sourceData));
                          if (guideSheet?.updateConfig) next.updateConfig = JSON.parse(JSON.stringify(guideSheet.updateConfig));
                          if (guideSheet?.exportConfig) next.exportConfig = JSON.parse(JSON.stringify(guideSheet.exportConfig));
                          if (!Array.isArray(next.content)) next.content = guideHeader ? [guideHeader] : [['row_id']];
                          if (guideHeader) {
                              next.content[0] = guideHeader;
                              const targetLen = guideHeader.length;
                              for (let r = 1; r < next.content.length; r++) {
                                  const row = next.content[r];
                                  if (!Array.isArray(row)) continue;
                                  while (row.length < targetLen) row.push(null);
                              }
                          }
                          if (Number.isFinite(guideSheet?.[TABLE_ORDER_FIELD_ACU])) next[TABLE_ORDER_FIELD_ACU] = Math.trunc(guideSheet[TABLE_ORDER_FIELD_ACU]);
                          if (Array.isArray(guideSheet?.seedRows)) next.seedRows = JSON.parse(JSON.stringify(guideSheet.seedRows));
                          guided[k] = next;
                      }
                  }
              } else {
                  if (options.structuralAuthority === 'data') {
                      const guideHeader = (guideSheet && Array.isArray(guideSheet.content) && Array.isArray(guideSheet.content[0]))
                          ? guideSheet.content[0]
                          : null;
                      if (guideHeader && String(guideHeader[0] ?? '') !== 'row_id') {
                          throw new Error(`Sheet Guide 表头缺少 row_id 首列：${String(guideSheet.uid || guideSheet.name || k)}`);
                      }
                  }
                  if (Number.isFinite(guideSheet?.[TABLE_ORDER_FIELD_ACU])) {
                      guided[k][TABLE_ORDER_FIELD_ACU] = Math.trunc(guideSheet[TABLE_ORDER_FIELD_ACU]);
                  }
              }
          } catch (e) {
              if (consumedKeyThisGuide) consumedHistoricalKeys.delete(consumedKeyThisGuide);
              logError_ACU(`[Merge] 表「${k}」合并失败，已隔离 guide 表壳（历史数据按全版本兼容模式原样保留）：`, e);
              delete guided[k];
              quarantinedSheetKeys.push(k);
          }
      });

      Object.keys(mergedData).forEach(historicalKey => {
          if (!historicalKey.startsWith('sheet_')) return;
          const sheet = mergedData[historicalKey];
          if (!sheet || typeof sheet !== 'object') return;
          if (consumedHistoricalKeys.has(historicalKey)) return;
          if (guided[historicalKey]) return;
          const shouldCarry = options.structuralAuthority === 'data' || sheetHasRealRows_ACU(sheet);
          if (!shouldCarry) return;
          guided[historicalKey] = JSON.parse(JSON.stringify(sheet));
          const msg = `[Merge] 表「${String(sheet.name || historicalKey)}」(${historicalKey}) 不在当前模板/指导表中，已按全版本兼容模式保留（数据行不丢弃）。`;
          logWarn_ACU(msg);
          warnings.push(msg);
      });
      return { data: guided, quarantinedSheetKeys, warnings };
  }

  export async function mergeAllIndependentTablesLegacyV1_ACU() {
      lastMergeSourceInventory = new Map<string, string>();
      const chat = getChatArray_ACU();
      if (!chat || chat.length === 0) {
          logDebug_ACU('Cannot merge data: Chat history is empty.');
          return null;
      }

      const currentIsolationKey = getCurrentIsolationKey_ACU();
      logDebug_ACU(`[Merge] Loading data for isolation key: [${currentIsolationKey || '无标签'}]`);

      const sheetGuideData = getChatSheetGuideDataForIsolationKey_ACU(currentIsolationKey);
      const hasSheetGuide = hasUsableSheetGuide_ACU(sheetGuideData);

      const templateSheetKeys = (() => {
          if (hasSheetGuide) {
              return Object.keys(sheetGuideData).filter(k => k.startsWith('sheet_'));
          }
          return getTemplateSheetKeys_ACU();
      })();
      const templateSheetKeySet = new Set(templateSheetKeys);
      logDebug_ACU(`[Merge] Template/Guide filter: ${templateSheetKeys.length} tables allowed (${hasSheetGuide ? 'guide' : 'template'})`);

      let mergedData: Record<string, any> = {};
      const foundSheets: Record<string, boolean> = {};
      const pendingDeltas: { index: number; tagData: any }[] = [];

      for (let i = chat.length - 1; i >= 0; i--) {
          const message = chat[i];
          if (message.is_user) continue;

          const tagData = readIsolatedTagData_ACU(message, currentIsolationKey);
          if (tagData) {
              if (isDeltaTagData_ACU(tagData)) {
                  registerMergeSourceDeltaKeys_ACU(tagData.incrementalData);
                  registerMergeSourceSheets_ACU(tagData.independentData);
                  if (tagData.incrementalData && Object.keys(tagData.incrementalData).length > 0) {
                      pendingDeltas.push({ index: i, tagData });
                  }
                  continue;
              }

              const independentData = tagData.independentData || {};
              registerMergeSourceSheets_ACU(independentData);
              const modifiedKeys = Array.isArray(tagData.modifiedKeys) ? tagData.modifiedKeys : [];
              const updateGroupKeys = Array.isArray(tagData.updateGroupKeys) ? tagData.updateGroupKeys : [];

              Object.keys(independentData).forEach(storedSheetKey => {
                  if (!isSheetAllowedByGuide_ACU(storedSheetKey, independentData[storedSheetKey], hasSheetGuide ? sheetGuideData : null, templateSheetKeySet)
                      && !sheetHasRealRows_ACU(independentData[storedSheetKey])) {
                      logDebug_ACU(`[Merge] Skipping sheet [${storedSheetKey}] - not in current template/guide`);
                      return;
                  }
    if (!foundSheets[storedSheetKey]) {
                      mergedData[storedSheetKey] = JSON.parse(JSON.stringify(independentData[storedSheetKey]));
                      foundSheets[storedSheetKey] = true;

                      if (tagData._acu_base_state === GREETING_LOCAL_BASE_STATE_MARKER_ACU) {
                          mergedData[storedSheetKey]._acu_from_base_state = true;
                      }

                      let wasUpdated = false;
                      if (updateGroupKeys.length > 0 && modifiedKeys.length > 0) {
                          wasUpdated = updateGroupKeys.includes(storedSheetKey);
                      } else if (modifiedKeys.length > 0) {
                          wasUpdated = modifiedKeys.includes(storedSheetKey);
                      } else {
                          wasUpdated = true;
                      }

                      if (wasUpdated) {
                          if (!independentTableStates_ACU[storedSheetKey]) {
                              independentTableStates_ACU[storedSheetKey] = {};
                          }
                          const currentAiFloor = countAiFloors_ACU(chat.slice(0, i + 1));
                          independentTableStates_ACU[storedSheetKey].lastUpdatedAiFloor = currentAiFloor;
                      }
                  }
              });
          }

          const isolationConfig = { enabled: settings_ACU.dataIsolationEnabled, code: settings_ACU.dataIsolationCode };
          const isLegacyMatch = isLegacyMatchForIsolation_ACU(message, isolationConfig);

          if (isLegacyMatch) {
              const legacyIndepData = readLegacyIndependentData_ACU(message);
              if (legacyIndepData) {
                  const independentData = legacyIndepData;
                  registerMergeSourceSheets_ACU(independentData);
                  const modifiedKeys = readModifiedKeys_ACU(message);
                  const updateGroupKeys = readUpdateGroupKeys_ACU(message);

                  Object.keys(independentData).forEach(storedSheetKey => {
                      if (!isSheetAllowedByGuide_ACU(storedSheetKey, independentData[storedSheetKey], hasSheetGuide ? sheetGuideData : null, templateSheetKeySet)
                          && !sheetHasRealRows_ACU(independentData[storedSheetKey])) {
                          logDebug_ACU(`[Merge] Skipping sheet [${storedSheetKey}] (legacy) - not in current template/guide`);
                          return;
                      }
                      if (!foundSheets[storedSheetKey]) {
                          mergedData[storedSheetKey] = JSON.parse(JSON.stringify(independentData[storedSheetKey]));
                          foundSheets[storedSheetKey] = true;

                          let wasUpdated = false;
                          if (updateGroupKeys.length > 0 && modifiedKeys.length > 0) {
                              wasUpdated = updateGroupKeys.includes(storedSheetKey);
                          } else if (modifiedKeys.length > 0) {
                              wasUpdated = modifiedKeys.includes(storedSheetKey);
                          } else {
                              wasUpdated = true;
                          }

                          if (wasUpdated) {
                              if (!independentTableStates_ACU[storedSheetKey]) independentTableStates_ACU[storedSheetKey] = {};
                              const currentAiFloor = countAiFloors_ACU(chat.slice(0, i + 1));
                              independentTableStates_ACU[storedSheetKey].lastUpdatedAiFloor = currentAiFloor;
                          }
                      }
                  });
              }

              const legacyStdData = readLegacyStandardData_ACU(message);
              if (legacyStdData) {
                  const standardData: any = legacyStdData;
                  registerMergeSourceSheets_ACU(standardData);
                  Object.keys(standardData).forEach(k => {
                      if (!k.startsWith('sheet_') || !standardData[k] || typeof standardData[k] !== 'object') return;
                      if (!isSheetAllowedByGuide_ACU(k, standardData[k], hasSheetGuide ? sheetGuideData : null, templateSheetKeySet)
                          && !sheetHasRealRows_ACU(standardData[k])) {
                          return;
                      }
                      if (foundSheets[k]) return;
                      const matchesExpectedField = Boolean(standardData[k].name) && !isSummaryOrOutlineTable_ACU(standardData[k].name);
                      if (!matchesExpectedField) {
                          if (!sheetHasRealRows_ACU(standardData[k])) return;
                          logWarn_ACU(`[Merge] 表「${String(standardData[k].name || k)}」(${k}) 落在旧版标准表字段但不满足字段约定，含真实数据行，已按错字段宽容模式收取。`);
                      }
                      mergedData[k] = JSON.parse(JSON.stringify(standardData[k]));
                      foundSheets[k] = true;
                      if (!independentTableStates_ACU[k]) independentTableStates_ACU[k] = {};
                      const currentAiFloor = countAiFloors_ACU(chat.slice(0, i + 1));
                      independentTableStates_ACU[k].lastUpdatedAiFloor = currentAiFloor;
                  });
              }
              const legacySumData = readLegacySummaryData_ACU(message);
              if (legacySumData) {
                  const summaryData: any = legacySumData;
                  registerMergeSourceSheets_ACU(summaryData);
                  Object.keys(summaryData).forEach(k => {
                      if (!k.startsWith('sheet_') || !summaryData[k] || typeof summaryData[k] !== 'object') return;
                      if (!isSheetAllowedByGuide_ACU(k, summaryData[k], hasSheetGuide ? sheetGuideData : null, templateSheetKeySet)
                          && !sheetHasRealRows_ACU(summaryData[k])) {
                          return;
                      }
                      if (foundSheets[k]) return;
                      const matchesExpectedField = Boolean(summaryData[k].name) && isSummaryOrOutlineTable_ACU(summaryData[k].name);
                      if (!matchesExpectedField) {
                          if (!sheetHasRealRows_ACU(summaryData[k])) return;
                          logWarn_ACU(`[Merge] 表「${String(summaryData[k].name || k)}」(${k}) 落在旧版总结表字段但不满足字段约定，含真实数据行，已按错字段宽容模式收取。`);
                      }
                      mergedData[k] = JSON.parse(JSON.stringify(summaryData[k]));
                      foundSheets[k] = true;
                      if (!independentTableStates_ACU[k]) independentTableStates_ACU[k] = {};
                      const currentAiFloor = countAiFloors_ACU(chat.slice(0, i + 1));
                      independentTableStates_ACU[k].lastUpdatedAiFloor = currentAiFloor;
                  });
              }
          }
      }

      if (pendingDeltas.length > 0 && Object.keys(foundSheets).length > 0) {
          pendingDeltas.reverse();
          logDebug_ACU(`[表格重建] 正序叠加 ${pendingDeltas.length} 个 delta 楼层到 base 上`);

          for (const { index: deltaIndex, tagData: deltaTagData } of pendingDeltas) {
              const incrementalData = deltaTagData.incrementalData || {};
              for (const [sheetKey, delta] of Object.entries(incrementalData)) {
                  if (!mergedData[sheetKey]) {
                      logWarn_ACU(`[表格重建] delta 楼层 #${deltaIndex} 引用了 sheetKey=${sheetKey}，但 base 中不存在该表，跳过`);
                      continue;
                  }
                  try {
                      mergedData[sheetKey] = applyTableDelta_ACU(mergedData[sheetKey], delta as any, sheetKey);
                      if (!independentTableStates_ACU[sheetKey]) {
                          independentTableStates_ACU[sheetKey] = {};
                      }
                      const currentAiFloor = countAiFloors_ACU(chat.slice(0, deltaIndex + 1));
                      independentTableStates_ACU[sheetKey].lastUpdatedAiFloor = currentAiFloor;
                  } catch (e) {
                      logError_ACU(`[表格重建] 应用 delta 失败: sheetKey=${sheetKey}, 楼层=#${deltaIndex}`, e);
                  }
              }
          }
      }


      const foundCount = Object.keys(foundSheets).length;
      logDebug_ACU(`[Merge] Found ${foundCount} tables for tag [${currentIsolationKey || '无标签'}] from chat history.`);

      if (foundCount <= 0) {
          if (hasSheetGuide) {
              const base = materializeDataFromSheetGuide_ACU(sheetGuideData, { includeSeedRows: false });
              const orderedKeys = getSortedSheetKeys_ACU(base);
              return migrateContentNullToRowId(reorderDataBySheetKeys_ACU(base, orderedKeys));
          }
          return null;
      }

      Object.keys(mergedData).forEach(k => {
          if (!k.startsWith('sheet_')) return;
          const sheet = mergedData[k];
          const uc = (sheet && typeof sheet === 'object') ? sheet.updateConfig : null;
          if (!uc || typeof uc !== 'object') return;
          if (uc.uiSentinel === -1) return;
          for (const field of ['contextDepth', 'updateFrequency', 'batchSize', 'skipFloors']) {
              if (Object.prototype.hasOwnProperty.call(uc, field) && uc[field] === 0) {
                  uc[field] = -1;
              }
          }
          uc.uiSentinel = -1;
      });

      {
          const autoMergedRepaired = repairLegacyAutoMergedRowTails_ACU(mergedData);
          if (autoMergedRepaired.length > 0) {
              logDebug_ACU(`[数据修复] (legacy) 已移除历史 auto_merged 越界尾列：${autoMergedRepaired.join('、')}`);
          }
          const orphanRepair = repairLegacyOrphanIdentityColumn_ACU(mergedData);
          if (orphanRepair.changedSheetKeys.length > 0) {
              logWarn_ACU(`[数据修复] (legacy) 已复位孤儿身份列错位（列对齐已恢复，数据无损）：${orphanRepair.changedSheetKeys.join('、')}`);
          }
          orphanRepair.warnings.forEach(warning => logWarn_ACU(warning));
      }

      if (hasSheetGuide) {
          const guideMergeResult = mergeSheetGuideStructureIntoData_ACU(mergedData, sheetGuideData);
          mergedData = guideMergeResult.data;
          lastMergeQuarantinedSheetKeys = guideMergeResult.quarantinedSheetKeys;
          lastMergeWarnings = guideMergeResult.warnings;
      }

      const orderedKeys = getSortedSheetKeys_ACU(mergedData);
      mergedData = reorderDataBySheetKeys_ACU(mergedData, orderedKeys);
      return migrateContentNullToRowId(mergedData);
  }

  let lastMergeQuarantinedSheetKeys: string[] = [];
  let lastMergeWarnings: string[] = [];

  export function consumeLastMergeQuarantinedSheetKeys_ACU(): string[] {
      const keys = lastMergeQuarantinedSheetKeys;
      lastMergeQuarantinedSheetKeys = [];
      return keys;
  }

  export function consumeLastMergeWarnings_ACU(): string[] {
      const warnings = lastMergeWarnings;
      lastMergeWarnings = [];
      return warnings;
  }

  let lastMergeSourceInventory: Map<string, string> = new Map();

  function registerMergeSourceSheets_ACU(data: Record<string, any> | null | undefined): void {
      if (!data || typeof data !== 'object') return;
      Object.keys(data).forEach(sheetKey => {
          if (!sheetKey.startsWith('sheet_')) return;
          const sheet = data[sheetKey];
          if (!sheet || typeof sheet !== 'object' || !sheetHasRealRows_ACU(sheet)) return;
          const name = canonicalizeDisplayName_ACU(sheet.name);
          if (!lastMergeSourceInventory.has(sheetKey) || (name && !lastMergeSourceInventory.get(sheetKey))) {
              lastMergeSourceInventory.set(sheetKey, name);
          }
      });
  }

  function registerMergeSourceDeltaKeys_ACU(incrementalData: Record<string, any> | null | undefined): void {
      if (!incrementalData || typeof incrementalData !== 'object') return;
      Object.keys(incrementalData).forEach(sheetKey => {
          if (!sheetKey.startsWith('sheet_') || !incrementalData[sheetKey]) return;
          if (!lastMergeSourceInventory.has(sheetKey)) lastMergeSourceInventory.set(sheetKey, '');
      });
  }

  export function consumeLastMergeSourceInventory_ACU(): Map<string, string> {
      const inventory = lastMergeSourceInventory;
      lastMergeSourceInventory = new Map();
      return inventory;
  }


  export async function mergeAllIndependentTables_ACU(options: { yieldBudgetMs?: number; signal?: AbortSignal | null } = {}) {
      const chat = getChatArray_ACU();
      if (!chat || chat.length === 0) {
          logDebug_ACU('Cannot merge data: Chat history is empty.');
          return null;
      }

      const currentIsolationKey = getCurrentIsolationKey_ACU();
      const strategy = resolveTableStorageStrategy_ACU(chat, currentIsolationKey, {
          enabled: settings_ACU.dataIsolationEnabled,
          code: settings_ACU.dataIsolationCode,
      });

      if (strategy.mode === 'v2') {
          const yieldBudgetMs = Number(options.yieldBudgetMs) > 0 ? Number(options.yieldBudgetMs) : 0;
          const replaySignal = options.signal || null;
          let mergedData = await loadTableStateFromFramesV2_ACU(chat, currentIsolationKey, {
              allowTemporaryTemplateBaseline: true,
              ...(yieldBudgetMs > 0
                  ? {
                      updateRuntimeState: false as const,
                      yieldBudgetMs,
                      ...(replaySignal ? { signal: replaySignal } : {}),
                  }
                  : {}),
          }) as Record<string, any> | null;
        if (mergedData) {
            const repaired = repairLegacyAutoMergedRowTails_ACU(mergedData);
            if (repaired.length > 0) {
                logDebug_ACU(`[数据修复] 已移除历史 auto_merged 越界尾列：${repaired.join('、')}`);
            }
            const orphanRepair = repairLegacyOrphanIdentityColumn_ACU(mergedData);
            if (orphanRepair.changedSheetKeys.length > 0) {
                logWarn_ACU(`[数据修复] 已复位孤儿身份列错位（列对齐已恢复，数据无损）：${orphanRepair.changedSheetKeys.join('、')}`);
            }
            orphanRepair.warnings.forEach(warning => logWarn_ACU(warning));
        }
        const sheetGuideData = getChatSheetGuideDataForIsolationKey_ACU(currentIsolationKey);
          if (mergedData && hasUsableSheetGuide_ACU(sheetGuideData)) {
              const mergeResult = mergeSheetGuideStructureIntoData_ACU(mergedData, sheetGuideData, {
                  structuralAuthority: 'data',
              });
              lastMergeQuarantinedSheetKeys = mergeResult.quarantinedSheetKeys;
              lastMergeWarnings = mergeResult.warnings;
              const orderedKeys = getSortedSheetKeys_ACU(mergeResult.data);
              return migrateContentNullToRowId(reorderDataBySheetKeys_ACU(mergeResult.data, orderedKeys));
          }
          return migrateContentNullToRowId(mergedData);
      }

      if (strategy.mode === 'legacy-v1' && strategy.warning) {
          logWarn_ACU(`[TableStorage] ${strategy.warning}; reason=${strategy.reason}`);
      }

      if (strategy.mode === 'legacy-v1') {
          const mergedLegacyData = await mergeAllIndependentTablesLegacyV1_ACU();
          const sourceInventory = consumeLastMergeSourceInventory_ACU();
          try {
              const migrationResult = await migrateLegacyStorageToV2OnLoad_ACU({
                  data: mergedLegacyData,
                  isolationKey: currentIsolationKey,
                  isolationConfig: {
                      enabled: settings_ACU.dataIsolationEnabled,
                      code: settings_ACU.dataIsolationCode,
                  },
                  skipUpdateFloors: settings_ACU.skipUpdateFloors,
                  sourceInventory,
              });
              if (!migrationResult.migrated) {
                  throw new Error(`旧存储迁移到 V2 失败: ${migrationResult.error || '未执行迁移'}`);
              }
              if (!migrationResult.data) {
                  throw new Error('旧存储迁移到 V2 失败: 迁移成功结果缺少修复后的表格数据。');
              }
              const postStrategy = resolveTableStorageStrategy_ACU(chat, currentIsolationKey, {
                  enabled: settings_ACU.dataIsolationEnabled,
                  code: settings_ACU.dataIsolationCode,
              });
              if (postStrategy.mode !== 'v2') {
                  throw new Error(`旧存储迁移后二次校验失败：当前模式=${postStrategy.mode}${postStrategy.mode === 'legacy-v1' ? `，reason=${postStrategy.reason}` : ''}`);
              }
              return migrateContentNullToRowId(migrationResult.data);
          } catch (migrationError) {
              const message = migrationError instanceof Error ? migrationError.message : String(migrationError);
              logWarn_ACU(`[TableStorage] 旧存储迁移失败，已降级为直读旧格式（数据可用，写入前仍需完成迁移）：${message}`);
              return migrateContentNullToRowId(mergedLegacyData);
          }
      }

      return migrateContentNullToRowId(await mergeAllIndependentTablesLegacyV1_ACU());
  }


  export function formatJsonToReadable_ACU(jsonData: Record<string, any> | null) {
    if (!jsonData) return { readableText: "数据库为空。", importantPersonsTable: null as any, summaryTable: null as any, outlineTable: null as any };

    let readableText = '';
    let importantPersonsTable = null;
    let summaryTable = null;
    let outlineTable = null;

    const tableIndexes = getSortedSheetKeys_ACU(jsonData);
    
    tableIndexes.forEach((sheetKey: string, tableIndex: number) => {
        const table = jsonData[sheetKey];
        if (!table || !table.name || !table.content) return;

        switch (table.name.trim()) {
            case '重要人物表':
                importantPersonsTable = table;
                return;
            case '总结表':
                summaryTable = table;
                return;
            case '总体大纲':
                outlineTable = table;
                return;
        }

        if (table.exportConfig) {
            if (table.exportConfig.enabled) return;
            if (table.exportConfig.injectIntoWorldbook === false) return;
        }
        
        const sqlInjectionTemplate = isSqliteMode() && typeof table.exportConfig?.sqlInjectionTemplate === 'string'
            ? table.exportConfig.sqlInjectionTemplate.trim()
            : '';
        if (sqlInjectionTemplate) {
            readableText += `${sqlInjectionTemplate}\n\n`;
            return;
        }

        readableText += `# ${table.name}\n\n`;
        const visibleColumns = getSheetColumnProjection_ACU(table).visibleColumns.filter(column => column.sourceIndex > 0);
        const headers = visibleColumns.map(column => column.header);
        if (headers.length > 0) {
            readableText += `| ${headers.join(' | ')} |\n`;
            readableText += `|${headers.map(() => '---').join('|')}|\n`;
        }
        
        const rows = table.content.slice(1);
        if (rows.length > 0) {
            rows.forEach((row: any[]) => {
                const rowData = visibleColumns.map(column => row[column.sourceIndex]);
                readableText += `| ${rowData.join(' | ')} |\n`;
            });
        }
        readableText += '\n';
    });
    
    return { readableText, importantPersonsTable, summaryTable, outlineTable };
  }

  export const GREETING_LOCAL_BASE_STATE_MARKER_ACU = 'ACU_TEMPLATE_BASE_STATE_LOCAL_V1';

  export function isNewChatGreetingStage_ACU(chat: any[]) {
      if (!Array.isArray(chat) || chat.length === 0) return false;
      const hasAnyUserMessage = chat.some(m => m && m.is_user);
      if (hasAnyUserMessage) return false;
      const firstAiIndex = chat.findIndex(isAiFloor_ACU);
      return firstAiIndex !== -1;
  }

  export function isSingleAiNoUserChat_ACU(chat: any[]) {
      if (!Array.isArray(chat) || chat.length === 0) return false;
      const userCount = chat.filter(m => m && m.is_user).length;
      const aiCount = countAiFloors_ACU(chat);
      return userCount === 0 && aiCount === 1;
  }

  function messageHasTableDataForCurrentIsolation_ACU(message: any, isolationKey: string) {
      try {
          if (!message || message.is_user) return false;
          const tagData = readIsolatedTagData_ACU(message, isolationKey);
          if (isV2TagData_ACU(tagData) && (tagData.storageFrame.checkpoint?.kind === 'full' || (tagData.storageFrame.logEntries || []).length > 0)) return true;
          if (tagData?.independentData && Object.keys(tagData.independentData).some(k => k.startsWith('sheet_'))) return true;
          if (isLegacyMatchForIsolation_ACU(message, { enabled: settings_ACU.dataIsolationEnabled, code: settings_ACU.dataIsolationCode })) {
              const legacyIndependent = readLegacyIndependentData_ACU(message);
              if (legacyIndependent && Object.keys(legacyIndependent).some(k => k.startsWith('sheet_'))) return true;
              const legacyStandard = readLegacyStandardData_ACU(message);
              if (legacyStandard && Object.keys(legacyStandard).some(k => k.startsWith('sheet_'))) return true;
              const legacySummary = readLegacySummaryData_ACU(message);
              if (legacySummary && Object.keys(legacySummary).some(k => k.startsWith('sheet_'))) return true;
          }
      } catch (_) {}
      return false;
  }

  function shouldCreateInitialSeedCheckpoint_ACU(chat: any[], { allowPendingFirstUserMessage = false } = {}) {
      if (!Array.isArray(chat) || chat.length === 0) return false;
      const userCount = chat.filter(m => m && m.is_user).length;
      if (userCount !== 1 && !(allowPendingFirstUserMessage && userCount === 0)) return false;
      const isolationKey = getCurrentIsolationKey_ACU();
      return !chat.some(message => messageHasTableDataForCurrentIsolation_ACU(message, isolationKey));
  }

  function normalizeInitialCheckpointV2Source_ACU(source: string) {
      if (source === 'game_init' || source === 'import') return 'import';
      return 'system';
  }

  export function shouldSuppressWorldbookInjection_ACU() {
      return false;
  }

  export function maybeLiftWorldbookSuppression_ACU() {
      if (!suppressWorldbookInjectionInGreeting_ACU) return;
      const chat = getChatArray_ACU();
      if (!Array.isArray(chat)) return;
      const hasAnyUserMessage = chat.some(m => m && m.is_user);
      if (hasAnyUserMessage) {
          _set_suppressWorldbookInjectionInGreeting_ACU(false);
          logDebug_ACU('[Worldbook] Greeting-stage suppression lifted (user message detected).');
      }
  }

  export function buildTemplateBaseStateDataForLocalStorage_ACU(templateObj: Record<string, any> | null) {
      if (!templateObj || typeof templateObj !== 'object') return null;
      const out: Record<string, any> = { mate: { type: 'chatSheets', version: 1 } };
      const sheetKeys = Object.keys(templateObj).filter(k => k.startsWith('sheet_'));
      if (sheetKeys.length === 0) return null;
      sheetKeys.forEach(k => {
          const sheet = JSON.parse(JSON.stringify(templateObj[k]));
          if (Array.isArray(sheet?.content)) {
              if (sheet.content.length > 0 && (!Array.isArray(sheet.content[0]) || sheet.content[0][0] !== 'row_id')) {
                  throw new Error(`初始模板 Sheet「${k}」缺少 row_id 表头，拒绝写入 checkpoint。`);
              }
              if (sheet.content.slice(1).some((row: unknown) => !Array.isArray(row))) {
                  throw new Error(`初始模板 Sheet「${k}」包含非数组数据行，拒绝伪造 row_id。`);
              }
              sheet.content = ensureStableRowIdsForSheetContent_ACU(sheet.content);
          }
          out[k] = sheet;
      });
      return out;
  }

  async function writeInitialTemplateCheckpoint_ACU(templateObj: Record<string, any>, {
      reason = 'initial_seed_checkpoint',
      presetName = '',
      source = '',
      registerPreset = false,
      force = false,
      cleanupWorldbook = true,
  } = {}) {
      const chat = getChatArray_ACU();
      if (!chat || !Array.isArray(chat) || chat.length === 0) {
          logWarn_ACU('[InitialCheckpoint] 聊天记录为空，无法写入初始化数据');
          return false;
      }

      const isolationKey = getCurrentIsolationKey_ACU();
      const preStrategy = resolveTableStorageStrategy_ACU(chat, isolationKey, {
          enabled: settings_ACU.dataIsolationEnabled,
          code: settings_ACU.dataIsolationCode,
      });
      if (preStrategy.mode === 'legacy-v1') {
          logWarn_ACU(`[InitialCheckpoint] 检测到旧存储，禁止写入 init checkpoint，等待迁移流程处理。reason=${preStrategy.reason}`);
          return false;
      }

      const firstAiIndex = chat.findIndex(isAiFloor_ACU);
      if (firstAiIndex === -1) {
          logWarn_ACU('[InitialCheckpoint] 找不到第一楼AI消息');
          return false;
      }
      const firstMsg = chat[firstAiIndex];
      if (!force && firstMsg._acu_local_template_base_state_seeded === GREETING_LOCAL_BASE_STATE_MARKER_ACU) return false;

      const sheetKeys = Object.keys(templateObj || {}).filter(k => k.startsWith('sheet_'));
      if (sheetKeys.length === 0) {
          logWarn_ACU('[InitialCheckpoint] 模板中没有表格数据');
          return false;
      }
      ensureSheetOrderNumbers_ACU(templateObj, { baseOrderKeys: sheetKeys, forceRebuild: false });

      const templateSnapshot = sanitizeTemplateSnapshotForChat_ACU(templateObj);
      const normalizedPresetName = deriveTemplatePresetNameForImport_ACU({ presetName });
      const normalizedSource = source || reason;
      if (registerPreset && normalizedPresetName && templateSnapshot?.templateStr) {
          try {
              const savePresetOk = upsertTemplatePreset_ACU(normalizedPresetName, templateSnapshot.templateStr);
              if (!savePresetOk) {
                  logWarn_ACU(`[TemplateScope] 保存模板预设失败：${normalizedPresetName}`);
              }
          } catch (e) {
              logWarn_ACU('[TemplateScope] 保存模板预设失败:', e);
          }
      }

      const baseData = buildTemplateBaseStateDataForLocalStorage_ACU(templateObj);
      if (!baseData) return false;

      const guideData = buildChatSheetGuideDataFromTemplateObj_ACU(templateObj, { stripSeedRows: false });
      if (guideData) {
          const guideUpdated = setChatSheetGuideDataForIsolationKey_ACU(isolationKey, guideData, {
              reason,
              syncTemplateScope: true,
              templateSource: templateSnapshot?.templateStr || templateObj,
              presetName: normalizedPresetName,
              source: normalizedSource,
          });
          if (!guideUpdated) {
              logWarn_ACU('[InitialCheckpoint] 初始化模板 scope 同步失败，已中止 checkpoint 写入。');
              return false;
          }
          applyTemplateScopeForCurrentChat_ACU();
      }

      const strategy = resolveTableStorageStrategy_ACU(chat, isolationKey, {
          enabled: settings_ACU.dataIsolationEnabled,
          code: settings_ACU.dataIsolationCode,
      });

      if (strategy.mode === 'legacy-v1') {
          logWarn_ACU(`[InitialCheckpoint] 检测到旧存储（strategy.mode=legacy-v1），拒绝写入 init checkpoint。reason=${strategy.reason}`);
          return false;
      } else {
          const saveResult = await runTableWriteTransaction_ACU({
              source: normalizeInitialCheckpointV2Source_ACU(normalizedSource),
              reason: 'initial_checkpoint_v2',
              isolationKey,
              writeSet: [{ kind: 'all' }],
              initialData: baseData as any,
          }, async (transactionContext) => persistTableMutationLogV2_ACU({
              targetMessageIndex: firstAiIndex,
              source: normalizeInitialCheckpointV2Source_ACU(normalizedSource),
              afterData: baseData as any,
              filledSheetKeys: [],
              candidateChangedSheetKeys: [],
              groupKeys: [],
              forceCheckpoint: true,
              checkpointReason: 'init',
              isolationKey,
              transactionContext,
          }));
          if (!saveResult.saved) {
              logWarn_ACU(`[InitialCheckpoint] V2 checkpoint 写入失败：${saveResult.error || 'unknown error'}`);
              return false;
          }
      }

      firstMsg._acu_local_template_base_state_seeded = GREETING_LOCAL_BASE_STATE_MARKER_ACU;
      _set_suppressWorldbookInjectionInGreeting_ACU(false);

      if (cleanupWorldbook) {
          try {
              await deleteAllGeneratedEntries_ACU();
              logDebug_ACU(`[InitialCheckpoint] Deleted generated entries before first real reply. reason=${reason}`);
          } catch (e) {
              logWarn_ACU('[InitialCheckpoint] Cleanup before first real reply failed:', e);
          }
      }

      _set_currentJsonTableData_ACU(reorderDataBySheetKeys_ACU(JSON.parse(JSON.stringify(baseData)), getSortedSheetKeys_ACU(baseData)));
      logDebug_ACU(`[InitialCheckpoint] 初始化 checkpoint 已写入。reason=${reason}, messageIndex=${firstAiIndex}, sheetCount=${sheetKeys.length}`);
      return { success: true, messageIndex: firstAiIndex, sheetCount: sheetKeys.length };
  }

  export async function ensureInitialSeedCheckpoint_ACU({ reason = 'initial_seed_checkpoint', allowPendingFirstUserMessage = false } = {}) {
      try {
          const chat = getChatArray_ACU();
          if (!shouldCreateInitialSeedCheckpoint_ACU(chat, { allowPendingFirstUserMessage })) return false;

          const templateObj = parseTableTemplateJson_ACU({ stripSeedRows: false });
          if (!templateObj) return false;

          const result = await writeInitialTemplateCheckpoint_ACU(templateObj, {
              reason,
              source: reason,
              registerPreset: false,
              force: false,
              cleanupWorldbook: true,
          });
          if (result && typeof result === 'object' && result.success) {
              return { success: true, messageIndex: result.messageIndex };
          }
          return result;
      } catch (e) {
          logWarn_ACU('[InitialSeed] Failed to persist initial seed checkpoint:', e);
          return { success: false };
      }
  }

  export async function seedGreetingLocalDataFromTemplate_ACU() {
      return ensureInitialSeedCheckpoint_ACU({ reason: 'legacy_seed_greeting_alias' });
  }

  export async function fillFirstLayerWithTemplateData_ACU(templateObj: Record<string, any>, { reason = 'game_init', presetName = '', source = 'game_init', registerPreset = true } = {}) {
      try {
          return await writeInitialTemplateCheckpoint_ACU(templateObj, {
              reason,
              presetName,
              source,
              registerPreset,
              force: true,
              cleanupWorldbook: true,
          });
      } catch (e) {
          logError_ACU('[FillFirstLayer] 填充第一楼数据失败:', e);
          return { success: false };
      }
  }

  export function parseReadableToJson_ACU(text: string) {
    if (!currentJsonTableData_ACU) {
        logError_ACU("Parsing failed: currentJsonTableData_ACU is not available.");
        return null;
    }

    try {
        const newJsonData = JSON.parse(JSON.stringify(currentJsonTableData_ACU)); 
        const tablesText = text.trim().split('# ').slice(1);

        const parsedSheetContents: Record<string, any[][]> = {};

        for (const tableText of tablesText) {
            const lines = tableText.trim().split('\n');
            const tableName = lines[0].trim();
            
            const sheetKey = getSortedSheetKeys_ACU(newJsonData).find(k => newJsonData[k].name === tableName);
            if (!sheetKey) {
                logWarn_ACU(`Table "${tableName}" from text not found in current JSON structure. Skipping.`);
                continue;
            }

            const originalSheet = newJsonData[sheetKey];
            const originalHeaderRow = originalSheet.content[0];
            const newContent = [originalHeaderRow];
            const reservedRowIds = createStableRowIdReservation_ACU(originalSheet.content.slice(1));

            const dataLines = lines.filter(line => line.trim().startsWith('|') && !line.includes('---'));

            for (let i = 1; i < dataLines.length; i++) {
                const line = dataLines[i];
                const columns = line.split('|').slice(1, -1).map(c => c.trim());
                
                const newRow = [allocateStableRowId_ACU(reservedRowIds), ...columns];
                
                if (newRow.length < originalHeaderRow.length) {
                     while(newRow.length < originalHeaderRow.length) newRow.push('');
                } else if (newRow.length > originalHeaderRow.length) {
                    newRow.splice(originalHeaderRow.length);
                }
                newContent.push(newRow);
            }
            parsedSheetContents[sheetKey] = newContent;
        }

        for (const sheetKey in parsedSheetContents) {
            newJsonData[sheetKey].content = parsedSheetContents[sheetKey];
        }

        return newJsonData;

    } catch (error) {
        logError_ACU("Error parsing readable text back to JSON:", error);
        return null;
    }
  }

  export function getEffectiveAutoUpdateThreshold_ACU(calledFrom = 'system') {
    let threshold = Number(settings_ACU.autoUpdateThreshold);
    if (isNaN(threshold)) threshold = 3;

    
    return threshold;
  }

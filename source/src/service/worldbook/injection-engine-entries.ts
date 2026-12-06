/**
 * service/worldbook/injection-engine-entries.ts — 大纲表、总结表、重要人物表注入
 * 从 injection-engine.ts 拆出
 */
import {
  getCurrentWorldbookConfig_ACU
} from '../settings/settings-readers';
import {
  isWorldbookApiAvailable_ACU,
  getLorebookEntries_ACU,
  setLorebookEntries_ACU,
  createLorebookEntries_ACU,
  deleteLorebookEntries_ACU
} from '../../data/gateways/worldbook-gateway';
import {
  logDebug_ACU,
  logError_ACU,
  logWarn_ACU
} from '../../shared/utils';
import {
  getImportBatchPrefix_ACU
} from '../../shared/constants';
import {
  ensureExportConfigDefaults_ACU,
  normalizePlacementConfig_ACU,
  getFixedPlacementDefaultsForTable_ACU,
  applyPlacementToEntry_ACU,
  isEntryPlacementMatched_ACU
} from './injection-engine-config';
import {
  buildUsedOrderSet_ACU,
  allocOrder_ACU,
  allocConsecutiveOrderBlock_ACU,
  getEntryOrderNumber_ACU
} from './injection-engine-order';
import {
  getInjectionTargetLorebook_ACU,
  getIsolationPrefix_ACU
} from './injection-engine-state';
import {
  getSheetColumnProjection_ACU
} from '../../shared/ddl-utils';

import type { LorebookEntryBatch_ACU } from './lorebook-entry-batch';

function projectWorldbookTable_ACU(table: any): { headers: string[]; rows: any[][] } {
    const visibleColumns = getSheetColumnProjection_ACU(table).visibleColumns.filter(column => column.sourceIndex > 0);
    return {
        headers: visibleColumns.map(column => column.header),
        rows: table.content.slice(1).map((row: any[]) => visibleColumns.map(column => row[column.sourceIndex])),
    };
}

async function syncGeneratedTableEntries_ACU(
    bookName: string,
    currentEntries: Record<string, any>[],
    managedEntries: Record<string, any>[],
    desiredEntries: Record<string, any>[],
    batch?: LorebookEntryBatch_ACU,
): Promise<void> {
    const existingByComment = new Map<string, Record<string, any>>();
    const staleUids = new Set<number>();
    for (const entry of managedEntries) {
        if (entry.uid == null) continue;
        staleUids.add(entry.uid);
        if (!existingByComment.has(entry.comment)) existingByComment.set(entry.comment, entry);
    }
    const creates = desiredEntries.filter(desired => {
        const existing = existingByComment.get(desired.comment);
        const keys = existing?.keys ?? existing?.key;
        const typeMatches = existing?.type === desired.type || (existing?.type === 'selective' && desired.type === 'keyword');
        const defaultMatchOptions = ['scan_depth', 'case_sensitive', 'match_whole_words', 'use_group_scoring']
            .every(key => existing?.[key] == null || existing[key] === 'same_as_global');
        if (!existing || !typeMatches || !defaultMatchOptions || existing.content !== desired.content || existing.enabled !== desired.enabled
            || (existing.probability ?? 100) !== 100 || existing.filters?.length || existing.group
            || existing.automation_id || existing.exclude_recursion || existing.delay_until_recursion
            || existing.sticky || existing.cooldown || existing.delay
            || existing.prevent_recursion !== desired.prevent_recursion
            || existing.position == null || !isEntryPlacementMatched_ACU(existing, desired)
            || getEntryOrderNumber_ACU(existing) !== desired.order
            || !Array.isArray(keys) || keys.length !== desired.keys.length
            || keys.some((key, index) => key !== desired.keys[index])) return true;
        existingByComment.delete(desired.comment);
        staleUids.delete(existing.uid);
        return false;
    });
    if (batch) {
        batch.create(creates);
        batch.delete([...staleUids]);
        return;
    }
    if (creates.length > 0) {
        await createLorebookEntries_ACU(bookName, creates);
        // 旧条目保留到创建成功。只有刚创建且被宿主改过排序位置的条目需要补写。
        try {
            const currentUids = new Set(currentEntries.map(entry => entry.uid));
            const desiredByComment = new Map(creates.map(entry => [entry.comment, entry]));
            const latest = await getLorebookEntries_ACU(bookName);
            const updates: Record<string, any>[] = [];
            for (const entry of latest) {
                const desired = desiredByComment.get(entry.comment);
                if (!desired || entry.uid == null || currentUids.has(entry.uid)) continue;
                if (getEntryOrderNumber_ACU(entry) !== desired.order || !isEntryPlacementMatched_ACU(entry, desired)) {
                    updates.push(applyPlacementToEntry_ACU({ uid: entry.uid, order: desired.order }, desired));
                }
            }
            if (updates.length > 0) await setLorebookEntries_ACU(bookName, updates);
        } catch (error) {
            logWarn_ACU('[Worldbook] Failed to enforce generated table entry orders:', error);
        }
    }
    if (staleUids.size > 0) await deleteLorebookEntries_ACU(bookName, [...staleUids]);
}

  export function splitKeywordsByComma_ACU(text: string) {
      const raw = String(text || '').trim();
      if (!raw) return [];
      return raw.split(/[,，]/).map(k => k.trim()).filter(Boolean);
  }

  export async function updateOutlineTableEntry_ACU(outlineTable: any, isImport = false, targetLorebookOverride: string | null = null, batch?: LorebookEntryBatch_ACU) { // [外部导入] 添加 isImport 标志
    if (!batch && !isWorldbookApiAvailable_ACU()) return;
    const primaryLorebookName = targetLorebookOverride || await getInjectionTargetLorebook_ACU();
    if (!primaryLorebookName) {
        logWarn_ACU('Cannot update outline table entry: No injection target lorebook set.');
        return;
    }

    // [修改] 0TK 只控制 OutlineTable 条目；交火模式可独立运行，但不能接管"纪要索引"条目的 enabled 状态。
    const worldbookConfig = getCurrentWorldbookConfig_ACU();
    const zeroTkOccupyMode = worldbookConfig?.zeroTkOccupyMode === true;
    const summaryVectorIndexModeEnabled = worldbookConfig?.summaryVectorIndexModeEnabled === true;
    const outlineEntryEnabled = !zeroTkOccupyMode;
    const summaryIndexEntryEnabled = !zeroTkOccupyMode;

    const IMPORT_PREFIX = getImportBatchPrefix_ACU();
    // [修改] 加入隔离标识前缀
    const isoPrefix = getIsolationPrefix_ACU();
    const baseComment = isImport ? `${IMPORT_PREFIX}TavernDB-ACU-OutlineTable` : 'TavernDB-ACU-OutlineTable';
    const OUTLINE_COMMENT = isoPrefix + baseComment;
    // 只认当前隔离环境自己的纪要索引（与自定义导出创建时同名），不碰别的环境或外部导入的条目。
    const SUMMARY_INDEX_COMMENT = `${isoPrefix}TavernDB-ACU-CustomExport-纪要索引`;

    try {
        const allEntries = await (batch?.read() ?? getLorebookEntries_ACU(primaryLorebookName));
        const usedOrders = buildUsedOrderSet_ACU(allEntries);
        const existingEntry = allEntries.find(e => e.comment === OUTLINE_COMMENT);

        // If no outline table data, delete the entry if it exists
        if (!outlineTable || outlineTable.content.length < 2) {
            if (existingEntry) {
                if (batch) batch.delete([existingEntry.uid]);
                else await deleteLorebookEntries_ACU(primaryLorebookName, [existingEntry.uid]);
                logDebug_ACU('Deleted outline table entry as there is no data.');
            }
            // [修复] 即使没有outlineTable数据，也要同步更新"纪要索引"条目的enabled状态。
            // 0TK 持续控制该条目是否启用；交火模式不应把它重新打开。
            try {
                const existingIndexEntry = allEntries.find(e => e.comment === SUMMARY_INDEX_COMMENT);
                if (existingIndexEntry) {
                    if (existingIndexEntry.enabled !== summaryIndexEntryEnabled) {
                        const patch = { uid: existingIndexEntry.uid, enabled: summaryIndexEntryEnabled };
                        if (batch) batch.set([patch]);
                        else await setLorebookEntries_ACU(primaryLorebookName, [patch]);
                        logDebug_ACU(`Successfully updated 纪要索引 entry (no outline data). enabled=${summaryIndexEntryEnabled}`);
                    }
                }
            } catch (indexError) {
                if (batch) throw indexError;
                logWarn_ACU('Failed to update 纪要索引 entry enabled state (no outline data):', indexError);
            }
            return;
        }

        // Format the entire table as markdown
        const { headers, rows } = projectWorldbookTable_ACU(outlineTable);
        let content = `# ${outlineTable.name}\n\n`;
        if (headers.length > 0) {
            content += `| ${headers.join(' | ')} |\n`;
            content += `|${headers.map(() => '---').join('|')}|\n`;
        }
        rows.forEach((row: any) => {
            content += `| ${row.join(' | ')} |\n`;
        });

        const finalContent = `<剧情大纲编码索引>\n\n${content.trim()}\n\n</剧情大纲编码索引>`;
        const outlineCfg = ensureExportConfigDefaults_ACU(outlineTable?.exportConfig, outlineTable?.name || '总体大纲');
        const outlineFixedPlacement = normalizePlacementConfig_ACU(
            outlineCfg.fixedEntryPlacement,
            getFixedPlacementDefaultsForTable_ACU(outlineTable?.name || '总体大纲').entry
        );

        if (existingEntry) {
            const needsUpdate =
                existingEntry.content !== finalContent ||
                existingEntry.enabled !== outlineEntryEnabled ||
                existingEntry.type !== 'constant' ||
                existingEntry.prevent_recursion !== true ||
                !isEntryPlacementMatched_ACU(existingEntry, outlineFixedPlacement);

            if (needsUpdate) {
                const updatedEntry = applyPlacementToEntry_ACU({
                    uid: existingEntry.uid,
                    content: finalContent,
                    enabled: outlineEntryEnabled,
                    type: 'constant',
                    prevent_recursion: true,
                }, outlineFixedPlacement);
                if (batch) batch.set([updatedEntry]);
                else await setLorebookEntries_ACU(primaryLorebookName, [updatedEntry]);
                logDebug_ACU(`Successfully updated the outline table lorebook entry. enabled=${outlineEntryEnabled} (0TK占用模式=${zeroTkOccupyMode})`);
            } else {
                logDebug_ACU('Outline table lorebook entry is already up-to-date.');
            }
        } else {
            const newEntry = applyPlacementToEntry_ACU({
                comment: OUTLINE_COMMENT,
                content: finalContent,
                keys: [OUTLINE_COMMENT + '-Key'],
                enabled: outlineEntryEnabled,
                type: 'constant',
                // [优化] order(插入深度) 避免与任何现有条目重复
                order: allocOrder_ACU(usedOrders, outlineFixedPlacement.order, 1, 99999),
                prevent_recursion: true,
            }, outlineFixedPlacement);
            if (batch) batch.create([newEntry]);
            else await createLorebookEntries_ACU(primaryLorebookName, [newEntry]);
            logDebug_ACU(`Outline table lorebook entry not found. Created a new one. enabled=${outlineEntryEnabled} (0TK占用模式=${zeroTkOccupyMode})`);
        }

        // [新增] 同步更新"纪要索引"条目的enabled状态。
        // 0TK 持续控制该条目是否启用；交火模式不应把它重新打开。
        try {
            const existingIndexEntry = allEntries.find(e => e.comment === SUMMARY_INDEX_COMMENT);
            if (existingIndexEntry) {
                if (existingIndexEntry.enabled !== summaryIndexEntryEnabled) {
                    const patch = { uid: existingIndexEntry.uid, enabled: summaryIndexEntryEnabled };
                    if (batch) batch.set([patch]);
                    else await setLorebookEntries_ACU(primaryLorebookName, [patch]);
                    logDebug_ACU(`Successfully updated 纪要索引 entry. enabled=${summaryIndexEntryEnabled}`);
                }
            }
        } catch (indexError) {
            if (batch) throw indexError;
            logWarn_ACU('Failed to update 纪要索引 entry enabled state:', indexError);
        }
    } catch(error) {
        if (batch) throw error;
        logError_ACU('Failed to update outline table lorebook entry:', error);
    }
  }

  export async function updateSummaryTableEntries_ACU(summaryTable: any, isImport = false, targetLorebookOverride: string | null = null, batch?: LorebookEntryBatch_ACU) { // [外部导入] 添加 isImport 标志
    if (!batch && !isWorldbookApiAvailable_ACU()) return;
    const primaryLorebookName = targetLorebookOverride || await getInjectionTargetLorebook_ACU();
    if (!primaryLorebookName) {
        logWarn_ACU('Cannot update summary entries: No injection target lorebook set.');
        return;
    }

    const IMPORT_PREFIX = getImportBatchPrefix_ACU();
    // [修改] 加入隔离标识前缀
    const isoPrefix = getIsolationPrefix_ACU();
    const baseSummaryPrefix = isImport ? `${IMPORT_PREFIX}总结条目` : '总结条目';
    const SUMMARY_ENTRY_PREFIX = isoPrefix + baseSummaryPrefix;
    // 旧版兼容前缀也要加上隔离判断
    const baseSmallSummaryPrefix = isImport ? `${IMPORT_PREFIX}小总结条目` : '小总结条目';
    const SMALL_SUMMARY_PREFIX = isoPrefix + baseSmallSummaryPrefix;

    try {
        const allEntries = await (batch?.read() ?? getLorebookEntries_ACU(primaryLorebookName));
        const managedEntries = isImport ? [] : allEntries.filter(entry => entry.comment
            && (entry.comment.startsWith(SUMMARY_ENTRY_PREFIX) || entry.comment.startsWith(SMALL_SUMMARY_PREFIX)));
        const projectedSummary = summaryTable?.content?.length > 0 ? projectWorldbookTable_ACU(summaryTable) : { headers: [], rows: [] };
        const summaryRows = projectedSummary.rows;
        if (summaryRows.length === 0) {
            await syncGeneratedTableEntries_ACU(primaryLorebookName, allEntries, managedEntries, [], batch);
            logDebug_ACU('No summary rows to create entries for.');
            return;
        }

        const summaryCfg = ensureExportConfigDefaults_ACU(summaryTable?.exportConfig, summaryTable?.name || '总结表');
        const summaryFixedPlacement = normalizePlacementConfig_ACU(
            summaryCfg.fixedEntryPlacement,
            getFixedPlacementDefaultsForTable_ACU(summaryTable?.name || '总结表').entry
        );
        const headers = projectedSummary.headers;
        const keywordColumnIndex = headers.indexOf('编码索引');
        if (keywordColumnIndex === -1) {
            const message = 'Cannot find "编码索引" column in 总结表. Cannot process summary entries.';
            logError_ACU(message, { table: summaryTable?.name || '总结表', lorebook: primaryLorebookName, isolationPrefix: isoPrefix });
            throw new Error(message);
        }

        const entriesToCreate: any[] = [];
        // [优化] 总结表"按表占深度"：所有总结行共用同一个 order(深度)，避免 N 行占 N 个深度
        // 注意：MemoryStart / MemoryEnd 的"3深度成组"会在 updateReadableLorebookEntry_ACU 中统一对齐并保证连续
        const managedEntrySet = new Set(managedEntries);
        const usedOrders = buildUsedOrderSet_ACU(allEntries.filter(entry => !managedEntrySet.has(entry)));
        const existingOrder = getEntryOrderNumber_ACU(managedEntries[0]);
        const sharedSummaryDataOrder = existingOrder !== null && !usedOrders.has(existingOrder)
            && managedEntries.every(entry => getEntryOrderNumber_ACU(entry) === existingOrder)
            ? existingOrder : allocOrder_ACU(usedOrders, summaryFixedPlacement.order, 1, 99999);
        
        summaryRows.forEach((row: any, i: number) => {
            const keywordsRaw = row[keywordColumnIndex];
            if (!keywordsRaw) return; // Skip if no keywords

            const keywords = splitKeywordsByComma_ACU(keywordsRaw);
            if (keywords.length === 0) return;

            // 行条目只包含行数据，不包含表头
            const content = `| ${row.join(' | ')} |\n`;
            const newEntryData = applyPlacementToEntry_ACU({
                comment: `${SUMMARY_ENTRY_PREFIX}${i + 1}`,
                content: content,
                keys: keywords,
                enabled: true,
                type: 'keyword', // Green light entry
                // [优化] 同表所有行条目共用同一深度
                order: sharedSummaryDataOrder,
                prevent_recursion: true
            }, summaryFixedPlacement);
            entriesToCreate.push(newEntryData);
        });
        
        await syncGeneratedTableEntries_ACU(primaryLorebookName, allEntries, managedEntries, entriesToCreate, batch);

    } catch(error) {
        logError_ACU('Failed to update summary lorebook entries:', error);
        throw error;
    }
  }

  export async function updateImportantPersonsRelatedEntries_ACU(importantPersonsTable: any, isImport = false, targetLorebookOverride: string | null = null, batch?: LorebookEntryBatch_ACU) { // [外部导入] 添加 isImport 标志
    if (!batch && !isWorldbookApiAvailable_ACU()) return;
    const primaryLorebookName = targetLorebookOverride || await getInjectionTargetLorebook_ACU();
    if (!primaryLorebookName) {
        logWarn_ACU('Cannot update important persons entries: No injection target lorebook set.');
        return;
    }

    const IMPORT_PREFIX = getImportBatchPrefix_ACU();
    // [修改] 加入隔离标识前缀
    const isoPrefix = getIsolationPrefix_ACU();
    const basePersonEntryPrefix = isImport ? `${IMPORT_PREFIX}重要人物条目` : '重要人物条目';
    const PERSON_ENTRY_PREFIX = isoPrefix + basePersonEntryPrefix;
    const basePersonIndexComment = isImport ? `${IMPORT_PREFIX}TavernDB-ACU-ImportantPersonsIndex` : 'TavernDB-ACU-ImportantPersonsIndex';
    const PERSON_INDEX_COMMENT = isoPrefix + basePersonIndexComment;
    const PERSONS_HEADER_COMMENT = isoPrefix + 'TavernDB-ACU-PersonsHeader';
    const personsCfg = ensureExportConfigDefaults_ACU(importantPersonsTable?.exportConfig, importantPersonsTable?.name || '重要人物表');
    const personsEntryPlacement = normalizePlacementConfig_ACU(
        personsCfg.fixedEntryPlacement,
        getFixedPlacementDefaultsForTable_ACU(importantPersonsTable?.name || '重要人物表').entry
    );
    const personsIndexPlacement = normalizePlacementConfig_ACU(
        personsCfg.fixedIndexPlacement,
        getFixedPlacementDefaultsForTable_ACU(importantPersonsTable?.name || '重要人物表').index
    );

    try {
        const allEntries = await (batch?.read() ?? getLorebookEntries_ACU(primaryLorebookName));
        const managedEntries = isImport ? [] : allEntries.filter(entry => entry.comment
            && (entry.comment.startsWith(PERSON_ENTRY_PREFIX) || entry.comment === PERSON_INDEX_COMMENT || entry.comment === PERSONS_HEADER_COMMENT));
        const projectedPersons = importantPersonsTable?.content?.length > 0 ? projectWorldbookTable_ACU(importantPersonsTable) : { headers: [], rows: [] };
        const personRows = projectedPersons.rows;
        if (personRows.length === 0) {
            await syncGeneratedTableEntries_ACU(primaryLorebookName, allEntries, managedEntries, [], batch);
            logDebug_ACU('No important persons to create entries for.');
            return;
        }

        const headers = projectedPersons.headers;
        const nameColumnIndex = headers.indexOf('姓名') !== -1 ? headers.indexOf('姓名') : headers.indexOf('角色名');
        if (nameColumnIndex === -1) {
            const message = 'Cannot find "姓名" or "角色名" column in 重要人物表. Cannot process person entries.';
            logError_ACU(message, { table: importantPersonsTable?.name || '重要人物表', lorebook: primaryLorebookName, isolationPrefix: isoPrefix });
            throw new Error(message);
        }

        const personEntriesToCreate: any[] = [];
        const personNames: string[] = [];

        // 2.1 准备要创建的人物条目
        const buildPersonNameKeywords_ACU = (rawName: string) => {
            const raw = String(rawName || '').trim();
            if (!raw) return [];
            const baseParts = splitKeywordsByComma_ACU(raw);
            const parts = baseParts.length > 0 ? baseParts : [raw];
            const keys: string[] = [];
            parts.forEach(part => {
                if (!part) return;
                keys.push(part);
                const bracketMatch = part.match(/^([^（(]+)[（(]/);
                if (bracketMatch) {
                    const nameBeforeBracket = bracketMatch[1].trim();
                    if (nameBeforeBracket && nameBeforeBracket !== part) {
                        keys.push(nameBeforeBracket);
                    }
                }
            });
            return [...new Set(keys)];
        };

        personRows.forEach((row: any, i: number) => {
            const personName = row[nameColumnIndex];
            if (!personName) return;
            personNames.push(personName);

            // [优化] 生成关键词：英文逗号分割为多关键词；每个关键词保留括号前的部分
            const keys = buildPersonNameKeywords_ACU(personName);

            const content = `| ${row.join(' | ')} |`
            const newEntryData = applyPlacementToEntry_ACU({
                comment: `${PERSON_ENTRY_PREFIX}${i + 1}`,
                content: content,
                keys: keys,
                enabled: true,
                type: 'keyword',
                // [优化] order(插入深度) 避免与任何现有条目重复（人物条目按序分配）
                order: null,
                prevent_recursion: true
            }, personsEntryPlacement);
            personEntriesToCreate.push(newEntryData);
        });



        // 2.1.5 创建重要人物表表头条目
        const personsHeaderContent = `# ${importantPersonsTable.name}\n\n| ${headers.join(' | ')} |\n|${headers.map(() => '---').join('|')}|`;
        const personsHeaderEntryData = applyPlacementToEntry_ACU({
            // [修复] 外部导入时 PersonsHeader 也必须带外部导入前缀，避免被清理逻辑误删
            comment: isImport
                ? isoPrefix + `${IMPORT_PREFIX}TavernDB-ACU-PersonsHeader`
                : PERSONS_HEADER_COMMENT,
            content: personsHeaderContent,
            keys: [isoPrefix + (isImport ? `${IMPORT_PREFIX}TavernDB-ACU-PersonsHeader-Key` : 'TavernDB-ACU-PersonsHeader-Key')],
            enabled: true,
            type: 'constant',
            order: null,
            prevent_recursion: true
        }, personsEntryPlacement);
        personEntriesToCreate.unshift(personsHeaderEntryData);

        // 2.2 准备要创建的索引条目
        let indexContent = "# 以下是之前剧情中登场过的角色\n\n";
        indexContent += `| ${headers[nameColumnIndex]} |\n|---|\n` + personNames.map(name => `| ${name} |`).join('\n');
        // indexContent 已是纯文本，由 Wrapper 条目包裹

        const indexEntryData: Record<string, any> = {
            comment: PERSON_INDEX_COMMENT,
            content: indexContent,
            keys: [PERSON_INDEX_COMMENT + "-Key"],
            enabled: true,
            type: 'constant',
            order: null,
            prevent_recursion: true
        };
        
        // 3. 执行创建
        // [优化] 重要人物表 3-depth 成组对齐：
        // - PersonsHeader / 人物行条目 / PersonsIndex 只占用连续 3 个 order(深度)
        // - 人物行条目共用同一个深度（不再每人占一个深度）
        const managedEntrySet = new Set(managedEntries);
        const usedOrders = buildUsedOrderSet_ACU(allEntries.filter(entry => !managedEntrySet.has(entry)));
        const personsOrderBlockBase = allocConsecutiveOrderBlock_ACU(usedOrders, 3, Math.max(1, personsEntryPlacement.order - 1), 1, 99999);
        personEntriesToCreate[0].order = personsOrderBlockBase; // header
        for (let i = 1; i < personEntriesToCreate.length; i++) {
            personEntriesToCreate[i].order = personsOrderBlockBase + 1; // all persons share
        }
        indexEntryData.order = personsOrderBlockBase + 2; // index/footer
        const allCreates = [...personEntriesToCreate, applyPlacementToEntry_ACU(indexEntryData, personsIndexPlacement)];
        await syncGeneratedTableEntries_ACU(primaryLorebookName, allEntries, managedEntries, allCreates, batch);

    } catch(error) {
        logError_ACU('Failed to update important persons related lorebook entries:', error);
        throw error;
    }
  }

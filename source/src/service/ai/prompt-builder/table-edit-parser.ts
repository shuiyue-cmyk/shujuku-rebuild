/**
 * service/ai/prompt-builder/table-edit-parser.ts
 * AI 响应表格编辑解析 — <tableEdit> 块提取 + 指令解析 + 编辑应用
 * 从 prompt-builder.ts 拆出（L502-L1519）
 * JSON 清洗管线已提取到 json-sanitizer.ts
 */
import { currentJsonTableData_ACU, settings_ACU } from '../../runtime/state-manager';
import { ensureStableRowIdsForSeedRows_ACU, getEffectiveSeedRowsForSheet_ACU, getSortedSheetKeys_ACU } from '../../template/chat-scope';
import { isSummaryOrOutlineTable_ACU, logDebug_ACU, logError_ACU, logWarn_ACU } from '../../../shared/utils';
import { applySummaryIndexSequenceToTable_ACU, formatSummaryIndexCode_ACU, getSummaryIndexColumnIndex_ACU, getTableLocksForSheet_ACU, isSpecialIndexLockEnabled_ACU } from '../../runtime/helpers-remaining';
import { sanitizeJsonPipeline_ACU, coerceLooseRowObject_ACU } from './json-sanitizer';
import { isSqliteMode } from '../../table/storage-mode';
import { stripJsonCommentsPreservingStrings_ACU } from '../../../shared/json-helpers';
import { allocateStableRowId_ACU, createStableRowIdReservation_ACU } from '../../../shared/stable-row-id-allocator';

  /**
   * 只对 JSON 双引号字符串之外的结构文本做容错（R8-04）：字符串内的全角冒号、`\n` 转义、`'+'`
   * 都是单元格内容，必须原样交给 JSON.parse（`\n` 由它解码成真换行）。
   */
  function mapOutsideJsonStrings_ACU(text: string, mapOutside: (segment: string) => string): string {
    let result = '';
    let segmentStart = 0;
    let inString = false;
    for (let index = 0; index < text.length; index += 1) {
      const char = text[index];
      if (inString) {
        if (char === '\\') { index += 1; continue; }
        if (char === '"') {
          result += text.slice(segmentStart, index + 1);
          segmentStart = index + 1;
          inString = false;
        }
        continue;
      }
      if (char === '"' && text[index - 1] !== '\\') {
        result += mapOutside(text.slice(segmentStart, index));
        segmentStart = index;
        inString = true;
      }
    }
    const tail = text.slice(segmentStart);
    return result + (inString ? tail : mapOutside(tail));
  }

  function normalizeAiResponseForTableEditParsing_ACU(text: string) {
    if (typeof text !== 'string') return '';
    let cleaned = text.trim();
    cleaned = mapOutsideJsonStrings_ACU(cleaned, segment => segment.replace(/'\s*\+\s*'/g, ''));
    if (cleaned.startsWith("'") && cleaned.endsWith("'")) cleaned = cleaned.slice(1, -1);
    cleaned = cleaned.replace(/\\\\"/g, '\\"');
    cleaned = mapOutsideJsonStrings_ACU(cleaned, segment => segment.replace(/\\n/g, '\n').replace(/：/g, ':'));
    return cleaned;
  }

  /** 只剥整段协议外壳，保留指令内的引号、转义和用户文本。 */
  function unwrapTableEditContent_ACU(content: string): string {
    let text = content.trim();
    for (;;) {
      if (text.startsWith('<!--') && text.endsWith('-->') && text.length >= 7) {
        text = text.slice(4, -3).trim();
        continue;
      }
      const fence = text.match(/^```[\w-]*[^\S\r\n]*\r?\n(?:([\s\S]*?)\r?\n)?```$/);
      if (!fence) return text;
      text = (fence[1] ?? '').trim();
    }
  }

  export function extractCompleteTableEditBlock_ACU(response: string, lastPairOnly: boolean): string | null {
    let openEnd = -1;
    let lastPair: string | null = null;
    for (const tag of response.matchAll(/<\/?tableedit>/gi)) {
      if (tag[0][1] !== '/') {
        if (lastPairOnly || openEnd < 0) openEnd = tag.index + tag[0].length;
      } else if (openEnd >= 0) {
        lastPair = response.slice(openEnd, tag.index);
        if (!lastPairOnly) break;
        openEnd = -1;
      }
    }
    return lastPair === null ? null : unwrapTableEditContent_ACU(lastPair);
  }

  export function extractTableEditInner_ACU(text: string, options: any = {}) {
    const { allowNoTableEditTags = true, useLastPairOnly = (settings_ACU?.tableEditLastPairOnly !== false) } = options;
    const cleaned = normalizeAiResponseForTableEditParsing_ACU(text);
    if (!cleaned) return null;

    const inner = extractCompleteTableEditBlock_ACU(cleaned, useLastPairOnly);
    if (inner !== null) return { inner, cleaned, mode: useLastPairOnly ? 'full_last' : 'full' };

    const lowerCleaned = cleaned.toLowerCase();
    const openTag = '<tableedit>';
    const closeTag = '</tableedit>';
    const hasOpen = lowerCleaned.includes(openTag);
    const hasClose = lowerCleaned.includes(closeTag);
    const hasAnyTag = hasOpen || hasClose;

    const commentRe = /<!--([\s\S]*?)-->/g;
    const commentBlocks = [];
    let m;
    while ((m = commentRe.exec(cleaned)) !== null) {
      commentBlocks.push({
        start: m.index,
        end: commentRe.lastIndex,
        raw: m[0],
        content: m[1] || ''
      });
    }

    const hasCommands = (s: string) => /(insertRow|updateRow|deleteRow)\s*\(/.test(s);
    const candidates = commentBlocks.filter(b => hasCommands(b.content));
    if (!candidates.length) return null;

    let chosen = null;
    if (hasOpen && !hasClose) {
      const openIdx = useLastPairOnly ? lowerCleaned.lastIndexOf(openTag) : cleaned.search(/<tableEdit>/i);
      chosen = candidates.find(b => b.start > openIdx) || (useLastPairOnly ? candidates[candidates.length - 1] : candidates[0]);
    } else if (!hasOpen && hasClose) {
      const closeIdx = useLastPairOnly ? lowerCleaned.lastIndexOf(closeTag) : cleaned.search(/<\/tableEdit>/i);
      for (let i = candidates.length - 1; i >= 0; i--) {
        if (candidates[i].end < closeIdx) { chosen = candidates[i]; break; }
      }
      chosen = chosen || candidates[candidates.length - 1];
    } else if (hasAnyTag) {
      const lastOpenIdx = lowerCleaned.lastIndexOf(openTag);
      const lastCloseIdx = lowerCleaned.lastIndexOf(closeTag);
      const tagIdx = useLastPairOnly
        ? (lastCloseIdx !== -1 ? lastCloseIdx : lastOpenIdx)
        : (hasOpen ? cleaned.search(/<tableEdit>/i) : cleaned.search(/<\/tableEdit>/i));
      let bestDist = Infinity;
      candidates.forEach(b => {
        const dist = Math.min(Math.abs(b.start - tagIdx), Math.abs(b.end - tagIdx));
        if (dist < bestDist) { bestDist = dist; chosen = b; }
      });
    } else if (allowNoTableEditTags) {
      chosen = useLastPairOnly ? candidates[candidates.length - 1] : candidates[0];
    }

    if (!chosen) return null;
    return { inner: chosen.raw, cleaned, mode: 'comment_fallback', hasOpen, hasClose };
  }

  export function parseAndApplyTableEditsToData_ACU(aiResponse: string, tableData: any, updateMode = 'standard') {
    if (!tableData) {
        logError_ACU('Cannot apply edits, tableData is not loaded.');
        return false;
    }

    let responseForParsing = aiResponse;

    const extracted = extractTableEditInner_ACU(responseForParsing, { allowNoTableEditTags: true });
    if (!extracted) {
        // 无块 = 零操作提交语义（v9.1.5 行为，勿改回 model 重试）：返回布尔 true，
        // 编排层按 parseSuccess=true 走零修改提交（不烧 AI 重试，也不是 precondition 失败）；
        // logWarn 仅控制台观测。与「块存在但指令全被模式门过滤」的 precondition 分类
        // （success=false + appliedEdits=0 + failedEdits=0 → zeroOpRejection）是两个不同场景。
        logWarn_ACU('No recognizable table edit block found (missing <tableEdit> boundary and/or incomplete <!-- --> wrapper).');
        return true;
    }

    const editsString = unwrapTableEditContent_ACU(extracted.inner);
    if (!editsString) {
        // 空块与无块同语义：零操作提交（true），不烧 AI 重试；warn 级对齐无块路径（不假成功静默）。
        logWarn_ACU('Empty <tableEdit> block. No edits to apply.');
        return true;
    }

    // SQLite SQL 写入必须由 table-update-commit 公共提交模型执行；解析器不得直接改运行时 DB。
    if (isSqliteMode() && isSqlContent(editsString)) {
        const message = 'SQLite SQL tableEdit must be applied through table update commit model.';
        logError_ACU(`[SQL Mode] ${message}`);
        throw new Error(message);
    }
    
    // 指令重组：处理 AI 生成的多行指令
    const originalLines = editsString.split('\n');
    const commandLines = [];
    let commandReconstructor = '';
    let isInJsonBlock = false;
    // 上一行停在 JSON 字符串内部：这次换行是单元格内容，拼接时写成 \n 转义而不是空格（R8-04）。
    let endsInsideJsonString = false;

    originalLines.forEach(line => {
        const trimmedLine = line.trim();
        if (trimmedLine === '') return;

        let lineContent = trimmedLine;
        if (!isInJsonBlock && lineContent.includes('//')) lineContent = stripJsonCommentsPreservingStrings_ACU(lineContent).trim();
        if (lineContent === '') return;

        if ((lineContent.startsWith('insertRow') || lineContent.startsWith('deleteRow') || lineContent.startsWith('updateRow')) && !isInJsonBlock) {
            if (commandReconstructor) {
                commandLines.push(commandReconstructor);
            }
            commandReconstructor = lineContent;
        } else {
            commandReconstructor += (endsInsideJsonString ? '\\n' : ' ') + lineContent;
        }

        if (commandReconstructor) {
            let openBraces = 0, closeBraces = 0, inSingle = false, inDouble = false, escaped = false;
            for (let i = 0; i < commandReconstructor.length; i++) {
                const ch = commandReconstructor[i];
                if (escaped) { escaped = false; continue; }
                if (ch === '\\') { escaped = true; continue; }
                if (inSingle) { if (ch === "'") inSingle = false; continue; }
                if (inDouble) { if (ch === '"') inDouble = false; continue; }
                if (ch === "'") { inSingle = true; continue; }
                if (ch === '"') { inDouble = true; continue; }
                if (ch === '{') openBraces++;
                else if (ch === '}') closeBraces++;
            }
            if (openBraces > closeBraces) {
                isInJsonBlock = true;
            } else {
                isInJsonBlock = false;
            }
            endsInsideJsonString = isInJsonBlock && inDouble;
        }
    });

    if (commandReconstructor) {
        commandLines.push(commandReconstructor);
    }
    
    // 二次处理：拆分挤在一行里的多条指令
    const finalCommandLines: string[] = [];
    commandLines.forEach(line => {
        const multiCommandPattern = /(?:^|;\s*)((?:insertRow|deleteRow|updateRow)\s*\()/g;
        const positions = [];
        let match;
        while ((match = multiCommandPattern.exec(line)) !== null) {
            positions.push(match.index + (match[0].length - match[1].length));
        }
        if (positions.length <= 1) {
            finalCommandLines.push(line.replace(/;\s*$/, ''));
        } else {
            for (let i = 0; i < positions.length; i++) {
                const start = positions[i];
                const end = i + 1 < positions.length ? positions[i + 1] : line.length;
                const subCommand = line.substring(start, end).replace(/;\s*$/, '').trim();
                if (subCommand) finalCommandLines.push(subCommand);
            }
        }
    });

    const sheetKeysForIndexing = getSortedSheetKeys_ACU(tableData);
    const sheets = sheetKeysForIndexing.map(key => tableData[key]);
    let appliedEdits = 0;
    let failedEdits = 0;
    const editCountsByTable: Record<string, number> = {};

    // 指令解析函数
    const parseTableEditCommandLine_ACU = (rawLine: string) => {
        try {
            let commandLineWithoutComment = stripJsonCommentsPreservingStrings_ACU(rawLine).trim();
            if (!commandLineWithoutComment) return null;
            const match = commandLineWithoutComment.match(/^(insertRow|deleteRow|updateRow)\s*\((.*)\);?$/);
            if (!match) return null;
            const command = match[1];
            const argsString = match[2];
            let args;
            const firstBracket = argsString.indexOf('{');
            if (firstBracket === -1) {
                args = JSON.parse(`[${argsString}]`);
            } else {
                const paramsPart = argsString.substring(0, firstBracket).trim();
                let jsonPart = argsString.substring(firstBracket);
                const initialArgs = JSON.parse(`[${paramsPart.replace(/,$/, '')}]`);
                try {
                    const jsonData = JSON.parse(jsonPart);
                    args = [...initialArgs, jsonData];
                } catch (jsonError) {
                    logError_ACU(`Primary JSON parse failed for: "${jsonPart}". Attempting sanitization pipeline...`, jsonError);

                    const originalLooseObjectResult = coerceLooseRowObject_ACU(jsonPart);
                    if (originalLooseObjectResult.success) {
                        args = [...initialArgs, originalLooseObjectResult.result];
                        logWarn_ACU(`[JSON Sanitization] Recovered malformed row object from original payload via loose parsing. Keys: ${originalLooseObjectResult.recoveredKeys.join(', ')}`);
                    } else {
                        const sanitizeResult = sanitizeJsonPipeline_ACU(jsonPart);
                        if (!sanitizeResult.success) {
                            logError_ACU(`JSON sanitization pipeline failed for: "${jsonPart}"`, new Error(sanitizeResult.error || 'Unknown sanitization error'));
                            throw jsonError;
                        }

                        try {
                            const jsonData = JSON.parse(sanitizeResult.result);
                            args = [...initialArgs, jsonData];
                            if (sanitizeResult.layersApplied.length > 0) {
                                logWarn_ACU(`[JSON Sanitization] Applied layers: ${sanitizeResult.layersApplied.join(', ')}`);
                            }
                        } catch (sanitizedJsonError) {
                            const looseObjectResult = coerceLooseRowObject_ACU(sanitizeResult.result);
                            if (looseObjectResult.success) {
                                args = [...initialArgs, looseObjectResult.result];
                                logWarn_ACU(`[JSON Sanitization] Recovered malformed row object from sanitized payload via loose parsing. Keys: ${looseObjectResult.recoveredKeys.join(', ')}`);
                            } else {
                                const sanitizedPreview = sanitizeResult.result.length > 400
                                    ? `${sanitizeResult.result.slice(0, 400)}...`
                                    : sanitizeResult.result;
                                logError_ACU(`Sanitized JSON parse failed after layers [${sanitizeResult.layersApplied.join(', ') || 'none'}]: "${sanitizedPreview}"`, sanitizedJsonError);
                                logError_ACU(`[JSON Sanitization] Loose row object recovery failed. Original: ${originalLooseObjectResult.error || 'Unknown'}; Sanitized: ${looseObjectResult.error || 'Unknown'}`);
                                throw sanitizedJsonError;
                            }
                        }
                    }
                }
            }
            return { command, args, line: commandLineWithoutComment };
        } catch (e) {
            logError_ACU(`Failed to parse command line: "${rawLine}"`, e);
            return null;
        }
    };

    // 总结表/总体大纲同步新增检查
    let summaryInsertCount = 0;
    let outlineInsertCount = 0;
    const standardizedFillEnabled = settings_ACU?.standardizedTableFillEnabled !== false;
    if (standardizedFillEnabled) {
        finalCommandLines.forEach(line => {
            try {
                const parsed = parseTableEditCommandLine_ACU(line);
                if (!parsed || parsed.command !== 'insertRow') return;
                const tableIndex = parsed.args?.[0];
                if (!Number.isSafeInteger(tableIndex) || (tableIndex as number) < 0 || (tableIndex as number) >= sheets.length) return;
                const table = sheets[tableIndex];
                if (!table || !table.name) return;
                if (!isSummaryOrOutlineTable_ACU(table.name)) return;
                if (table.name === '总结表') summaryInsertCount++;
                if (table.name === '总体大纲') outlineInsertCount++;
            } catch (e) {}
        });
    }
    const allowSummaryOutlineInsert = !standardizedFillEnabled ||
        (summaryInsertCount === 1 && outlineInsertCount === 1) ||
        (summaryInsertCount === 0 && outlineInsertCount === 0);
    if (standardizedFillEnabled && !allowSummaryOutlineInsert && (summaryInsertCount > 0 || outlineInsertCount > 0)) {
        logWarn_ACU(`[屏蔽] 总结表/总体大纲新增不同步：总结=${summaryInsertCount}, 大纲=${outlineInsertCount}，本轮两表均不写入。`);
    }

    // seedRows 物化
    const materializeSeedRowsIfNeeded_ACU = (table: any) => {
        try {
            if (!table || typeof table !== 'object') return;
            if (!Array.isArray(table.content) || table.content.length !== 1) return;
            let sr = (Array.isArray(table.seedRows) && table.seedRows.length > 0) ? table.seedRows : null;
            if (!sr && table.uid && String(table.uid).startsWith('sheet_')) {
                sr = getEffectiveSeedRowsForSheet_ACU(String(table.uid), { guideData: null, allowTemplateFallback: true });
                if (Array.isArray(sr) && sr.length > 0) {
                    try { table.seedRows = JSON.parse(JSON.stringify(sr)); } catch (e) {}
                }
            }
            if (!Array.isArray(sr) || sr.length === 0) return;
            const headerRow = Array.isArray(table.content[0]) ? JSON.parse(JSON.stringify(table.content[0])) : ["row_id"];
            // seedRows 是明确的新行来源；在物化时分配身份，不能把空 row_id 留给 V2 persist 拒绝。
            const seed = ensureStableRowIdsForSeedRows_ACU(sr);
            table.content = [headerRow, ...seed];
        } catch (e) { logWarn_ACU('[表格编辑] restoreSeedRows 失败:', e); }
    };

    const isIndexInRange_ACU = (value: unknown, length: number): value is number =>
        Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) < length;

    const isPlainRecord_ACU = (value: unknown): value is Record<string, any> =>
        value !== null && typeof value === 'object' && !Array.isArray(value);

    const parseColumnIndex_ACU = (value: string, length: number): number | null => {
        if (!/^(0|[1-9]\d*)$/.test(value)) return null;
        const index = Number(value);
        return isIndexInRange_ACU(index, length) ? index : null;
    };

    const markInvalidEdit_ACU = (line: string, detail: string) => {
        failedEdits++;
        logWarn_ACU(`[表格编辑] 指令索引无效: ${detail}; command="${line}"`);
    };

    // 逐条应用编辑指令
    finalCommandLines.forEach(line => {
        const parsed = parseTableEditCommandLine_ACU(line);
        if (!parsed) {
            logWarn_ACU(`Skipping malformed or truncated command line: "${line}"`);
            failedEdits++;
            return;
        }
        const { command, args } = parsed;

        try {
            switch (command) {
                case 'insertRow': {
                    const [tableIndex, data] = args;
                    if (!isIndexInRange_ACU(tableIndex, sheets.length)) {
                        markInvalidEdit_ACU(line, `tableIndex=${String(tableIndex)} is not a non-negative safe integer in [0, ${sheets.length})`);
                        break;
                    }
                    const table = sheets[tableIndex];
                    if (!table || !table.name) {
                        markInvalidEdit_ACU(line, `tableIndex=${tableIndex} does not identify a named table`);
                        break;
                    }
                    materializeSeedRowsIfNeeded_ACU(table);
                    const sheetKey = sheetKeysForIndexing[tableIndex];
                    const isSummaryTable = isSummaryOrOutlineTable_ACU(table.name);
                    const isUnifiedMode = (updateMode === 'full' || updateMode === 'manual_unified' || updateMode === 'auto_unified');
                    const isStandardMode = (updateMode === 'standard' || updateMode === 'auto_standard' || updateMode === 'manual_standard');
                    const isSummaryMode = (updateMode === 'summary' || updateMode === 'auto_summary' || updateMode === 'auto_summary_silent' || updateMode === 'manual_summary');
                    const isManualMode = (updateMode && updateMode.startsWith('manual'));

                    if (isUnifiedMode) {
                        // 允许所有操作
                    } else if (isStandardMode && isSummaryTable) {
                        if (isManualMode) {
                            logDebug_ACU(`[屏蔽] 标准表更新模式(手动)：忽略总结表/总体大纲的insertRow操作 (tableIndex: ${tableIndex}, tableName: ${table.name})`);
                            break;
                        }
                    } else if (isSummaryMode && !isSummaryTable) {
                        if (isManualMode) {
                            logDebug_ACU(`[屏蔽] 总结表更新模式(手动)：忽略标准表的insertRow操作 (tableIndex: ${tableIndex}, tableName: ${table.name})`);
                            break;
                        }
                    }
                    if (isSummaryTable && !allowSummaryOutlineInsert) {
                        logDebug_ACU(`[屏蔽] 总结表/总体大纲新增不同步：忽略 insertRow (tableIndex: ${tableIndex}, tableName: ${table.name})`);
                        break;
                    }
                    if (table && table.content && typeof data === 'object') {
                        const reservedRowIds = createStableRowIdReservation_ACU(table.content.slice(1));
                        const newRow: any[] = [allocateStableRowId_ACU(reservedRowIds)];
                        const headers = table.content[0].slice(1);
                        const specialIndexCol = (isSummaryTable && sheetKey && isSpecialIndexLockEnabled_ACU(sheetKey))
                            ? getSummaryIndexColumnIndex_ACU(table)
                            : -1;
                        headers.forEach((_: any, colIndex: number) => {
                            let nextVal = data[colIndex] ?? data[String(colIndex)] ?? "";
                            if (colIndex === specialIndexCol) {
                                nextVal = formatSummaryIndexCode_ACU(table.content.length);
                            }
                            newRow.push(nextVal);
                        });
                        table.content.push(newRow);
                        if (isSummaryTable && specialIndexCol >= 0) {
                            applySummaryIndexSequenceToTable_ACU(table, specialIndexCol);
                        }
                        logDebug_ACU(`Applied insertRow to table ${tableIndex} (${table.name}) with data:`, data);
                        appliedEdits++;
                        editCountsByTable[table.name] = (editCountsByTable[table.name] || 0) + 1;
                    }
                    break;
                }
                case 'deleteRow': {
                    const [tableIndex, rowIndex] = args;
                    if (!isIndexInRange_ACU(tableIndex, sheets.length)) {
                        markInvalidEdit_ACU(line, `tableIndex=${String(tableIndex)} is not a non-negative safe integer in [0, ${sheets.length})`);
                        break;
                    }
                    if (!Number.isSafeInteger(rowIndex) || (rowIndex as number) < 0) {
                        markInvalidEdit_ACU(line, `rowIndex=${String(rowIndex)} is not a non-negative safe integer`);
                        break;
                    }
                    const table = sheets[tableIndex];
                    if (!table || !table.name) {
                        markInvalidEdit_ACU(line, `tableIndex=${tableIndex} does not identify a named table`);
                        break;
                    }
                    materializeSeedRowsIfNeeded_ACU(table);
                    if (!Array.isArray(table.content) || !isIndexInRange_ACU(rowIndex, Math.max(0, table.content.length - 1))) {
                        markInvalidEdit_ACU(line, `rowIndex=${rowIndex} is outside the table data-row range`);
                        break;
                    }
                    const sheetKey = sheetKeysForIndexing[tableIndex];
                    const isSummaryTable = isSummaryOrOutlineTable_ACU(table.name);

                    if (isSummaryTable) {
                        logDebug_ACU(`[屏蔽] 总结表/总体大纲忽略 deleteRow 操作 (tableIndex: ${tableIndex}, tableName: ${table.name})`);
                        break;
                    }

                    const isUnifiedMode = (updateMode === 'full' || updateMode === 'manual_unified' || updateMode === 'auto_unified');
                    const isStandardMode = (updateMode === 'standard' || updateMode === 'auto_standard' || updateMode === 'manual_standard');
                    const isSummaryMode = (updateMode === 'summary' || updateMode === 'auto_summary' || updateMode === 'auto_summary_silent' || updateMode === 'manual_summary');
                    const isManualMode = (updateMode && updateMode.startsWith('manual'));

                    if (isUnifiedMode) {
                        // 允许所有操作
                    } else if (isStandardMode && isSummaryTable) {
                        if (isManualMode) {
                            logDebug_ACU(`[屏蔽] 标准表更新模式(手动)：忽略总结表/总体大纲的deleteRow操作 (tableIndex: ${tableIndex}, tableName: ${table.name})`);
                            break;
                        }
                    } else if (isSummaryMode && !isSummaryTable) {
                        if (isManualMode) {
                            logDebug_ACU(`[屏蔽] 总结表更新模式(手动)：忽略标准表的deleteRow操作 (tableIndex: ${tableIndex}, tableName: ${table.name})`);
                            break;
                        }
                    }
                    if (table && table.content && table.content.length > rowIndex + 1) {
                        // 行锁与 SQL 模式差异回滚语义对齐：锁定行不可被删除。
                        // 传入工作副本 content：身份锁按当前副本解析，插行/删行后不错位。
                        const deleteLockState = sheetKey ? getTableLocksForSheet_ACU(sheetKey, table.content) : { rows: new Set(), cols: new Set(), cells: new Set() };
                        if (deleteLockState.rows.has(rowIndex)) {
                            logDebug_ACU(`[锁定] 行锁定阻止 deleteRow (tableIndex: ${tableIndex}, rowIndex: ${rowIndex})`);
                            break;
                        }
                        table.content.splice(rowIndex + 1, 1);
                        logDebug_ACU(`Applied deleteRow to table ${tableIndex} (${table.name}) at index ${rowIndex}`);
                        appliedEdits++;
                        editCountsByTable[table.name] = (editCountsByTable[table.name] || 0) + 1;
                    }
                    break;
                }
                case 'updateRow': {
                    const [tableIndex, rowIndex, data] = args;
                    if (!isIndexInRange_ACU(tableIndex, sheets.length)) {
                        markInvalidEdit_ACU(line, `tableIndex=${String(tableIndex)} is not a non-negative safe integer in [0, ${sheets.length})`);
                        break;
                    }
                    if (!Number.isSafeInteger(rowIndex) || (rowIndex as number) < 0) {
                        markInvalidEdit_ACU(line, `rowIndex=${String(rowIndex)} is not a non-negative safe integer`);
                        break;
                    }
                    if (!isPlainRecord_ACU(data)) {
                        markInvalidEdit_ACU(line, 'update data must be a JSON object keyed by column index');
                        break;
                    }
                    const table = sheets[tableIndex];
                    if (!table || !table.name) {
                        markInvalidEdit_ACU(line, `tableIndex=${tableIndex} does not identify a named table`);
                        break;
                    }
                    materializeSeedRowsIfNeeded_ACU(table);
                    if (!Array.isArray(table.content) || !isIndexInRange_ACU(rowIndex, Math.max(0, table.content.length - 1))) {
                        markInvalidEdit_ACU(line, `rowIndex=${rowIndex} is outside the table data-row range`);
                        break;
                    }
                    const targetRow = table.content[rowIndex + 1];
                    const columnCount = Array.isArray(targetRow) ? Math.max(0, targetRow.length - 1) : 0;
                    const columnIndexes = Object.keys(data).map(key => parseColumnIndex_ACU(key, columnCount));
                    if (columnIndexes.some(index => index === null)) {
                        markInvalidEdit_ACU(line, `column indexes must be non-negative safe integers in [0, ${columnCount})`);
                        break;
                    }
                    const sheetKey = sheetKeysForIndexing[tableIndex];
                    const isSummaryTable = isSummaryOrOutlineTable_ACU(table.name);

                    if (isSummaryTable) {
                        logDebug_ACU(`[屏蔽] 总结表/总体大纲忽略 updateRow 操作 (tableIndex: ${tableIndex}, tableName: ${table.name})`);
                        break;
                    }

                    const isUnifiedMode = (updateMode === 'full' || updateMode === 'manual_unified' || updateMode === 'auto_unified');
                    const isStandardMode = (updateMode === 'standard' || updateMode === 'auto_standard' || updateMode === 'manual_standard');
                    const isSummaryMode = (updateMode === 'summary' || updateMode === 'auto_summary' || updateMode === 'auto_summary_silent' || updateMode === 'manual_summary');
                    const isManualMode = (updateMode && updateMode.startsWith('manual'));

                    if (isUnifiedMode) {
                        // 允许所有操作
                    } else if (isStandardMode && isSummaryTable) {
                        if (isManualMode) {
                            logDebug_ACU(`[屏蔽] 标准表更新模式(手动)：忽略总结表/总体大纲的updateRow操作 (tableIndex: ${tableIndex}, tableName: ${table.name})`);
                            break;
                        }
                    } else if (isSummaryMode && !isSummaryTable) {
                        if (isManualMode) {
                            logDebug_ACU(`[屏蔽] 总结表更新模式(手动)：忽略标准表的updateRow操作 (tableIndex: ${tableIndex}, tableName: ${table.name})`);
                            break;
                        }
                    }
                    if (table && table.content && table.content.length > rowIndex + 1 && typeof data === 'object') {
                        // 传入工作副本 content：身份锁按当前副本解析索引，前序 insertRow/deleteRow 不会造成锁错位。
                        const lockState = sheetKey ? getTableLocksForSheet_ACU(sheetKey, table.content) : { rows: new Set(), cols: new Set(), cells: new Set() };
                        if (lockState.rows.has(rowIndex)) {
                            logDebug_ACU(`[锁定] 行锁定阻止 updateRow (tableIndex: ${tableIndex}, rowIndex: ${rowIndex})`);
                            break;
                        }
                        Object.keys(data).forEach(colIndexStr => {
                            const colIndex = parseInt(colIndexStr, 10);
                            if (isNaN(colIndex)) return;
                            if (lockState.cols.has(colIndex)) return;
                            if (lockState.cells.has(`${rowIndex}:${colIndex}`)) return;
                            if (table.content[rowIndex + 1].length > colIndex + 1) {
                                table.content[rowIndex + 1][colIndex + 1] = data[colIndexStr];
                            }
                        });
                        if (isSummaryTable && sheetKey && isSpecialIndexLockEnabled_ACU(sheetKey)) {
                            const specialIndexCol = getSummaryIndexColumnIndex_ACU(table);
                            if (specialIndexCol >= 0) applySummaryIndexSequenceToTable_ACU(table, specialIndexCol);
                        }
                        logDebug_ACU(`Applied updateRow to table ${tableIndex} (${table.name}) at index ${rowIndex} with data:`, data);
                        appliedEdits++;
                        editCountsByTable[table.name] = (editCountsByTable[table.name] || 0) + 1;
                    }
                    break;
                }
            }
        } catch (e) {
            failedEdits++;
            logError_ACU(`Failed to parse or apply command: "${line}"`, e);
        }
    });

    // 将统计信息写入表格对象
    Object.keys(editCountsByTable).forEach(tableName => {
        const sheetKey = Object.keys(tableData).find(k => tableData[k].name === tableName);
        if (sheetKey) {
            if (!tableData[sheetKey]._lastUpdateStats) {
                tableData[sheetKey]._lastUpdateStats = {};
            }
            tableData[sheetKey]._lastUpdateStats.changes = editCountsByTable[tableName];
        }
    });
    
    // 收集所有被修改的表格 key
    const modifiedSheetKeys: string[] = [];
    Object.keys(editCountsByTable).forEach(tableName => {
        if (editCountsByTable[tableName] > 0) {
            const sheetKey = Object.keys(tableData).find(k => tableData[k].name === tableName);
            if (sheetKey) modifiedSheetKeys.push(sheetKey);
        }
    });
    
    const totalCommands = finalCommandLines.length;
    const success = appliedEdits > 0;
    return {
        success,
        modifiedKeys: modifiedSheetKeys,
        appliedEdits,
        failedEdits,
        // 全部解析后的指令数：编排层据此识别「全部被模式门静默过滤」的空指令场景
        // （appliedEdits===0 && failedEdits===0 → 零操作提交，precondition，不烧 AI 重试）。
        totalCommands,
        error: success ? '' : `解析或应用失败：${totalCommands} 条指令中成功 0 条，失败 ${failedEdits} 条。`,
    };
  }

  /** 对当前运行时表格直接解析应用的便捷入口；运行时填表链路都走 parseAndApplyTableEditsToData_ACU，这里留给测试使用。 */
  export function parseAndApplyTableEdits_ACU(aiResponse: string, updateMode = 'standard') {
    if (!currentJsonTableData_ACU) {
        logError_ACU('Cannot apply edits, currentJsonTableData_ACU is not loaded.');
        return false;
    }
    return parseAndApplyTableEditsToData_ACU(aiResponse, currentJsonTableData_ACU, updateMode);
  }

  /**
   * 检测 <tableEdit> 内容是否为 SQL 语句
   * 跳过空行和注释行后，检查第一条非空行是否以 SQL 关键字开头
   */
  export function isSqlContent(content: string): boolean {
    const lines = unwrapTableEditContent_ACU(content).split('\n');
    let inBlockComment = false;
    for (const line of lines) {
      let trimmed = line.trim();
      if (!trimmed) continue;
      if (trimmed.charCodeAt(0) === 0xFEFF) trimmed = trimmed.slice(1).trim();
      if (!trimmed) continue;
      // 跳过 SQL 注释
      if (trimmed.startsWith('--')) continue;
      // 跳过块注释：单行 /* ... */ 整行跳过；多行块注释的续行（* xxx）与收尾行（*/）也跳过
      if (trimmed.startsWith('/*') && trimmed.includes('*/')) continue;
      if (trimmed.startsWith('/*')) { inBlockComment = true; continue; }
      if (inBlockComment) {
        const endIdx = trimmed.indexOf('*/');
        if (endIdx === -1) continue;
        trimmed = trimmed.slice(endIdx + 2).trim();
        if (!trimmed) continue;
      }
      // 跳过 HTML 注释残留
      if (trimmed.startsWith('<!--') || trimmed.startsWith('-->')) continue;
      // 检查是否以 SQL 关键字开头
      const sqlKeywords = /^(INSERT|UPDATE|DELETE|ALTER|BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE|CREATE|DROP|REPLACE|SELECT|WITH|PRAGMA|VACUUM|REINDEX|ANALYZE|ATTACH|DETACH)\b/i;
      return sqlKeywords.test(trimmed);
    }
    return false;
  }

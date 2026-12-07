import { getChatArray_ACU, saveChatToHostStrict_ACU } from '../../data/gateways/chat-gateway';
import { CHAT_SCOPED_CONFIG_FIELD_ACU, CHAT_SHEET_GUIDE_FIELD_ACU, getActiveChatStorageIdentity_ACU, restoreChatMetadataFields_ACU, snapshotChatMetadataFields_ACU } from '../../data/storage/chat-history';
import { currentChatFileIdentifier_ACU, getCurrentIsolationKey_ACU, settings_ACU, _set_currentJsonTableData_ACU } from '../runtime/state-manager';
import { allocateStableSheetKeys_ACU, assertNoPhysicalTableNameCollision_ACU } from '../../shared/sheet-identity';
import { normalizeCanonicalTableRows_ACU } from '../../shared/canonical-row-normalizer';
import { buildSheetTableAliasMap_ACU } from '../../shared/sql-read-resolver';
import { buildCanonicalFullCheckpoint_ACU } from './canonical-checkpoint-builder';
import { notifyMaterialCheckpointFloor_ACU, restoreMaterialCheckpointFields_ACU, snapshotMaterialCheckpointFields_ACU } from '../chat/material-checkpoint-sync';
import { writeInitFullCheckpointFrameV2_ACU } from './storage-frame-v2-persist';
import { hydrateTableDataStrict_ACU } from './sqlite-template-validation';
import { getCurrentStorageMode } from './storage-mode';
import { runTableWriteTransaction_ACU } from './table-write-transaction';
import { buildChatSheetGuideDataFromTemplateObj_ACU, clearCurrentChatTemplateSnapshots_ACU, ensureStableRowIdsForSheetContent_ACU, setChatSheetGuideDataForIsolationKey_ACU } from '../template/chat-scope';
import { normalizeTemplateRowIds_ACU, type TemplateRowIdNormalizationAudit_ACU } from '../template/template-row-id-normalizer';
import { logWarn_ACU } from '../../shared/utils';
import { FIRST_MESSAGE_SCOPE_GUIDE_FIELDS_ACU, MESSAGE_TABLE_FIELDS_ACU, readIsolatedDataContainer_ACU } from '../../data/repositories/chat-message-data-repo';
import { isAiFloor_ACU, countAiFloors_ACU } from '../../shared/ai-floor';

type ResetResult = {
  saved: boolean; messageIndex?: number; runtimeReady?: boolean; postCommitWarning?: string; error?: string;
  normalizedTemplateData?: Record<string, any>; normalizationAudit?: TemplateRowIdNormalizationAudit_ACU[];
};
type PreparedTemplate = {
  templateData: Record<string, any>;
  normalizationAudit: TemplateRowIdNormalizationAudit_ACU[];
};
const MESSAGE_FIELDS = [...MESSAGE_TABLE_FIELDS_ACU, ...FIRST_MESSAGE_SCOPE_GUIDE_FIELDS_ACU];

function clone<T>(value: T): T { return value === undefined ? value : JSON.parse(JSON.stringify(value)); }

function prepareTemplate(templateData: Record<string, any>): PreparedTemplate {
  if (!templateData || typeof templateData !== 'object' || Array.isArray(templateData)) throw new Error('初始化模板必须是对象。');
  const normalization = normalizeTemplateRowIds_ACU(templateData, {
    syncDdl: getCurrentStorageMode() === 'sqlite',
  });
  if (normalization.blockers.length > 0) {
    throw new Error(`初始化模板 row_id 规范化失败：${normalization.blockers.map(item => item.message).join('；')}`);
  }
  const normalizedTemplateData = normalization.templateData;
  const entries = Object.entries(normalizedTemplateData).filter(([key]) => key.startsWith('sheet_'));
  if (entries.length === 0) throw new Error('初始化模板不包含任何 Sheet。');
  const allocation = allocateStableSheetKeys_ACU(entries.map(([, sheet]) => sheet?.name));
  if (allocation.diagnostics.length || allocation.keys.some(key => !key)) throw new Error(`初始化模板无法分配稳定 Sheet key：${allocation.diagnostics.map(item => item.code).join('；')}`);
  const result: Record<string, any> = {};
  for (const [key, value] of Object.entries(normalizedTemplateData)) if (!key.startsWith('sheet_')) result[key] = clone(value);
  entries.forEach(([oldKey, source], index) => {
    if (!source || typeof source !== 'object' || Array.isArray(source)) throw new Error(`初始化模板 Sheet 无效：${oldKey}`);
    const sheet = clone(source);
    if (!Array.isArray(sheet.content) || !Array.isArray(sheet.content[0]) || sheet.content[0][0] !== 'row_id') throw new Error(`初始化模板 Sheet 缺少 row_id 表头：${oldKey}`);
    if (sheet.content.slice(1).some((row: unknown) => !Array.isArray(row))) throw new Error(`初始化模板 Sheet 包含非法数据行：${oldKey}`);
    const previousUid = String(sheet.uid || '').trim();
    const declaredAliases = Array.isArray(sheet.sourceData?.tableAliases) ? sheet.sourceData.tableAliases : [];
    sheet.sourceData = sheet.sourceData && typeof sheet.sourceData === 'object' && !Array.isArray(sheet.sourceData)
      ? sheet.sourceData
      : {};
    // Stable keys replace transport/random keys. Keep the displaced explicit identities so
    // later SQL/Strict-JSON requests can still resolve the same logical sheet deterministically.
    sheet.sourceData.tableAliases = [...new Set([...declaredAliases, oldKey, previousUid]
      .map(value => String(value || '').trim())
      .filter(Boolean))];
    sheet.content = ensureStableRowIdsForSheetContent_ACU(sheet.content);
    sheet.uid = allocation.keys[index]!;
    result[allocation.keys[index]!] = sheet;
  });
  const normalized = normalizeCanonicalTableRows_ACU(result);
  if (normalized.errors.length) throw new Error('初始化模板包含重复或非法 row_id。');
  assertNoPhysicalTableNameCollision_ACU(result);
  const aliasRegistry = buildSheetTableAliasMap_ACU([result], { includeExtendedAliases: true });
  if (aliasRegistry.conflicts.size > 0) {
    throw new Error(`初始化模板存在歧义表别名：${[...aliasRegistry.conflicts].join('、')}。`);
  }
  return { templateData: result, normalizationAudit: normalization.audits };
}

function snapshotMessages(chat: any[]) {
  return chat.filter(message => message && typeof message === 'object').map(message => ({ message, fields: MESSAGE_FIELDS.map(field => ({ field, had: Object.prototype.hasOwnProperty.call(message, field), value: clone(message[field]) })) }));
}
function restoreMessages(snapshots: ReturnType<typeof snapshotMessages>) {
  for (const snapshot of snapshots) for (const field of snapshot.fields) field.had ? snapshot.message[field.field] = field.value : delete snapshot.message[field.field];
}


export async function resetCurrentChatTableStateFromTemplate_ACU(
  templateData: Record<string, any>,
  options: { presetName?: string; source?: string; reason?: string; resetExistingTableData?: boolean } = {},
): Promise<ResetResult> {
  const initialChat = getChatArray_ACU();
  const initialFirstMessage = initialChat?.[0];
  const initialStorageIdentity = getActiveChatStorageIdentity_ACU(initialChat);
  const initialChatKey = String(currentChatFileIdentifier_ACU || '');
  const initialIsolationKey = String(getCurrentIsolationKey_ACU() || '');
  const scopeStillCurrent = () => {
    const currentChat = getChatArray_ACU();
    return currentChat === initialChat
      && currentChat?.[0] === initialFirstMessage
      && getActiveChatStorageIdentity_ACU(currentChat) === initialStorageIdentity
      && String(currentChatFileIdentifier_ACU || '') === initialChatKey
      && String(getCurrentIsolationKey_ACU() || '') === initialIsolationKey;
  };
  const scopeChangedResult = (): ResetResult => ({
    saved: false,
    error: '目标聊天或隔离作用域已切换，已取消初始化提交。',
  });

  let prepared: Record<string, any>;
  let guideData: Record<string, any>;
  let normalizationAudit: TemplateRowIdNormalizationAudit_ACU[];
  try {
    const preparedResult = prepareTemplate(templateData);
    prepared = preparedResult.templateData;
    normalizationAudit = preparedResult.normalizationAudit;
    guideData = buildChatSheetGuideDataFromTemplateObj_ACU(prepared, { stripSeedRows: false });
    if (!guideData) throw new Error('无法从初始化模板生成聊天指导表。');
    if (!scopeStillCurrent()) return scopeChangedResult();
    if (getCurrentStorageMode() === 'sqlite') {
      // 运行时模板注入路径（initGameSession/模板面板）与 table-import-service.ts:132 语义一致：
      // 非法显式 DDL 允许降级为 fallback schema，避免「导入面板能过、API 注入被硬拦」的不一致。
      // 持久化契约校验（storage-frame-v2-persist.ts:3190）保持严格，不在此处放宽。
      await hydrateTableDataStrict_ACU(prepared, { allowRuntimeDdlFallback: true });
      if (!scopeStillCurrent()) return scopeChangedResult();
    }
  } catch (error: any) {
    return { saved: false, error: error?.message || String(error) };
  }

  const isolationKey = initialIsolationKey;
  try {
    return await runTableWriteTransaction_ACU({
      source: 'template_assistant', reason: options.reason || 'resetCurrentChatTableStateFromTemplate', chatKey: initialChatKey, isolationKey,
      writeSet: [{ kind: 'all' }], maintenanceMode: 'exclusive', guardChatSwitch: true,
    }, async (transactionContext) => transactionContext.runCommit(async () => {
      if (!scopeStillCurrent()) return scopeChangedResult();
      const chat = getChatArray_ACU();
      if (!Array.isArray(chat)) throw new Error('当前聊天记录不可用，已取消初始化提交。');
      const targetIndex = chat.findIndex(isAiFloor_ACU);
      if (targetIndex < 0) throw new Error('当前聊天不存在可写入初始化 checkpoint 的 AI 楼层。');
      const messageSnapshots = snapshotMessages(chat);
      const originalMessages = chat.slice();
      const metadata = snapshotChatMetadataFields_ACU([CHAT_SCOPED_CONFIG_FIELD_ACU, CHAT_SHEET_GUIDE_FIELD_ACU]);
      let primarySaveAttempted = false;
      // TT 帧架构语义：重置只搬表格 full 根、正文不动，因此续写资料保留、
      // 基线跟随到新 init 根（与 bridge/boundary 的 notify 口径一致）。
      // 不清空资料字段：清空会误删与正文仍对应的用户故事资产。
      let materialSnapshots: ReturnType<typeof snapshotMaterialCheckpointFields_ACU> | null = null;
      try {
        for (const message of chat) {
          if (!message || message.is_user) continue;
          const isolated = message.TavernDB_ACU_IsolatedData;
          if (isolated && typeof isolated === 'object' && !Array.isArray(isolated)) {
            delete isolated[isolationKey];
            if (Object.keys(isolated).length === 0) delete message.TavernDB_ACU_IsolatedData;
          } else if (typeof isolated === 'string') {
            // 遗留字符串形态容器同样要清掉当前隔离键的旧槽，否则「游戏初始化」
            // 后该楼层仍带着本标签的旧数据（与对象形态口径不一致）。解析成功才改写并按对象形态
            // 回写（repo 层既有约定）；解析失败的损坏串原样保留，不静默销毁。
            const parsedContainer = readIsolatedDataContainer_ACU(message);
            if (parsedContainer) {
              const nextContainer = { ...parsedContainer };
              delete nextContainer[isolationKey];
              if (Object.keys(nextContainer).length === 0) delete message.TavernDB_ACU_IsolatedData;
              else message.TavernDB_ACU_IsolatedData = nextContainer;
            }
          }
          const ownsLegacyData = !settings_ACU.dataIsolationEnabled || message.TavernDB_ACU_Identity === settings_ACU.dataIsolationCode;
          if (ownsLegacyData) {
            delete message.TavernDB_ACU_Data;
            delete message.TavernDB_ACU_SummaryData;
            delete message.TavernDB_ACU_IndependentData;
            delete message.TavernDB_ACU_ModifiedKeys;
            delete message.TavernDB_ACU_UpdateGroupKeys;
            delete message.TavernDB_ACU_Identity;
          }
        }
        await clearCurrentChatTemplateSnapshots_ACU({ chat, isolationKey, clearCurrentOverride: true, clearArchives: true, clearGuide: true, clearLegacyGuide: true, save: false });
        if (!scopeStillCurrent() || chat[targetIndex] !== originalMessages[targetIndex]) {
          throw new Error('目标聊天或楼层已变化，已取消初始化提交。');
        }
        const checkpoint = buildCanonicalFullCheckpoint_ACU({
          createdAt: Date.now(), reason: 'init', data: prepared as any,
          event: { filledSheetKeys: [], changedSheetKeys: Object.keys(prepared).filter(key => key.startsWith('sheet_')).sort(), groupKeys: [] },
          context: { messageIndex: targetIndex, aiFloor: countAiFloors_ACU(chat.slice(0, targetIndex + 1)), isolationKey },
        });
        if (!checkpoint.checkpoint) throw new Error(checkpoint.error);
        // frame 拼装 + 单根断言收敛到 persist 层统一入口，违例抛错走下方快照回滚
        writeInitFullCheckpointFrameV2_ACU({ chat, targetIndex, isolationKey, checkpoint: checkpoint.checkpoint });
        const target = chat[targetIndex];
        if (settings_ACU.dataIsolationEnabled) target.TavernDB_ACU_Identity = settings_ACU.dataIsolationCode;
        const guideUpdated = setChatSheetGuideDataForIsolationKey_ACU(isolationKey, guideData, {
          reason: options.reason || 'game_init', syncTemplateScope: true, templateSource: prepared,
          presetName: options.presetName || '', source: options.source || 'game_init',
        });
        if (!guideUpdated) throw new Error('初始化模板无法原子写入 guide 与 template scope。');
        materialSnapshots = snapshotMaterialCheckpointFields_ACU(chat);
        notifyMaterialCheckpointFloor_ACU(chat, targetIndex);
        if (!scopeStillCurrent()) throw new Error('目标聊天已切换，已取消初始化提交。');
        primarySaveAttempted = true;
        await saveChatToHostStrict_ACU();
        if (!scopeStillCurrent()) {
          return { saved: true, messageIndex: targetIndex, runtimeReady: false, postCommitWarning: '初始化已保存到原聊天，保存期间切换了聊天。', normalizedTemplateData: clone(prepared), normalizationAudit };
        }
        _set_currentJsonTableData_ACU(clone(prepared));
        return { saved: true, messageIndex: targetIndex, runtimeReady: true, normalizedTemplateData: clone(prepared), normalizationAudit };
      } catch (error: any) {
        restoreMessages(messageSnapshots);
        if (materialSnapshots) restoreMaterialCheckpointFields_ACU(originalMessages, materialSnapshots);
        const sameChat = scopeStillCurrent();
        restoreChatMetadataFields_ACU(metadata, sameChat);
        if (primarySaveAttempted && sameChat) {
          try { await saveChatToHostStrict_ACU(); }
          catch (rollbackError: any) { throw new Error(`${error?.message || String(error)}；回滚保存也失败：${rollbackError?.message || String(rollbackError)}`); }
        }
        throw error;
      }
    }, [{ kind: 'all' }]));
  } catch (error: any) {
    logWarn_ACU('[游戏初始化] 原子模板重置失败:', error);
    return { saved: false, error: error?.message || String(error) };
  }
}

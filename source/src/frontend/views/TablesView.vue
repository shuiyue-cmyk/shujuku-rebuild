<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { downloadTextFile } from '../host/host-download';
import {
  createTableEditSession,
  deleteTableRow,
  editTableCell,
  exportActiveTemplateJson,
  insertTableRow,
  listAvailableWorldbooks,
  listTableKeys,
  listTemplatePresets,
  readTableDetail,
  runReadOnlySql,
  saveTableEditSession,
  saveTemplatePresetFromJson,
  switchTemplatePreset,
  updateGlobalUpdateDefaults,
  updateTableRule,
  updateWorldbookConfig,
  type TableDetailModel,
  type TableEditorDraftSession,
} from '../runtime/tables';
import { useFrontendToastStore } from '../state/toast-store';
import { useFrontendUiStore } from '../state/ui-store';
import FAlert from '../ui/FAlert.vue';
import FBadge from '../ui/FBadge.vue';
import FButton from '../ui/FButton.vue';
import FSegmented from '../ui/FSegmented.vue';
import FSheet from '../ui/FSheet.vue';

const ui = useFrontendUiStore();
const toast = useFrontendToastStore();

const keys = ref<string[]>(listTableKeys());
const selectedKey = ref<string>(ui.detail?.targetId && keys.value.includes(ui.detail.targetId) ? ui.detail.targetId : keys.value[0] || '');
const detailTab = ref<'data' | 'schema' | 'rules' | 'sources'>(ui.detail?.kind === 'table-rules' ? 'rules' : 'data');
const sheetOpen = ref(Boolean(ui.detail?.targetId));
const saving = ref(false);
const editSession = ref<TableEditorDraftSession | null>(null);
const ruleFreq = ref(1);
const ruleSkip = ref(0);
const ruleNote = ref('');
const globalBatch = ref(3);
const globalDepth = ref(3);

// 模板管理
const templateSheetOpen = ref(false);
const targetTemplate = ref('');
const newTemplateName = ref('');
const importTemplateJson = ref('');

// 参考世界书
const availableBooks = ref<string[]>([]);
const selectedBooks = ref<string[]>([]);
const injectionTarget = ref('character');

// 只读 SQL 控制台
const sqlSheetOpen = ref(false);
const sqlText = ref("SELECT name FROM sqlite_master WHERE type='table';");
const sqlOutput = ref('');

const templates = computed(() => {
  void ui.refreshTick;
  return listTemplatePresets();
});

const tableList = computed(() =>
  keys.value.map((k) => readTableDetail(k)).filter((item): item is TableDetailModel => item !== null),
);

const activeTable = computed<TableDetailModel | null>(() => {
  if (!selectedKey.value) return null;
  return readTableDetail(selectedKey.value);
});

const editableRows = computed<Array<{ rowId: string; cells: string[] }>>(() => {
  if (editSession.value) {
    const s = editSession.value.tempData[editSession.value.sheetKey];
    const content: unknown[][] = Array.isArray(s?.content) ? s.content : [];
    const headers: unknown[] = Array.isArray(content[0]) ? content[0] : [];
    const rowIds: unknown[] = Array.isArray(s?._rowIds) ? s._rowIds : [];
    return content.slice(1).map((row, idx) => ({
      rowId: String(rowIds[idx] ?? `row-${idx}`),
      cells: headers.map((_, cIdx) => String(Array.isArray(row) ? row[cIdx] ?? '' : '')),
    }));
  }
  return activeTable.value?.rows ?? [];
});

function selectTable(sheetKey: string, tab: 'data' | 'schema' | 'rules' | 'sources' = 'data'): void {
  selectedKey.value = sheetKey;
  detailTab.value = tab;
  sheetOpen.value = true;
  const info = readTableDetail(sheetKey);
  if (info) {
    ruleFreq.value = info.updateFrequency;
    ruleSkip.value = info.skipFloors;
    ruleNote.value = info.note;
    globalBatch.value = info.batchSize;
    globalDepth.value = info.contextDepth;
    selectedBooks.value = info.worldbookSources.slice();
    injectionTarget.value = info.injectionTarget;
  }
  editSession.value = info?.editable ? createTableEditSession(sheetKey) : null;
  if (tab === 'sources') void loadWorldbooks();
}

async function loadWorldbooks(): Promise<void> {
  availableBooks.value = await listAvailableWorldbooks();
}

watch(() => ui.refreshTick, () => {
  keys.value = listTableKeys();
});

watch(detailTab, (tab) => {
  if (tab === 'sources') void loadWorldbooks();
});

watch(() => ui.detail, (detail) => {
  if (!detail) return;
  if (detail.kind === 'table-detail' && detail.targetId) {
    selectTable(detail.targetId, 'data');
  } else if (detail.kind === 'table-rules' && selectedKey.value) {
    selectTable(selectedKey.value, 'rules');
  }
});

function onCellInput(rowIndex: number, colIndex: number, value: string): void {
  if (!editSession.value) return;
  editTableCell(editSession.value, rowIndex, colIndex, value);
}

function onAddRow(): void {
  if (!editSession.value) return;
  insertTableRow(editSession.value);
}

function onDeleteRow(rowIndex: number): void {
  if (!editSession.value) return;
  deleteTableRow(editSession.value, rowIndex);
}

async function onSaveData(): Promise<void> {
  if (!editSession.value || saving.value) return;
  saving.value = true;
  try {
    const res = await saveTableEditSession(editSession.value);
    toast.notify(res.ok ? 'success' : 'error', res.message);
    if (res.ok) {
      keys.value = listTableKeys();
      editSession.value = createTableEditSession(selectedKey.value);
      ui.bumpRefresh();
    }
  } finally {
    saving.value = false;
  }
}

function onSaveTableRule(): void {
  if (!selectedKey.value) return;
  const res = updateTableRule(selectedKey.value, {
    updateFrequency: ruleFreq.value,
    skipFloors: ruleSkip.value,
    note: ruleNote.value,
  });
  toast.notify(res.ok ? 'success' : 'warning', res.message);
  if (res.ok) ui.bumpRefresh();
}

function onSaveGlobalRule(): void {
  const res = updateGlobalUpdateDefaults({
    manualUpdateBatchSize: globalBatch.value,
    manualUpdateContextDepth: globalDepth.value,
  });
  toast.notify(res.ok ? 'success' : 'error', res.message);
  if (res.ok) ui.bumpRefresh();
}

function toggleBook(name: string): void {
  const idx = selectedBooks.value.indexOf(name);
  if (idx >= 0) selectedBooks.value.splice(idx, 1);
  else selectedBooks.value.push(name);
}

function onSaveSources(): void {
  const res = updateWorldbookConfig({
    injectionTarget: injectionTarget.value,
    enabledWorldbooks: selectedBooks.value,
  });
  toast.notify(res.ok ? 'success' : 'error', res.message);
  if (res.ok) ui.bumpRefresh();
}

async function onSwitchTemplate(): Promise<void> {
  const res = await switchTemplatePreset(targetTemplate.value);
  toast.notify(res.ok ? 'success' : 'warning', res.message);
  if (res.ok) {
    keys.value = listTableKeys();
    ui.bumpRefresh();
  }
}

function onExportTemplate(): void {
  const json = exportActiveTemplateJson();
  const ok = downloadTextFile(`unbirthdb-template-${templates.value.active || 'default'}.json`, json);
  toast.notify(ok ? 'success' : 'warning', ok ? '已开始导出当前模板。' : '当前环境不支持直接下载。');
}

function onImportTemplate(): void {
  const res = saveTemplatePresetFromJson(newTemplateName.value, importTemplateJson.value);
  toast.notify(res.ok ? 'success' : 'error', res.message);
  if (res.ok) {
    newTemplateName.value = '';
    importTemplateJson.value = '';
    ui.bumpRefresh();
  }
}

async function onRunSql(): Promise<void> {
  const res = await runReadOnlySql(sqlText.value);
  sqlOutput.value = res.output;
  if (!res.ok) toast.notify('warning', res.output);
}

const detailTabs = [
  { value: 'data', label: '数据' },
  { value: 'schema', label: '结构' },
  { value: 'rules', label: '更新规则' },
  { value: 'sources', label: '参考来源' },
] as const;
</script>

<template>
  <div class="tables-view">
    <div class="template-bar">
      <span>当前模板：<strong>{{ templates.active || '默认模板' }}</strong>（共 {{ templates.names.length }} 个）</span>
      <div class="action-bar">
        <FBadge tone="neutral">{{ activeTable?.editable ? '当前聊天数据' : '只读模板预览' }}</FBadge>
        <FButton variant="secondary" @click="targetTemplate = templates.active; templateSheetOpen = true">管理模板</FButton>
        <FButton v-if="ui.mode === 'advanced'" variant="ghost" @click="sqlSheetOpen = true">SQL 查询</FButton>
      </div>
    </div>

    <div v-if="tableList.length" class="table-grid">
      <button
        v-for="item in tableList"
        :key="item.sheetKey"
        type="button"
        class="table-card"
        :class="{ 'is-active': selectedKey === item.sheetKey && sheetOpen }"
        @click="selectTable(item.sheetKey, 'data')"
      >
        <div class="table-card__head">
          <strong>{{ item.name }}</strong>
          <FBadge :tone="item.updateFrequency === 0 ? 'neutral' : 'accent'">
            {{ item.updateFrequency === 0 ? '已停用' : `每 ${item.updateFrequency} 条` }}
          </FBadge>
        </div>
        <div class="meta-line">{{ item.rows.length }} 行 · {{ item.headers.length }} 列</div>
        <div class="meta-line">跳过最新 {{ item.skipFloors }} 条 · 作用域：{{ item.sourceRuleScope === 'chat' ? '本聊天' : '模板' }}</div>
      </button>
    </div>
    <FAlert v-else tone="info" title="暂无可用表格">
      当前聊天与模板中都没有可显示的表格。可先管理模板或在设置中导入备份。
    </FAlert>

    <!-- 表格详情抽屉 -->
    <FSheet
      :open="sheetOpen && Boolean(activeTable)"
      :title="activeTable?.name || '表格详情'"
      :subtitle="activeTable ? `${activeTable.sheetKey} · ${activeTable.editable ? '改动写入当前聊天' : '仅展示模板结构'}` : ''"
      @close="sheetOpen = false"
    >
      <template v-if="activeTable">
        <FSegmented v-model="detailTab" :options="detailTabs" aria-label="表格详情切换" />

        <!-- 数据编辑 -->
        <div v-if="detailTab === 'data'" class="detail-section">
          <FAlert v-if="!activeTable.editable" tone="info">
            当前尚未加载聊天表格运行时，仅支持预览结构；打开聊天后可编辑数据。
          </FAlert>
          <div class="action-bar" v-if="activeTable.editable">
            <FButton variant="secondary" @click="onAddRow">新增一行</FButton>
          </div>
          <div class="editor-scroll">
            <table class="editor-table">
              <thead>
                <tr>
                  <th v-for="head in activeTable.headers" :key="head">{{ head }}</th>
                  <th v-if="activeTable.editable">操作</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(row, rIdx) in editableRows" :key="row.rowId">
                  <td v-for="(cell, cIdx) in row.cells" :key="cIdx">
                    <input
                      v-if="activeTable.editable"
                      class="cell-input"
                      :value="cell"
                      @input="onCellInput(rIdx, cIdx, ($event.target as HTMLInputElement).value)"
                    />
                    <span v-else>{{ cell }}</span>
                  </td>
                  <td v-if="activeTable.editable">
                    <button type="button" class="del-btn" @click="onDeleteRow(rIdx)">删除</button>
                  </td>
                </tr>
                <tr v-if="!editableRows.length">
                  <td :colspan="activeTable.headers.length + (activeTable.editable ? 1 : 0)" class="empty-cell">暂无数据行</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>

        <!-- 结构 -->
        <div v-else-if="detailTab === 'schema'" class="detail-section">
          <div class="meta-line">列定义（{{ activeTable.headers.length }} 列）：{{ activeTable.headers.join('、') || '无' }}</div>
          <label class="field">
            <span>DDL / 结构声明</span>
            <textarea readonly rows="8" :value="activeTable.ddl || '未配置 DDL'" />
          </label>
          <label class="field">
            <span>表说明 / 填表提示</span>
            <textarea v-model="ruleNote" rows="4" :readonly="!activeTable.editable" />
          </label>
          <FButton v-if="activeTable.editable" variant="secondary" @click="onSaveTableRule">保存表说明</FButton>
        </div>

        <!-- 更新规则 -->
        <div v-else-if="detailTab === 'rules'" class="detail-section">
          <FAlert tone="info" title="作用域区分">
            上方频率与跳过层数仅作用于「{{ activeTable.name }}」；下方批大小与回看层数属于全局默认设置。
          </FAlert>
          <label class="field">
            <span>本表更新频率（0 = 停用）</span>
            <input v-model.number="ruleFreq" type="number" min="0" />
          </label>
          <label class="field">
            <span>本表跳过最新 AI 回复数</span>
            <input v-model.number="ruleSkip" type="number" min="0" />
          </label>
          <FButton variant="secondary" :disabled="!activeTable.editable" @click="onSaveTableRule">保存本表规则</FButton>

          <hr class="sep" />
          <label class="field">
            <span>全局手动分批大小（影响所有表）</span>
            <input v-model.number="globalBatch" type="number" min="1" />
          </label>
          <label class="field">
            <span>全局手动回看层数（影响所有表）</span>
            <input v-model.number="globalDepth" type="number" min="0" />
          </label>
          <FButton variant="secondary" @click="onSaveGlobalRule">保存全局默认</FButton>
        </div>

        <!-- 参考来源 -->
        <div v-else class="detail-section">
          <label class="field">
            <span>世界书注入目标</span>
            <input v-model="injectionTarget" type="text" placeholder="character 或自定义世界书名" />
          </label>
          <div v-if="availableBooks.length" class="book-list">
            <label v-for="book in availableBooks" :key="book" class="book-item">
              <input type="checkbox" :checked="selectedBooks.includes(book)" @change="toggleBook(book)" />
              <span>{{ book }}</span>
            </label>
          </div>
          <div v-else class="meta-line">当前已选：{{ selectedBooks.length ? selectedBooks.join('、') : '默认/未指定' }}</div>
          <FButton variant="secondary" @click="onSaveSources">保存来源与注入目标</FButton>
        </div>
      </template>

      <template #footer>
        <FButton variant="secondary" @click="sheetOpen = false">返回</FButton>
        <FButton v-if="detailTab === 'data' && activeTable?.editable" variant="primary" :loading="saving" @click="onSaveData">
          保存修改
        </FButton>
      </template>
    </FSheet>

    <!-- 模板管理抽屉 -->
    <FSheet :open="templateSheetOpen" title="模板预设管理" @close="templateSheetOpen = false">
      <label class="field">
        <span>切换模板（仅影响当前聊天）</span>
        <select v-model="targetTemplate">
          <option v-for="name in templates.names" :key="name" :value="name">{{ name }}</option>
        </select>
      </label>
      <div class="action-bar">
        <FButton variant="primary" :disabled="!targetTemplate" @click="onSwitchTemplate">应用所选模板</FButton>
        <FButton variant="secondary" @click="onExportTemplate">导出当前模板 JSON</FButton>
      </div>
      <hr class="sep" />
      <label class="field">
        <span>新模板预设名称</span>
        <input v-model="newTemplateName" type="text" placeholder="例如：长篇 RPG 模板" />
      </label>
      <label class="field">
        <span>导入模板 JSON</span>
        <textarea v-model="importTemplateJson" rows="6" placeholder="粘贴模板 JSON 内容" />
      </label>
      <FButton variant="secondary" :disabled="!newTemplateName.trim() || !importTemplateJson.trim()" @click="onImportTemplate">
        保存为模板预设
      </FButton>
    </FSheet>

    <!-- 只读 SQL 控制台 -->
    <FSheet :open="sqlSheetOpen" title="SQL 只读查询" @close="sqlSheetOpen = false">
      <label class="field">
        <span>查询语句（仅允许 SELECT / PRAGMA / WITH / EXPLAIN）</span>
        <textarea v-model="sqlText" rows="5" />
      </label>
      <FButton variant="primary" @click="onRunSql">执行查询</FButton>
      <textarea v-if="sqlOutput" readonly rows="10" :value="sqlOutput" />
    </FSheet>
  </div>
</template>

<style scoped>
.tables-view {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.template-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 12px 16px;
  border: 1px solid var(--acu-border);
  border-radius: var(--acu-radius-md);
  background: var(--acu-bg-1);
  font-size: var(--acu-font-base);
}
.table-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
  gap: 12px;
}
.table-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 16px;
  border: 1px solid var(--acu-border);
  border-radius: var(--acu-radius-lg);
  background: var(--acu-bg-1);
  color: var(--acu-text-1);
  text-align: left;
  cursor: pointer;
  min-height: 88px;
}
.table-card.is-active {
  border-color: var(--acu-accent);
}
.table-card__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: var(--acu-font-base);
}
.meta-line {
  font-size: var(--acu-font-secondary);
  color: var(--acu-text-2);
}
.detail-section {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.editor-scroll {
  overflow-x: auto;
  border: 1px solid var(--acu-border);
  border-radius: var(--acu-radius-md);
}
.editor-table {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--acu-font-secondary);
}
.editor-table th,
.editor-table td {
  padding: 8px;
  border-bottom: 1px solid var(--acu-border);
  text-align: left;
  vertical-align: top;
}
.cell-input {
  width: 100%;
  min-width: 110px;
  min-height: 44px;
  padding: 6px 10px;
  border: 1px solid var(--acu-border);
  border-radius: var(--acu-radius-sm);
  background: var(--acu-bg-0);
  color: var(--acu-text-1);
  font-size: var(--acu-font-base);
}
.del-btn {
  min-height: 44px;
  padding: 0 10px;
  border: 1px solid var(--acu-border);
  border-radius: var(--acu-radius-sm);
  background: transparent;
  color: var(--acu-danger);
  font-size: var(--acu-font-secondary);
  cursor: pointer;
}
.empty-cell {
  text-align: center;
  color: var(--acu-text-2);
  padding: 20px;
}
.field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: var(--acu-font-base);
  font-weight: 600;
}
.field input,
.field select,
.field textarea {
  min-height: 44px;
  padding: 10px 12px;
  border: 1px solid var(--acu-border-2);
  border-radius: var(--acu-radius-sm);
  background: var(--acu-bg-0);
  color: var(--acu-text-1);
  font-size: var(--acu-font-base);
  font-family: var(--acu-font-mono);
}
.book-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 260px;
  overflow-y: auto;
}
.book-item {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 44px;
  padding: 6px 10px;
  border: 1px solid var(--acu-border);
  border-radius: var(--acu-radius-sm);
  background: var(--acu-bg-0);
  font-size: var(--acu-font-base);
}
.book-item input[type='checkbox'] {
  width: 20px;
  height: 20px;
}
.sep {
  border: 0;
  border-top: 1px solid var(--acu-border);
  margin: 4px 0;
}
.action-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
</style>

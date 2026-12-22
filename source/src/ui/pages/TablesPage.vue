<template>
  <div class="ub-page tbl-page">
    <header class="ub-page__head">
      <div class="ub-page__heading">
        <h2 class="ub-page__title">表格概览</h2>
        <p class="ub-page__lead">查看当前聊天的数据库表格，快速预览、导出或手动更新所选表。</p>
      </div>
      <div class="ub-page__actions">
        <UbButton variant="ghost" size="sm" :loading="tableStore.isLoading" @click="refreshAll">刷新</UbButton>
        <UbButton variant="primary" size="sm" @click="openVisualizer">打开全屏可视化编辑器</UbButton>
      </div>
    </header>

    <div v-if="tableStore.lastError" class="ub-banner ub-banner--error">{{ tableStore.lastError }}</div>

    <UbCard title="表格列表" :subtitle="`共 ${sheets.length} 张表`">
      <UbEmptyState
        v-if="!sheets.length"
        title="当前聊天还没有数据库表格"
        description="发送消息触发首次填表，或在模板页选择模板后，表格会出现在这里。"
        icon="fa-solid fa-table-list"
      />
      <div v-else class="tbl-list">
        <button
          v-for="entry in sheets"
          :key="entry.sheetKey"
          type="button"
          class="tbl-item"
          :class="{ 'is-active': entry.sheetKey === tableStore.selectedSheetKey }"
          @click="tableStore.selectSheet(entry.sheetKey)"
        >
          <span class="tbl-item__main">
            <span class="tbl-item__name">{{ entry.sheet.name || entry.sheetKey }}</span>
            <span class="tbl-item__meta">
              <UbBadge size="sm" tone="neutral">{{ rowCount(entry.sheet) }} 行</UbBadge>
              <UbBadge size="sm" :tone="updateTone(entry.sheet)">{{ updateLabel(entry.sheet) }}</UbBadge>
              <UbBadge size="sm" :tone="entry.sheet.exportConfig?.enabled ? 'success' : 'neutral'">
                {{ entry.sheet.exportConfig?.enabled ? '导出已启用' : '未启用导出' }}
              </UbBadge>
            </span>
          </span>
          <i class="fa-solid fa-chevron-right tbl-item__arrow" aria-hidden="true"></i>
        </button>
      </div>
    </UbCard>

    <template v-if="selectedEntry">
      <UbCard title="快速操作" :subtitle="selectedEntry.sheet.name || selectedEntry.sheetKey">
        <template #header-actions>
          <UbBadge v-if="tableStore.isUpdating" tone="accent" size="sm">更新中</UbBadge>
        </template>
        <div class="tbl-actions">
          <UbButton variant="secondary" size="sm" @click="exportSelectedJson">
            <i class="fa-solid fa-file-code" aria-hidden="true"></i>导出 JSON
          </UbButton>
          <UbButton variant="secondary" size="sm" @click="exportSelectedCsv">
            <i class="fa-solid fa-file-csv" aria-hidden="true"></i>导出 CSV
          </UbButton>
          <UbButton
            variant="primary"
            size="sm"
            :loading="tableStore.isUpdating"
            :disabled="!tableStore.selectedSheetKey"
            @click="updateCurrentSheet"
          >
            <i class="fa-solid fa-rotate" aria-hidden="true"></i>立即更新当前表
          </UbButton>
          <UbButton v-if="tableStore.isUpdating" variant="danger" size="sm" @click="tableStore.stopUpdate()">停止更新</UbButton>
        </div>
        <div v-if="tableStore.updateProgress.running || tableStore.updateProgress.message" class="tbl-progress">
          <div class="tbl-progress__bar" role="progressbar" :aria-valuenow="progressPercent ?? undefined">
            <span class="tbl-progress__fill" :style="{ width: `${progressPercent ?? 12}%` }"></span>
          </div>
          <p class="tbl-progress__text">{{ tableStore.updateProgress.message || '正在更新表格…' }}</p>
        </div>
        <p v-if="updateResultText" class="tbl-result">{{ updateResultText }}</p>
      </UbCard>

      <UbCard title="当前表配置" subtitle="自动更新与导出配置会写入当前聊天模板。">
        <div class="tbl-config">
          <UbSwitch
            :model-value="updateEnabled"
            label="参与自动更新"
            :description="updateConfigDescription"
            :disabled="configBusy"
            @update:model-value="toggleUpdateEnabled"
          />
          <UbSwitch
            :model-value="exportEnabled"
            label="导出到世界书"
            description="开启后，同步世界书时会为这张表生成对应条目。"
            :disabled="configBusy"
            @update:model-value="toggleExportEnabled"
          />
          <UbSwitch
            :model-value="injectIntoWorldbook"
            label="写入世界书条目"
            description="关闭后保留表数据，但不会把可读表格注入世界书。"
            :disabled="configBusy"
            @update:model-value="toggleInjectIntoWorldbook"
          />
        </div>
      </UbCard>

      <UbCard title="数据预览" :subtitle="previewSubtitle">
        <UbEmptyState
          v-if="!previewColumns.length"
          title="这张表暂无列"
          description="表格还没有表头或数据行。"
          icon="fa-solid fa-table-cells"
        />
        <div v-else class="tbl-preview">
          <div class="tbl-preview__scroll">
            <table class="tbl-table">
              <thead>
                <tr>
                  <th v-for="col in previewColumns" :key="col.index" scope="col">{{ col.label || `列 ${col.index}` }}</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(row, rowIndex) in previewRows" :key="rowIndex">
                  <td v-for="col in previewColumns" :key="col.index">{{ cellText(row[col.index]) }}</td>
                </tr>
              </tbody>
            </table>
          </div>
          <p v-if="!previewRows.length" class="tbl-preview__empty">暂无数据行。</p>
          <p v-if="hiddenRowCount > 0" class="tbl-preview__hint">仅预览前 {{ PREVIEW_ROW_LIMIT }} 行，另有 {{ hiddenRowCount }} 行未显示。</p>
        </div>
      </UbCard>
    </template>

    <UbEmptyState
      v-else-if="sheets.length"
      title="请选择一张表"
      description="从上方列表中选择表格以查看预览、配置和快捷操作。"
      icon="fa-solid fa-hand-pointer"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import type { TableCellValue, TableDatabase, TableSheet } from '../../core/types';
import { isTableSheet } from '../../core/types/table';
import { downloadTextFile } from '../bootstrap/host-download';
import { showUiToast } from '../bootstrap/toast-bus';
import { UbBadge, UbButton, UbCard, UbEmptyState, UbSwitch } from '../primitives';
import { getUiRuntimeBridge, useAppStore, useSettingsStore, useTableStore } from '../stores';
import { formatCsv } from '../../services/visualizer';

const PREVIEW_ROW_LIMIT = 50;

const tableStore = useTableStore();
const appStore = useAppStore();
const settingsStore = useSettingsStore();

const configBusy = ref(false);

const sheets = computed(() => tableStore.sheets);
const selectedEntry = computed(() => tableStore.selectedSheet);
const selectedSheet = computed<TableSheet | null>(() => selectedEntry.value?.sheet ?? null);

const globalFrequency = computed(() => {
  const value = Number(settingsStore.settings.autoUpdateFrequency);
  return Number.isFinite(value) ? value : 1;
});

const updateEnabled = computed(() => {
  const config = selectedSheet.value?.updateConfig;
  if (!config) return false;
  return Number(config.updateFrequency) !== 0;
});

const exportEnabled = computed(() => Boolean(selectedSheet.value?.exportConfig?.enabled));
const injectIntoWorldbook = computed(() => selectedSheet.value?.exportConfig?.injectIntoWorldbook !== false);

const updateConfigDescription = computed(() => {
  const config = selectedSheet.value?.updateConfig;
  if (!config) return '跟随全局设置。';
  const frequency = Number(config.updateFrequency);
  if (frequency === 0) return '已停用：这张表不会自动更新，仍可手动更新。';
  if (!Number.isFinite(frequency) || frequency === -1) return `跟随全局：每 ${globalFrequency.value} 层更新一次。`;
  return `每 ${Math.max(1, Math.trunc(frequency))} 层更新一次。`;
});

const previewColumns = computed(() => {
  const content = selectedSheet.value?.content ?? [];
  const header = Array.isArray(content[0]) ? content[0] : [];
  const start = header[0] === 'row_id' ? 1 : 0;
  return header
    .slice(start)
    .map((cell, offset) => ({ index: start + offset, label: cell == null ? '' : String(cell) }));
});

const previewRows = computed(() => {
  const content = selectedSheet.value?.content ?? [];
  return content.slice(1, PREVIEW_ROW_LIMIT + 1).filter((row): row is TableCellValue[] => Array.isArray(row));
});

const hiddenRowCount = computed(() => Math.max(0, rowCount(selectedSheet.value) - PREVIEW_ROW_LIMIT));

const previewSubtitle = computed(() => {
  if (!selectedEntry.value) return '';
  const count = rowCount(selectedSheet.value);
  return `${selectedEntry.value.sheetKey} · 共 ${count} 行`;
});

const progressPercent = computed(() => {
  const progress = tableStore.updateProgress.progress;
  if (typeof progress !== 'number' || !Number.isFinite(progress)) return null;
  return Math.max(0, Math.min(100, Math.round(progress * 100)));
});

const updateResultText = computed(() => {
  const result = tableStore.lastUpdateResult;
  if (!result) return '';
  if (result.ok) {
    const changed = Array.isArray(result.changedSheetKeys) ? result.changedSheetKeys.length : 0;
    const filled = Array.isArray(result.filledSheetKeys) ? result.filledSheetKeys.length : 0;
    return `上次更新完成：填写 ${filled} 张表，变更 ${changed} 张表。`;
  }
  return `上次更新失败：${result.error || '未知错误'}`;
});

function rowCount(sheet: TableSheet | null): number {
  if (!sheet || !Array.isArray(sheet.content)) return 0;
  return Math.max(0, sheet.content.length - 1);
}

function updateLabel(sheet: TableSheet): string {
  const frequency = Number(sheet.updateConfig?.updateFrequency);
  if (frequency === 0) return '不自动更新';
  if (!Number.isFinite(frequency) || frequency === -1) return `跟随全局 · 每 ${globalFrequency.value} 层`;
  return `每 ${Math.max(1, Math.trunc(frequency))} 层`;
}

function updateTone(sheet: TableSheet): 'neutral' | 'accent' | 'success' | 'warn' | 'danger' {
  const frequency = Number(sheet.updateConfig?.updateFrequency);
  if (frequency === 0) return 'neutral';
  return frequency > 0 ? 'accent' : 'success';
}

function cellText(value: TableCellValue | undefined): string {
  if (value === null || value === undefined) return '';
  return String(value);
}

function safeFilename(value: string): string {
  return String(value || 'sheet').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 80) || 'sheet';
}

function notify(kind: 'success' | 'error' | 'warning' | 'info', text: string): void {
  showUiToast({ kind, text });
}

async function refreshAll(): Promise<void> {
  await tableStore.refresh();
}

function openVisualizer(): void {
  appStore.setVisualizerOpen(true);
}

function exportSelectedJson(): void {
  const entry = selectedEntry.value;
  if (!entry) {
    notify('warning', '请先选择要导出的表。');
    return;
  }
  const payload = { sheetKey: entry.sheetKey, sheet: entry.sheet };
  downloadTextFile(
    `TavernDB_${safeFilename(entry.sheet.name || entry.sheetKey)}.json`,
    JSON.stringify(payload, null, 2),
    'application/json',
  );
  notify('success', '表格 JSON 已导出。');
}

function exportSelectedCsv(): void {
  const entry = selectedEntry.value;
  if (!entry) {
    notify('warning', '请先选择要导出的表。');
    return;
  }
  const rows = (entry.sheet.content ?? []).map((row) =>
    (Array.isArray(row) ? row : []).map((cell) => (cell == null ? '' : String(cell))),
  );
  const csv = `\uFEFF${formatCsv(rows)}`;
  downloadTextFile(
    `TavernDB_${safeFilename(entry.sheet.name || entry.sheetKey)}.csv`,
    csv,
    'text/csv;charset=utf-8',
  );
  notify('success', '表格 CSV 已导出。');
}

async function updateCurrentSheet(): Promise<void> {
  const key = tableStore.selectedSheetKey;
  if (!key) {
    notify('warning', '请先选择要更新的表。');
    return;
  }
  const result = await tableStore.triggerManualUpdate({ sheetKeys: [key] });
  if (!result) {
    notify('error', tableStore.lastError || '手动更新失败。');
    return;
  }
  if (result.ok) notify('success', '当前表更新完成。');
  else notify('error', result.error || '当前表更新失败。');
}

async function patchSelectedSheet(mutator: (sheet: TableSheet) => void): Promise<void> {
  const entry = selectedEntry.value;
  const database = tableStore.database;
  const bridge = getUiRuntimeBridge();
  if (!entry || !database) {
    notify('warning', '当前没有可编辑的表格数据。');
    return;
  }
  if (!bridge) {
    notify('error', '运行环境尚未就绪。');
    return;
  }
  const next = JSON.parse(JSON.stringify(database)) as TableDatabase;
  const target = next[entry.sheetKey];
  if (!isTableSheet(target)) {
    notify('error', '找不到目标表格。');
    return;
  }
  mutator(target);
  configBusy.value = true;
  try {
    const result = await bridge.visualizer.commit({ target: 'template-chat', data: next });
    if (!result.ok) {
      notify('error', result.error || '保存表配置失败。');
      return;
    }
    await tableStore.refresh();
    notify('success', '表配置已保存。');
  } catch (error) {
    notify('error', error instanceof Error ? error.message : String(error));
  } finally {
    configBusy.value = false;
  }
}

function toggleUpdateEnabled(next: boolean): void {
  void patchSelectedSheet((sheet) => {
    sheet.updateConfig = { ...sheet.updateConfig, updateFrequency: next ? -1 : 0 };
  });
}

function toggleExportEnabled(next: boolean): void {
  void patchSelectedSheet((sheet) => {
    sheet.exportConfig = { ...sheet.exportConfig, enabled: next };
  });
}

function toggleInjectIntoWorldbook(next: boolean): void {
  void patchSelectedSheet((sheet) => {
    sheet.exportConfig = { ...sheet.exportConfig, injectIntoWorldbook: next };
  });
}

onMounted(() => {
  void tableStore.refresh();
});
</script>

<style scoped>
.ub-page {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s4, 16px);
  min-width: 0;
  color: var(--ub-text, var(--acu-text-1, #e8ebf2));
}

.ub-page__head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--ub-s3, 12px);
  flex-wrap: wrap;
}

.ub-page__heading {
  min-width: 0;
}

.ub-page__title {
  margin: 0;
  font-size: var(--ub-fs-lg, 18px);
  font-weight: 700;
  letter-spacing: -0.01em;
}

.ub-page__lead {
  margin: 4px 0 0;
  color: var(--ub-text-muted, var(--acu-text-2, #b8c0cf));
  font-size: var(--ub-fs-sm, 13px);
  line-height: 1.55;
}

.ub-page__actions {
  display: flex;
  align-items: center;
  gap: var(--ub-s2, 8px);
  flex-wrap: wrap;
}

.ub-banner {
  padding: var(--ub-s2, 8px) var(--ub-s3, 12px);
  border-radius: var(--ub-radius, 10px);
  font-size: var(--ub-fs-sm, 13px);
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.ub-banner--error {
  border: 1px solid color-mix(in srgb, var(--ub-danger, #f05a65) 40%, transparent);
  background: var(--ub-danger-soft, color-mix(in srgb, var(--ub-danger, #f05a65) 12%, transparent));
  color: var(--ub-danger, #f05a65);
}

.tbl-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.tbl-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--ub-s3, 12px);
  width: 100%;
  padding: 10px 12px;
  border: 1px solid var(--ub-border, var(--acu-border-2, #2c3342));
  border-radius: var(--ub-radius, 10px);
  background: var(--ub-surface-2, var(--acu-bg-2, #1e232d));
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
  transition: border-color 0.14s ease, background-color 0.14s ease;
}

.tbl-item:hover {
  border-color: var(--ub-accent, var(--acu-accent, #6d8cff));
}

.tbl-item.is-active {
  border-color: var(--ub-accent, var(--acu-accent, #6d8cff));
  background: var(--ub-accent-soft, color-mix(in srgb, var(--ub-accent, #6d8cff) 12%, transparent));
}

.tbl-item:focus-visible {
  outline: 2px solid var(--ub-accent, var(--acu-accent, #6d8cff));
  outline-offset: 2px;
}

.tbl-item__main {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}

.tbl-item__name {
  font-size: var(--ub-fs-sm, 13px);
  font-weight: 700;
  overflow-wrap: anywhere;
}

.tbl-item__meta {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.tbl-item__arrow {
  flex: 0 0 auto;
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-size: 12px;
}

.tbl-actions {
  display: flex;
  align-items: center;
  gap: var(--ub-s2, 8px);
  flex-wrap: wrap;
}

.tbl-progress {
  margin-top: var(--ub-s3, 12px);
}

.tbl-progress__bar {
  height: 6px;
  border-radius: 999px;
  background: var(--ub-surface-2, var(--acu-bg-2, #1e232d));
  overflow: hidden;
}

.tbl-progress__fill {
  display: block;
  height: 100%;
  border-radius: inherit;
  background: var(--ub-accent, var(--acu-accent, #6d8cff));
  transition: width 0.2s ease;
}

.tbl-progress__text,
.tbl-result {
  margin: 8px 0 0;
  color: var(--ub-text-muted, var(--acu-text-2, #b8c0cf));
  font-size: var(--ub-fs-xs, 12px);
  line-height: 1.5;
}

.tbl-config {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s3, 12px);
}

.tbl-preview__scroll {
  overflow-x: auto;
  border: 1px solid var(--ub-border, var(--acu-border-2, #2c3342));
  border-radius: var(--ub-radius, 10px);
}

.tbl-table {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--ub-fs-xs, 12px);
}

.tbl-table th,
.tbl-table td {
  max-width: 260px;
  padding: 8px 10px;
  border-bottom: 1px solid var(--ub-border, var(--acu-border-2, #2c3342));
  text-align: left;
  vertical-align: top;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}

.tbl-table th {
  position: sticky;
  top: 0;
  background: var(--ub-surface-2, var(--acu-bg-2, #1e232d));
  color: var(--ub-text-muted, var(--acu-text-2, #b8c0cf));
  font-weight: 700;
  white-space: nowrap;
}

.tbl-table tbody tr:last-child td {
  border-bottom: 0;
}

.tbl-preview__empty,
.tbl-preview__hint {
  margin: 8px 0 0;
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-size: var(--ub-fs-xs, 12px);
}

@media (max-width: 640px) {
  .ub-page__actions {
    width: 100%;
  }
}
</style>

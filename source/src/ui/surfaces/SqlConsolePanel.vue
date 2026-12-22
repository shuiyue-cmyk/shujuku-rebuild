<template>
  <section class="sql-console" :aria-label="SQL_COPY.title">
    <div class="sql-console__layout">
      <div class="sql-console__main">
        <UbCard :title="SQL_COPY.editorLabel" :subtitle="SQL_COPY.runShortcut">
          <template #header-actions>
            <UbBadge v-if="devStore.sqlRunning" tone="accent" size="sm">{{ SQL_COPY.running }}</UbBadge>
          </template>

          <textarea
            :id="editorId"
            ref="editorRef"
            class="sql-editor"
            :value="devStore.sqlDraft"
            :placeholder="SQL_COPY.placeholder"
            :aria-label="SQL_COPY.editorLabel"
            rows="7"
            spellcheck="false"
            autocapitalize="off"
            autocomplete="off"
            @input="onEditorInput"
            @select="syncSelection"
            @keyup="syncSelection"
            @mouseup="syncSelection"
            @keydown="onEditorKeydown"
          ></textarea>

          <div class="sql-quick" aria-label="示例查询">
            <button
              v-for="item in quickQueries"
              :key="item.id"
              type="button"
              class="sql-chip"
              :title="item.sql"
              @click="applyQuickQuery(item.sql)"
            >
              <i class="fa-solid fa-wand-magic-sparkles" aria-hidden="true"></i>
              <span>{{ item.label }}</span>
            </button>
          </div>

          <div class="sql-toolbar">
            <div class="sql-toolbar__actions">
              <UbButton variant="primary" :loading="devStore.sqlRunning" @click="run(false)">
                {{ SQL_COPY.run }}
              </UbButton>
              <UbButton
                variant="outline"
                :loading="devStore.sqlRunning"
                :disabled="!hasSelection"
                @click="run(true)"
              >
                {{ SQL_COPY.executeSelection }}
              </UbButton>
              <UbButton variant="ghost" :disabled="devStore.sqlRunning" @click="clearSql">
                {{ SQL_COPY.clear }}
              </UbButton>
            </div>
            <UbSwitch
              v-model="strictDml"
              class="sql-toolbar__strict"
              :label="SQL_COPY.strictDml"
              :description="SQL_COPY.strictDmlHint"
            />
          </div>
        </UbCard>

        <UbCard :title="SQL_COPY.result">
          <template #header-actions>
            <div class="sql-result__actions">
              <UbBadge v-if="result" :tone="resultTone" size="sm">{{ resultLabel }}</UbBadge>
              <UbButton
                v-if="result"
                variant="ghost"
                size="sm"
                :disabled="devStore.sqlRunning"
                @click="devStore.clearSqlResult()"
              >
                {{ COMMON_ACTIONS.clear }}
              </UbButton>
            </div>
          </template>

          <div v-if="!result" class="sql-result__idle">
            <UbEmptyState
              :title="SQL_COPY.noResult"
              :description="SQL_COPY.errorHint"
              icon="fa-solid fa-table-columns"
            />
          </div>

          <template v-else>
            <div class="sql-result__meta">
              <span v-if="result.kind === 'query'" class="sql-result__metric">
                {{ SQL_COPY.rowCount }} <strong>{{ result.rowCount }}</strong>
              </span>
              <span v-else-if="result.kind === 'mutation'" class="sql-result__metric">
                {{ SQL_COPY.rowsAffected }} <strong>{{ result.changes }}</strong>
              </span>
              <span class="sql-result__metric">
                耗时 <strong>{{ result.durationMs }} ms</strong>
              </span>
              <UbBadge v-if="result.truncated" tone="warn" size="sm">{{ SQL_COPY.truncated }}</UbBadge>
            </div>

            <div v-if="resultError" class="sql-result__error" role="alert">
              <i class="fa-solid fa-circle-exclamation" aria-hidden="true"></i>
              <div>
                <p class="sql-result__error-text">{{ resultError }}</p>
                <p class="sql-result__error-hint">{{ SQL_COPY.errorHint }}</p>
              </div>
            </div>

            <template v-if="result.ok && result.kind === 'query'">
              <div v-if="columns.length" class="sql-result__table-wrap">
                <table class="sql-result__table">
                  <thead>
                    <tr>
                      <th class="sql-result__num" scope="col">#</th>
                      <th v-for="column in columns" :key="column" scope="col">{{ column }}</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr v-for="(row, rowIndex) in pagedRows" :key="(page - 1) * PAGE_SIZE + rowIndex">
                      <td class="sql-result__num">{{ (page - 1) * PAGE_SIZE + rowIndex + 1 }}</td>
                      <td
                        v-for="(column, columnIndex) in columns"
                        :key="column"
                        :class="{ 'is-null': isNullCell(row[columnIndex]) }"
                      >
                        {{ formatCell(row[columnIndex]) }}
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <p v-if="rows.length === 0" class="sql-result__empty-note">查询成功，没有返回行。</p>

              <div v-if="pageCount > 1" class="sql-result__pagination">
                <UbButton variant="ghost" size="sm" :disabled="page <= 1" @click="page -= 1">
                  {{ COMMON_ACTIONS.prevPage }}
                </UbButton>
                <span class="sql-result__page-info">
                  {{ SQL_COPY.pagination }} · {{ page }} / {{ pageCount }}
                </span>
                <UbButton variant="ghost" size="sm" :disabled="page >= pageCount" @click="page += 1">
                  {{ COMMON_ACTIONS.nextPage }}
                </UbButton>
              </div>
            </template>

            <div v-else-if="result.ok && result.kind === 'mutation'" class="sql-result__success">
              <i class="fa-solid fa-circle-check" aria-hidden="true"></i>
              <span>{{ SQL_COPY.success }} · {{ SQL_COPY.rowsAffected }} {{ result.changes }}</span>
            </div>

            <ul v-if="result.errors.length > 1" class="sql-result__errors">
              <li v-for="(message, index) in result.errors" :key="index">{{ message }}</li>
            </ul>
          </template>
        </UbCard>
      </div>

      <UbCard class="sql-history" :title="SQL_COPY.history">
        <template #header-actions>
          <UbButton
            v-if="devStore.sqlHistory.length > 0"
            variant="ghost"
            size="sm"
            @click="devStore.clearSqlHistory()"
          >
            {{ SQL_COPY.clearHistory }}
          </UbButton>
        </template>

        <p v-if="devStore.sqlHistory.length === 0" class="sql-history__empty">{{ SQL_COPY.historyEmpty }}</p>
        <ul v-else class="sql-history__list">
          <li
            v-for="item in devStore.sqlHistory"
            :key="item.id"
            class="sql-history__item"
            :class="{ 'is-error': !item.ok }"
          >
            <div class="sql-history__top">
              <UbBadge :tone="historyTone(item)" size="sm">{{ historyKindLabel(item) }}</UbBadge>
              <span class="sql-history__time">{{ formatTime(item.at) }}</span>
              <span class="sql-history__meta">{{ historyMeta(item) }}</span>
            </div>
            <code class="sql-history__sql">{{ item.sql }}</code>
            <p v-if="item.error" class="sql-history__error">{{ item.error }}</p>
            <div class="sql-history__foot">
              <UbButton variant="ghost" size="sm" @click="useHistory(item)">
                {{ SQL_COPY.fillEditor }}
              </UbButton>
            </div>
          </li>
        </ul>
      </UbCard>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, ref, useId, watch } from 'vue';
import type { SqlValue } from '../../core/types/table';
import { ADVANCED_TOOLS_COPY, COMMON_ACTIONS } from '../copy';
import { showUiToast } from '../bootstrap/toast-bus';
import { UbBadge, UbButton, UbCard, UbEmptyState, UbSwitch } from '../primitives';
import { getSheetIdentity } from '../../services/table/sheet-identity';
import { useDevStore, type SqlConsoleHistoryEntry } from '../stores/dev-store';
import { useTableStore } from '../stores/table-store';

const props = withDefaults(defineProps<{ idPrefix?: string }>(), {
  idPrefix: 'ub-sql',
});

const SQL_COPY = ADVANCED_TOOLS_COPY.sql;
const PAGE_SIZE = 50;

const devStore = useDevStore();
const tableStore = useTableStore();
const uid = useId();
const editorId = `${props.idPrefix || 'ub-sql'}-editor-${uid}`;

const editorRef = ref<HTMLTextAreaElement | null>(null);
const strictDml = ref(false);
const hasSelection = ref(false);
const page = ref(1);

const result = computed(() => devStore.sqlLastResult);
const rows = computed<SqlValue[][]>(() => result.value?.rows ?? []);
const columns = computed<string[]>(() => {
  const declared = result.value?.columns ?? [];
  if (declared.length > 0) return declared;
  const first = rows.value[0];
  return Array.isArray(first) ? first.map((_, index) => `列 ${index + 1}`) : [];
});
const pageCount = computed(() => Math.max(1, Math.ceil(rows.value.length / PAGE_SIZE)));
const pagedRows = computed(() =>
  rows.value.slice((page.value - 1) * PAGE_SIZE, page.value * PAGE_SIZE),
);
const resultError = computed(() => {
  const current = result.value;
  if (!current) return '';
  return current.error || current.errors[0] || '';
});
const resultLabel = computed(() =>
  result.value && result.value.ok && result.value.kind !== 'error' ? SQL_COPY.success : SQL_COPY.failed,
);
const resultTone = computed<'success' | 'accent' | 'danger'>(() => {
  const current = result.value;
  if (!current || !current.ok || current.kind === 'error') return 'danger';
  return current.kind === 'mutation' ? 'accent' : 'success';
});

const quickQueries = computed(() => {
  const firstSheet = tableStore.sheets[0];
  const items: Array<{ id: string; label: string; sql: string }> = [
    {
      id: 'tables',
      label: SQL_COPY.showTables,
      sql: "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_acu_%' ORDER BY name;",
    },
    {
      id: 'schema',
      label: SQL_COPY.showSchema,
      sql: "SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_acu_%' ORDER BY name;",
    },
  ];
  if (firstSheet) {
    const identity = getSheetIdentity(firstSheet.sheet, firstSheet.sheetKey);
    const displayName = String(firstSheet.sheet.name ?? '').trim() || firstSheet.sheetKey;
    const quoted = identity.physicalTableName.replace(/"/g, '""');
    items.push({
      id: 'sample',
      label: `预览「${displayName}」前 20 行`,
      sql: `SELECT * FROM "${quoted}" LIMIT 20;`,
    });
    items.push({
      id: 'count',
      label: `统计「${displayName}」行数`,
      sql: `SELECT COUNT(*) AS total FROM "${quoted}";`,
    });
  }
  return items;
});

watch(() => devStore.sqlLastResult, () => {
  page.value = 1;
});

function onEditorInput(event: Event): void {
  const target = event.target as HTMLTextAreaElement | null;
  devStore.setSqlDraft(target?.value ?? '');
  syncSelection();
}

function syncSelection(): void {
  const el = editorRef.value;
  hasSelection.value = Boolean(el && el.selectionStart !== el.selectionEnd);
}

function readEditorSql(selectionOnly: boolean): string {
  const draft = devStore.sqlDraft;
  const el = editorRef.value;
  if (selectionOnly && el && el.selectionStart !== el.selectionEnd) {
    return draft.slice(el.selectionStart, el.selectionEnd).trim();
  }
  return draft.trim();
}

async function run(selectionOnly: boolean): Promise<void> {
  if (devStore.sqlRunning) return;
  const sql = readEditorSql(selectionOnly);
  if (!sql) {
    showUiToast({ kind: 'warning', text: SQL_COPY.emptySql });
    return;
  }
  const outcome = await devStore.runSql(sql, { strictDml: strictDml.value });
  if (outcome.ok && outcome.kind === 'mutation') {
    await tableStore.refresh();
  }
  if (!outcome.ok && outcome.error) {
    showUiToast({ kind: 'error', text: outcome.error });
  }
}

function onEditorKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Enter' || (!event.ctrlKey && !event.metaKey)) return;
  event.preventDefault();
  syncSelection();
  void run(hasSelection.value);
}

function clearSql(): void {
  devStore.setSqlDraft('');
  hasSelection.value = false;
  editorRef.value?.focus();
}

function applyQuickQuery(sql: string): void {
  devStore.setSqlDraft(sql);
  hasSelection.value = false;
  editorRef.value?.focus();
}

function useHistory(item: SqlConsoleHistoryEntry): void {
  if (!devStore.useSqlHistoryEntry(item.id)) return;
  hasSelection.value = false;
  editorRef.value?.focus();
}

function historyTone(item: SqlConsoleHistoryEntry): 'success' | 'accent' | 'danger' {
  if (!item.ok || item.kind === 'error') return 'danger';
  return item.kind === 'mutation' ? 'accent' : 'success';
}

function historyKindLabel(item: SqlConsoleHistoryEntry): string {
  if (!item.ok || item.kind === 'error') return '失败';
  return item.kind === 'mutation' ? '写操作' : '查询';
}

function historyMeta(item: SqlConsoleHistoryEntry): string {
  if (!item.ok) return `${item.durationMs} ms`;
  if (item.kind === 'mutation') return `${item.rowCount} 行受影响 · ${item.durationMs} ms`;
  return `${item.rowCount} 行 · ${item.durationMs} ms`;
}

function formatTime(timestamp: number): string {
  const date = new Date(timestamp);
  const time = date.toLocaleTimeString('zh-CN', { hour12: false });
  return `${time}.${String(date.getMilliseconds()).padStart(3, '0')}`;
}

function isNullCell(value: unknown): boolean {
  return value === null || value === undefined;
}

function formatCell(value: unknown): string {
  if (value === null || value === undefined) return 'NULL';
  if (value instanceof Uint8Array) return `BLOB(${value.byteLength})`;
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}
</script>

<style scoped>
.sql-console {
  min-width: 0;
  color: var(--ub-text, var(--acu-text-1, #e8ebf2));
}

.sql-console__layout {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(240px, 300px);
  gap: var(--ub-s4, 16px);
  align-items: start;
}

.sql-console__main {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s4, 16px);
  min-width: 0;
}

.sql-editor {
  display: block;
  width: 100%;
  min-height: 148px;
  padding: var(--ub-s3, 12px);
  border: 1px solid var(--ub-border, var(--acu-border-2, #2c3342));
  border-radius: var(--ub-radius, var(--acu-radius-sm, 9px));
  background: var(--ub-input-bg, var(--acu-bg-0, #0f1218));
  color: var(--ub-text, var(--acu-text-1, #e8ebf2));
  font-family: var(--ub-font-mono, var(--acu-font-mono, Consolas, Menlo, monospace));
  font-size: 13px;
  line-height: 1.6;
  resize: vertical;
  outline: none;
  tab-size: 2;
  transition: border-color 0.14s ease, box-shadow 0.14s ease;
}

.sql-editor::placeholder {
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  opacity: 1;
}

.sql-editor:focus {
  border-color: var(--ub-accent, var(--acu-accent, #6d8cff));
  box-shadow: 0 0 0 3px var(--ub-accent-soft, color-mix(in srgb, var(--ub-accent, #6d8cff) 16%, transparent));
}

.sql-quick {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: var(--ub-s3, 12px);
}

.sql-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  max-width: 100%;
  padding: 4px 10px;
  border: 1px solid var(--ub-border, var(--acu-border-2, #2c3342));
  border-radius: 999px;
  background: var(--ub-surface-2, var(--acu-bg-2, #1e232d));
  color: var(--ub-text-muted, var(--acu-text-2, #b8c0cf));
  font: inherit;
  font-size: 12px;
  font-weight: 600;
  line-height: 1.4;
  cursor: pointer;
  transition: border-color 0.14s ease, color 0.14s ease, background-color 0.14s ease;
}

.sql-chip span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sql-chip:hover {
  border-color: var(--ub-accent, var(--acu-accent, #6d8cff));
  color: var(--ub-accent, var(--acu-accent, #6d8cff));
}

.sql-chip:focus-visible {
  outline: 2px solid var(--ub-accent, var(--acu-accent, #6d8cff));
  outline-offset: 1px;
}

.sql-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--ub-s3, 12px);
  margin-top: var(--ub-s3, 12px);
}

.sql-toolbar__actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--ub-s2, 8px);
}

.sql-toolbar__strict {
  flex: 1 1 240px;
  max-width: 340px;
}

.sql-result__actions {
  display: flex;
  align-items: center;
  gap: 6px;
}

.sql-result__meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--ub-s3, 12px);
  margin-bottom: var(--ub-s3, 12px);
  color: var(--ub-text-muted, var(--acu-text-2, #b8c0cf));
  font-size: 12px;
}

.sql-result__metric strong {
  color: var(--ub-text, var(--acu-text-1, #e8ebf2));
  font-variant-numeric: tabular-nums;
}

.sql-result__error {
  display: flex;
  align-items: flex-start;
  gap: var(--ub-s2, 8px);
  margin-bottom: var(--ub-s3, 12px);
  padding: 10px 12px;
  border: 1px solid color-mix(in srgb, var(--ub-danger, var(--acu-danger, #f05a65)) 40%, transparent);
  border-radius: var(--ub-radius, var(--acu-radius-sm, 9px));
  background: color-mix(in srgb, var(--ub-danger, var(--acu-danger, #f05a65)) 10%, transparent);
  color: var(--ub-danger, var(--acu-danger, #f05a65));
  font-size: 13px;
  line-height: 1.5;
}

.sql-result__error-text {
  margin: 0;
  font-weight: 600;
  overflow-wrap: anywhere;
}

.sql-result__error-hint {
  margin: 4px 0 0;
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-size: 12px;
}

.sql-result__table-wrap {
  max-height: 420px;
  overflow: auto;
  border: 1px solid var(--ub-border, var(--acu-border-2, #2c3342));
  border-radius: var(--ub-radius, var(--acu-radius-sm, 9px));
  background: var(--ub-input-bg, var(--acu-bg-0, #0f1218));
}

.sql-result__table {
  width: 100%;
  border-collapse: collapse;
  font-family: var(--ub-font-mono, var(--acu-font-mono, Consolas, Menlo, monospace));
  font-size: 12px;
  line-height: 1.5;
}

.sql-result__table th,
.sql-result__table td {
  max-width: 320px;
  padding: 6px 10px;
  border-bottom: 1px solid var(--ub-border, var(--acu-border-2, #2c3342));
  text-align: left;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.sql-result__table th {
  position: sticky;
  top: 0;
  z-index: 1;
  background: var(--ub-surface-2, var(--acu-bg-2, #1e232d));
  color: var(--ub-text-muted, var(--acu-text-2, #b8c0cf));
  font-family: var(--ub-font-ui, var(--acu-font-ui, sans-serif));
  font-weight: 700;
}

.sql-result__table tbody tr:nth-child(even) {
  background: color-mix(in srgb, var(--ub-text, #e8ebf2) 3%, transparent);
}

.sql-result__table td.is-null {
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-style: italic;
}

.sql-result__table .sql-result__num {
  width: 1%;
  min-width: 44px;
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  text-align: right;
  font-variant-numeric: tabular-nums;
}

.sql-result__empty-note,
.sql-history__empty {
  margin: var(--ub-s2, 8px) 0 0;
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-size: 12px;
  line-height: 1.5;
}

.sql-result__pagination {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: var(--ub-s2, 8px);
  margin-top: var(--ub-s3, 12px);
}

.sql-result__page-info {
  color: var(--ub-text-muted, var(--acu-text-2, #b8c0cf));
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}

.sql-result__success {
  display: flex;
  align-items: center;
  gap: var(--ub-s2, 8px);
  padding: 10px 12px;
  border-radius: var(--ub-radius, var(--acu-radius-sm, 9px));
  background: color-mix(in srgb, var(--ub-success, var(--acu-success, #35c27e)) 12%, transparent);
  color: var(--ub-success, var(--acu-success, #35c27e));
  font-size: 13px;
  font-weight: 600;
}

.sql-result__errors {
  margin: var(--ub-s3, 12px) 0 0;
  padding-left: 18px;
  color: var(--ub-danger, var(--acu-danger, #f05a65));
  font-size: 12px;
  line-height: 1.55;
  overflow-wrap: anywhere;
}

.sql-history__list {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s2, 8px);
  max-height: 560px;
  margin: 0;
  padding: 0;
  overflow: auto;
  list-style: none;
}

.sql-history__item {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  padding: 8px 10px;
  border: 1px solid var(--ub-border, var(--acu-border-2, #2c3342));
  border-radius: var(--ub-radius, var(--acu-radius-sm, 9px));
  background: var(--ub-surface-2, var(--acu-bg-2, #1e232d));
}

.sql-history__item.is-error {
  border-color: color-mix(in srgb, var(--ub-danger, var(--acu-danger, #f05a65)) 36%, transparent);
}

.sql-history__top {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.sql-history__time {
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}

.sql-history__meta {
  margin-left: auto;
  color: var(--ub-text-muted, var(--acu-text-2, #b8c0cf));
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}

.sql-history__sql {
  display: block;
  overflow: hidden;
  color: var(--ub-text, var(--acu-text-1, #e8ebf2));
  font-family: var(--ub-font-mono, var(--acu-font-mono, Consolas, Menlo, monospace));
  font-size: 12px;
  line-height: 1.5;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sql-history__error {
  margin: 0;
  color: var(--ub-danger, var(--acu-danger, #f05a65));
  font-size: 11px;
  line-height: 1.45;
  overflow-wrap: anywhere;
}

.sql-history__foot {
  display: flex;
  justify-content: flex-end;
}

@media (max-width: 960px) {
  .sql-console__layout {
    grid-template-columns: minmax(0, 1fr);
  }

  .sql-history__list {
    max-height: 320px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .sql-editor,
  .sql-chip { transition: none; }
}
</style>

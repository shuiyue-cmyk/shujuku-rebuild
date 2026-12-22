<template>
  <div class="ub-fill">
    <header class="ub-fill__head">
      <div class="ub-fill__titles">
        <h2 class="ub-fill__title">填表工作台</h2>
        <p class="ub-fill__lead">{{ FORM_FILL_COPY.lead }}</p>
      </div>
      <UbButton variant="outline" size="sm" :loading="tableStore.isLoading" @click="refreshStatus">
        {{ FORM_FILL_COPY.status.refresh }}
      </UbButton>
    </header>

    <UbCard :title="FORM_FILL_COPY.update.title" :subtitle="FORM_FILL_COPY.update.description">
      <div class="ub-fill__rows">
        <div class="ub-fill__toggles">
          <UbSwitch
            :model-value="autoUpdateEnabled"
            :label="FORM_FILL_COPY.update.fields.autoUpdateEnabled.label"
            :description="FORM_FILL_COPY.update.fields.autoUpdateEnabled.hint"
            @update:model-value="onAutoUpdateChange"
          />
          <UbSwitch
            :model-value="standardizedEnabled"
            :label="FORM_FILL_COPY.update.fields.standardizedTableFillEnabled.label"
            :description="FORM_FILL_COPY.update.fields.standardizedTableFillEnabled.hint"
            @update:model-value="onStandardizedChange"
          />
          <UbSwitch
            :model-value="nativeToolsEnabled"
            :label="FORM_FILL_COPY.update.fields.tableFillNativeToolsEnabled.label"
            :description="FORM_FILL_COPY.update.fields.tableFillNativeToolsEnabled.hint"
            @update:model-value="onNativeToolsChange"
          />
        </div>

        <div class="ub-fill__grid">
          <UbInput
            v-for="field in DRAFT_FIELDS"
            :key="field.key"
            type="number"
            :min="field.min"
            :step="1"
            :label="FORM_FILL_COPY.update.fields[field.key].label"
            :hint="FORM_FILL_COPY.update.fields[field.key].hint"
            :model-value="draft[field.key]"
            :disabled="saving"
            @update:model-value="onDraftInput(field.key, $event)"
          />
        </div>

        <div class="ub-fill__grid">
          <UbSelect
            :label="FORM_FILL_COPY.sqlite.fields.storageMode.label"
            :hint="FORM_FILL_COPY.sqlite.fields.storageMode.hint"
            :model-value="storageMode"
            :options="storageModeOptions"
            @update:model-value="onStorageModeChange"
          />
          <UbSelect
            :label="FORM_FILL_COPY.update.fields.tableApiPreset.label"
            :hint="FORM_FILL_COPY.update.fields.tableApiPreset.hint"
            :model-value="tableApiPreset"
            :options="tableApiPresetOptions"
            @update:model-value="onTableApiPresetChange"
          />
        </div>
      </div>

      <template #footer>
        <UbBadge :tone="draftDirty ? 'warn' : 'success'" size="sm">
          {{ draftDirty ? COMMON_LABELS.unsaved : COMMON_LABELS.saved }}
        </UbBadge>
        <span class="ub-fill__spacer"></span>
        <UbButton variant="ghost" size="sm" :disabled="!draftDirty || saving" @click="resetDraft">
          {{ COMMON_ACTIONS.reset }}
        </UbButton>
        <UbButton variant="primary" size="sm" :loading="saving" :disabled="!draftDirty" @click="saveDraft">
          {{ COMMON_ACTIONS.saveSettings }}
        </UbButton>
      </template>
    </UbCard>

    <UbCard :title="FORM_FILL_COPY.manual.title" :subtitle="FORM_FILL_COPY.manual.description">
      <div v-if="tableStore.isUpdating" class="ub-progress">
        <div class="ub-progress__head">
          <span class="ub-progress__label">{{ actionLabel(tableStore.updateProgress.action) }}</span>
          <span class="ub-progress__pct">
            {{ progressPercent !== null ? `${progressPercent}%` : '处理中…' }}
          </span>
        </div>
        <div
          class="ub-progress__track"
          role="progressbar"
          aria-valuemin="0"
          aria-valuemax="100"
          :aria-valuenow="progressPercent ?? undefined"
        >
          <div
            class="ub-progress__bar"
            :class="{ 'is-indeterminate': progressPercent === null }"
            :style="progressPercent !== null ? { width: `${progressPercent}%` } : undefined"
          ></div>
        </div>
        <p v-if="tableStore.updateProgress.message" class="ub-progress__msg">
          {{ tableStore.updateProgress.message }}
        </p>
      </div>

      <p v-if="lastResultText" class="ub-fill__result" :class="{ 'is-error': tableStore.lastError }">
        {{ lastResultText }}
      </p>

      <div class="ub-fill__rows">
        <div class="ub-fill__grid">
          <UbInput
            :model-value="manualContextDepth"
            type="number"
            :min="1"
            :step="1"
            :label="FORM_FILL_COPY.manual.recentCount"
            :hint="FORM_FILL_COPY.manual.recentCountHint"
            :disabled="tableStore.isUpdating"
            @update:model-value="onManualContextDepthChange"
          />
          <UbInput
            :model-value="manualBatchSize"
            type="number"
            :min="1"
            :step="1"
            :label="FORM_FILL_COPY.manual.batchSize"
            :hint="FORM_FILL_COPY.manual.batchSizeHint"
            :disabled="tableStore.isUpdating"
            @update:model-value="onManualBatchSizeChange"
          />
        </div>

        <div class="ub-fill__field">
          <span class="ub-fill__label">{{ FORM_FILL_COPY.manual.tableSelection }}</span>
          <p class="ub-fill__hint">{{ FORM_FILL_COPY.manual.tableSelectionHint }}</p>
          <div v-if="tableStore.sheets.length" class="ub-fill__sheets">
            <label
              v-for="entry in tableStore.sheets"
              :key="entry.sheetKey"
              class="ub-fill__check"
              :class="{ 'is-checked': selectedSheets.includes(entry.sheetKey) }"
            >
              <input
                type="checkbox"
                :checked="selectedSheets.includes(entry.sheetKey)"
                :disabled="tableStore.isUpdating"
                @change="toggleSheet(entry.sheetKey)"
              >
              <span class="ub-fill__check-name">{{ entry.sheet.name || entry.sheetKey }}</span>
            </label>
          </div>
          <p v-else class="ub-fill__hint">当前聊天还没有数据库表格。</p>
        </div>

        <UbInput
          v-model="extraRequirement"
          type="textarea"
          :rows="2"
          :label="FORM_FILL_COPY.manual.additionalRequirements"
          :placeholder="FORM_FILL_COPY.manual.additionalRequirementsPlaceholder"
          :disabled="tableStore.isUpdating"
        />
      </div>

      <template #footer>
        <UbButton
          variant="primary"
          :loading="manualBusy"
          :disabled="tableStore.isUpdating"
          @click="runManual('manual')"
        >
          {{ FORM_FILL_COPY.manual.runLabel }}
        </UbButton>
        <UbButton
          variant="secondary"
          :disabled="tableStore.isUpdating"
          @click="runManual('resume')"
        >
          继续重填
        </UbButton>
        <UbButton
          variant="secondary"
          :loading="batchBusy"
          :disabled="tableStore.isUpdating"
          @click="runBatch('catch_up')"
        >
          {{ FORM_FILL_COPY.manual.catchUpLabel }}
        </UbButton>
        <UbButton
          variant="secondary"
          :disabled="tableStore.isUpdating"
          @click="runBatch('continue')"
        >
          继续批量更新
        </UbButton>
        <span class="ub-fill__spacer"></span>
        <UbButton
          variant="danger"
          :disabled="!tableStore.isUpdating"
          @click="stopUpdate"
        >
          {{ FORM_FILL_COPY.manual.stopLabel }}
        </UbButton>
      </template>
    </UbCard>

    <UbCard :title="FORM_FILL_COPY.status.title" :subtitle="FORM_FILL_COPY.status.description">
      <div v-if="sheetRows.length" class="ub-fill__sheet-list">
        <article v-for="row in sheetRows" :key="row.sheetKey" class="ub-sheet">
          <div class="ub-sheet__head">
            <span class="ub-sheet__name">{{ row.name }}</span>
            <UbBadge size="sm" tone="neutral">{{ row.rowCount }} 行</UbBadge>
          </div>
          <div class="ub-sheet__meta">
            <span class="ub-sheet__meta-item">更新频率：{{ row.frequency }}</span>
            <span class="ub-sheet__meta-item">上下文深度：{{ row.contextDepth }}</span>
            <span class="ub-sheet__meta-item">批次：{{ row.batchSize }}</span>
            <span class="ub-sheet__meta-item">跳过楼层：{{ row.skipFloors }}</span>
          </div>
        </article>
      </div>
      <UbEmptyState
        v-else
        icon="fa-solid fa-table-list"
        :title="FORM_FILL_COPY.status.noTables"
        :description="FORM_FILL_COPY.status.description"
      />
    </UbCard>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue';
import type { TableUpdateResult, UnbirthSettings } from '../../core/types';
import type { ToastKind } from '../../core/types/ui';
import { UbBadge, UbButton, UbCard, UbEmptyState, UbInput, UbSelect, UbSwitch } from '../primitives';
import { COMMON_ACTIONS, COMMON_LABELS, FORM_FILL_COPY } from '../copy';
import { showUiToast } from '../bootstrap/toast-bus';
import { useApiStore } from '../stores/api-store';
import { useSettingsStore } from '../stores/settings-store';
import { useTableStore } from '../stores/table-store';
import type {
  BatchTableUpdateOptions,
  ManualTableUpdateOptions,
} from '../stores/runtime-bridge';

type DraftField =
  | 'autoUpdateThreshold'
  | 'autoUpdateFrequency'
  | 'autoUpdateTokenThreshold'
  | 'skipUpdateFloors'
  | 'updateBatchSize'
  | 'maxConcurrentGroups'
  | 'tableFillMinResponseLength'
  | 'tableMaxRetries';

interface DraftFieldDef {
  key: DraftField;
  min: number;
  fallback: number;
}

const DRAFT_FIELDS: readonly DraftFieldDef[] = [
  { key: 'autoUpdateThreshold', min: 1, fallback: 1 },
  { key: 'autoUpdateFrequency', min: 1, fallback: 1 },
  { key: 'autoUpdateTokenThreshold', min: 0, fallback: 0 },
  { key: 'skipUpdateFloors', min: 0, fallback: 0 },
  { key: 'updateBatchSize', min: 1, fallback: 3 },
  { key: 'maxConcurrentGroups', min: 1, fallback: 1 },
  { key: 'tableFillMinResponseLength', min: 0, fallback: 0 },
  { key: 'tableMaxRetries', min: 0, fallback: 3 },
];

const STORAGE_MODE_OPTIONS = [
  { value: 'sqlite', label: FORM_FILL_COPY.sqlite.fields.storageModeValue },
  { value: 'native', label: 'Native（旧版兼容）' },
];

const settingsStore = useSettingsStore();
const apiStore = useApiStore();
const tableStore = useTableStore();

const draft = reactive<Record<DraftField, string | number>>({
  autoUpdateThreshold: 1,
  autoUpdateFrequency: 1,
  autoUpdateTokenThreshold: 0,
  skipUpdateFloors: 0,
  updateBatchSize: 3,
  maxConcurrentGroups: 1,
  tableFillMinResponseLength: 0,
  tableMaxRetries: 3,
});
const draftTouched = ref(false);
const saving = ref(false);

const manualBatchSize = ref<string | number>(3);
const manualContextDepth = ref<string | number>(3);
const extraRequirement = ref('');
const selectedSheets = ref<string[]>([]);

const autoUpdateEnabled = computed(() => settingsStore.settings.autoUpdateEnabled === true);
const standardizedEnabled = computed(() => settingsStore.settings.standardizedTableFillEnabled === true);
const nativeToolsEnabled = computed(() => settingsStore.settings.tableFillNativeToolsEnabled === true);
const storageMode = computed(() => (settingsStore.settings.storageMode === 'native' ? 'native' : 'sqlite'));
const tableApiPreset = computed(() => settingsStore.settings.tableApiPreset ?? '');

const storageModeOptions = STORAGE_MODE_OPTIONS;

const tableApiPresetOptions = computed(() => {
  const options: Array<{ value: string; label: string }> = [
    { value: '', label: COMMON_LABELS.followCurrentApi },
  ];
  for (const preset of apiStore.presets) {
    if (preset?.name) options.push({ value: preset.name, label: preset.name });
  }
  return options;
});

const draftDiffers = computed(() =>
  DRAFT_FIELDS.some((field) => parseDraftNumber(draft[field.key], field) !== settingsValue(field)),
);
const draftDirty = computed(() => draftTouched.value && draftDiffers.value);

const manualBusy = computed(() => tableStore.isUpdating && tableStore.updateProgress.action === 'manual');
const batchBusy = computed(() => tableStore.isUpdating && tableStore.updateProgress.action === 'batch');

const progressPercent = computed<number | null>(() => {
  const raw = tableStore.updateProgress.progress;
  if (raw === null || raw === undefined || !Number.isFinite(raw)) return null;
  const pct = raw <= 1 ? raw * 100 : raw;
  return Math.max(0, Math.min(100, Math.round(pct)));
});

const lastResultText = computed(() => {
  const result = tableStore.lastUpdateResult;
  if (tableStore.isUpdating) return '';
  if (result) {
    if (result.ok) {
      return `上次填表完成：变化 ${result.changedSheetKeys.length} 张表，目标 AI 楼层 ${result.aiFloor}。`;
    }
    return `上次填表失败：${result.error || '未知错误'}`;
  }
  if (tableStore.lastError) return tableStore.lastError;
  return '';
});

interface SheetRow {
  sheetKey: string;
  name: string;
  rowCount: number;
  frequency: string;
  contextDepth: string;
  batchSize: string;
  skipFloors: string;
}

const sheetRows = computed<SheetRow[]>(() =>
  tableStore.sheets.map((entry) => {
    const sheet = entry.sheet;
    const config = sheet.updateConfig ?? ({} as typeof sheet.updateConfig);
    const content = Array.isArray(sheet.content) ? sheet.content : [];
    const formatLimit = (value: unknown) => {
      const num = Number(value);
      return Number.isFinite(num) && num > 0 ? String(Math.trunc(num)) : '继承';
    };
    const skip = Number(config.skipFloors);
    return {
      sheetKey: entry.sheetKey,
      name: sheet.name || entry.sheetKey,
      rowCount: Math.max(0, content.length - 1),
      frequency: formatLimit(config.updateFrequency),
      contextDepth: formatLimit(config.contextDepth),
      batchSize: formatLimit(config.batchSize),
      skipFloors: Number.isFinite(skip) && skip >= 0 ? String(Math.trunc(skip)) : '0',
    };
  }),
);

function toast(kind: ToastKind, text: string): void {
  showUiToast({ kind, text });
}

function settingsValue(field: DraftFieldDef): number {
  const raw = Number(settingsStore.settings[field.key]);
  return Number.isFinite(raw) ? raw : field.fallback;
}

function parseDraftNumber(value: string | number, field: DraftFieldDef): number {
  if (value === '' || value === '-') return field.fallback;
  const num = Number(value);
  if (!Number.isFinite(num)) return field.fallback;
  return Math.max(field.min, Math.trunc(num));
}

function isDraftNumberValid(value: string | number): boolean {
  if (value === '' || value === '-') return false;
  return Number.isFinite(Number(value));
}

function resetDraft(): void {
  for (const field of DRAFT_FIELDS) {
    draft[field.key] = settingsValue(field);
  }
  draftTouched.value = false;
}

function onDraftInput(key: DraftField, value: string | number): void {
  draft[key] = value;
  draftTouched.value = true;
}

function syncManualDefaults(): void {
  const settings = settingsStore.settings;
  const batch = Number(settings.manualUpdateBatchSize ?? settings.updateBatchSize);
  const depth = Number(settings.manualUpdateContextDepth ?? settings.autoUpdateThreshold);
  manualBatchSize.value = Number.isFinite(batch) && batch >= 1 ? Math.trunc(batch) : 3;
  manualContextDepth.value = Number.isFinite(depth) && depth >= 1 ? Math.trunc(depth) : 3;
}

function persistManualOption(
  key: 'manualUpdateContextDepth' | 'manualUpdateBatchSize',
  next: number,
): void {
  if (Number(settingsStore.settings[key]) === next) return;
  const result = settingsStore.patch({ [key]: next });
  if (!result.ok) {
    toast('error', result.message || FORM_FILL_COPY.toasts.saveFailed);
    syncManualDefaults();
  }
}

function onManualContextDepthChange(value: string | number): void {
  const next = positiveInt(value, positiveInt(manualContextDepth.value, 3));
  manualContextDepth.value = next;
  persistManualOption('manualUpdateContextDepth', next);
}

function onManualBatchSizeChange(value: string | number): void {
  const next = positiveInt(value, positiveInt(manualBatchSize.value, 3));
  manualBatchSize.value = next;
  persistManualOption('manualUpdateBatchSize', next);
}

function saveDraft(): void {
  if (saving.value) return;
  for (const field of DRAFT_FIELDS) {
    if (!isDraftNumberValid(draft[field.key])) {
      toast('error', `「${FORM_FILL_COPY.update.fields[field.key].label}」需要填写有效数字。`);
      return;
    }
  }
  saving.value = true;
  try {
    const patch: Partial<UnbirthSettings> = {};
    for (const field of DRAFT_FIELDS) {
      patch[field.key] = parseDraftNumber(draft[field.key], field);
    }
    const result = settingsStore.patch(patch);
    if (result.ok) {
      resetDraft();
      toast('success', FORM_FILL_COPY.toasts.saved);
    } else {
      toast('error', result.message || FORM_FILL_COPY.toasts.saveFailed);
      resetDraft();
    }
  } finally {
    saving.value = false;
  }
}

function patchBoolean(
  key: 'autoUpdateEnabled' | 'standardizedTableFillEnabled' | 'tableFillNativeToolsEnabled',
  value: boolean,
  label: string,
): void {
  const result = settingsStore.patch({ [key]: value === true } as Partial<UnbirthSettings>);
  if (result.ok) {
    toast('success', `${label}已${value ? '开启' : '关闭'}。`);
  } else {
    toast('error', result.message || FORM_FILL_COPY.toasts.saveFailed);
  }
}

function onAutoUpdateChange(value: boolean): void {
  patchBoolean('autoUpdateEnabled', value, FORM_FILL_COPY.update.fields.autoUpdateEnabled.label);
}

function onStandardizedChange(value: boolean): void {
  patchBoolean(
    'standardizedTableFillEnabled',
    value,
    FORM_FILL_COPY.update.fields.standardizedTableFillEnabled.label,
  );
}

function onNativeToolsChange(value: boolean): void {
  patchBoolean(
    'tableFillNativeToolsEnabled',
    value,
    FORM_FILL_COPY.update.fields.tableFillNativeToolsEnabled.label,
  );
}

function onStorageModeChange(value: string | number): void {
  const mode = value === 'native' ? 'native' : 'sqlite';
  if (mode === settingsStore.settings.storageMode) return;
  const result = settingsStore.patch({ storageMode: mode });
  if (result.ok) {
    toast('success', `存储方式已切换为 ${mode === 'sqlite' ? 'SQLite' : 'Native'}。`);
  } else {
    toast('error', result.message || FORM_FILL_COPY.toasts.saveFailed);
  }
}

function onTableApiPresetChange(value: string | number): void {
  const result = settingsStore.patch({ tableApiPreset: String(value ?? '') });
  if (result.ok) {
    toast('success', FORM_FILL_COPY.toasts.saved);
  } else {
    toast('error', result.message || FORM_FILL_COPY.toasts.saveFailed);
  }
}

function toggleSheet(sheetKey: string): void {
  const selected = new Set(selectedSheets.value);
  if (selected.has(sheetKey)) selected.delete(sheetKey);
  else selected.add(sheetKey);
  selectedSheets.value = [...selected];
}

function resolveSheetKeys(): string[] | undefined {
  const available = new Set(tableStore.sheets.map((entry) => entry.sheetKey));
  const keys = selectedSheets.value.filter((key) => available.has(key));
  return keys.length > 0 ? keys : undefined;
}

function positiveInt(value: string | number, fallback: number): number {
  const num = Number(value);
  return Number.isFinite(num) && num >= 1 ? Math.trunc(num) : fallback;
}

function reportUpdateResult(result: TableUpdateResult | null, successText: string): void {
  if (!result) {
    toast('error', tableStore.lastError || FORM_FILL_COPY.manual.runFailed);
    return;
  }
  if (!result.ok) {
    toast('error', result.error || FORM_FILL_COPY.manual.runFailed);
    return;
  }
  const changed = result.changedSheetKeys.length;
  toast('success', changed > 0 ? `${successText}（变化 ${changed} 张表）` : successText);
  if (result.warnings?.length) toast('warning', result.warnings.join('；'));
}

async function runManual(mode: 'manual' | 'resume'): Promise<void> {
  if (tableStore.isUpdating) return;
  const options: ManualTableUpdateOptions = {
    mode,
    batchSize: positiveInt(manualBatchSize.value, 3),
    contextDepth: positiveInt(manualContextDepth.value, 3),
  };
  const sheetKeys = resolveSheetKeys();
  if (sheetKeys) options.sheetKeys = sheetKeys;
  const extra = extraRequirement.value.trim();
  if (extra) options.extraRequirement = extra;
  const result = await tableStore.triggerManualUpdate(options);
  reportUpdateResult(result, mode === 'resume' ? '已继续重填。' : FORM_FILL_COPY.manual.runSuccess);
}

async function runBatch(mode: 'catch_up' | 'continue'): Promise<void> {
  if (tableStore.isUpdating) return;
  const options: BatchTableUpdateOptions = {
    mode,
    batchSize: positiveInt(manualBatchSize.value, 3),
  };
  const sheetKeys = resolveSheetKeys();
  if (sheetKeys) options.sheetKeys = sheetKeys;
  const result = await tableStore.triggerBatchUpdate(options);
  reportUpdateResult(
    result,
    mode === 'catch_up' ? FORM_FILL_COPY.manual.catchUpSuccess : '已继续批量更新。',
  );
}

async function stopUpdate(): Promise<void> {
  if (!tableStore.isUpdating) return;
  await tableStore.stopUpdate();
  toast('info', '已请求停止填表。');
}

async function refreshStatus(): Promise<void> {
  await tableStore.refresh();
  if (tableStore.lastError) toast('error', tableStore.lastError);
}

watch(
  () => settingsStore.revision,
  () => {
    if (!draftTouched.value) resetDraft();
  },
);

resetDraft();
syncManualDefaults();

onMounted(() => {
  void (async () => {
    await settingsStore.load();
    if (!draftTouched.value) resetDraft();
    syncManualDefaults();
    await tableStore.refresh();
  })();
});
</script>

<style scoped>
.ub-fill {
  display: flex;
  flex-direction: column;
  gap: var(--acu-space-4, 16px);
  min-width: 0;
  color: var(--acu-text-1, #e8ebf2);
  font-size: var(--acu-font-size-body-lg, 13px);
}

.ub-fill__head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--acu-space-3, 12px);
  flex-wrap: wrap;
}

.ub-fill__titles {
  min-width: 0;
  flex: 1 1 260px;
}

.ub-fill__title {
  margin: 0;
  font-size: var(--acu-font-size-page-title, 22px);
  font-weight: 750;
  line-height: 1.25;
  letter-spacing: -0.02em;
}

.ub-fill__lead {
  margin: 6px 0 0;
  color: var(--acu-text-2, #bac2cb);
  font-size: var(--acu-font-size-body, 12px);
  line-height: 1.6;
}

.ub-fill__rows {
  display: flex;
  flex-direction: column;
  gap: 16px;
  min-width: 0;
}

.ub-fill__toggles {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.ub-fill__grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 14px;
  min-width: 0;
}

.ub-fill__field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}

.ub-fill__label {
  color: var(--acu-text-2, #bac2cb);
  font-size: var(--acu-font-size-caption, 12px);
  font-weight: 600;
  line-height: 1.4;
}

.ub-fill__hint {
  margin: 0;
  color: var(--acu-text-3, #8a949f);
  font-size: var(--acu-font-size-caption, 12px);
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.ub-fill__sheets {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  min-width: 0;
}

.ub-fill__check {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  max-width: 100%;
  padding: 6px 10px;
  border: 1px solid var(--acu-border-2, #2c3342);
  border-radius: var(--acu-radius-sm, 8px);
  background: var(--acu-bg-0, #0f1218);
  color: var(--acu-text-1, #e8ebf2);
  font-size: var(--acu-font-size-body, 12px);
  cursor: pointer;
  user-select: none;
  transition: border-color 0.14s ease, background-color 0.14s ease;
}

.ub-fill__check.is-checked {
  border-color: var(--acu-accent, #7fd6ca);
  background: color-mix(in srgb, var(--acu-accent, #7fd6ca) 12%, transparent);
}

.ub-fill__check input {
  width: 14px;
  height: 14px;
  margin: 0;
  accent-color: var(--acu-accent, #7fd6ca);
  cursor: pointer;
}

.ub-fill__check-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ub-fill__spacer {
  flex: 1 1 auto;
}

.ub-fill__result {
  margin: 0 0 12px;
  padding: 9px 12px;
  border: 1px solid var(--acu-border-2, #2c3342);
  border-radius: var(--acu-radius-sm, 8px);
  background: var(--acu-bg-2, #1e232d);
  color: var(--acu-text-2, #bac2cb);
  font-size: var(--acu-font-size-body, 12px);
  line-height: 1.55;
  overflow-wrap: anywhere;
}

.ub-fill__result.is-error {
  border-color: color-mix(in srgb, var(--acu-danger, #d07a74) 45%, transparent);
  color: var(--acu-danger, #d07a74);
}

.ub-progress {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-bottom: 14px;
  padding: 12px;
  border: 1px solid var(--acu-border-2, #2c3342);
  border-radius: var(--acu-radius-md, 10px);
  background: var(--acu-bg-2, #1e232d);
}

.ub-progress__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  font-size: var(--acu-font-size-body-lg, 13px);
  font-weight: 650;
}

.ub-progress__pct {
  color: var(--acu-accent, #7fd6ca);
  font-variant-numeric: tabular-nums;
  font-size: var(--acu-font-size-caption, 12px);
}

.ub-progress__track {
  position: relative;
  height: 6px;
  border-radius: 999px;
  background: var(--acu-hover-overlay, rgba(255, 255, 255, 0.08));
  overflow: hidden;
}

.ub-progress__bar {
  height: 100%;
  border-radius: inherit;
  background: var(--acu-accent, #7fd6ca);
  transition: width 0.2s ease;
}

.ub-progress__bar.is-indeterminate {
  width: 40%;
  animation: ub-fill-indeterminate 1.2s ease-in-out infinite;
}

.ub-progress__msg {
  margin: 0;
  color: var(--acu-text-2, #bac2cb);
  font-size: var(--acu-font-size-caption, 12px);
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.ub-fill__sheet-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.ub-sheet {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px;
  border: 1px solid var(--acu-border-2, #2c3342);
  border-radius: var(--acu-radius-md, 10px);
  background: var(--acu-bg-0, #0f1218);
  min-width: 0;
}

.ub-sheet__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  min-width: 0;
}

.ub-sheet__name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--acu-font-size-list-title, 13px);
  font-weight: 700;
}

.ub-sheet__meta {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 14px;
  color: var(--acu-text-3, #8a949f);
  font-size: var(--acu-font-size-caption, 11px);
  line-height: 1.5;
}

.ub-sheet__meta-item {
  white-space: nowrap;
}

@keyframes ub-fill-indeterminate {
  from { transform: translateX(-100%); }
  to { transform: translateX(260%); }
}

@media (max-width: 640px) {
  .ub-fill__grid {
    grid-template-columns: 1fr;
  }
}

@media (prefers-reduced-motion: reduce) {
  .ub-progress__bar {
    transition: none;
  }

  .ub-progress__bar.is-indeterminate {
    animation: none;
    width: 100%;
    opacity: 0.55;
  }
}
</style>

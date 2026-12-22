<template>
  <div class="ub-page ub-api-page">
    <header class="ub-page__head">
      <div class="ub-page__heading">
        <h2 class="ub-page__title">{{ PAGE_BY_ID.api.title }}</h2>
        <p class="ub-page__lead">{{ API_COPY.lead }}</p>
      </div>
      <div class="ub-page__head-actions">
        <UbButton variant="secondary" size="sm" :loading="apiStore.busyingAction === 'refresh'" @click="onRefresh">
          {{ COMMON_ACTIONS.refresh }}
        </UbButton>
      </div>
    </header>

    <UbCard v-if="!draft" :title="API_COPY.preset.title" :subtitle="API_COPY.preset.description">
      <UbEmptyState :title="API_COPY.preset.empty" :description="API_COPY.lead" icon="fa-solid fa-plug">
        <template #action>
          <UbButton variant="primary" @click="openNewModal">{{ API_COPY.preset.newPreset }}</UbButton>
        </template>
      </UbEmptyState>
    </UbCard>

    <template v-else>
      <!-- Preset CRUD -->
      <UbCard :title="API_COPY.preset.title" :subtitle="API_COPY.preset.description">
        <template #header-actions>
          <UbBadge v-if="isNewDraft" tone="warn">{{ API_COPY.preset.creating }}</UbBadge>
          <UbBadge v-else-if="dirty" tone="warn">{{ API_COPY.preset.unsaved }}</UbBadge>
          <UbBadge v-if="isDefaultPreset" tone="accent">{{ API_COPY.preset.defaultBadge }}</UbBadge>
        </template>

        <div class="ub-form-grid">
          <UbSelect
            :label="API_COPY.preset.choosePreset"
            :model-value="activeSelectValue"
            :options="presetSelectOptions"
            :placeholder="API_COPY.preset.notSelected"
            @update:model-value="onSelectPreset"
          />
          <UbInput
            :model-value="draft.name"
            :label="API_COPY.preset.presetName"
            :placeholder="API_COPY.preset.presetName"
            @update:model-value="onDraftNameInput"
          />
        </div>

        <div class="ub-actions-row">
          <UbButton variant="primary" :loading="apiStore.busyingAction === 'save'" @click="onSavePreset">
            {{ API_COPY.preset.savePreset }}
          </UbButton>
          <UbButton variant="secondary" @click="openNewModal">{{ API_COPY.preset.newPreset }}</UbButton>
          <UbButton variant="secondary" :disabled="isNewDraft" @click="onDuplicatePreset">
            {{ API_COPY.preset.duplicatePreset }}
          </UbButton>
          <UbButton variant="secondary" :disabled="isNewDraft" @click="openRenameModal">
            {{ API_COPY.preset.renamePreset }}
          </UbButton>
          <UbButton variant="outline" :disabled="isNewDraft || isDefaultPreset" @click="onSetDefaultPreset">
            {{ API_COPY.preset.setDefault }}
          </UbButton>
          <UbButton variant="danger" @click="onDeletePreset">{{ API_COPY.preset.deletePreset }}</UbButton>
        </div>
      </UbCard>

      <!-- Connection -->
      <UbCard :title="API_COPY.connection.title" :subtitle="API_COPY.connection.description">
        <div class="ub-form-grid">
          <UbSelect
            :label="COMMON_LABELS.sendChannel"
            :model-value="draft.apiConfig.sendChannel"
            :options="channelOptions"
            @update:model-value="onSendChannelChange"
          />
          <UbSelect
            :label="API_COPY.connection.protocol"
            :model-value="draft.apiConfig.customApiFormat"
            :options="providerOptions"
            @update:model-value="onProviderChange"
          />
          <UbInput
            class="ub-span-2"
            :model-value="draft.apiConfig.url"
            :label="API_COPY.connection.endpoint"
            :placeholder="API_COPY.connection.endpointPlaceholder"
            @update:model-value="onUrlInput"
          />
          <UbInput
            type="password"
            :model-value="draft.apiConfig.apiKey"
            :label="API_COPY.connection.apiKey"
            :placeholder="API_COPY.connection.apiKeyPlaceholder"
            @update:model-value="onApiKeyInput"
          />
          <UbInput
            :model-value="draft.apiConfig.model"
            :label="API_COPY.connection.model"
            :placeholder="API_COPY.connection.modelManualPlaceholder"
            @update:model-value="onModelInput"
          />
        </div>

        <div class="ub-model-row">
          <UbButton variant="secondary" :loading="apiStore.loadingModels" @click="onLoadModels">
            {{ apiStore.loadingModels ? API_COPY.connection.loadingModels : API_COPY.connection.loadModels }}
          </UbButton>
          <UbSelect
            v-if="apiStore.modelOptions.length"
            :label="API_COPY.connection.model"
            :model-value="draft.apiConfig.model"
            :options="fetchedModelOptions"
            :placeholder="API_COPY.connection.modelPlaceholder"
            @update:model-value="onModelInput"
          />
          <span v-if="apiStore.loadingModels" class="ub-inline-hint">{{ API_COPY.connection.loadingModels }}</span>
          <span v-else-if="apiStore.modelsError" class="ub-inline-error">{{ apiStore.modelsError }}</span>
          <span v-else-if="apiStore.modelOptions.length" class="ub-inline-hint">{{ API_COPY.connection.modelsLoaded }}</span>
        </div>

        <div class="ub-test-row">
          <UbButton variant="outline" :loading="apiStore.testingConnection" @click="onTestConnection">
            {{ apiStore.testingConnection ? API_COPY.connection.testing : API_COPY.connection.testConnection }}
          </UbButton>
          <div
            v-if="apiStore.connectionResult"
            class="ub-test-result"
            :class="apiStore.connectionResult.ok ? 'is-ok' : 'is-error'"
          >
            <UbBadge :tone="apiStore.connectionResult.ok ? 'success' : 'danger'">
              {{ apiStore.connectionResult.ok ? API_COPY.connection.testSuccess : API_COPY.connection.testFailed }}
            </UbBadge>
            <span class="ub-inline-hint">
              {{ apiStore.connectionResult.elapsedMs }} ms
              <template v-if="apiStore.connectionResult.status"> · HTTP {{ apiStore.connectionResult.status }}</template>
            </span>
            <p v-if="apiStore.connectionResult.error" class="ub-inline-error">{{ apiStore.connectionResult.error }}</p>
            <p v-else-if="apiStore.connectionResult.reply" class="ub-test-reply">{{ apiStore.connectionResult.reply }}</p>
            <p v-if="apiStore.connectionResult.note" class="ub-inline-hint">{{ apiStore.connectionResult.note }}</p>
          </div>
        </div>
      </UbCard>

      <!-- Generation parameters -->
      <UbCard :title="API_COPY.generation.title">
        <div class="ub-form-grid ub-form-grid--3">
          <UbInput
            type="number"
            :min="0"
            :max="2"
            :step="0.05"
            :model-value="draft.apiConfig.temperature"
            :label="API_COPY.generation.temperature"
            @update:model-value="onTemperatureInput"
          />
          <UbInput
            type="number"
            :min="1"
            :step="1000"
            :model-value="draft.apiConfig.max_tokens"
            :label="API_COPY.generation.maxTokens"
            @update:model-value="onMaxTokensInput"
          />
          <UbSelect
            :label="API_COPY.generation.reasoningEffort"
            :model-value="draft.apiConfig.reasoningEffort ?? ''"
            :options="reasoningOptions"
            @update:model-value="onReasoningEffortChange"
          />
        </div>
      </UbCard>

      <!-- Client header spoofing / request headers -->
      <UbCard :title="API_COPY.rewrite.title" :subtitle="API_COPY.rewrite.description">
        <div class="ub-form-grid">
          <UbSelect
            :label="API_COPY.rewrite.clientHeaderPreset"
            :model-value="draftHeaderPreset"
            :options="headerPresetOptions"
            :hint="API_COPY.rewrite.clientHeaderPresetHint"
            @update:model-value="onClientHeaderPresetChange"
          />
          <UbInput
            type="textarea"
            :rows="4"
            :model-value="draft.apiConfig.requestHeaders ?? ''"
            :label="API_COPY.rewrite.requestHeaders"
            :placeholder="API_COPY.rewrite.requestHeadersPlaceholder"
            :hint="API_COPY.rewrite.headersHint"
            @update:model-value="onRequestHeadersInput"
          />
        </div>
      </UbCard>

      <!-- Per-table preset overrides -->
      <UbCard title="表级 API 预设" subtitle="每个表可以单独指定 API 预设；不指定时跟随填表 API 预设与当前 API。">
        <div class="ub-form-grid">
          <UbSelect
            label="填表 API 预设"
            :model-value="apiStore.tablePresetName"
            :options="followPresetOptions"
            @update:model-value="onTablePresetChange"
          />
        </div>
        <div v-if="tableRows.length" class="ub-override-list">
          <div v-for="row in tableRows" :key="row.name" class="ub-override-row">
            <span class="ub-override-row__name" :title="row.name">{{ row.name }}</span>
            <UbSelect
              :model-value="row.value"
              :options="overridePresetOptions"
              @update:model-value="(value) => onTableOverrideChange(row.name, value)"
            />
          </div>
        </div>
        <p v-else class="ub-inline-hint">当前聊天还没有可配置覆盖的表；首次填表后会自动出现在这里。</p>
      </UbCard>
    </template>

    <!-- API call log viewer -->
    <UbCard
      :title="'API 调用日志'"
      :subtitle="`当前会话共 ${apiStore.apiCallLogs.length} 条调用记录`"
      collapsible
      :default-collapsed="true"
    >
      <template #header-actions>
        <UbButton variant="ghost" size="sm" @click="apiStore.refreshCallLogs()">{{ COMMON_ACTIONS.refresh }}</UbButton>
        <UbButton variant="ghost" size="sm" :disabled="!apiStore.apiCallLogs.length" @click="onClearLogs">
          {{ COMMON_ACTIONS.clear }}
        </UbButton>
      </template>

      <UbEmptyState
        v-if="!sortedLogs.length"
        title="暂无调用记录"
        description="测试连接或发起模型请求后，会在这里显示请求与响应详情。"
        icon="fa-solid fa-wave-square"
      />
      <ul v-else class="ub-log-list">
        <li v-for="log in sortedLogs" :key="log.id" class="ub-log-item" :class="{ 'is-open': expandedLogId === log.id }">
          <button type="button" class="ub-log-item__head" :aria-expanded="expandedLogId === log.id" @click="toggleLog(log.id)">
            <UbBadge :tone="statusTone(log.status)" size="sm">{{ log.status }}</UbBadge>
            <span class="ub-log-item__source">{{ log.source || '未知来源' }}</span>
            <span class="ub-log-item__model">{{ log.model || '未指定模型' }}</span>
            <span class="ub-log-item__meta">{{ log.channel }} · {{ log.kind }} · {{ formatDuration(log.durationMs) }} · {{ formatTime(log.startedAt) }}</span>
            <span class="ub-log-item__meta" v-if="log.httpStatus">HTTP {{ log.httpStatus }}</span>
            <i class="ub-log-item__chevron fa-solid fa-chevron-down" aria-hidden="true"></i>
          </button>
          <div v-if="expandedLogId === log.id" class="ub-log-item__body">
            <p class="ub-log-line"><strong>{{ log.method }}</strong> <span class="ub-log-url">{{ log.url }}</span></p>
            <p v-if="log.error" class="ub-inline-error">{{ log.error }}</p>
            <p v-if="log.usage" class="ub-inline-hint">{{ formatUsage(log) }}</p>
            <div v-if="log.requestHeaders?.length" class="ub-log-block">
              <h5>请求头</h5>
              <pre>{{ formatHeaders(log) }}</pre>
            </div>
            <div v-if="log.requestMessages?.length" class="ub-log-block">
              <h5>请求消息（{{ log.requestMessages.length }}）</h5>
              <pre>{{ formatMessages(log) }}</pre>
            </div>
            <div v-if="log.responseText" class="ub-log-block">
              <h5>响应</h5>
              <pre>{{ log.responseText }}</pre>
            </div>
            <div v-if="log.responseRawText && log.responseRawText !== log.responseText" class="ub-log-block">
              <h5>原始响应</h5>
              <pre>{{ log.responseRawText }}</pre>
            </div>
          </div>
        </li>
      </ul>
    </UbCard>

    <!-- Preset name modal -->
    <UbModal
      :open="nameModal.open"
      :title="nameModal.mode === 'new' ? API_COPY.preset.newPreset : API_COPY.preset.renamePreset"
      size="sm"
      @close="closeNameModal"
    >
      <UbInput
        :model-value="nameModal.value"
        :label="API_COPY.preset.presetName"
        :placeholder="API_COPY.preset.presetName"
        @update:model-value="(value) => (nameModal.value = String(value))"
      />
      <p v-if="nameModal.error" class="ub-inline-error">{{ nameModal.error }}</p>
      <template #footer>
        <UbButton variant="ghost" @click="closeNameModal">{{ DIALOG_DEFAULTS.cancel }}</UbButton>
        <UbButton variant="primary" :loading="apiStore.busyingAction === 'save'" @click="submitNameModal">
          {{ DIALOG_DEFAULTS.confirm }}
        </UbButton>
      </template>
    </UbModal>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue';
import {
  API_PROVIDER_TYPES,
  CLIENT_HEADER_PRESET_NONE,
  REASONING_EFFORTS,
  type ApiPreset,
  type ClientHeaderPresetSelection,
  type ReasoningEffort,
} from '../../core/types';
import { matchClientHeaderPreset, selectClientHeaderPreset } from '../../services/ai';
import { useApiStore } from '../stores/api-store';
import { useTableStore } from '../stores/table-store';
import {
  UbBadge,
  UbButton,
  UbCard,
  UbEmptyState,
  UbInput,
  UbModal,
  UbSelect,
} from '../primitives';
import {
  API_COPY,
  COMMON_ACTIONS,
  COMMON_LABELS,
  DIALOG_DEFAULTS,
  PAGE_BY_ID,
} from '../copy';
import { requestConfirm, showToast } from '../bootstrap/toast-bus';

const apiStore = useApiStore();
const tableStore = useTableStore();

const draft = ref<ApiPreset | null>(null);
const originalName = ref('');
const isNewDraft = ref(false);
const expandedLogId = ref<number | null>(null);

const nameModal = reactive<{
  open: boolean;
  mode: 'new' | 'rename';
  value: string;
  error: string;
}>({ open: false, mode: 'new', value: '', error: '' });

function clonePreset(preset: ApiPreset): ApiPreset {
  return JSON.parse(JSON.stringify(preset)) as ApiPreset;
}

function toNumber(value: string | number, fallback: number): number {
  if (value === '' || value === '-') return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function resolvePresetName(preferred?: string): string {
  const list = apiStore.presets;
  if (preferred) {
    const found = list.find((preset) => preset.name === preferred);
    if (found) return found.name;
  }
  if (apiStore.activePresetName) {
    const active = list.find((preset) => preset.name === apiStore.activePresetName);
    if (active) return active.name;
  }
  return list[0]?.name ?? '';
}

function loadDraft(preferred?: string): void {
  const name = resolvePresetName(preferred);
  const preset = name ? apiStore.presets.find((item) => item.name === name) ?? null : null;
  if (preset) {
    draft.value = clonePreset(preset);
    originalName.value = preset.name;
    isNewDraft.value = false;
  } else {
    draft.value = null;
    originalName.value = '';
    isNewDraft.value = false;
  }
}

function createBlankPreset(name: string): ApiPreset {
  const baseConfig = draft.value
    ? clonePreset(draft.value).apiConfig
    : (JSON.parse(JSON.stringify(apiStore.currentApiConfig)) as ApiPreset['apiConfig']);
  return { name, apiMode: 'custom', apiConfig: baseConfig };
}

const dirty = computed(() => {
  if (!draft.value) return false;
  if (isNewDraft.value) return true;
  const source = apiStore.presets.find((preset) => preset.name === originalName.value);
  if (!source) return true;
  return JSON.stringify(source) !== JSON.stringify(draft.value);
});

const isDefaultPreset = computed(() => !isNewDraft.value && Boolean(originalName.value) && apiStore.defaultPresetName === originalName.value);

const activeSelectValue = computed(() => {
  const name = apiStore.activePresetName;
  return apiStore.presets.some((preset) => preset.name === name) ? name : '';
});

const presetSelectOptions = computed(() =>
  apiStore.presets.map((preset) => ({
    value: preset.name,
    label: preset.name === apiStore.defaultPresetName ? `${preset.name} · ${API_COPY.preset.defaultBadge}` : preset.name,
  })),
);

const channelOptions = [
  { value: 'tavern', label: API_COPY.sendChannels.tavernRecommended },
  { value: 'direct', label: API_COPY.sendChannels.direct },
];

const providerOptions = API_PROVIDER_TYPES.map((value) => ({
  value,
  label: API_COPY.providers[value] ?? value,
}));

const reasoningOptions = [
  { value: '', label: '默认' },
  ...REASONING_EFFORTS.map((value) => ({
    value,
    label: value === 'false'
      ? API_COPY.reasoningEfforts.off
      : API_COPY.reasoningEfforts[value as keyof typeof API_COPY.reasoningEfforts] ?? value,
  })),
];

const headerPresetOptions = computed(() => [
  { value: CLIENT_HEADER_PRESET_NONE, label: API_COPY.rewrite.clientHeaderPresetNone },
  ...apiStore.clientHeaderPresets.map((preset) => ({ value: preset.id, label: preset.label })),
]);

const draftHeaderPreset = computed<string>(
  () => matchClientHeaderPreset(draft.value?.apiConfig.requestHeaders ?? '') || CLIENT_HEADER_PRESET_NONE,
);

const fetchedModelOptions = computed(() => {
  const names = [...apiStore.modelOptions];
  const current = draft.value?.apiConfig.model;
  if (current && !names.includes(current)) names.unshift(current);
  return names.map((name) => ({ value: name, label: name }));
});

const followPresetOptions = computed(() => [
  { value: '', label: COMMON_LABELS.followCurrentApi },
  ...apiStore.presets.map((preset) => ({ value: preset.name, label: preset.name })),
]);

const overridePresetOptions = computed(() => [
  { value: '', label: '跟随上方设置' },
  ...apiStore.presets.map((preset) => ({ value: preset.name, label: preset.name })),
]);

const tableRows = computed(() => {
  const names = new Set<string>();
  for (const entry of tableStore.sheets) {
    const name = entry.sheet?.name || entry.sheetKey;
    if (name) names.add(name);
  }
  for (const key of Object.keys(apiStore.tablePresetOverrides)) {
    if (key) names.add(key);
  }
  return Array.from(names).map((name) => ({
    name,
    value: apiStore.tablePresetOverrides[name] ?? '',
  }));
});

function patchConfig(patch: Partial<ApiPreset['apiConfig']>): void {
  if (!draft.value) return;
  Object.assign(draft.value.apiConfig, patch);
}

function onDraftNameInput(value: string | number): void {
  if (!draft.value) return;
  draft.value.name = String(value);
}

function onSendChannelChange(value: string | number): void {
  patchConfig({ sendChannel: value === 'direct' ? 'direct' : 'tavern' });
}

function onProviderChange(value: string | number): void {
  if ((API_PROVIDER_TYPES as readonly string[]).includes(String(value))) {
    patchConfig({ customApiFormat: String(value) as ApiPreset['apiConfig']['customApiFormat'] });
  }
}

function onUrlInput(value: string | number): void {
  patchConfig({ url: String(value) });
}

function onApiKeyInput(value: string | number): void {
  patchConfig({ apiKey: String(value) });
}

function onModelInput(value: string | number): void {
  patchConfig({ model: String(value) });
}

function onTemperatureInput(value: string | number): void {
  patchConfig({ temperature: toNumber(value, draft.value?.apiConfig.temperature ?? 1) });
}

function onMaxTokensInput(value: string | number): void {
  patchConfig({ max_tokens: Math.max(1, Math.round(toNumber(value, draft.value?.apiConfig.max_tokens ?? 60000))) });
}

function onReasoningEffortChange(value: string | number): void {
  const raw = String(value);
  patchConfig({ reasoningEffort: raw ? (raw as ReasoningEffort) : undefined });
}

function onClientHeaderPresetChange(value: string | number): void {
  if (!draft.value) return;
  patchConfig({
    requestHeaders: selectClientHeaderPreset(
      draft.value.apiConfig.requestHeaders ?? '',
      String(value) as ClientHeaderPresetSelection,
    ),
  });
}

function onRequestHeadersInput(value: string | number): void {
  patchConfig({ requestHeaders: String(value) });
}

async function onRefresh(): Promise<void> {
  apiStore.refresh();
  await tableStore.refresh();
  loadDraft(draft.value && !isNewDraft.value ? originalName.value : undefined);
}

async function onSelectPreset(value: string | number): Promise<void> {
  const name = String(value);
  if (!name || name === originalName.value) return;
  const result = await apiStore.selectPresetForChat(name);
  if (!result.ok) {
    showToast('error', result.message || '切换 API 预设失败。');
    return;
  }
  loadDraft(name);
}

function openNewModal(): void {
  nameModal.open = true;
  nameModal.mode = 'new';
  nameModal.value = '新 API 预设';
  nameModal.error = '';
}

function openRenameModal(): void {
  if (!draft.value || isNewDraft.value) return;
  nameModal.open = true;
  nameModal.mode = 'rename';
  nameModal.value = originalName.value || draft.value.name;
  nameModal.error = '';
}

function closeNameModal(): void {
  nameModal.open = false;
  nameModal.error = '';
}

async function submitNameModal(): Promise<void> {
  const name = nameModal.value.trim();
  if (!name) {
    nameModal.error = '预设名称不能为空。';
    return;
  }
  if (nameModal.mode === 'new') {
    if (apiStore.presets.some((preset) => preset.name === name)) {
      nameModal.error = `预设「${name}」已存在。`;
      return;
    }
    draft.value = createBlankPreset(name);
    originalName.value = '';
    isNewDraft.value = true;
    closeNameModal();
    return;
  }
  if (!originalName.value) return;
  if (name === originalName.value) {
    closeNameModal();
    return;
  }
  if (apiStore.presets.some((preset) => preset.name === name)) {
    nameModal.error = `预设「${name}」已存在。`;
    return;
  }
  const result = await apiStore.renamePreset(originalName.value, name);
  if (!result.ok) {
    nameModal.error = result.message || API_COPY.preset.saveFailed;
    return;
  }
  closeNameModal();
  showToast('success', API_COPY.preset.saved);
  loadDraft(name);
}

async function onSavePreset(): Promise<void> {
  if (!draft.value) return;
  const name = draft.value.name.trim();
  if (!name) {
    showToast('warning', '预设名称不能为空。');
    return;
  }
  const savingAsNew = isNewDraft.value || !originalName.value;
  if (savingAsNew && apiStore.presets.some((preset) => preset.name === name)) {
    showToast('warning', `预设「${name}」已存在。`);
    return;
  }
  const payload = clonePreset(draft.value);
  payload.name = name;
  const result = await apiStore.savePreset(payload, savingAsNew ? '' : originalName.value);
  if (!result.ok) {
    showToast('error', `${API_COPY.preset.saveFailed}${result.message ? `：${result.message}` : ''}`);
    return;
  }
  if (savingAsNew) await apiStore.selectPresetForChat(name);
  showToast('success', API_COPY.preset.saved);
  loadDraft(name);
}

async function onDuplicatePreset(): Promise<void> {
  if (!originalName.value || isNewDraft.value) return;
  const before = new Set(apiStore.presets.map((preset) => preset.name));
  const result = await apiStore.duplicatePreset(originalName.value);
  if (!result.ok) {
    showToast('error', result.message || API_COPY.preset.saveFailed);
    return;
  }
  const created = apiStore.presets.find((preset) => !before.has(preset.name));
  showToast('success', API_COPY.preset.saved);
  loadDraft(created?.name ?? originalName.value);
}

async function onSetDefaultPreset(): Promise<void> {
  const target = isNewDraft.value ? draft.value?.name.trim() : originalName.value;
  if (!target) return;
  const result = await apiStore.setDefaultPreset(target);
  if (!result.ok) {
    showToast('error', result.message || '设为全局默认失败。');
    return;
  }
  showToast('success', `已将「${target}」设为全局默认 API 预设。`);
}

async function onDeletePreset(): Promise<void> {
  if (isNewDraft.value || !originalName.value) {
    loadDraft();
    return;
  }
  const target = originalName.value;
  const confirmed = await requestConfirm({
    title: API_COPY.preset.deleteConfirmTitle,
    message: API_COPY.preset.deleteConfirmMessage,
    confirmLabel: API_COPY.preset.deleteConfirmLabel,
    cancelLabel: DIALOG_DEFAULTS.cancel,
    confirmVariant: 'danger',
  });
  if (!confirmed) return;
  const result = await apiStore.deletePreset(target);
  if (!result.ok) {
    showToast('error', result.message || API_COPY.preset.saveFailed);
    return;
  }
  showToast('success', API_COPY.preset.deleted);
  loadDraft();
}

async function onLoadModels(): Promise<void> {
  if (!draft.value) return;
  const result = await apiStore.loadModels(draft.value.apiConfig);
  if (!result.success) {
    showToast('error', `${API_COPY.connection.modelsFailed}${result.error ? `：${result.error}` : ''}`);
  }
}

async function onTestConnection(): Promise<void> {
  if (!draft.value) return;
  const result = await apiStore.testConnection(draft.value.apiConfig);
  if (!result.ok) {
    showToast('error', `${API_COPY.connection.testFailed}${result.error ? `：${result.error}` : ''}`);
  }
}

async function onTablePresetChange(value: string | number): Promise<void> {
  const result = await apiStore.setTablePreset(String(value));
  if (!result.ok) showToast('error', result.message || '填表 API 预设保存失败。');
}

async function onTableOverrideChange(tableName: string, value: string | number): Promise<void> {
  const result = await apiStore.setTablePresetOverride(tableName, String(value));
  if (!result.ok) showToast('error', result.message || `表「${tableName}」的 API 预设保存失败。`);
}

const sortedLogs = computed(() => [...apiStore.apiCallLogs].reverse());

function statusTone(status: string): 'neutral' | 'accent' | 'success' | 'warn' | 'danger' {
  if (status === 'success') return 'success';
  if (status === 'error') return 'danger';
  if (status === 'aborted') return 'warn';
  return 'accent';
}

function toggleLog(id: number): void {
  expandedLogId.value = expandedLogId.value === id ? null : id;
}

async function onClearLogs(): Promise<void> {
  const confirmed = await requestConfirm({
    title: '清空 API 调用日志',
    message: '将清空当前会话保存的全部 API 调用记录，此操作不可恢复。',
    confirmLabel: '确认清空',
    cancelLabel: DIALOG_DEFAULTS.cancel,
    confirmVariant: 'danger',
  });
  if (!confirmed) return;
  await apiStore.clearCallLogs();
  expandedLogId.value = null;
  showToast('success', 'API 调用日志已清空。');
}

function formatDuration(ms?: number): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—';
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${Math.round(ms)}ms`;
}

function formatTime(timestamp?: number): string {
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) return '—';
  return new Date(timestamp).toLocaleTimeString('zh-CN', { hour12: false });
}

function formatUsage(log: { usage?: { promptTokens?: number; completionTokens?: number; cachedTokens?: number } }): string {
  const usage = log.usage;
  if (!usage) return '';
  const parts: string[] = [];
  if (typeof usage.promptTokens === 'number') parts.push(`输入 ${usage.promptTokens}`);
  if (typeof usage.completionTokens === 'number') parts.push(`输出 ${usage.completionTokens}`);
  if (typeof usage.cachedTokens === 'number') parts.push(`缓存命中 ${usage.cachedTokens}`);
  return parts.length ? `Token：${parts.join(' · ')}` : '';
}

function formatHeaders(log: { requestHeaders?: Array<{ name: string; value: string }> }): string {
  return (log.requestHeaders ?? []).map((entry) => `${entry.name}: ${entry.value}`).join('\n');
}

function formatMessages(log: {
  requestMessages?: Array<{ role: string; content: string }>;
}): string {
  return (log.requestMessages ?? [])
    .map((message, index) => `#${index + 1} [${message.role}]\n${message.content}`)
    .join('\n\n');
}

watch(
  () => apiStore.activePresetName,
  (name, previous) => {
    if (name !== previous) loadDraft(name || undefined);
  },
);

watch(
  () => apiStore.presets.length,
  (length) => {
    if (length > 0 && !draft.value) loadDraft();
  },
);

onMounted(() => {
  apiStore.refresh();
  loadDraft();
  void tableStore.refresh();
});
</script>

<style scoped>
.ub-page {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s4, 16px);
  min-width: 0;
  padding: var(--ub-s4, 16px);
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
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-size: var(--ub-fs-sm, 13px);
  line-height: 1.55;
}

.ub-page__head-actions {
  display: flex;
  align-items: center;
  gap: var(--ub-s2, 8px);
}

.ub-form-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--ub-s3, 12px);
}

.ub-form-grid--3 {
  grid-template-columns: repeat(3, minmax(0, 1fr));
}

.ub-span-2 {
  grid-column: span 2;
}

.ub-actions-row {
  display: flex;
  flex-wrap: wrap;
  gap: var(--ub-s2, 8px);
  margin-top: var(--ub-s3, 12px);
}

.ub-model-row,
.ub-test-row {
  display: flex;
  align-items: flex-end;
  flex-wrap: wrap;
  gap: var(--ub-s3, 12px);
  margin-top: var(--ub-s3, 12px);
}

.ub-model-row > :deep(.ub-select-field) {
  flex: 1 1 220px;
  max-width: 360px;
}

.ub-test-result {
  display: flex;
  flex-direction: column;
  gap: 4px;
  flex: 1 1 220px;
  min-width: 0;
  padding: var(--ub-s2, 8px) var(--ub-s3, 12px);
  border: 1px solid var(--ub-border, var(--acu-border-2, #2c3342));
  border-radius: var(--ub-radius, var(--acu-radius-sm, 9px));
  background: var(--ub-surface-2, var(--acu-bg-2, #1e232d));
}

.ub-test-result.is-ok {
  border-color: color-mix(in srgb, var(--ub-success, #35c27e) 45%, transparent);
}

.ub-test-result.is-error {
  border-color: color-mix(in srgb, var(--ub-danger, #f05a65) 45%, transparent);
}

.ub-test-reply {
  margin: 0;
  color: var(--ub-text, var(--acu-text-1, #e8ebf2));
  font-size: var(--ub-fs-xs, 12px);
  line-height: 1.5;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}

.ub-inline-hint {
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-size: var(--ub-fs-xs, 12px);
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.ub-inline-error {
  margin: 0;
  color: var(--ub-danger, var(--acu-danger, #f05a65));
  font-size: var(--ub-fs-xs, 12px);
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.ub-override-list {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s2, 8px);
  margin-top: var(--ub-s3, 12px);
}

.ub-override-row {
  display: grid;
  grid-template-columns: minmax(120px, 220px) minmax(0, 1fr);
  align-items: center;
  gap: var(--ub-s3, 12px);
  padding: var(--ub-s2, 8px) var(--ub-s3, 12px);
  border: 1px solid var(--ub-border, var(--acu-border-2, #2c3342));
  border-radius: var(--ub-radius, var(--acu-radius-sm, 9px));
  background: var(--ub-surface-2, var(--acu-bg-2, #1e232d));
}

.ub-override-row__name {
  min-width: 0;
  overflow: hidden;
  font-size: var(--ub-fs-sm, 13px);
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ub-log-list {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s2, 8px);
  margin: 0;
  padding: 0;
  list-style: none;
}

.ub-log-item {
  border: 1px solid var(--ub-border, var(--acu-border-2, #2c3342));
  border-radius: var(--ub-radius, var(--acu-radius-sm, 9px));
  background: var(--ub-surface-2, var(--acu-bg-2, #1e232d));
  overflow: hidden;
}

.ub-log-item.is-open {
  border-color: color-mix(in srgb, var(--ub-accent, #6d8cff) 45%, var(--ub-border, #2c3342));
}

.ub-log-item__head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--ub-s2, 8px);
  width: 100%;
  padding: var(--ub-s2, 8px) var(--ub-s3, 12px);
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}

.ub-log-item__head:hover {
  background: var(--ub-hover, color-mix(in srgb, currentColor 6%, transparent));
}

.ub-log-item__source {
  font-size: var(--ub-fs-sm, 13px);
  font-weight: 600;
  overflow-wrap: anywhere;
}

.ub-log-item__model {
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-size: var(--ub-fs-xs, 12px);
  overflow-wrap: anywhere;
}

.ub-log-item__meta {
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-size: var(--ub-fs-2xs, 11px);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.ub-log-item__chevron {
  margin-left: auto;
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-size: 11px;
  transition: transform 0.16s ease;
}

.ub-log-item.is-open .ub-log-item__chevron {
  transform: rotate(180deg);
}

.ub-log-item__body {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s2, 8px);
  padding: var(--ub-s3, 12px);
  border-top: 1px solid var(--ub-border, var(--acu-border-2, #2c3342));
  background: var(--ub-surface, var(--acu-bg-1, #161a22));
}

.ub-log-line {
  margin: 0;
  font-size: var(--ub-fs-xs, 12px);
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.ub-log-url {
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  word-break: break-all;
}

.ub-log-block h5 {
  margin: 0 0 4px;
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-size: var(--ub-fs-2xs, 11px);
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.04em;
}

.ub-log-block pre {
  max-height: 220px;
  margin: 0;
  padding: var(--ub-s2, 8px) var(--ub-s3, 12px);
  overflow: auto;
  border-radius: var(--ub-radius, var(--acu-radius-sm, 9px));
  background: var(--ub-input-bg, var(--acu-bg-0, #0f1218));
  color: var(--ub-text, var(--acu-text-1, #e8ebf2));
  font-family: var(--ub-font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  font-size: var(--ub-fs-2xs, 11px);
  line-height: 1.55;
  white-space: pre-wrap;
  word-break: break-word;
}

@media (max-width: 720px) {
  .ub-form-grid,
  .ub-form-grid--3 {
    grid-template-columns: minmax(0, 1fr);
  }

  .ub-span-2 {
    grid-column: auto;
  }

  .ub-override-row {
    grid-template-columns: minmax(0, 1fr);
  }
}

@media (prefers-reduced-motion: reduce) {
  .ub-log-item__chevron {
    transition: none;
  }
}
</style>

<template>
  <div class="ub-page wb-page">
    <header class="ub-page__head">
      <div class="ub-page__heading">
        <h2 class="ub-page__title">世界书</h2>
        <p class="ub-page__lead">选择表格数据的写入目标世界书，管理插件托管条目与 Agent 世界书范围。</p>
      </div>
      <div class="ub-page__actions">
        <UbButton variant="ghost" size="sm" :loading="worldbookStore.isLoading" @click="refreshAll">刷新</UbButton>
        <UbButton
          variant="primary"
          size="sm"
          :loading="worldbookStore.syncing"
          :disabled="worldbookStore.syncing"
          @click="syncWorldbookNow"
        >
          <i class="fa-solid fa-arrows-rotate" aria-hidden="true"></i>立即同步世界书
        </UbButton>
        <UbButton
          variant="outline"
          size="sm"
          :loading="worldbookStore.cleaning"
          :disabled="worldbookStore.cleaning || !selectedTarget || !managedEntries.length"
          @click="cleanupManaged"
        >
          <i class="fa-solid fa-broom" aria-hidden="true"></i>清理插件托管条目
        </UbButton>
      </div>
    </header>

    <div v-if="worldbookStore.lastError" class="ub-banner ub-banner--error">{{ worldbookStore.lastError }}</div>
    <div v-if="syncSummaryText" class="ub-banner" :class="syncBannerClass">{{ syncSummaryText }}</div>
    <div v-if="cleanupSummaryText" class="ub-banner" :class="cleanupSummaryOk ? 'ub-banner--success' : 'ub-banner--warn'">
      {{ cleanupSummaryText }}
    </div>

    <UbCard title="目标世界书" subtitle="表格数据写入的世界书，默认使用角色卡主世界书。">
      <div class="wb-target">
        <UbSelect
          :model-value="worldbookStore.selectedTarget"
          :options="targetOptions"
          label="写入目标世界书"
          placeholder="请选择目标世界书"
          :disabled="worldbookStore.isLoading || worldbookStore.syncing"
          hint="切换目标后，后续同步与清理都会作用于所选世界书。"
          @update:model-value="onSelectTarget"
        />
        <div class="wb-target__meta">
          <UbBadge tone="neutral" size="sm">条目数 {{ worldbookStore.entryCount }}</UbBadge>
          <UbBadge v-if="worldbookStore.loadingEntries" tone="accent" size="sm">读取条目中…</UbBadge>
          <UbBadge v-if="worldbookStore.syncing" tone="accent" size="sm">同步中…</UbBadge>
        </div>
      </div>
    </UbCard>

    <UbCard title="注入设置" subtitle="控制表格条目在世界书中的注入位置与大纲 / 编年史条目开关。">
      <div class="wb-grid">
        <UbSelect
          :model-value="placement.position"
          :options="positionOptions"
          label="注入位置"
          :disabled="!canEditPlacement || savingPlacement"
          @update:model-value="onPositionChange"
        />
        <UbInput
          :model-value="placement.depth"
          type="number"
          label="注入深度"
          :min="0"
          :disabled="!canEditPlacement || savingPlacement"
          @update:model-value="onDepthChange"
        />
        <UbInput
          :model-value="placement.order"
          type="number"
          label="注入顺序"
          :min="1"
          :disabled="!canEditPlacement || savingPlacement"
          @update:model-value="onOrderChange"
        />
      </div>
      <p v-if="!canEditPlacement" class="wb-hint">当前没有可编辑的模板数据；加载聊天并初始化表格后可修改注入位置。</p>
      <div class="wb-inject-toggles">
        <UbSwitch
          :model-value="worldbookConfig.outlineEntryEnabled"
          label="启用总体大纲条目"
          description="同步世界书时保留并启用「总体大纲」条目；关闭后该条目不会参与注入。"
          :disabled="settingsBusy"
          @update:model-value="toggleOutlineEntry"
        />
        <UbSwitch
          :model-value="worldbookConfig.zeroTkOccupyMode"
          label="编年史条目 0TK 占用模式"
          description="开启后纪要 / 编年史相关索引条目不占用上下文；关闭时会按普通条目参与注入。"
          :disabled="settingsBusy"
          @update:model-value="toggleZeroTkMode"
        />
      </div>
      <template #footer>
        <UbButton
          variant="primary"
          size="sm"
          :loading="savingPlacement"
          :disabled="!canEditPlacement || savingPlacement"
          @click="savePlacement"
        >
          保存注入位置
        </UbButton>
        <UbButton variant="ghost" size="sm" :disabled="!canEditPlacement || savingPlacement" @click="resetPlacementDraft">
          还原为当前值
        </UbButton>
      </template>
    </UbCard>

    <UbCard title="世界书条目" :subtitle="entrySubtitle">
      <template #header-actions>
        <UbInput
          v-model="entrySearch"
          type="search"
          placeholder="搜索条目名称或关键词"
          :aria-label="WORLDBOOK_ENTRIES_COPY.searchPlaceholder"
        />
      </template>
      <UbTabs v-model="entryTab" :items="entryTabItems" variant="segmented" aria-label="条目分类" />

      <div v-if="worldbookStore.loadingEntries" class="wb-entries__state">正在读取世界书条目…</div>
      <UbEmptyState
        v-else-if="!filteredEntries.length"
        :title="entryEmptyTitle"
        :description="entryEmptyDescription"
        icon="fa-solid fa-book-open"
      />
      <ul v-else class="wb-entries">
        <li v-for="entry in filteredEntries" :key="entry.uid" class="wb-entry" :class="{ 'is-disabled': !entry.enabled }">
          <div class="wb-entry__head">
            <span class="wb-entry__title">{{ entryTitle(entry) }}</span>
            <span class="wb-entry__badges">
              <UbBadge size="sm" :tone="entry.enabled ? 'success' : 'neutral'">{{ entry.enabled ? '已启用' : '未启用' }}</UbBadge>
              <UbBadge v-if="isProtectedImport(entry)" size="sm" tone="warn">外部导入</UbBadge>
              <UbBadge v-if="entryTab === 'managed'" size="sm" tone="accent">插件托管</UbBadge>
            </span>
          </div>
          <div class="wb-entry__meta">
            <span>#{{ entry.uid }}</span>
            <span>{{ entry.type }}</span>
            <span>{{ positionLabel(entry.position) }}</span>
            <span v-if="entry.depth !== null && entry.depth !== undefined">深度 {{ entry.depth }}</span>
            <span>顺序 {{ entry.order }}</span>
          </div>
          <div v-if="entry.keys?.length" class="wb-entry__keys">
            <span v-for="key in entry.keys.slice(0, 8)" :key="key" class="wb-entry__key">{{ key }}</span>
            <span v-if="entry.keys.length > 8" class="wb-entry__key">+{{ entry.keys.length - 8 }}</span>
          </div>
          <p v-if="entry.content" class="wb-entry__content">{{ truncate(entry.content, 160) }}</p>
        </li>
      </ul>
    </UbCard>

    <UbCard title="Agent 世界书范围" subtitle="控制 Agent 接管世界书时使用的世界书范围与模式。">
      <div class="wb-agent">
        <div class="wb-agent__row">
          <span class="wb-agent__label">Agent 世界书模式</span>
          <UbTabs :model-value="agentMode" :items="agentModeItems" variant="segmented" aria-label="Agent 世界书模式" @update:model-value="onAgentModeChange" />
        </div>
        <p class="wb-hint">{{ AGENT_WORLDBOOK_COPY.description }}</p>
        <div class="wb-agent__row">
          <span class="wb-agent__label">世界书范围</span>
          <UbSelect
            :model-value="worldbookStore.agentScopeSource"
            :options="agentScopeSourceOptions"
            :disabled="settingsBusy"
            @update:model-value="onAgentScopeSourceChange"
          />
        </div>
        <p class="wb-hint">
          {{ worldbookStore.agentScopeSource === 'character'
            ? '当前跟随角色卡世界书；在下方勾选世界书会自动切换为手动指定。'
            : `当前手动指定 ${worldbookStore.agentScopeManualSelection.length} 本世界书。` }}
        </p>
        <div v-if="worldbookStore.worldbooks.length" class="wb-agent__books">
          <UbSwitch
            v-for="book in worldbookStore.worldbooks"
            :key="book"
            :model-value="worldbookStore.agentScopeSource === 'manual' && worldbookStore.agentScopeManualSelection.includes(book)"
            :label="book"
            :disabled="settingsBusy"
            @update:model-value="onToggleAgentBook(book)"
          />
        </div>
        <p v-else class="wb-hint">暂无可选世界书。</p>
      </div>
    </UbCard>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import type {
  AgentWorldbookControlMode,
  AgentWorldbookScope,
  PlacementConfig,
  TableDatabase,
  WorldbookConfig,
  WorldbookEntry,
} from '../../core/types';
import { createDefaultWorldbookConfig } from '../../core/defaults';
import { getSillyTavernContext } from '../../core/host';
import {
  isImportProtectedComment,
  isManagedEntry,
  normalizeLorebookPosition,
  resolveIsolationPrefix,
  type CleanupScope,
} from '../../services/worldbook';
import { requestConfirm, showUiToast } from '../bootstrap/toast-bus';
import {
  AGENT_COPY,
  AGENT_WORLDBOOK_COPY,
  INJECTION_POSITION_OPTIONS,
  WORLDBOOK_ENTRIES_COPY,
} from '../copy';
import { UbBadge, UbButton, UbCard, UbEmptyState, UbInput, UbSelect, UbSwitch, UbTabs } from '../primitives';
import { getUiRuntimeBridge, useSettingsStore, useTableStore, useWorldbookStore } from '../stores';

const DEFAULT_PLACEMENT: PlacementConfig = { position: 'before_character_definition', depth: 2, order: 99981 };

const worldbookStore = useWorldbookStore();
const settingsStore = useSettingsStore();
const tableStore = useTableStore();

const entryTab = ref<'managed' | 'user'>('managed');
const entrySearch = ref('');
const placement = ref<PlacementConfig>({ ...DEFAULT_PLACEMENT });
const placementDirty = ref(false);
const savingPlacement = ref(false);
const settingsBusy = ref(false);

const positionOptions = INJECTION_POSITION_OPTIONS.map((option) => ({ value: option.value, label: option.label }));
const agentScopeSourceOptions = [
  { value: 'character', label: AGENT_COPY.scope.sourceCharacter },
  { value: 'manual', label: AGENT_COPY.scope.sourceManual },
];
const agentModeItems = (['disabled', 'passive', 'agent'] as const).map((id) => ({
  id,
  label: AGENT_WORLDBOOK_COPY.modes[id],
}));

const selectedTarget = computed(() => worldbookStore.selectedTarget);
const targetOptions = computed(() => worldbookStore.worldbooks.map((name) => ({ value: name, label: name })));

const cleanupScope = computed<CleanupScope>(() => {
  const settings = settingsStore.settings;
  return {
    isolationPrefix: resolveIsolationPrefix({
      isolationCode: settings.dataIsolationCode,
      isolationEnabled: settings.dataIsolationEnabled,
    }),
    isImport: false,
    knownCustomEntryNames: settings.knownCustomEntryNames ?? [],
  };
});

const managedEntries = computed(() =>
  worldbookStore.entries.filter((entry) => isManagedEntry(entry, cleanupScope.value)),
);
const userEntries = computed(() =>
  worldbookStore.entries.filter((entry) => !isManagedEntry(entry, cleanupScope.value)),
);

const entryTabItems = computed(() => [
  { id: 'managed', label: '插件托管', badge: managedEntries.value.length },
  { id: 'user', label: '用户条目', badge: userEntries.value.length },
]);

const filteredEntries = computed(() => {
  const source = entryTab.value === 'managed' ? managedEntries.value : userEntries.value;
  const keyword = entrySearch.value.trim().toLowerCase();
  if (!keyword) return source;
  return source.filter((entry) => {
    const haystack = [entry.comment, entry.name, entry.content, ...(entry.keys ?? [])]
      .filter(Boolean)
      .join('\n')
      .toLowerCase();
    return haystack.includes(keyword);
  });
});

const entrySubtitle = computed(
  () => `插件托管 ${managedEntries.value.length} 条 · 用户条目 ${userEntries.value.length} 条`,
);

const entryEmptyTitle = computed(() => {
  if (entrySearch.value.trim()) return '没有匹配的条目';
  return entryTab.value === 'managed' ? '当前世界书没有插件托管条目' : '当前世界书没有用户条目';
});

const entryEmptyDescription = computed(() => {
  if (!selectedTarget.value) return WORLDBOOK_ENTRIES_COPY.emptyManual;
  if (entrySearch.value.trim()) return '尝试更换关键词或切换分类。';
  return WORLDBOOK_ENTRIES_COPY.emptyDefault;
});

const canEditPlacement = computed(() => Boolean(tableStore.database?.mate?.globalInjectionConfig));

const worldbookConfig = computed<WorldbookConfig>(() => readWorldbookConfig());

const agentMode = computed<AgentWorldbookControlMode>(() => {
  const control = settingsStore.settings.plotSettings?.agentWorldbookControl;
  return control?.mode ?? 'disabled';
});

const syncSummaryText = computed(() => {
  const summary = worldbookStore.lastSync;
  if (!summary) return '';
  const target = summary.targetBook ? `「${summary.targetBook}」` : '';
  switch (summary.status) {
    case 'updated':
      return `世界书${target}已同步：新建 ${summary.created}，更新 ${summary.updated}，删除 ${summary.deleted}，保留 ${summary.kept}。`;
    case 'unchanged':
      return `世界书${target}已是最新，无需写入。`;
    case 'stale':
      return '聊天已切换，本次世界书同步已取消。';
    case 'no-target':
      return '未找到可写入的目标世界书，请先在角色卡或上方选择目标世界书。';
    case 'failed':
      return `世界书同步失败：${summary.error || '未知错误'}`;
    default:
      return '';
  }
});

const syncBannerClass = computed(() => {
  const status = worldbookStore.lastSync?.status;
  if (status === 'failed' || status === 'no-target' || status === 'stale') return 'ub-banner--warn';
  if (status === 'updated' || status === 'unchanged') return 'ub-banner--success';
  return '';
});

const cleanupSummaryText = computed(() => {
  const summary = worldbookStore.lastCleanup;
  if (!summary) return '';
  if (summary.ok) {
    return summary.removed > 0 ? `已清理 ${summary.removed} 条插件托管条目。` : '没有需要清理的插件托管条目。';
  }
  return `清理插件托管条目失败：${summary.error || summary.reason || '未知错误'}`;
});
const cleanupSummaryOk = computed(() => worldbookStore.lastCleanup?.ok === true);

function notify(kind: 'success' | 'error' | 'warning' | 'info', text: string): void {
  showUiToast({ kind, text });
}

function readWorldbookConfig(): WorldbookConfig {
  const settings = settingsStore.settings;
  const key = resolveCharacterScopeKey();
  const override = settings.characterSettings?.[key]?.worldbookConfig;
  return {
    ...createDefaultWorldbookConfig(),
    ...(settings.worldbookConfig ?? {}),
    ...(override ?? {}),
  };
}

function resolveCharacterScopeKey(): string {
  try {
    const ctx = getSillyTavernContext();
    if (ctx) {
      const groupId = String(ctx.groupId ?? '').trim();
      if (groupId && groupId !== 'null' && groupId !== 'undefined') return `group:${groupId}`;
      const characters = Array.isArray(ctx.characters) ? ctx.characters : [];
      const rawId = ctx.characterId !== undefined && ctx.characterId !== null && ctx.characterId !== ''
        ? ctx.characterId
        : ctx.this_chid;
      if (rawId !== undefined && rawId !== null && rawId !== '') {
        const numericId = Number(rawId);
        const character = Number.isInteger(numericId) && numericId >= 0 && numericId < characters.length
          ? characters[numericId]
          : (characters as unknown as Record<string, typeof characters[number] | undefined>)[String(rawId)];
        const avatar = String(character?.avatar ?? '').trim();
        if (avatar) return `char:${avatar}`;
        const name = String(character?.name ?? character?.data?.name ?? '').trim();
        if (name) return `charname:${name}`;
      }
      let liveChatId: unknown;
      try {
        liveChatId = ctx.getCurrentChatId?.();
      } catch {
        liveChatId = undefined;
      }
      const chatId = String(liveChatId || ctx.chatId || '').trim();
      if (chatId && chatId !== 'null' && chatId !== 'undefined') return chatId;
    }
  } catch {
    // Host context may be unavailable; fall back to the default scope.
  }
  return 'default';
}

function syncPlacementFromDatabase(): void {
  if (placementDirty.value) return;
  const raw = tableStore.database?.mate?.globalInjectionConfig?.readableEntryPlacement;
  if (!raw) return;
  placement.value = {
    position: normalizeLorebookPosition(raw.position, DEFAULT_PLACEMENT.position),
    depth: Number.isFinite(Number(raw.depth)) ? Math.max(0, Math.trunc(Number(raw.depth))) : DEFAULT_PLACEMENT.depth,
    order: Number.isFinite(Number(raw.order)) ? Math.max(1, Math.trunc(Number(raw.order))) : DEFAULT_PLACEMENT.order,
  };
}

watch(() => tableStore.database, syncPlacementFromDatabase, { immediate: true });

function onPositionChange(value: string | number): void {
  placement.value = { ...placement.value, position: String(value) };
  placementDirty.value = true;
}

function parsePlacementNumber(value: string | number): number | null {
  if (value === '' || value === '-') return null;
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function onDepthChange(value: string | number): void {
  const parsed = parsePlacementNumber(value);
  if (parsed === null) return;
  placement.value = { ...placement.value, depth: parsed };
  placementDirty.value = true;
}

function onOrderChange(value: string | number): void {
  const parsed = parsePlacementNumber(value);
  if (parsed === null) return;
  placement.value = { ...placement.value, order: parsed };
  placementDirty.value = true;
}

function resetPlacementDraft(): void {
  placementDirty.value = false;
  syncPlacementFromDatabase();
}

async function savePlacement(): Promise<void> {
  const database = tableStore.database;
  const bridge = getUiRuntimeBridge();
  if (!database || !bridge) {
    notify('error', '运行环境尚未就绪。');
    return;
  }
  const next = JSON.parse(JSON.stringify(database)) as TableDatabase;
  if (!next.mate?.globalInjectionConfig) {
    notify('error', '当前模板缺少注入配置。');
    return;
  }
  next.mate.globalInjectionConfig.readableEntryPlacement = {
    position: placement.value.position,
    depth: Math.max(0, Math.trunc(Number(placement.value.depth) || 0)),
    order: Math.max(1, Math.trunc(Number(placement.value.order) || 1)),
  };
  savingPlacement.value = true;
  try {
    const result = await bridge.visualizer.commit({ target: 'template-chat', data: next });
    if (!result.ok) {
      notify('error', result.error || '保存注入位置失败。');
      return;
    }
    placementDirty.value = false;
    await tableStore.refresh();
    notify('success', '注入位置已保存。');
  } catch (error) {
    notify('error', error instanceof Error ? error.message : String(error));
  } finally {
    savingPlacement.value = false;
  }
}

function patchWorldbookConfig(patch: Partial<WorldbookConfig>, successText: string): void {
  const settings = settingsStore.settings;
  const key = resolveCharacterScopeKey();
  const existing = settings.characterSettings?.[key];
  const nextConfig: WorldbookConfig = {
    ...createDefaultWorldbookConfig(),
    ...(existing?.worldbookConfig ?? {}),
    ...patch,
  };
  const nextCharacterSettings = {
    ...(settings.characterSettings ?? {}),
    [key]: {
      ...(existing ?? {}),
      worldbookConfig: nextConfig,
    },
  };
  settingsBusy.value = true;
  try {
    const result = settingsStore.patch({ characterSettings: nextCharacterSettings });
    if (!result.ok) notify('error', result.message || '世界书注入设置保存失败。');
    else notify('success', successText);
  } finally {
    settingsBusy.value = false;
  }
}

function toggleOutlineEntry(next: boolean): void {
  patchWorldbookConfig({ outlineEntryEnabled: next }, next ? '已启用总体大纲条目。' : '已关闭总体大纲条目。');
}

function toggleZeroTkMode(next: boolean): void {
  patchWorldbookConfig({ zeroTkOccupyMode: next }, next ? '已开启编年史条目 0TK 占用模式。' : '已关闭编年史条目 0TK 占用模式。');
}

function entryTitle(entry: WorldbookEntry): string {
  return entry.comment || entry.name || `条目 #${entry.uid}`;
}

function isProtectedImport(entry: WorldbookEntry): boolean {
  return isImportProtectedComment(entry, cleanupScope.value);
}

function positionLabel(position: string): string {
  const normalized = normalizeLorebookPosition(position, DEFAULT_PLACEMENT.position);
  return INJECTION_POSITION_OPTIONS.find((option) => option.value === normalized)?.label ?? position;
}

function truncate(text: string, max: number): string {
  const value = String(text ?? '');
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

async function refreshAll(): Promise<void> {
  await worldbookStore.refresh();
  if (!tableStore.database) await tableStore.refresh();
}

async function onSelectTarget(value: string | number): Promise<void> {
  const target = String(value ?? '').trim();
  if (!target || target === worldbookStore.selectedTarget) return;
  const result = await worldbookStore.selectTarget(target);
  if (result && !result.ok) {
    notify('error', result.message || '切换目标世界书失败。');
    return;
  }
  if (result?.ok) notify('success', `写入目标已切换为「${target}」。`);
}

async function syncWorldbookNow(): Promise<void> {
  if (!selectedTarget.value) {
    notify('warning', '请先选择目标世界书。');
    return;
  }
  const summary = await worldbookStore.syncNow({ targetBook: selectedTarget.value });
  if (!summary) {
    notify('error', worldbookStore.lastError || '世界书同步失败。');
    return;
  }
  if (summary.status === 'failed') notify('error', summary.error || '世界书同步失败。');
  else if (summary.status === 'no-target') notify('warning', '未找到可写入的目标世界书。');
  else if (summary.status === 'stale') notify('info', '聊天已切换，本次同步已取消。');
  else if (summary.status === 'updated') notify('success', '世界书已同步。');
  else notify('info', '世界书已是最新。');
}

async function cleanupManaged(): Promise<void> {
  const target = selectedTarget.value;
  if (!target) {
    notify('warning', '请先选择目标世界书。');
    return;
  }
  const confirmed = await requestConfirm({
    title: '清理插件托管条目',
    message: `将从「${target}」中删除插件生成或托管的条目（共 ${managedEntries.value.length} 条），不会影响用户自建条目与外部导入条目。此操作不可撤销。`,
    confirmLabel: '确认清理',
    confirmVariant: 'danger',
  });
  if (!confirmed) return;
  const summary = await worldbookStore.cleanupManagedEntries(target);
  if (!summary) {
    notify('error', worldbookStore.lastError || '清理插件托管条目失败。');
    return;
  }
  if (summary.ok) notify('success', summary.removed > 0 ? `已清理 ${summary.removed} 条插件托管条目。` : '没有需要清理的插件托管条目。');
  else notify('error', summary.error || summary.reason || '清理插件托管条目失败。');
}

function setAgentMode(mode: AgentWorldbookControlMode): void {
  const settings = settingsStore.settings;
  const plotSettings = settings.plotSettings;
  if (!plotSettings?.agentWorldbookControl) {
    notify('error', 'Agent 世界书配置尚未加载。');
    return;
  }
  const nextPlotSettings = {
    ...plotSettings,
    agentWorldbookControl: {
      ...plotSettings.agentWorldbookControl,
      mode,
      enabled: mode !== 'disabled',
    },
  };
  settingsBusy.value = true;
  try {
    const result = settingsStore.patch({ plotSettings: nextPlotSettings });
    if (!result.ok) {
      notify('error', result.message || '保存 Agent 世界书模式失败。');
      return;
    }
    notify('success', AGENT_WORLDBOOK_COPY.modeChanged[mode]);
  } finally {
    settingsBusy.value = false;
  }
}

function onAgentModeChange(value: string): void {
  if (value === 'disabled' || value === 'passive' || value === 'agent') setAgentMode(value);
}

async function onAgentScopeSourceChange(value: string | number): Promise<void> {
  const source = value === 'manual' ? 'manual' : 'character';
  const scope: AgentWorldbookScope = {
    source,
    manualSelection: source === 'manual' ? [...worldbookStore.agentScopeManualSelection] : [],
  };
  settingsBusy.value = true;
  try {
    const result = await worldbookStore.setAgentScopeSource(scope.source);
    if (result && !result.ok) notify('error', result.message || '保存 Agent 世界书范围失败。');
    else if (result?.ok) notify('success', source === 'manual' ? '已切换为手动指定世界书。' : '已切换为跟随角色卡世界书。');
  } finally {
    settingsBusy.value = false;
  }
}

async function onToggleAgentBook(book: string): Promise<void> {
  settingsBusy.value = true;
  try {
    const result = await worldbookStore.toggleAgentScopeBook(book);
    if (result && !result.ok) notify('error', result.message || '保存 Agent 世界书范围失败。');
  } finally {
    settingsBusy.value = false;
  }
}

onMounted(() => {
  void refreshAll();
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
  border: 1px solid var(--ub-border, var(--acu-border-2, #2c3342));
  background: var(--ub-surface-2, var(--acu-bg-2, #1e232d));
  font-size: var(--ub-fs-sm, 13px);
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.ub-banner--error {
  border-color: color-mix(in srgb, var(--ub-danger, #f05a65) 40%, transparent);
  background: var(--ub-danger-soft, color-mix(in srgb, var(--ub-danger, #f05a65) 12%, transparent));
  color: var(--ub-danger, #f05a65);
}

.ub-banner--success {
  border-color: color-mix(in srgb, var(--ub-success, #35c27e) 40%, transparent);
  background: var(--ub-success-soft, color-mix(in srgb, var(--ub-success, #35c27e) 12%, transparent));
  color: var(--ub-success, #35c27e);
}

.ub-banner--warn {
  border-color: color-mix(in srgb, var(--ub-warn, #e6a23c) 40%, transparent);
  background: var(--ub-warn-soft, color-mix(in srgb, var(--ub-warn, #e6a23c) 12%, transparent));
  color: var(--ub-warn, #e6a23c);
}

.wb-target {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s2, 8px);
}

.wb-target__meta {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.wb-grid {
  display: grid;
  grid-template-columns: minmax(180px, 2fr) minmax(100px, 1fr) minmax(100px, 1fr);
  gap: var(--ub-s3, 12px);
}

.wb-inject-toggles {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s3, 12px);
  margin-top: var(--ub-s4, 16px);
  padding-top: var(--ub-s3, 12px);
  border-top: 1px solid var(--ub-border, var(--acu-border, #232a37));
}

.wb-hint {
  margin: 8px 0 0;
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-size: var(--ub-fs-xs, 12px);
  line-height: 1.55;
}

.wb-entries__state {
  padding: var(--ub-s4, 16px) 0;
  color: var(--ub-text-muted, var(--acu-text-2, #b8c0cf));
  font-size: var(--ub-fs-sm, 13px);
}

.wb-entries {
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 460px;
  margin: var(--ub-s3, 12px) 0 0;
  padding: 0;
  list-style: none;
  overflow-y: auto;
  overscroll-behavior: contain;
}

.wb-entry {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border: 1px solid var(--ub-border, var(--acu-border-2, #2c3342));
  border-radius: var(--ub-radius, 10px);
  background: var(--ub-surface-2, var(--acu-bg-2, #1e232d));
}

.wb-entry.is-disabled {
  opacity: 0.68;
}

.wb-entry__head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--ub-s2, 8px);
}

.wb-entry__title {
  min-width: 0;
  font-size: var(--ub-fs-sm, 13px);
  font-weight: 700;
  overflow-wrap: anywhere;
}

.wb-entry__badges {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
  justify-content: flex-end;
}

.wb-entry__meta {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-size: var(--ub-fs-xs, 12px);
}

.wb-entry__keys {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
}

.wb-entry__key {
  padding: 1px 6px;
  border-radius: 6px;
  background: var(--ub-accent-soft, color-mix(in srgb, var(--ub-accent, #6d8cff) 12%, transparent));
  color: var(--ub-accent, var(--acu-accent, #6d8cff));
  font-size: var(--ub-fs-2xs, 11px);
}

.wb-entry__content {
  margin: 0;
  color: var(--ub-text-muted, var(--acu-text-2, #b8c0cf));
  font-size: var(--ub-fs-xs, 12px);
  line-height: 1.55;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}

.wb-agent {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s2, 8px);
}

.wb-agent__row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--ub-s3, 12px);
  flex-wrap: wrap;
}

.wb-agent__label {
  font-size: var(--ub-fs-sm, 13px);
  font-weight: 600;
}

.wb-agent__books {
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 220px;
  margin-top: 4px;
  padding: 10px 12px;
  border: 1px solid var(--ub-border, var(--acu-border-2, #2c3342));
  border-radius: var(--ub-radius, 10px);
  overflow-y: auto;
}

@media (max-width: 640px) {
  .wb-grid {
    grid-template-columns: 1fr;
  }
}
</style>

<template>
  <div class="ub-datamgmt">
    <header class="dm-head">
      <div class="dm-head__titles">
        <h2 class="dm-head__title">{{ pageTitle }}</h2>
        <p class="dm-head__lead">{{ DATA_MGMT_COPY.lead }}</p>
      </div>
      <UbTabs v-model="activeTab" :items="tabItems" variant="segmented" aria-label="数据管理视图" />
    </header>

    <div v-if="activeTab === 'data'" class="dm-sections">
      <!-- 设置档案 -->
      <UbCard :title="DATA_MGMT_COPY.profiles.title" :subtitle="DATA_MGMT_COPY.profiles.description">
        <template #header-actions>
          <UbButton variant="ghost" size="sm" :loading="profilesLoading" @click="reloadProfiles">
            {{ COMMON_ACTIONS.refresh }}
          </UbButton>
        </template>

        <div class="dm-summary">
          <div class="dm-summary__item">
            <span class="dm-summary__label">{{ DATA_MGMT_COPY.profiles.current }}</span>
            <code class="dm-summary__value">{{ currentProfileLabel }}</code>
          </div>
          <div class="dm-summary__item">
            <span class="dm-summary__label">{{ DATA_MGMT_COPY.isolation.currentIsolation }}</span>
            <code class="dm-summary__value">{{ settingsStore.isolationKey || DATA_MGMT_COPY.isolation.defaultIsolation }}</code>
          </div>
          <div class="dm-summary__item">
            <span class="dm-summary__label">{{ COMMON_LABELS.currentChat }}</span>
            <code class="dm-summary__value">{{ settingsStore.chatKey || '—' }}</code>
          </div>
        </div>

        <div class="dm-create">
          <UbInput
            v-model="newProfileCode"
            type="text"
            :label="DATA_MGMT_COPY.profiles.name"
            placeholder="例如：二周目 / 测试档"
            hint="新档案会从当前设置复制一份并立即切换过去。"
          />
          <UbButton
            variant="primary"
            :loading="creatingProfile"
            :disabled="newProfileCode.trim().length === 0"
            @click="createProfile"
          >
            {{ DATA_MGMT_COPY.profiles.createFromCurrent }}
          </UbButton>
        </div>

        <UbEmptyState
          v-if="settingsStore.profiles.length === 0"
          :title="DATA_MGMT_COPY.profiles.empty"
          :description="DATA_MGMT_COPY.profiles.description"
          icon="fa-solid fa-folder-open"
        />
        <ul v-else class="dm-profiles">
          <li
            v-for="profile in settingsStore.profiles"
            :key="profile.code || '__default__'"
            class="dm-profile"
            :class="{ 'is-active': isProfileActive(profile) }"
          >
            <div class="dm-profile__main">
              <div class="dm-profile__title">
                <template v-if="editingCode === profile.code">
                  <UbInput
                    :model-value="renameDraft"
                    type="text"
                    :placeholder="DATA_MGMT_COPY.profiles.name"
                    @update:model-value="onRenameInput"
                  />
                </template>
                <template v-else>
                  <strong class="dm-profile__name">{{ profileLabel(profile) }}</strong>
                  <UbBadge v-if="isProfileActive(profile)" tone="accent" size="sm">
                    {{ DATA_MGMT_COPY.profiles.active }}
                  </UbBadge>
                  <UbBadge v-if="profile.isDefault" tone="neutral" size="sm">
                    {{ COMMON_LABELS.default }}
                  </UbBadge>
                  <UbBadge v-if="profile.updatedAt" tone="neutral" size="sm">
                    {{ formatDate(profile.updatedAt) }}
                  </UbBadge>
                </template>
              </div>
              <div class="dm-profile__meta">
                <span>
                  {{ DATA_MGMT_COPY.isolation.isolationCode }}：
                  <code>{{ profile.code || '（空）' }}</code>
                </span>
                <span v-if="profile.slot">slot：<code>{{ profile.slot }}</code></span>
              </div>
            </div>

            <div class="dm-profile__actions">
              <template v-if="editingCode === profile.code">
                <UbButton
                  variant="primary"
                  size="sm"
                  :loading="renamingCode === profile.code"
                  @click="commitRename(profile)"
                >
                  {{ COMMON_ACTIONS.save }}
                </UbButton>
                <UbButton variant="ghost" size="sm" :disabled="renamingCode === profile.code" @click="cancelRename">
                  {{ COMMON_ACTIONS.cancel }}
                </UbButton>
              </template>
              <template v-else>
                <UbButton
                  v-if="!isProfileActive(profile)"
                  variant="secondary"
                  size="sm"
                  :loading="switchingCode === profile.code"
                  @click="switchToProfile(profile)"
                >
                  {{ DATA_MGMT_COPY.profiles.switchTo }}
                </UbButton>
                <UbButton
                  v-if="!profile.isDefault && profile.code"
                  variant="ghost"
                  size="sm"
                  @click="startRename(profile)"
                >
                  {{ DATA_MGMT_COPY.profiles.rename }}
                </UbButton>
                <UbButton
                  v-if="!profile.isDefault && profile.code && !isProfileActive(profile)"
                  variant="ghost"
                  size="sm"
                  class="dm-danger-btn"
                  :loading="deletingCode === profile.code"
                  @click="deleteProfile(profile)"
                >
                  {{ DATA_MGMT_COPY.profiles.delete }}
                </UbButton>
              </template>
            </div>
          </li>
        </ul>
      </UbCard>

      <!-- 隔离域 -->
      <UbCard :title="DATA_MGMT_COPY.isolation.title" :subtitle="DATA_MGMT_COPY.isolation.description">
        <div class="dm-isolation-current">
          <div class="dm-kv">
            <span class="dm-kv__label">{{ DATA_MGMT_COPY.isolation.currentIsolation }}</span>
            <code class="dm-kv__value">{{ settingsStore.isolationKey || '（未启用）' }}</code>
          </div>
          <UbButton
            variant="ghost"
            size="sm"
            :disabled="!settingsStore.isolationKey"
            @click="copyIsolationKey"
          >
            {{ COMMON_ACTIONS.copy }}
          </UbButton>
        </div>

        <div class="dm-isolation-form">
          <UbInput
            v-model="isolationDraft"
            type="text"
            :label="DATA_MGMT_COPY.isolation.isolationCode"
            placeholder="例如：save-a"
            hint="留空表示使用默认数据域。"
          />
          <UbSwitch
            v-model="isolationEnabledDraft"
            :label="DATA_MGMT_COPY.isolation.isolationEnabled"
            description="开启后按隔离码读写当前聊天的数据。"
          />
          <UbButton variant="primary" :loading="isolationSaving" @click="saveIsolation">
            {{ COMMON_ACTIONS.save }}
          </UbButton>
        </div>

        <div v-if="isolationHistory.length > 0" class="dm-history">
          <span class="dm-history__label">{{ DATA_MGMT_COPY.isolation.isolationHistory }}</span>
          <div class="dm-history__chips">
            <button
              v-for="code in isolationHistory"
              :key="code || '__default__'"
              type="button"
              class="dm-chip"
              @click="pickIsolation(code)"
            >
              {{ code || DATA_MGMT_COPY.isolation.defaultIsolation }}
            </button>
          </div>
        </div>
      </UbCard>

      <!-- 备份与恢复 -->
      <UbCard :title="DATA_MGMT_COPY.backup.title" :subtitle="DATA_MGMT_COPY.backup.description">
        <div class="dm-backup-grid">
          <section class="dm-backup-block">
            <h4 class="dm-block-title">设置 JSON</h4>
            <p class="dm-block-desc">导出或导入当前设置档案的完整配置（API 预设、提示词、规则等）。</p>
            <div class="dm-actions">
              <UbButton variant="secondary" @click="exportSettings">
                导出设置 JSON
              </UbButton>
              <UbButton variant="outline" :loading="importingSettings" @click="pickSettingsFile">
                导入设置 JSON
              </UbButton>
            </div>
            <input
              ref="settingsFileInput"
              class="dm-file-input"
              type="file"
              accept=".json,application/json"
              @change="onSettingsFileChange"
            />
          </section>

          <section class="dm-backup-block">
            <h4 class="dm-block-title">数据库 JSON</h4>
            <p class="dm-block-desc">导出或导入当前聊天已加载的表格数据库快照。</p>
            <div class="dm-actions">
              <UbButton variant="secondary" :loading="exportingDatabase" @click="exportDatabase">
                导出数据库 JSON
              </UbButton>
              <UbButton variant="outline" :loading="importingDatabase" @click="pickDatabaseFile">
                导入数据库 JSON
              </UbButton>
            </div>
            <input
              ref="databaseFileInput"
              class="dm-file-input"
              type="file"
              accept=".json,application/json"
              @change="onDatabaseFileChange"
            />
          </section>
        </div>
      </UbCard>

      <!-- 清理与重置 -->
      <UbCard :title="DATA_MGMT_COPY.cleanup.title" :subtitle="DATA_MGMT_COPY.cleanup.description">
        <div class="dm-cleanup-grid">
          <UbInput
            v-model="retainDraft"
            type="number"
            :min="0"
            :step="1"
            :label="DATA_MGMT_COPY.cleanup.retainRecentLayers"
            :hint="DATA_MGMT_COPY.cleanup.retainRecentLayersHint"
          />
          <UbInput
            v-model="deleteStartDraft"
            type="number"
            :min="1"
            :step="1"
            :label="DATA_MGMT_COPY.cleanup.startFloor"
          />
          <UbInput
            v-model="deleteEndDraft"
            type="number"
            :min="1"
            :step="1"
            :label="DATA_MGMT_COPY.cleanup.endFloor"
          />
          <UbButton variant="secondary" :loading="savingCleanup" @click="saveCleanupPolicy">
            {{ COMMON_ACTIONS.save }}
          </UbButton>
        </div>

        <div class="dm-cleanup-actions">
          <UbButton variant="outline" :loading="scanningDormant" @click="scanDormant">
            {{ DATA_MGMT_COPY.dormant.scan }}
          </UbButton>
          <UbButton
            variant="danger"
            :loading="cleaningDormant"
            :disabled="dormantKeys.length === 0"
            @click="cleanDormant"
          >
            清理休眠数据
          </UbButton>
          <UbButton variant="outline" :loading="resettingDefaults" @click="resetDefaults">
            {{ DATA_MGMT_COPY.cleanup.restoreDefaults }}
          </UbButton>
        </div>

        <div v-if="dormantScanned" class="dm-dormant">
          <p class="dm-dormant__note">
            {{ dormantKeys.length > 0
              ? `${DATA_MGMT_COPY.dormant.foundCount}：${dormantKeys.length} 项旧版本地缓存`
              : DATA_MGMT_COPY.dormant.noDormant }}
          </p>
          <ul v-if="dormantKeys.length > 0" class="dm-dormant__list">
            <li v-for="key in dormantKeys" :key="key"><code>{{ key }}</code></li>
          </ul>
        </div>
      </UbCard>
    </div>

    <div v-else class="dm-advanced">
      <SqlConsolePanel id-prefix="dm" />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import type { ProfileMetadata } from '../../core/types';
import {
  RESERVED_ISOLATION_CODE_MESSAGE,
  isReservedIsolationCode,
  normalizeIsolationCode,
} from '../../core/constants';
import { UI_STATE_STORAGE_KEY } from '../../core/types/ui';
import { getRuntime } from '../../services/runtime';
import { getHostWindow } from '../bootstrap/host-document';
import { downloadTextFile } from '../bootstrap/host-download';
import { requestConfirm, showUiToast } from '../bootstrap/toast-bus';
import {
  COMMON_ACTIONS,
  COMMON_LABELS,
  DATA_MGMT_COPY,
  ERROR_HINTS,
  PAGE_BY_ID,
} from '../copy';
import { UbBadge, UbButton, UbCard, UbEmptyState, UbInput, UbSwitch, UbTabs } from '../primitives';
import { getUiRuntimeBridge, useSettingsStore, useTableStore } from '../stores';
import SqlConsolePanel from '../surfaces/SqlConsolePanel.vue';

interface ProfileAdminCapabilities {
  renameProfile?(fromCode: string, toCode: string): Promise<unknown> | unknown;
  deleteProfile?(code: string): Promise<unknown> | unknown;
}

const DORMANT_KEY_PREFIXES = ['shujuku_v120', 'acu_v2_', 'ACU_V2_'];

const settingsStore = useSettingsStore();
const tableStore = useTableStore();

const pageTitle = PAGE_BY_ID['data-mgmt']?.title ?? '数据管理';
const activeTab = ref('data');
const tabItems = [
  { id: 'data', label: DATA_MGMT_COPY.tabs.data, icon: 'fa-solid fa-database' },
  { id: 'advanced-tools', label: DATA_MGMT_COPY.tabs.advancedTools, icon: 'fa-solid fa-terminal' },
];

// Profiles
const profilesLoading = ref(false);
const creatingProfile = ref(false);
const newProfileCode = ref('');
const editingCode = ref<string | null>(null);
const renameDraft = ref('');
const renamingCode = ref<string | null>(null);
const switchingCode = ref<string | null>(null);
const deletingCode = ref<string | null>(null);

// Isolation
const isolationDraft = ref('');
const isolationEnabledDraft = ref(false);
const isolationSaving = ref(false);

// Backup
const settingsFileInput = ref<HTMLInputElement | null>(null);
const databaseFileInput = ref<HTMLInputElement | null>(null);
const importingSettings = ref(false);
const exportingDatabase = ref(false);
const importingDatabase = ref(false);

// Cleanup
const retainDraft = ref<number | string>(0);
const deleteStartDraft = ref<number | string>('');
const deleteEndDraft = ref<number | string>('');
const savingCleanup = ref(false);
const scanningDormant = ref(false);
const cleaningDormant = ref(false);
const resettingDefaults = ref(false);
const dormantKeys = ref<string[]>([]);
const dormantScanned = ref(false);

const isolationHistory = computed(() => {
  const history = settingsStore.settings.dataIsolationHistory;
  return Array.isArray(history) ? history.filter((code) => typeof code === 'string') : [];
});

const currentProfileLabel = computed(() => {
  const activeCode = normalizeIsolationCode(settingsStore.settings.dataIsolationCode);
  const metadata = settingsStore.profiles.find((profile) => isProfileActive(profile));
  if (metadata) return profileLabel(metadata);
  return activeCode || COMMON_LABELS.default;
});

watch(
  () => settingsStore.revision,
  () => syncDrafts(),
  { immediate: true },
);

onMounted(async () => {
  profilesLoading.value = true;
  try {
    await settingsStore.load();
    await tableStore.refresh();
  } finally {
    profilesLoading.value = false;
    syncDrafts();
  }
});

function syncDrafts(): void {
  const settings = settingsStore.settings;
  isolationDraft.value = normalizeIsolationCode(settings.dataIsolationCode);
  isolationEnabledDraft.value = settings.dataIsolationEnabled === true;
  retainDraft.value = Number.isFinite(Number(settings.retainRecentLayers))
    ? Number(settings.retainRecentLayers)
    : 0;
  deleteStartDraft.value = settings.deleteStartFloor === null || settings.deleteStartFloor === undefined
    ? ''
    : settings.deleteStartFloor;
  deleteEndDraft.value = settings.deleteEndFloor === null || settings.deleteEndFloor === undefined
    ? ''
    : settings.deleteEndFloor;
}

// ── Profiles ─────────────────────────────────────────────────────────────

function isProfileActive(profile: ProfileMetadata): boolean {
  if (typeof profile.active === 'boolean') return profile.active;
  return profile.code === normalizeIsolationCode(settingsStore.settings.dataIsolationCode);
}

function profileLabel(profile: ProfileMetadata): string {
  return profile.displayName?.trim() || profile.code || COMMON_LABELS.default;
}

function formatDate(timestamp: number): string {
  try {
    return new Date(timestamp).toLocaleDateString('zh-CN');
  } catch {
    return '';
  }
}

function validateProfileName(raw: string, currentCode = ''): string | null {
  const code = normalizeIsolationCode(raw);
  if (!code) return '档案名称不能为空。';
  if (isReservedIsolationCode(code)) return RESERVED_ISOLATION_CODE_MESSAGE;
  if (code !== currentCode && settingsStore.profiles.some((profile) => profile.code === code)) {
    return `档案「${code}」已存在。`;
  }
  return null;
}

function profileAdmin(): ProfileAdminCapabilities | null {
  const bridge = getUiRuntimeBridge();
  return bridge ? (bridge.settings as unknown as ProfileAdminCapabilities) : null;
}

function normalizeProfileOpResult(raw: unknown): { ok: boolean; message?: string } {
  if (typeof raw === 'boolean') return { ok: raw };
  if (raw && typeof raw === 'object') {
    const record = raw as { ok?: unknown; saved?: unknown; message?: unknown; error?: unknown };
    if (typeof record.ok === 'boolean') {
      return { ok: record.ok, message: typeof record.message === 'string' ? record.message : undefined };
    }
    if (typeof record.saved === 'boolean') {
      return { ok: record.saved, message: typeof record.error === 'string' ? record.error : undefined };
    }
  }
  return { ok: false };
}

async function reloadProfiles(): Promise<void> {
  if (profilesLoading.value) return;
  profilesLoading.value = true;
  try {
    await settingsStore.load();
  } finally {
    profilesLoading.value = false;
  }
}

async function createProfile(): Promise<void> {
  if (creatingProfile.value) return;
  const code = normalizeIsolationCode(newProfileCode.value);
  const invalid = validateProfileName(code);
  if (invalid) {
    showUiToast({ kind: 'warning', text: invalid });
    return;
  }
  const confirmed = await requestConfirm({
    title: DATA_MGMT_COPY.profiles.createFromCurrent,
    message: `将基于当前设置创建档案「${code}」并立即切换过去。`,
    confirmLabel: DATA_MGMT_COPY.profiles.create,
    confirmVariant: 'primary',
  });
  if (!confirmed) return;

  creatingProfile.value = true;
  try {
    const patchResult = settingsStore.patch({ dataIsolationCode: code, dataIsolationEnabled: true });
    if (!patchResult.ok) {
      showUiToast({ kind: 'error', text: patchResult.message || DATA_MGMT_COPY.profiles.error });
      return;
    }
    const switchResult = await settingsStore.switchProfile(code);
    if (!switchResult.ok) {
      showUiToast({ kind: 'error', text: switchResult.message || DATA_MGMT_COPY.profiles.error });
      return;
    }
    newProfileCode.value = '';
    showUiToast({ kind: 'success', text: DATA_MGMT_COPY.profiles.createSuccess });
    await settingsStore.refreshProfiles();
  } finally {
    creatingProfile.value = false;
  }
}

async function switchToProfile(profile: ProfileMetadata): Promise<void> {
  if (isProfileActive(profile) || switchingCode.value !== null) return;
  const confirmed = await requestConfirm({
    title: DATA_MGMT_COPY.profiles.switchConfirmTitle,
    message: DATA_MGMT_COPY.profiles.switchConfirmMessage,
    confirmLabel: DATA_MGMT_COPY.profiles.switchConfirmLabel,
    confirmVariant: 'primary',
  });
  if (!confirmed) return;

  switchingCode.value = profile.code;
  try {
    const result = await settingsStore.switchProfile(profile.code);
    if (!result.ok) {
      showUiToast({ kind: 'error', text: result.message || DATA_MGMT_COPY.profiles.error });
      return;
    }
    showUiToast({ kind: 'success', text: DATA_MGMT_COPY.profiles.switchSuccess });
    await settingsStore.load();
  } finally {
    switchingCode.value = null;
  }
}

function startRename(profile: ProfileMetadata): void {
  editingCode.value = profile.code;
  renameDraft.value = profile.code;
}

function cancelRename(): void {
  editingCode.value = null;
  renameDraft.value = '';
}

function onRenameInput(value: string | number): void {
  renameDraft.value = String(value ?? '');
}

async function commitRename(profile: ProfileMetadata): Promise<void> {
  if (renamingCode.value !== null) return;
  const nextCode = normalizeIsolationCode(renameDraft.value);
  const invalid = validateProfileName(nextCode, profile.code);
  if (invalid) {
    showUiToast({ kind: 'warning', text: invalid });
    return;
  }
  if (nextCode === profile.code) {
    cancelRename();
    return;
  }
  const admin = profileAdmin();
  if (!admin?.renameProfile) {
    showUiToast({ kind: 'error', text: '当前运行环境未提供档案重命名接口。' });
    return;
  }
  renamingCode.value = profile.code;
  try {
    const result = normalizeProfileOpResult(await admin.renameProfile(profile.code, nextCode));
    if (!result.ok) {
      showUiToast({ kind: 'error', text: result.message || DATA_MGMT_COPY.profiles.error });
      return;
    }
    cancelRename();
    showUiToast({ kind: 'success', text: DATA_MGMT_COPY.profiles.renameSuccess });
    await settingsStore.load();
  } finally {
    renamingCode.value = null;
  }
}

async function deleteProfile(profile: ProfileMetadata): Promise<void> {
  if (!profile.code || profile.isDefault || isProfileActive(profile) || deletingCode.value !== null) return;
  const confirmed = await requestConfirm({
    title: DATA_MGMT_COPY.profiles.deleteConfirmTitle,
    message: DATA_MGMT_COPY.profiles.deleteConfirmMessage,
    dangerMessage: `将删除档案「${profileLabel(profile)}」的设置数据，此操作不可恢复。`,
    confirmLabel: DATA_MGMT_COPY.profiles.deleteConfirmLabel,
    confirmVariant: 'danger',
  });
  if (!confirmed) return;

  const admin = profileAdmin();
  if (!admin?.deleteProfile) {
    showUiToast({ kind: 'error', text: '当前运行环境未提供档案删除接口。' });
    return;
  }
  deletingCode.value = profile.code;
  try {
    const result = normalizeProfileOpResult(await admin.deleteProfile(profile.code));
    if (!result.ok) {
      showUiToast({ kind: 'error', text: result.message || DATA_MGMT_COPY.profiles.error });
      return;
    }
    showUiToast({ kind: 'success', text: DATA_MGMT_COPY.profiles.deleteSuccess });
    await settingsStore.load();
  } finally {
    deletingCode.value = null;
  }
}

// ── Isolation ────────────────────────────────────────────────────────────

function pickIsolation(code: string): void {
  isolationDraft.value = code;
  isolationEnabledDraft.value = code !== '';
}

async function copyIsolationKey(): Promise<void> {
  const key = settingsStore.isolationKey;
  if (!key) return;
  try {
    const clipboard = (globalThis as {
      navigator?: { clipboard?: { writeText(text: string): Promise<void> } };
    }).navigator?.clipboard;
    if (!clipboard?.writeText) throw new Error('clipboard unavailable');
    await clipboard.writeText(key);
    showUiToast({ kind: 'success', text: '隔离码已复制。' });
  } catch {
    showUiToast({ kind: 'warning', text: ERROR_HINTS.copyFailed });
  }
}

function saveIsolation(): void {
  if (isolationSaving.value) return;
  const code = normalizeIsolationCode(isolationDraft.value);
  if (isReservedIsolationCode(code)) {
    showUiToast({ kind: 'warning', text: RESERVED_ISOLATION_CODE_MESSAGE });
    return;
  }
  if (isolationEnabledDraft.value && !code) {
    showUiToast({ kind: 'warning', text: '开启数据隔离前请填写隔离码。' });
    return;
  }
  isolationSaving.value = true;
  try {
    const result = settingsStore.patch({
      dataIsolationCode: code,
      dataIsolationEnabled: isolationEnabledDraft.value,
    });
    if (result.ok) {
      showUiToast({ kind: 'success', text: '隔离域设置已保存。' });
    } else {
      showUiToast({ kind: 'error', text: result.message || '隔离域设置保存失败。' });
    }
  } finally {
    isolationSaving.value = false;
  }
}

// ── Backup / restore ─────────────────────────────────────────────────────

function fileStamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
}

function readFileAsText(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () => reject(reader.error ?? new Error('文件读取失败'));
    reader.readAsText(file, 'utf-8');
  });
}

function exportSettings(): void {
  try {
    downloadTextFile(
      `unbirthdb-settings-${fileStamp()}.json`,
      settingsStore.exportJson(),
      'application/json',
    );
    showUiToast({ kind: 'success', text: '设置 JSON 已导出。' });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error ?? '未知错误');
    showUiToast({ kind: 'error', text: `设置导出失败：${message}` });
  }
}

function pickSettingsFile(): void {
  settingsFileInput.value?.click();
}

async function onSettingsFileChange(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file || importingSettings.value) return;
  let text = '';
  try {
    text = await readFileAsText(file);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error ?? '未知错误');
    showUiToast({ kind: 'error', text: `读取设置文件失败：${message}` });
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    showUiToast({ kind: 'error', text: ERROR_HINTS.importInvalidJson });
    return;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    showUiToast({ kind: 'error', text: ERROR_HINTS.importInvalidFormat });
    return;
  }
  const confirmed = await requestConfirm({
    title: '导入设置 JSON',
    message: '导入会覆盖当前档案的设置（API 预设、提示词与规则等），确定继续？',
    confirmLabel: '确认导入',
    confirmVariant: 'danger',
  });
  if (!confirmed) return;

  importingSettings.value = true;
  try {
    const result = await settingsStore.importJson(text);
    if (!result.ok) {
      showUiToast({ kind: 'error', text: result.message || '导入设置失败。' });
      return;
    }
    showUiToast({ kind: 'success', text: '设置已导入。' });
    await settingsStore.load();
  } finally {
    importingSettings.value = false;
  }
}

async function exportDatabase(): Promise<void> {
  if (exportingDatabase.value) return;
  exportingDatabase.value = true;
  try {
    let database = tableStore.database;
    if (!database) {
      await tableStore.refresh();
      database = tableStore.database;
    }
    const data = database ?? getRuntime()?.getCurrentDb() ?? null;
    if (!data) {
      showUiToast({ kind: 'warning', text: '当前聊天没有可导出的表格数据。' });
      return;
    }
    downloadTextFile(
      `unbirthdb-database-${fileStamp()}.json`,
      JSON.stringify(data, null, 2),
      'application/json',
    );
    showUiToast({ kind: 'success', text: '数据库 JSON 已导出。' });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error ?? '未知错误');
    showUiToast({ kind: 'error', text: `数据库导出失败：${message}` });
  } finally {
    exportingDatabase.value = false;
  }
}

function pickDatabaseFile(): void {
  databaseFileInput.value?.click();
}

function isDatabaseJson(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record.mate && typeof record.mate === 'object') return true;
  return Object.keys(record).some((key) => key.startsWith('sheet_'));
}

async function onDatabaseFileChange(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file || importingDatabase.value) return;
  let text = '';
  try {
    text = await readFileAsText(file);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error ?? '未知错误');
    showUiToast({ kind: 'error', text: `读取数据库文件失败：${message}` });
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    showUiToast({ kind: 'error', text: ERROR_HINTS.importInvalidJson });
    return;
  }
  if (!isDatabaseJson(parsed)) {
    showUiToast({ kind: 'error', text: ERROR_HINTS.importInvalidFormat });
    return;
  }
  const confirmed = await requestConfirm({
    title: '导入数据库 JSON',
    message: DATA_MGMT_COPY.backup.importConfirmMessage,
    confirmLabel: DATA_MGMT_COPY.backup.importConfirmLabel,
    confirmVariant: 'danger',
  });
  if (!confirmed) return;

  importingDatabase.value = true;
  try {
    const runtime = getRuntime();
    const imported = (await runtime?.globalApi?.api.importTableAsJson(text)) ?? false;
    if (!imported) {
      showUiToast({ kind: 'error', text: '运行环境尚未就绪，无法导入数据库。' });
      return;
    }
    await tableStore.refresh();
    showUiToast({ kind: 'success', text: DATA_MGMT_COPY.backup.importSuccess });
  } finally {
    importingDatabase.value = false;
  }
}

// ── Cleanup / dormant data / reset ───────────────────────────────────────

function parseFloorValue(raw: number | string): number | null {
  if (raw === '' || raw === null || raw === undefined) return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 1) return null;
  return Math.floor(value);
}

function saveCleanupPolicy(): void {
  if (savingCleanup.value) return;
  const retain = Number(retainDraft.value);
  if (!Number.isFinite(retain) || retain < 0) {
    showUiToast({ kind: 'warning', text: '保留数据层数必须是非负整数。' });
    return;
  }
  const start = parseFloorValue(deleteStartDraft.value);
  const end = parseFloorValue(deleteEndDraft.value);
  if (start !== null && end !== null && end < start) {
    showUiToast({ kind: 'warning', text: DATA_MGMT_COPY.cleanup.invalidRange });
    return;
  }
  savingCleanup.value = true;
  try {
    const result = settingsStore.patch({
      retainRecentLayers: Math.floor(retain),
      deleteStartFloor: start,
      deleteEndFloor: end,
    });
    if (result.ok) {
      showUiToast({ kind: 'success', text: '清理策略已保存。' });
    } else {
      showUiToast({ kind: 'error', text: result.message || '清理策略保存失败。' });
    }
  } finally {
    savingCleanup.value = false;
  }
}

function hostStorage(): Storage | null {
  try {
    return getHostWindow().localStorage ?? null;
  } catch {
    return null;
  }
}

function collectDormantKeys(): string[] {
  const storage = hostStorage();
  if (!storage) return [];
  const keys: string[] = [];
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (!key || key === UI_STATE_STORAGE_KEY) continue;
    if (DORMANT_KEY_PREFIXES.some((prefix) => key.startsWith(prefix))) keys.push(key);
  }
  return keys.sort();
}

async function scanDormant(): Promise<void> {
  if (scanningDormant.value) return;
  scanningDormant.value = true;
  try {
    await Promise.resolve();
    dormantKeys.value = collectDormantKeys();
    dormantScanned.value = true;
    showUiToast({
      kind: 'info',
      text: dormantKeys.value.length > 0
        ? `${DATA_MGMT_COPY.dormant.foundCount}：${dormantKeys.value.length}`
        : DATA_MGMT_COPY.dormant.noDormant,
    });
  } finally {
    scanningDormant.value = false;
  }
}

async function cleanDormant(): Promise<void> {
  if (cleaningDormant.value) return;
  if (dormantKeys.value.length === 0) {
    showUiToast({ kind: 'info', text: DATA_MGMT_COPY.dormant.noDormant });
    return;
  }
  const confirmed = await requestConfirm({
    title: '清理休眠数据',
    message: `将删除 ${dormantKeys.value.length} 项旧版或休眠的本机缓存数据（不会影响聊天正文与当前档案设置）。`,
    confirmLabel: '确认清理',
    confirmVariant: 'danger',
  });
  if (!confirmed) return;

  cleaningDormant.value = true;
  try {
    const storage = hostStorage();
    let removed = 0;
    if (storage) {
      for (const key of [...dormantKeys.value]) {
        try {
          storage.removeItem(key);
          removed += 1;
        } catch {
          // Individual storage failures are reported by the recount below.
        }
      }
    }
    dormantKeys.value = collectDormantKeys();
    dormantScanned.value = true;
    showUiToast({
      kind: removed > 0 ? 'success' : 'info',
      text: removed > 0
        ? `${DATA_MGMT_COPY.cleanup.deleteSuccess}（${removed} 项）`
        : DATA_MGMT_COPY.dormant.noDormant,
    });
  } finally {
    cleaningDormant.value = false;
  }
}

async function resetDefaults(): Promise<void> {
  if (resettingDefaults.value) return;
  const confirmed = await requestConfirm({
    title: DATA_MGMT_COPY.cleanup.restoreDefaultsConfirmTitle,
    message: DATA_MGMT_COPY.cleanup.restoreDefaultsConfirmMessage,
    confirmLabel: DATA_MGMT_COPY.cleanup.restoreDefaultsConfirmLabel,
    confirmVariant: 'danger',
  });
  if (!confirmed) return;

  resettingDefaults.value = true;
  try {
    const result = await settingsStore.resetDefaults();
    if (!result.ok) {
      showUiToast({ kind: 'error', text: result.message || DATA_MGMT_COPY.cleanup.restoreDefaultsFailed });
      return;
    }
    showUiToast({ kind: 'success', text: DATA_MGMT_COPY.cleanup.restoreDefaultsSuccess });
    await settingsStore.refreshProfiles();
    syncDrafts();
  } finally {
    resettingDefaults.value = false;
  }
}
</script>

<style scoped>
.ub-datamgmt {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s4, 16px);
  min-width: 0;
  color: var(--ub-text, var(--acu-text-1, #e8ebf2));
}

.dm-head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  justify-content: space-between;
  gap: var(--ub-s3, 12px);
}

.dm-head__titles {
  flex: 1 1 260px;
  min-width: 0;
}

.dm-head__title {
  margin: 0;
  color: var(--ub-text, var(--acu-text-1, #e8ebf2));
  font-size: 20px;
  font-weight: 700;
  line-height: 1.35;
  letter-spacing: -0.01em;
}

.dm-head__lead {
  margin: 4px 0 0;
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-size: var(--ub-fs-sm, 13px);
  line-height: 1.55;
}

.dm-sections {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s4, 16px);
  min-width: 0;
}

.dm-summary {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
  gap: var(--ub-s2, 8px);
  margin-bottom: var(--ub-s3, 12px);
}

.dm-summary__item,
.dm-kv {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  padding: 8px 10px;
  border: 1px solid var(--ub-border, var(--acu-border-2, #2c3342));
  border-radius: var(--ub-radius, var(--acu-radius-sm, 9px));
  background: var(--ub-surface-2, var(--acu-bg-2, #1e232d));
}

.dm-summary__label,
.dm-kv__label {
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-size: 11px;
  font-weight: 600;
  line-height: 1.4;
}

.dm-summary__value,
.dm-kv__value {
  overflow: hidden;
  color: var(--ub-text, var(--acu-text-1, #e8ebf2));
  font-family: var(--ub-font-mono, var(--acu-font-mono, Consolas, Menlo, monospace));
  font-size: 12px;
  line-height: 1.5;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dm-create {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: var(--ub-s3, 12px);
  margin-bottom: var(--ub-s3, 12px);
}

.dm-create > :first-child {
  flex: 1 1 240px;
  min-width: 0;
}

.dm-profiles {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s2, 8px);
  margin: 0;
  padding: 0;
  list-style: none;
}

.dm-profile {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--ub-s3, 12px);
  padding: 10px 12px;
  border: 1px solid var(--ub-border, var(--acu-border-2, #2c3342));
  border-radius: var(--ub-radius, var(--acu-radius-sm, 9px));
  background: var(--ub-surface-2, var(--acu-bg-2, #1e232d));
}

.dm-profile.is-active {
  border-color: color-mix(in srgb, var(--ub-accent, var(--acu-accent, #6d8cff)) 55%, var(--ub-border, #2c3342));
  background: color-mix(in srgb, var(--ub-accent, var(--acu-accent, #6d8cff)) 8%, var(--ub-surface-2, #1e232d));
}

.dm-profile__main {
  flex: 1 1 240px;
  min-width: 0;
}

.dm-profile__title {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.dm-profile__name {
  overflow: hidden;
  color: var(--ub-text, var(--acu-text-1, #e8ebf2));
  font-size: 13px;
  font-weight: 700;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dm-profile__meta {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  margin-top: 4px;
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-size: 12px;
  line-height: 1.5;
}

.dm-profile__meta code {
  color: var(--ub-text-muted, var(--acu-text-2, #b8c0cf));
  font-family: var(--ub-font-mono, var(--acu-font-mono, Consolas, Menlo, monospace));
}

.dm-profile__actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.dm-danger-btn {
  color: var(--ub-danger, var(--acu-danger, #f05a65));
}

.dm-isolation-current {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: var(--ub-s2, 8px);
  margin-bottom: var(--ub-s3, 12px);
}

.dm-isolation-current .dm-kv {
  flex: 1 1 220px;
}

.dm-isolation-form {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  gap: var(--ub-s3, 12px);
}

.dm-isolation-form > :first-child {
  flex: 1 1 240px;
  min-width: 0;
}

.dm-isolation-form > .ub-switch {
  flex: 1 1 220px;
  align-self: center;
  margin-top: 18px;
}

.dm-isolation-form > .ub-btn {
  margin-top: 20px;
}

.dm-history {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--ub-s2, 8px);
  margin-top: var(--ub-s3, 12px);
  padding-top: var(--ub-s3, 12px);
  border-top: 1px solid var(--ub-border, var(--acu-border-2, #2c3342));
}

.dm-history__label {
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-size: 12px;
  font-weight: 600;
}

.dm-history__chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.dm-chip {
  padding: 3px 10px;
  border: 1px solid var(--ub-border, var(--acu-border-2, #2c3342));
  border-radius: 999px;
  background: var(--ub-surface-2, var(--acu-bg-2, #1e232d));
  color: var(--ub-text-muted, var(--acu-text-2, #b8c0cf));
  font: inherit;
  font-family: var(--ub-font-mono, var(--acu-font-mono, Consolas, Menlo, monospace));
  font-size: 12px;
  line-height: 1.5;
  cursor: pointer;
  transition: border-color 0.14s ease, color 0.14s ease;
}

.dm-chip:hover {
  border-color: var(--ub-accent, var(--acu-accent, #6d8cff));
  color: var(--ub-accent, var(--acu-accent, #6d8cff));
}

.dm-chip:focus-visible {
  outline: 2px solid var(--ub-accent, var(--acu-accent, #6d8cff));
  outline-offset: 1px;
}

.dm-backup-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
  gap: var(--ub-s3, 12px);
}

.dm-backup-block {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s2, 8px);
  min-width: 0;
  padding: 12px;
  border: 1px solid var(--ub-border, var(--acu-border-2, #2c3342));
  border-radius: var(--ub-radius, var(--acu-radius-sm, 9px));
  background: var(--ub-surface-2, var(--acu-bg-2, #1e232d));
}

.dm-block-title {
  margin: 0;
  color: var(--ub-text, var(--acu-text-1, #e8ebf2));
  font-size: 13px;
  font-weight: 700;
  line-height: 1.4;
}

.dm-block-desc {
  margin: 0;
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-size: 12px;
  line-height: 1.55;
}

.dm-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--ub-s2, 8px);
  margin-top: 2px;
}

.dm-file-input {
  display: none;
}

.dm-cleanup-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: var(--ub-s3, 12px);
  align-items: end;
}

.dm-cleanup-grid > .ub-btn {
  justify-self: start;
  margin-bottom: 1px;
}

.dm-cleanup-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--ub-s2, 8px);
  margin-top: var(--ub-s4, 16px);
  padding-top: var(--ub-s3, 12px);
  border-top: 1px solid var(--ub-border, var(--acu-border-2, #2c3342));
}

.dm-dormant {
  margin-top: var(--ub-s3, 12px);
  padding: 10px 12px;
  border: 1px solid var(--ub-border, var(--acu-border-2, #2c3342));
  border-radius: var(--ub-radius, var(--acu-radius-sm, 9px));
  background: var(--ub-surface-2, var(--acu-bg-2, #1e232d));
}

.dm-dormant__note {
  margin: 0;
  color: var(--ub-text-muted, var(--acu-text-2, #b8c0cf));
  font-size: 12px;
  line-height: 1.5;
}

.dm-dormant__list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 160px;
  margin: var(--ub-s2, 8px) 0 0;
  padding: 0;
  overflow: auto;
  list-style: none;
}

.dm-dormant__list code {
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-family: var(--ub-font-mono, var(--acu-font-mono, Consolas, Menlo, monospace));
  font-size: 12px;
  overflow-wrap: anywhere;
}

.dm-advanced {
  min-width: 0;
}

@media (max-width: 720px) {
  .dm-head {
    align-items: flex-start;
  }

  .dm-profile {
    align-items: flex-start;
  }

  .dm-isolation-form > .ub-switch,
  .dm-isolation-form > .ub-btn {
    margin-top: 0;
  }
}

@media (prefers-reduced-motion: reduce) {
  .dm-chip { transition: none; }
}
</style>

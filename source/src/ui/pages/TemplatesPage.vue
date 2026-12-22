<template>
  <div class="ub-page tpl-page">
    <header class="ub-page__head">
      <div class="ub-page__heading">
        <h2 class="ub-page__title">模板</h2>
        <p class="ub-page__lead">{{ TEMPLATES_COPY.lead }}</p>
      </div>
      <div class="ub-page__actions">
        <UbButton variant="ghost" size="sm" :loading="loading" @click="refreshPresets">刷新</UbButton>
        <UbButton variant="primary" size="sm" :disabled="busyAction !== null" @click="openSaveModal">
          <i class="fa-solid fa-floppy-disk" aria-hidden="true"></i>保存当前为预设
        </UbButton>
      </div>
    </header>

    <div v-if="presetsError" class="ub-banner ub-banner--error">{{ presetsError }}</div>

    <UbCard
      :title="TEMPLATES_COPY.tableTemplate.title"
      :subtitle="TEMPLATES_COPY.tableTemplate.description"
    >
      <template #header-actions>
        <UbBadge tone="neutral" size="sm">当前：{{ activePresetLabel }}</UbBadge>
        <UbBadge tone="accent" size="sm">全局默认：{{ defaultPresetLabel }}</UbBadge>
      </template>

      <div class="tpl-toolbar">
        <input
          ref="fileInput"
          class="tpl-file"
          type="file"
          accept="application/json,.json"
          @change="onImportFileChange"
        >
        <UbButton variant="secondary" size="sm" :disabled="busyAction !== null" @click="pickImportFile">
          <i class="fa-solid fa-file-import" aria-hidden="true"></i>{{ TEMPLATES_COPY.tableTemplate.importTemplate }}
        </UbButton>
        <UbButton variant="secondary" size="sm" :disabled="busyAction !== null" @click="exportEffective">
          <i class="fa-solid fa-file-export" aria-hidden="true"></i>{{ TEMPLATES_COPY.tableTemplate.exportEffective }}
        </UbButton>
        <UbButton variant="ghost" size="sm" @click="openVisualizer">
          <i class="fa-solid fa-table-columns" aria-hidden="true"></i>{{ TEMPLATES_COPY.tableTemplate.openVisualizer }}
        </UbButton>
      </div>

      <div v-if="loading" class="tpl-state">正在读取模板预设…</div>
      <UbEmptyState
        v-else-if="!presets.length"
        :title="TEMPLATES_COPY.tableTemplate.empty"
        description="点击「导入模板 JSON」或「保存当前为预设」创建第一个自定义模板。"
        icon="fa-solid fa-layer-group"
      />
      <ul v-else class="tpl-presets">
        <li
          v-for="preset in presets"
          :key="preset.name"
          class="tpl-preset"
          :class="{ 'is-active': preset.name === activePresetName, 'is-default': preset.name === defaultPresetName }"
        >
          <div class="tpl-preset__main">
            <div class="tpl-preset__title-row">
              <span class="tpl-preset__name">{{ preset.name }}</span>
              <UbBadge v-if="preset.builtin" size="sm" tone="neutral">{{ STATUS_LABELS.builtin }}</UbBadge>
              <UbBadge v-if="preset.name === defaultPresetName" size="sm" tone="accent">{{ STATUS_LABELS.globalDefault }}</UbBadge>
              <UbBadge v-if="preset.name === activePresetName" size="sm" tone="success">当前使用</UbBadge>
            </div>
            <span class="tpl-preset__meta">
              {{ preset.sheetCount }} 张表 · {{ preset.builtin ? '内置只读' : `更新于 ${formatTime(preset.updatedAt)}` }}
            </span>
          </div>
          <div class="tpl-preset__actions">
            <UbButton
              variant="primary"
              size="sm"
              :disabled="preset.name === activePresetName || busyAction !== null"
              @click="selectPreset(preset.name)"
            >
              {{ preset.name === activePresetName ? '使用中' : '使用' }}
            </UbButton>
            <UbButton
              variant="ghost"
              size="sm"
              :disabled="preset.name === defaultPresetName || busyAction !== null"
              @click="setDefaultPreset(preset.name)"
            >
              {{ TEMPLATES_COPY.tableTemplate.setDefault }}
            </UbButton>
            <UbButton variant="ghost" size="sm" @click="exportPreset(preset.name)">导出</UbButton>
            <UbButton
              variant="ghost"
              size="sm"
              :disabled="preset.builtin || busyAction !== null"
              @click="openRenameModal(preset.name)"
            >
              {{ TEMPLATES_COPY.tableTemplate.rename }}
            </UbButton>
            <UbButton
              variant="danger"
              size="sm"
              :disabled="preset.builtin || busyAction !== null"
              @click="deletePreset(preset.name)"
            >
              {{ TEMPLATES_COPY.tableTemplate.delete }}
            </UbButton>
          </div>
        </li>
      </ul>
      <p class="tpl-hint">{{ TEMPLATES_COPY.tableTemplate.builtinReadonly }}</p>
    </UbCard>

    <UbCard title="当前聊天模板范围" subtitle="控制当前聊天是跟随全局模板，还是保存独立的模板快照。">
      <template #header-actions>
        <UbBadge :tone="isChatScoped ? 'accent' : 'neutral'" size="sm">{{ scopeModeLabel }}</UbBadge>
      </template>

      <dl class="tpl-facts">
        <div>
          <dt>当前聊天</dt>
          <dd>{{ chatKeyLabel }}</dd>
        </div>
        <div>
          <dt>生效模板来源</dt>
          <dd>{{ scopeModeLabel }}</dd>
        </div>
        <div>
          <dt>历史归档</dt>
          <dd>{{ chatArchives.length }} 份</dd>
        </div>
        <div>
          <dt>模板备份</dt>
          <dd>{{ recoveryBackups.length }} 份</dd>
        </div>
      </dl>

      <UbSwitch
        :model-value="isChatScoped"
        label="当前聊天使用独立模板快照"
        description="开启后把当前生效模板保存为当前聊天的独立快照；关闭后恢复跟随全局模板，原覆盖会归档。"
        :disabled="scopeBusy || !hasChat"
        @update:model-value="toggleChatScope"
      />
      <p v-if="!hasChat" class="tpl-hint">当前没有加载聊天，无法读取或修改聊天模板范围。</p>

      <template #footer>
        <UbButton
          variant="secondary"
          size="sm"
          :loading="scopeBusy"
          :disabled="scopeBusy || !chatArchives.length"
          @click="restoreLatestArchive"
        >
          <i class="fa-solid fa-clock-rotate-left" aria-hidden="true"></i>{{ TEMPLATES_COPY.tableTemplate.restoreArchive }}
        </UbButton>
        <UbButton
          variant="outline"
          size="sm"
          :loading="scopeBusy"
          :disabled="scopeBusy || !recoveryBackups.length || !hasChat"
          @click="rollbackLatestBackup"
        >
          <i class="fa-solid fa-rotate-left" aria-hidden="true"></i>回滚最近模板备份
        </UbButton>
        <span v-if="latestArchiveText" class="tpl-footer-meta">{{ latestArchiveText }}</span>
        <span v-else-if="latestBackupText" class="tpl-footer-meta">{{ latestBackupText }}</span>
      </template>
    </UbCard>

    <UbCard title="AI 改表助手" subtitle="用自然语言描述修改需求，生成模板修改建议并预览差异后再应用到当前模板。">
      <template #header-actions>
        <UbBadge v-if="continuationStore.templateAssistantApplied" tone="success" size="sm">已应用</UbBadge>
        <UbBadge v-else-if="continuationStore.templateAssistantDraftId" tone="accent" size="sm">有待应用建议</UbBadge>
      </template>

      <div class="tpl-assistant">
        <UbSelect
          :model-value="assistantSheetKey"
          :options="assistantSheetOptions"
          label="作用范围"
          :disabled="continuationStore.templateAssistantBusy"
          hint="选择「整个模板」时助手可以增删表与调整全局注入；选择具体表时只聚焦该表。"
          @update:model-value="onAssistantSheetChange"
        />
        <UbInput
          :model-value="assistantPrompt"
          type="textarea"
          :rows="4"
          label="修改指令"
          placeholder="用自然语言描述你想怎么改表，例如：给当前表新增一列「好感度」。"
          :disabled="continuationStore.templateAssistantBusy"
          @update:model-value="onAssistantPromptChange"
        />
        <div class="tpl-assistant__actions">
          <UbButton
            variant="primary"
            size="sm"
            :loading="continuationStore.templateAssistantBusy"
            :disabled="continuationStore.templateAssistantBusy || !assistantPrompt.trim()"
            @click="sendAssistant"
          >
            <i class="fa-solid fa-paper-plane" aria-hidden="true"></i>生成修改建议
          </UbButton>
          <UbButton
            v-if="continuationStore.templateAssistantBusy"
            variant="danger"
            size="sm"
            @click="stopAssistant"
          >
            停止
          </UbButton>
          <UbButton
            v-if="continuationStore.templateAssistantDraftId && !continuationStore.templateAssistantBusy"
            variant="primary"
            size="sm"
            :loading="assistantApplying"
            :disabled="assistantApplying"
            @click="applyAssistant"
          >
            <i class="fa-solid fa-check" aria-hidden="true"></i>应用修改
          </UbButton>
          <UbButton
            v-if="(continuationStore.templateAssistantDraftId || continuationStore.templateAssistantReply) && !continuationStore.templateAssistantBusy"
            variant="ghost"
            size="sm"
            :disabled="assistantApplying"
            @click="discardAssistant"
          >
            放弃建议
          </UbButton>
        </div>

        <div v-if="continuationStore.templateAssistantError" class="ub-banner ub-banner--error">
          {{ continuationStore.templateAssistantError }}
        </div>
        <p v-if="continuationStore.templateAssistantStatusText" class="tpl-assistant__status">
          {{ continuationStore.templateAssistantStatusText }}
        </p>

        <div v-if="continuationStore.templateAssistantReply || continuationStore.templateAssistantChangedSheets.length" class="tpl-diff">
          <div class="tpl-diff__head">
            <span class="tpl-diff__title">修改预览</span>
            <span v-if="continuationStore.templateAssistantDraftId" class="tpl-diff__draft">草稿 {{ continuationStore.templateAssistantDraftId }}</span>
          </div>
          <div v-if="continuationStore.templateAssistantChangedSheets.length" class="tpl-diff__sheets">
            <span class="tpl-diff__label">涉及表：</span>
            <UbBadge v-for="sheet in continuationStore.templateAssistantChangedSheets" :key="sheet" size="sm" tone="accent">
              {{ sheetNameOf(sheet) }}
            </UbBadge>
          </div>
          <pre v-if="continuationStore.templateAssistantReply" class="tpl-diff__reply">{{ continuationStore.templateAssistantReply }}</pre>
        </div>
      </div>
    </UbCard>

    <UbModal :open="nameModal.open" :title="nameModal.title" size="sm" @close="closeNameModal">
      <UbInput
        v-model="nameModal.nameInput"
        label="预设名称"
        placeholder="例如：我的表格模板"
        hint="名称不能与已有预设或内置模板重名。"
      />
      <p v-if="nameModalError" class="tpl-modal-error">{{ nameModalError }}</p>
      <template #footer>
        <UbButton variant="ghost" size="sm" :disabled="nameModalBusy" @click="closeNameModal">
          {{ COMMON_ACTIONS.cancel }}
        </UbButton>
        <UbButton variant="primary" size="sm" :loading="nameModalBusy" @click="submitNameModal">
          {{ COMMON_ACTIONS.confirm }}
        </UbButton>
      </template>
    </UbModal>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import type { TableDatabase } from '../../core/types';
import { getSillyTavernContext } from '../../core/host';
import {
  ChatTemplateScopeService,
  TemplatePresetService,
  TemplateRecoveryGuard,
  type TemplateBackupRecord,
  type TemplatePresetSummary,
} from '../../services/template';
import { downloadTextFile } from '../bootstrap/host-download';
import { requestConfirm, showUiToast } from '../bootstrap/toast-bus';
import { COMMON_ACTIONS, STATUS_LABELS, TEMPLATES_COPY } from '../copy';
import { UbBadge, UbButton, UbCard, UbEmptyState, UbInput, UbModal, UbSelect, UbSwitch } from '../primitives';
import {
  getUiRuntimeBridge,
  useAppStore,
  useContinuationStore,
  useSettingsStore,
  useTableStore,
} from '../stores';

const settingsStore = useSettingsStore();
const tableStore = useTableStore();
const continuationStore = useContinuationStore();
const appStore = useAppStore();

function currentChat(): unknown[] {
  try {
    const chat = getSillyTavernContext()?.chat;
    return Array.isArray(chat) ? chat : [];
  } catch {
    return [];
  }
}

const presetService = new TemplatePresetService();
const recoveryGuard = new TemplateRecoveryGuard();
const scopeService = new ChatTemplateScopeService(presetService, {
  getIsolationKey: () => settingsStore.isolationKey,
  getGlobalPresetName: () => settingsStore.settings.currentTemplatePresetName || '',
  getChatArray: () => currentChat(),
});

const presets = ref<TemplatePresetSummary[]>([]);
const recoveryBackups = ref<TemplateBackupRecord[]>([]);
const loading = ref(false);
const presetsError = ref<string | null>(null);
const busyAction = ref<string | null>(null);
const scopeTick = ref(0);
const scopeBusy = ref(false);

const nameModal = ref({
  open: false,
  mode: 'save' as 'save' | 'rename',
  title: '',
  targetName: '',
  nameInput: '',
});
const nameModalError = ref('');
const nameModalBusy = ref(false);

const fileInput = ref<HTMLInputElement | null>(null);

const assistantPrompt = ref('');
const assistantSheetKey = ref('');
const assistantApplying = ref(false);

const activePresetName = computed(
  () => continuationStore.activeTemplatePresetName || settingsStore.settings.currentTemplatePresetName || '',
);
const defaultPresetName = computed(() => settingsStore.settings.currentTemplatePresetName || '');
const activePresetLabel = computed(() => activePresetName.value || TEMPLATES_COPY.tableTemplate.defaultName);
const defaultPresetLabel = computed(() => defaultPresetName.value || TEMPLATES_COPY.tableTemplate.defaultName);
const chatKeyLabel = computed(() => settingsStore.chatKey || '当前聊天');

const scopeState = computed(() => {
  void settingsStore.revision;
  void scopeTick.value;
  const chat = currentChat();
  if (!chat.length) return null;
  return scopeService.getScopeState(chat, settingsStore.isolationKey);
});

const scopeMode = computed(() => scopeState.value?.mode ?? 'inherit_global');
const isChatScoped = computed(() => scopeMode.value === 'chat_override' || scopeMode.value === 'preset_link');
const scopeModeLabel = computed(() => {
  if (scopeMode.value === 'chat_override') return '当前聊天独立模板';
  if (scopeMode.value === 'preset_link') return '关联预设';
  return '跟随全局模板';
});

const hasChat = computed(() => {
  void scopeTick.value;
  return currentChat().length > 0;
});

const chatArchives = computed(() => {
  void scopeTick.value;
  const chat = currentChat();
  if (!chat.length) return [];
  return scopeService.listArchives(chat, settingsStore.isolationKey);
});

const latestArchiveText = computed(() => {
  const latest = chatArchives.value[0];
  if (!latest) return '';
  const source = latest.presetName || '默认预设';
  return `最近归档：${source} · ${formatTime(latest.archivedAt)}`;
});

const latestBackupText = computed(() => {
  const latest = recoveryBackups.value[0];
  if (!latest) return '';
  return `最近备份：${latest.reason || '模板变更'} · ${formatTime(latest.createdAt)}`;
});

const assistantSheetOptions = computed(() => [
  { value: '', label: '整个模板' },
  ...tableStore.sheets.map((entry) => ({ value: entry.sheetKey, label: entry.sheet.name || entry.sheetKey })),
]);

function notify(kind: 'success' | 'error' | 'warning' | 'info', text: string): void {
  showUiToast({ kind, text });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatTime(timestamp: number | undefined): string {
  if (!timestamp || !Number.isFinite(timestamp)) return '未知时间';
  try {
    return new Date(timestamp).toLocaleString();
  } catch {
    return '未知时间';
  }
}

function safeFilename(value: string): string {
  return String(value || 'template').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 80) || 'template';
}

function sheetNameOf(sheetKey: string): string {
  const entry = tableStore.sheets.find((item) => item.sheetKey === sheetKey);
  return entry ? entry.sheet.name || entry.sheetKey : sheetKey;
}

function refreshBackups(): void {
  try {
    recoveryBackups.value = recoveryGuard.listBackups();
  } catch {
    recoveryBackups.value = [];
  }
}

async function refreshPresets(): Promise<void> {
  loading.value = true;
  presetsError.value = null;
  try {
    presets.value = presetService.list();
  } catch (error) {
    presets.value = [];
    presetsError.value = `${TEMPLATES_COPY.tableTemplate.readFailed}：${errorMessage(error)}`;
  } finally {
    loading.value = false;
    refreshBackups();
    scopeTick.value += 1;
  }
}

async function selectPreset(name: string): Promise<void> {
  if (busyAction.value !== null) return;
  busyAction.value = `switch:${name}`;
  try {
    const ok = await continuationStore.switchTemplatePreset(name);
    if (!ok) {
      notify('error', continuationStore.templateAssistantError || TEMPLATES_COPY.tableTemplate.applyFailed);
      return;
    }
    settingsStore.syncFromRuntime();
    scopeTick.value += 1;
    notify('success', `${TEMPLATES_COPY.tableTemplate.applied}（${name}）`);
  } finally {
    busyAction.value = null;
  }
}

async function setDefaultPreset(name: string): Promise<void> {
  if (busyAction.value !== null) return;
  busyAction.value = `default:${name}`;
  try {
    const bridge = getUiRuntimeBridge();
    if (bridge?.template?.setDefaultTemplatePreset) {
      const result = await bridge.template.setDefaultTemplatePreset(name);
      if (!result.ok) {
        notify('error', result.error || '设置全局默认模板失败。');
        return;
      }
    } else {
      const result = settingsStore.patch({ currentTemplatePresetName: name });
      if (!result.ok) {
        notify('error', result.message || '设置全局默认模板失败。');
        return;
      }
    }
    settingsStore.syncFromRuntime();
    notify('success', `已将「${name}」设为全局默认模板。`);
  } catch (error) {
    notify('error', errorMessage(error));
  } finally {
    busyAction.value = null;
  }
}

function openSaveModal(): void {
  nameModal.value = {
    open: true,
    mode: 'save',
    title: '保存当前模板为预设',
    targetName: '',
    nameInput: `模板预设_${new Date().toISOString().slice(0, 10)}`,
  };
  nameModalError.value = '';
}

function openRenameModal(name: string): void {
  nameModal.value = {
    open: true,
    mode: 'rename',
    title: `${TEMPLATES_COPY.tableTemplate.rename}「${name}」`,
    targetName: name,
    nameInput: name,
  };
  nameModalError.value = '';
}

function closeNameModal(): void {
  if (nameModalBusy.value) return;
  nameModal.value.open = false;
  nameModalError.value = '';
}

async function saveCurrentAsPreset(name: string): Promise<string> {
  const bridge = getUiRuntimeBridge();
  let template: TableDatabase | null = null;
  if (bridge?.template?.getCurrentTemplate) {
    try {
      template = await bridge.template.getCurrentTemplate();
    } catch {
      template = null;
    }
  }
  if (!template) {
    template = presetService.resolvePresetTemplate(activePresetName.value) ?? presetService.getDefaultTemplate();
  }
  if (bridge?.template?.saveTemplatePreset) {
    const result = await bridge.template.saveTemplatePreset(name, template);
    if (!result.ok) return result.error || TEMPLATES_COPY.tableTemplate.saveFailed;
  } else if (!presetService.save(name, template)) {
    return TEMPLATES_COPY.tableTemplate.saveFailed;
  }
  await refreshPresets();
  notify('success', `已保存模板预设「${name}」。`);
  return '';
}

async function renamePreset(oldName: string, newName: string): Promise<string> {
  if (presetService.isBuiltinPreset(oldName)) return TEMPLATES_COPY.tableTemplate.builtinReadonly;
  const result = presetService.rename(oldName, newName);
  if (!result.ok) return result.error || '重命名模板预设失败。';
  if (settingsStore.settings.currentTemplatePresetName === oldName) {
    settingsStore.patch({ currentTemplatePresetName: newName });
  }
  if (continuationStore.activeTemplatePresetName === oldName) {
    continuationStore.activeTemplatePresetName = newName;
  }
  await refreshPresets();
  notify('success', `已将模板预设重命名为「${newName}」。`);
  return '';
}

async function submitNameModal(): Promise<void> {
  const name = nameModal.value.nameInput.trim();
  if (!name) {
    nameModalError.value = '请输入预设名称。';
    return;
  }
  nameModalError.value = '';
  nameModalBusy.value = true;
  try {
    const error = nameModal.value.mode === 'save'
      ? await saveCurrentAsPreset(name)
      : await renamePreset(nameModal.value.targetName, name);
    if (error) {
      nameModalError.value = error;
      return;
    }
    nameModal.value.open = false;
  } catch (error) {
    nameModalError.value = errorMessage(error);
  } finally {
    nameModalBusy.value = false;
  }
}

async function deletePreset(name: string): Promise<void> {
  if (presetService.isBuiltinPreset(name)) {
    notify('warning', TEMPLATES_COPY.tableTemplate.builtinReadonly);
    return;
  }
  const confirmed = await requestConfirm({
    title: TEMPLATES_COPY.tableTemplate.deleteConfirmTitle,
    message: `确定删除模板预设「${name}」吗？${TEMPLATES_COPY.tableTemplate.deleteConfirmMessage}`,
    confirmLabel: TEMPLATES_COPY.tableTemplate.deleteConfirmLabel,
    confirmVariant: 'danger',
  });
  if (!confirmed) return;
  busyAction.value = `delete:${name}`;
  try {
    const deleted = presetService.delete(name);
    if (!deleted) {
      notify('error', '删除模板预设失败或预设不存在。');
      return;
    }
    if (settingsStore.settings.currentTemplatePresetName === name) {
      settingsStore.patch({ currentTemplatePresetName: '' });
    }
    const wasActive = continuationStore.activeTemplatePresetName === name;
    if (wasActive) continuationStore.activeTemplatePresetName = '';
    await refreshPresets();
    if (wasActive) notify('warning', `已删除「${name}」；当前聊天请重新选择模板。`);
    else notify('success', TEMPLATES_COPY.tableTemplate.deleted);
  } catch (error) {
    notify('error', errorMessage(error));
  } finally {
    busyAction.value = null;
  }
}

function pickImportFile(): void {
  fileInput.value?.click();
}

async function onImportFileChange(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement | null;
  const file = input?.files?.[0];
  if (input) input.value = '';
  if (!file) return;
  busyAction.value = 'import';
  try {
    const text = await file.text();
    const bridge = getUiRuntimeBridge();
    if (bridge?.template?.importTemplateText) {
      const result = await bridge.template.importTemplateText(text);
      if (!result.ok) {
        notify('error', result.error || TEMPLATES_COPY.tableTemplate.importFailed);
        return;
      }
    } else {
      const result = presetService.importJson(text);
      if (!result.saved) {
        notify('error', result.error || TEMPLATES_COPY.tableTemplate.importFailed);
        return;
      }
    }
    await refreshPresets();
    notify('success', TEMPLATES_COPY.tableTemplate.importSuccess);
  } catch (error) {
    notify('error', `${TEMPLATES_COPY.tableTemplate.importFailed}：${errorMessage(error)}`);
  } finally {
    busyAction.value = null;
  }
}

async function resolveExportText(name?: string): Promise<string> {
  const bridge = getUiRuntimeBridge();
  if (bridge?.template?.exportTemplateText) {
    try {
      const text = name === undefined
        ? await bridge.template.exportTemplateText()
        : await bridge.template.exportTemplateText(name);
      if (text && text.trim()) return text;
    } catch {
      // Fall back to the local preset library below.
    }
  }
  if (name === undefined) {
    let template: TableDatabase | null = null;
    try {
      template = bridge?.template?.getCurrentTemplate ? await bridge.template.getCurrentTemplate() : null;
    } catch {
      template = null;
    }
    template = template ?? presetService.resolvePresetTemplate(activePresetName.value) ?? presetService.getDefaultTemplate();
    return presetService.exportTemplateJson(template, { pretty: true, envelope: true, name: activePresetName.value });
  }
  return presetService.exportPresetJson(name, { pretty: true, envelope: true }) ?? '';
}

async function exportPreset(name: string): Promise<void> {
  try {
    const text = await resolveExportText(name);
    if (!text) {
      notify('error', '无法导出该模板预设。');
      return;
    }
    downloadTextFile(`TavernDB_template_${safeFilename(name)}.json`, text, 'application/json');
    notify('success', `${TEMPLATES_COPY.tableTemplate.exportSuccess}（${name}）`);
  } catch (error) {
    notify('error', errorMessage(error));
  }
}

async function exportEffective(): Promise<void> {
  try {
    const text = await resolveExportText();
    if (!text) {
      notify('error', '无法解析当前生效模板。');
      return;
    }
    downloadTextFile(`TavernDB_template_${safeFilename(activePresetName.value || 'default')}.json`, text, 'application/json');
    notify('success', TEMPLATES_COPY.tableTemplate.exportSuccess);
  } catch (error) {
    notify('error', errorMessage(error));
  }
}

function openVisualizer(): void {
  appStore.setVisualizerOpen(true);
}

async function resolveCurrentTemplateForOverride(): Promise<TableDatabase> {
  const bridge = getUiRuntimeBridge();
  if (bridge?.template?.getCurrentTemplate) {
    try {
      const template = await bridge.template.getCurrentTemplate();
      if (template) return template;
    } catch {
      // Fall through to preset resolution.
    }
  }
  return presetService.resolvePresetTemplate(activePresetName.value) ?? presetService.getDefaultTemplate();
}

async function toggleChatScope(next: boolean): Promise<void> {
  const chat = currentChat();
  if (!chat.length) {
    notify('warning', '当前没有加载聊天。');
    return;
  }
  scopeBusy.value = true;
  try {
    if (next) {
      const template = await resolveCurrentTemplateForOverride();
      const state = scopeService.setChatOverride(
        chat,
        settingsStore.isolationKey,
        { template, presetName: activePresetName.value, source: 'ui_chat_scope_toggle' },
        { save: true, reason: 'ui_chat_scope_toggle' },
      );
      if (!state) {
        notify('error', '保存当前聊天独立模板失败。');
        return;
      }
      notify('success', '已为当前聊天保存独立模板快照。');
    } else {
      scopeService.followGlobalTemplate(chat, settingsStore.isolationKey, { save: true });
      notify('success', '当前聊天已恢复跟随全局模板。');
    }
    scopeTick.value += 1;
  } catch (error) {
    notify('error', errorMessage(error));
  } finally {
    scopeBusy.value = false;
  }
}

async function restoreLatestArchive(): Promise<void> {
  const chat = currentChat();
  const latest = chatArchives.value[0];
  if (!chat.length || !latest) {
    notify('info', '当前聊天没有可恢复的历史模板归档。');
    return;
  }
  const source = latest.presetName || TEMPLATES_COPY.tableTemplate.defaultName;
  const confirmed = await requestConfirm({
    title: TEMPLATES_COPY.tableTemplate.restoreArchive,
    message: `将把当前聊天模板恢复为 ${formatTime(latest.archivedAt)} 的归档（来源：${source}），当前覆盖会被重新归档。`,
    confirmLabel: '确认恢复',
  });
  if (!confirmed) return;
  scopeBusy.value = true;
  try {
    const state = scopeService.restoreArchive(chat, settingsStore.isolationKey, latest.archiveKey, {
      save: true,
      reason: 'ui_restore_archive',
    });
    scopeTick.value += 1;
    if (!state) notify('error', '恢复历史模板归档失败。');
    else notify('success', '已恢复历史模板归档。');
  } catch (error) {
    notify('error', errorMessage(error));
  } finally {
    scopeBusy.value = false;
  }
}

async function rollbackLatestBackup(): Promise<void> {
  const latest = recoveryBackups.value[0];
  if (!latest) {
    notify('info', '没有可回滚的模板备份。');
    return;
  }
  const chat = currentChat();
  if (!chat.length) {
    notify('warning', '当前没有加载聊天。');
    return;
  }
  const confirmed = await requestConfirm({
    title: '回滚最近模板备份',
    message: `将把当前聊天模板回滚到 ${formatTime(latest.createdAt)} 的备份（${latest.reason || '模板变更'}）。当前模板会先归档。`,
    confirmLabel: '确认回滚',
    confirmVariant: 'danger',
  });
  if (!confirmed) return;
  scopeBusy.value = true;
  try {
    const baseline = recoveryGuard.rollback(latest.id);
    if (!baseline) {
      notify('error', '找不到对应的模板备份。');
      refreshBackups();
      return;
    }
    const state = scopeService.setChatOverride(
      chat,
      settingsStore.isolationKey,
      { template: baseline, presetName: activePresetName.value, source: 'recovery_backup_rollback' },
      { save: true, reason: 'recovery_backup_rollback' },
    );
    refreshBackups();
    scopeTick.value += 1;
    if (!state) notify('error', '应用模板备份失败。');
    else notify('success', '已回滚到最近模板备份。');
  } catch (error) {
    notify('error', errorMessage(error));
  } finally {
    scopeBusy.value = false;
  }
}

function onAssistantPromptChange(value: string | number): void {
  assistantPrompt.value = String(value ?? '');
  continuationStore.setTemplateAssistantPrompt(assistantPrompt.value);
}

function onAssistantSheetChange(value: string | number): void {
  assistantSheetKey.value = String(value ?? '');
}

async function sendAssistant(): Promise<void> {
  const prompt = assistantPrompt.value.trim();
  if (!prompt) {
    notify('warning', '请先输入要如何修改模板。');
    return;
  }
  const ok = await continuationStore.runTemplateAssistant(prompt, {
    selectedSheetKey: assistantSheetKey.value || undefined,
  });
  if (ok) notify('success', '模板修改建议已生成，请检查预览后应用。');
  else notify('error', continuationStore.templateAssistantError || '生成模板修改建议失败。');
}

function stopAssistant(): void {
  continuationStore.cancelTemplateAssistant();
}

async function applyAssistant(): Promise<void> {
  if (assistantApplying.value) return;
  assistantApplying.value = true;
  try {
    const ok = await continuationStore.applyTemplateAssistant();
    if (!ok) {
      notify('error', continuationStore.templateAssistantError || '应用模板修改失败。');
      return;
    }
    notify('success', '模板修改已应用。');
    await tableStore.refresh();
    await refreshPresets();
  } catch (error) {
    notify('error', errorMessage(error));
  } finally {
    assistantApplying.value = false;
  }
}

async function discardAssistant(): Promise<void> {
  await continuationStore.discardTemplateAssistant();
  notify('info', '已放弃当前模板修改建议。');
}

onMounted(() => {
  void refreshPresets();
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

.tpl-file {
  display: none;
}

.tpl-toolbar {
  display: flex;
  align-items: center;
  gap: var(--ub-s2, 8px);
  flex-wrap: wrap;
  margin-bottom: var(--ub-s3, 12px);
}

.tpl-state {
  padding: var(--ub-s4, 16px) 0;
  color: var(--ub-text-muted, var(--acu-text-2, #b8c0cf));
  font-size: var(--ub-fs-sm, 13px);
}

.tpl-presets {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.tpl-preset {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--ub-s3, 12px);
  flex-wrap: wrap;
  padding: 10px 12px;
  border: 1px solid var(--ub-border, var(--acu-border-2, #2c3342));
  border-radius: var(--ub-radius, 10px);
  background: var(--ub-surface-2, var(--acu-bg-2, #1e232d));
}

.tpl-preset.is-active {
  border-color: var(--ub-accent, var(--acu-accent, #6d8cff));
  background: var(--ub-accent-soft, color-mix(in srgb, var(--ub-accent, #6d8cff) 10%, transparent));
}

.tpl-preset__main {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  flex: 1 1 220px;
}

.tpl-preset__title-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.tpl-preset__name {
  font-size: var(--ub-fs-sm, 13px);
  font-weight: 700;
  overflow-wrap: anywhere;
}

.tpl-preset__meta {
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-size: var(--ub-fs-xs, 12px);
}

.tpl-preset__actions {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
}

.tpl-hint {
  margin: 10px 0 0;
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-size: var(--ub-fs-xs, 12px);
  line-height: 1.55;
}

.tpl-facts {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
  gap: var(--ub-s2, 8px);
  margin: 0 0 var(--ub-s4, 16px);
}

.tpl-facts > div {
  padding: 8px 10px;
  border: 1px solid var(--ub-border, var(--acu-border-2, #2c3342));
  border-radius: var(--ub-radius, 10px);
  background: var(--ub-surface-2, var(--acu-bg-2, #1e232d));
}

.tpl-facts dt {
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-size: var(--ub-fs-2xs, 11px);
}

.tpl-facts dd {
  margin: 2px 0 0;
  font-size: var(--ub-fs-sm, 13px);
  font-weight: 600;
  overflow-wrap: anywhere;
}

.tpl-footer-meta {
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-size: var(--ub-fs-xs, 12px);
}

.tpl-assistant {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s3, 12px);
}

.tpl-assistant__actions {
  display: flex;
  align-items: center;
  gap: var(--ub-s2, 8px);
  flex-wrap: wrap;
}

.tpl-assistant__status {
  margin: 0;
  color: var(--ub-text-muted, var(--acu-text-2, #b8c0cf));
  font-size: var(--ub-fs-xs, 12px);
  line-height: 1.55;
  overflow-wrap: anywhere;
}

.tpl-diff {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px;
  border: 1px solid var(--ub-border, var(--acu-border-2, #2c3342));
  border-radius: var(--ub-radius, 10px);
  background: var(--ub-surface-2, var(--acu-bg-2, #1e232d));
}

.tpl-diff__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--ub-s2, 8px);
  flex-wrap: wrap;
}

.tpl-diff__title {
  font-size: var(--ub-fs-sm, 13px);
  font-weight: 700;
}

.tpl-diff__draft {
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-size: var(--ub-fs-2xs, 11px);
}

.tpl-diff__sheets {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
}

.tpl-diff__label {
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-size: var(--ub-fs-xs, 12px);
}

.tpl-diff__reply {
  margin: 0;
  padding: 10px 12px;
  border-radius: var(--ub-radius, 8px);
  background: var(--ub-surface, var(--acu-bg-1, #161a22));
  color: var(--ub-text, var(--acu-text-1, #e8ebf2));
  font-family: var(--ub-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: var(--ub-fs-xs, 12px);
  line-height: 1.6;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 280px;
  overflow-y: auto;
}

.tpl-modal-error {
  margin: 0;
  color: var(--ub-danger, #f05a65);
  font-size: var(--ub-fs-xs, 12px);
  line-height: 1.5;
}

@media (max-width: 640px) {
  .tpl-preset__actions {
    width: 100%;
  }
}
</style>

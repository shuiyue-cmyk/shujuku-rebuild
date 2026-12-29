<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { downloadTextFile } from '../host/host-download';
import {
  activateOrdinaryPreset,
  askFrontendSupport,
  clearFrontendApiCallLogs,
  clearFrontendLogs,
  exportSanitizedDiagnostics,
  exportSettingsBackupJson,
  importSettingsBackupJson,
  purgeCurrentChatDb,
  readDebugLogFlag,
  readDecisionPresets,
  readDiagnosticsSummary,
  readOrdinaryPresets,
  readSupportSettings,
  removeDecisionPreset,
  removeOrdinaryPreset,
  runRecoveryCheck,
  saveQuickDecisionPreset,
  saveQuickOrdinaryModel,
  saveSupportSettings,
  setDefaultOrdinaryPreset,
  setFrontendDebugLog,
  setFrontendWarnLog,
  testDecisionConnection,
} from '../runtime/settings';
import { useFrontendAppearanceStore } from '../state/appearance-store';
import { useFrontendDialogStore } from '../state/dialog-store';
import { useFrontendToastStore } from '../state/toast-store';
import { useFrontendUiStore } from '../state/ui-store';
import {
  FRONTEND_COLOR_MODE_OPTIONS,
  FRONTEND_SCALE_OPTIONS,
  FRONTEND_STYLE_OPTIONS,
  type FrontendColorMode,
  type FrontendUiScale,
  type FrontendUiStyle,
} from '../theme/types';
import FAlert from '../ui/FAlert.vue';
import FBadge from '../ui/FBadge.vue';
import FButton from '../ui/FButton.vue';
import FSegmented from '../ui/FSegmented.vue';
import FSwitch from '../ui/FSwitch.vue';

const ui = useFrontendUiStore();
const appearance = useFrontendAppearanceStore();
const toast = useFrontendToastStore();
const dialog = useFrontendDialogStore();

const section = ref<'models' | 'appearance' | 'backup' | 'diagnostics' | 'developer' | 'support'>(
  (ui.detail?.kind as typeof section.value) || 'models',
);

watch(() => ui.detail, (detail) => {
  if (!detail?.kind) return;
  if (['models', 'appearance', 'backup', 'diagnostics', 'developer', 'support'].includes(detail.kind)) {
    section.value = detail.kind as typeof section.value;
  }
});

// 普通模型预设表单
const mName = ref('');
const mUrl = ref('');
const mKey = ref('');
const mModel = ref('');
const mChannel = ref<'direct' | 'tavern'>('direct');
const mFormat = ref<'openai_compat' | 'openai_responses' | 'claude_messages' | 'gemini_interactions' | 'gemini_generate_content'>('openai_compat');
const mMaxTokens = ref(60000);
const mTemp = ref(1);

// 决策模型预设表单（与普通预设严格隔离）
const dName = ref('');
const dProvider = ref<'custom' | 'siliconflow' | 'openrouter' | 'aihubmix'>('openrouter');
const dUrl = ref('');
const dKey = ref('');
const dModel = ref('');
const testingDecision = ref(false);

// 备份与恢复
const backupImportText = ref('');
const themeImportText = ref('');
const recoverySummary = ref('');

// 诊断过滤
const logLevelFilter = ref<'all' | 'error' | 'warn' | 'info'>('all');
const debugLogEnabled = ref(readDebugLogFlag());

// AI 客服
const supportSettings = ref(readSupportSettings());
const supportQuestion = ref('');
const supportAnswer = ref('');
const supportBusy = ref(false);

const ordinaryPresets = computed(() => {
  void ui.refreshTick;
  return readOrdinaryPresets();
});
const decisionPresets = computed(() => {
  void ui.refreshTick;
  return readDecisionPresets();
});
const diagnostics = computed(() => {
  void ui.refreshTick;
  return readDiagnosticsSummary(logLevelFilter.value);
});

const sectionOptions = computed(() => {
  const base = [
    { value: 'models', label: '模型' },
    { value: 'appearance', label: '外观' },
    { value: 'backup', label: '备份' },
    { value: 'diagnostics', label: '诊断' },
    { value: 'support', label: 'AI 客服' },
  ];
  if (ui.developerOptionsEnabled || ui.mode === 'advanced') {
    base.push({ value: 'developer', label: '开发者' });
  }
  return base;
});

const logLevelOptions = [
  { value: 'all', label: '全部' },
  { value: 'error', label: '错误' },
  { value: 'warn', label: '警告' },
  { value: 'info', label: '信息' },
] as const;

function saveOrdinary(): void {
  const res = saveQuickOrdinaryModel({
    presetName: mName.value,
    url: mUrl.value,
    apiKey: mKey.value,
    model: mModel.value,
    sendChannel: mChannel.value,
    customApiFormat: mFormat.value,
    maxTokens: mMaxTokens.value,
    temperature: mTemp.value,
  });
  toast.notify(res.ok ? 'success' : 'warning', res.message);
  if (res.ok) {
    mKey.value = '';
    ui.bumpRefresh();
  }
}

async function deleteOrdinary(name: string): Promise<void> {
  const ok = await dialog.confirm({
    title: '删除普通预设',
    message: `确定删除预设「${name}」吗？`,
    confirmLabel: '删除',
    confirmVariant: 'danger',
  });
  if (!ok) return;
  const res = removeOrdinaryPreset(name);
  toast.notify(res.ok ? 'success' : 'warning', res.message);
  ui.bumpRefresh();
}

function saveDecision(): void {
  const res = saveQuickDecisionPreset({
    name: dName.value,
    provider: dProvider.value,
    url: dUrl.value,
    apiKey: dKey.value,
    model: dModel.value,
  });
  toast.notify(res.ok ? 'success' : 'warning', res.message);
  if (res.ok) {
    dKey.value = '';
    ui.bumpRefresh();
  }
}

async function onTestDecision(): Promise<void> {
  testingDecision.value = true;
  try {
    const res = await testDecisionConnection({
      provider: dProvider.value,
      url: dUrl.value,
      apiKey: dKey.value,
      model: dModel.value,
    });
    toast.notify(res.ok ? 'success' : 'error', res.message);
  } finally {
    testingDecision.value = false;
  }
}

async function deleteDecision(id: string, name: string): Promise<void> {
  const ok = await dialog.confirm({
    title: '删除决策预设',
    message: `确定删除决策预设「${name}」吗？引用它的召回或 Agent 功能将提示重新选择。`,
    confirmLabel: '删除',
    confirmVariant: 'danger',
  });
  if (!ok) return;
  const res = removeDecisionPreset(id);
  toast.notify(res.ok ? 'success' : 'warning', res.message);
  ui.bumpRefresh();
}

function onExportBackup(): void {
  const ok = downloadTextFile(`unbirthdb-backup-${new Date().toISOString().slice(0, 10)}.json`, exportSettingsBackupJson());
  toast.notify(ok ? 'success' : 'warning', ok ? '已开始下载设置备份。' : '当前环境不支持直接下载。');
}

function onImportBackup(): void {
  const res = importSettingsBackupJson(backupImportText.value);
  toast.notify(res.ok ? 'success' : 'error', res.message);
  if (res.ok) {
    backupImportText.value = '';
    ui.bumpRefresh();
  }
}

async function onCheckRecovery(): Promise<void> {
  const res = await runRecoveryCheck();
  recoverySummary.value = res.summary;
  toast.notify(res.ok ? 'info' : 'error', res.ok ? '恢复检查已完成。' : res.summary);
}

async function onPurgeCurrentChat(): Promise<void> {
  const ok = await dialog.confirm({
    title: '清空当前聊天数据库',
    message: '将移除当前聊天内已记录的全部表格数据与存档点，不会影响全局设置与其他聊天。',
    dangerNote: '此操作不可撤销，请先导出备份。',
    confirmLabel: '确认清空',
    cancelLabel: '取消',
    confirmVariant: 'danger',
  });
  if (!ok) return;
  const res = await purgeCurrentChatDb();
  toast.notify(res.ok ? 'success' : 'error', res.message);
  ui.bumpRefresh();
}

function onExportDiagnostics(): void {
  const ok = downloadTextFile(`unbirthdb-diagnostics-${new Date().toISOString().slice(0, 10)}.json`, exportSanitizedDiagnostics());
  toast.notify(ok ? 'success' : 'warning', ok ? '已导出脱敏诊断日志。' : '导出失败。');
}

function onClearLogs(): void {
  clearFrontendLogs();
  ui.bumpRefresh();
  toast.notify('info', '运行日志已清空。');
}

function onClearApiLogs(): void {
  clearFrontendApiCallLogs();
  ui.bumpRefresh();
  toast.notify('info', 'API 调用记录已清空。');
}

function onToggleDevOptions(enabled: boolean): void {
  ui.setDeveloperOptionsEnabled(enabled);
  toast.notify('info', enabled ? '已显示开发者选项。' : '已隐藏开发者选项。');
}

function onToggleWarnLog(enabled: boolean): void {
  ui.setWarnLogEnabled(enabled);
  setFrontendWarnLog(enabled);
}

function onToggleDebugLog(enabled: boolean): void {
  debugLogEnabled.value = enabled;
  setFrontendDebugLog(enabled);
}

function onImportTheme(): void {
  try {
    const imported = appearance.importThemeJson(themeImportText.value);
    themeImportText.value = '';
    toast.notify('success', `已导入并切换主题「${imported.name}」。`);
  } catch (error) {
    toast.notify('error', error instanceof Error ? error.message : String(error));
  }
}

function onExportTheme(): void {
  const file = appearance.exportThemeFile();
  downloadTextFile(`unbirthdb-theme-${file.theme.name}.json`, JSON.stringify(file, null, 2));
}

function onToggleSupportDiagnostics(val: boolean): void {
  supportSettings.value.includeDiagnostics = val;
  saveSupportSettings({ includeDiagnostics: val });
}

async function onAskSupport(): Promise<void> {
  if (!supportQuestion.value.trim() || supportBusy.value) return;
  supportBusy.value = true;
  try {
    const res = await askFrontendSupport(supportQuestion.value, ui.mode === 'basic' ? '基础模式' : '高手模式');
    supportAnswer.value = res.answer;
    if (!res.ok) toast.notify('warning', res.answer);
  } finally {
    supportBusy.value = false;
  }
}
</script>

<template>
  <div class="settings-view">
    <FSegmented v-model="section" :options="sectionOptions" aria-label="设置分类" />

    <!-- 模型连接（普通 vs 决策严格隔离） -->
    <template v-if="section === 'models'">
      <section class="panel">
        <div class="panel-head">
          <strong>普通模型预设（填表 / 剧情 / 续写）</strong>
          <FBadge tone="neutral">{{ ordinaryPresets.length }}</FBadge>
        </div>
        <div v-for="p in ordinaryPresets" :key="p.name" class="item-row">
          <div>
            <strong>{{ p.name }}</strong>
            <div class="meta-line">{{ p.model || '未填模型' }} · {{ p.sendChannel === 'direct' ? '直连' : '酒馆转接' }} · {{ p.url || '未填地址' }}</div>
          </div>
          <div class="row-actions">
            <FBadge v-if="p.isActiveForChat" tone="success">当前使用</FBadge>
            <FButton v-else variant="secondary" @click="activateOrdinaryPreset(p.name); ui.bumpRefresh()">启用</FButton>
            <FButton v-if="!p.isDefault" variant="ghost" @click="setDefaultOrdinaryPreset(p.name); ui.bumpRefresh()">设为默认</FButton>
            <FButton variant="ghost" @click="deleteOrdinary(p.name)">删除</FButton>
          </div>
        </div>
        <form class="sub-form" @submit.prevent="saveOrdinary">
          <div class="grid-2">
            <input v-model="mName" placeholder="预设名称" />
            <input v-model="mModel" required placeholder="模型名称" />
            <input v-model="mUrl" type="url" required placeholder="API 地址（https://...）" />
            <input v-model="mKey" type="password" autocomplete="off" placeholder="API 密钥（可选）" />
            <select v-model="mChannel" aria-label="发送渠道">
              <option value="direct">直连发送</option>
              <option value="tavern">经酒馆转接</option>
            </select>
            <select v-model="mFormat" aria-label="API 格式">
              <option value="openai_compat">OpenAI 兼容</option>
              <option value="openai_responses">OpenAI Responses</option>
              <option value="claude_messages">Claude Messages</option>
              <option value="gemini_interactions">Gemini Interactions</option>
              <option value="gemini_generate_content">Gemini generateContent</option>
            </select>
            <input v-model.number="mMaxTokens" type="number" min="256" placeholder="max_tokens" />
            <input v-model.number="mTemp" type="number" step="0.1" min="0" max="2" placeholder="temperature" />
          </div>
          <FButton type="submit" variant="primary">保存普通预设</FButton>
        </form>
      </section>

      <section class="panel">
        <div class="panel-head">
          <strong>决策模型预设（纪要召回 / 世界书 Agent）</strong>
          <FBadge tone="accent">独立隔离</FBadge>
        </div>
        <div v-for="p in decisionPresets" :key="p.id" class="item-row">
          <div>
            <strong>{{ p.name }}</strong>
            <div class="meta-line">{{ p.provider }} · {{ p.model || '未填模型' }}</div>
          </div>
          <FButton variant="ghost" @click="deleteDecision(p.id, p.name)">删除</FButton>
        </div>
        <form class="sub-form" @submit.prevent="saveDecision">
          <div class="grid-2">
            <input v-model="dName" required placeholder="决策预设名称" />
            <select v-model="dProvider" aria-label="决策模型服务商">
              <option value="openrouter">OpenRouter</option>
              <option value="siliconflow">硅基流动</option>
              <option value="aihubmix">AIHubMix</option>
              <option value="custom">自定义接口</option>
            </select>
            <input v-model="dModel" required placeholder="模型名称" />
            <input v-model="dUrl" type="url" :required="dProvider === 'custom'" placeholder="API 地址（自定义时必填）" />
            <input v-model="dKey" type="password" autocomplete="off" placeholder="API 密钥" />
          </div>
          <div class="row-actions">
            <FButton type="submit" variant="secondary">保存决策预设</FButton>
            <FButton variant="ghost" :loading="testingDecision" @click="onTestDecision">测试连接</FButton>
          </div>
        </form>
      </section>
    </template>

    <!-- 外观与显示 -->
    <template v-else-if="section === 'appearance'">
      <section class="panel">
        <div class="field-block">
          <span class="field-label">界面缩放（保留三档）</span>
          <FSegmented
            :model-value="appearance.uiScale"
            :options="FRONTEND_SCALE_OPTIONS"
            aria-label="界面缩放"
            @update:model-value="v => appearance.setUiScale(v as FrontendUiScale)"
          />
        </div>
        <div class="field-block">
          <span class="field-label">界面风格</span>
          <FSegmented
            :model-value="appearance.uiStyle"
            :options="FRONTEND_STYLE_OPTIONS"
            aria-label="界面风格"
            @update:model-value="v => appearance.setUiStyle(v as FrontendUiStyle)"
          />
        </div>
        <div v-if="appearance.uiStyle !== 'default'" class="field-block">
          <span class="field-label">明暗模式</span>
          <FSegmented
            :model-value="appearance.colorMode"
            :options="FRONTEND_COLOR_MODE_OPTIONS"
            aria-label="明暗模式"
            @update:model-value="v => appearance.setColorMode(v as FrontendColorMode)"
          />
        </div>
        <div v-else class="theme-grid">
          <button
            v-for="theme in appearance.allThemes"
            :key="theme.id"
            type="button"
            class="theme-chip"
            :class="{ 'is-active': appearance.activeThemeId === theme.id }"
            @click="appearance.setThemeId(theme.id)"
          >
            <span class="swatch" :style="{ background: theme.tokens.accent }" />
            <span>{{ theme.name }}</span>
          </button>
        </div>
        <FSwitch
          :model-value="appearance.liquidGlass"
          label="玻璃质感"
          description="改变材质透明度，不改变布局结构。"
          @update:model-value="v => appearance.setLiquidGlass(v)"
        />
        <div class="row-actions">
          <FButton variant="secondary" @click="onExportTheme">导出当前主题</FButton>
        </div>
        <textarea v-model="themeImportText" rows="3" placeholder="粘贴 acu-v2-theme JSON 以导入自定义主题" />
        <FButton variant="secondary" :disabled="!themeImportText.trim()" @click="onImportTheme">导入主题</FButton>
      </section>
    </template>

    <!-- 备份与恢复 -->
    <template v-else-if="section === 'backup'">
      <section class="panel">
        <div class="row-actions">
          <FButton variant="primary" @click="onExportBackup">导出设置备份</FButton>
          <FButton variant="secondary" @click="onCheckRecovery">数据恢复检查</FButton>
          <FButton variant="danger" @click="onPurgeCurrentChat">清空当前聊天数据库</FButton>
        </div>
        <textarea v-if="recoverySummary" readonly rows="5" :value="recoverySummary" />
        <textarea v-model="backupImportText" rows="6" placeholder="粘贴备份 JSON 内容以导入设置" />
        <FButton variant="secondary" :disabled="!backupImportText.trim()" @click="onImportBackup">导入设置备份</FButton>
      </section>
    </template>

    <!-- 诊断与日志 -->
    <template v-else-if="section === 'diagnostics'">
      <section class="panel">
        <div class="panel-head">
          <strong>运行日志（已自动脱敏）</strong>
          <div class="row-actions">
            <FBadge :tone="diagnostics.errorCount ? 'danger' : 'success'">错误 {{ diagnostics.errorCount }}</FBadge>
            <FBadge tone="neutral">警告 {{ diagnostics.warnCount }}</FBadge>
            <FBadge tone="accent">存储 {{ diagnostics.storage.mode }}</FBadge>
          </div>
        </div>
        <FSegmented v-model="logLevelFilter" :options="logLevelOptions" aria-label="日志级别过滤" />
        <div class="row-actions">
          <FButton variant="secondary" @click="ui.bumpRefresh()">刷新</FButton>
          <FButton variant="secondary" @click="onExportDiagnostics">导出脱敏日志</FButton>
          <FButton variant="ghost" @click="onClearLogs">清空日志</FButton>
          <FButton variant="ghost" @click="onClearApiLogs">清空 API 记录</FButton>
        </div>
        <div class="log-list">
          <div v-for="(entry, idx) in diagnostics.recent" :key="idx" class="log-row">
            <span class="log-meta">[{{ entry.time }}] [{{ entry.level }}] {{ entry.tag }}</span>
            <span class="log-msg">{{ entry.message }}</span>
          </div>
          <div v-if="!diagnostics.recent.length" class="meta-line">暂无匹配的日志记录。</div>
        </div>
        <template v-if="diagnostics.apiCalls.length">
          <strong>最近 API 调用（{{ diagnostics.apiCalls.length }}）</strong>
          <div class="log-list">
            <div v-for="call in diagnostics.apiCalls" :key="call.id" class="log-row">
              <span class="log-meta">#{{ call.id }} · {{ call.status }} · {{ call.source }}</span>
              <span class="log-msg">{{ call.model }}{{ call.durationMs ? ` · ${call.durationMs}ms` : '' }}</span>
            </div>
          </div>
        </template>
      </section>
    </template>

    <!-- 开发者选项 -->
    <template v-else-if="section === 'developer'">
      <section class="panel">
        <FSwitch
          :model-value="ui.developerOptionsEnabled"
          label="启用开发者选项"
          @update:model-value="onToggleDevOptions"
        />
        <FSwitch
          :model-value="ui.warnLogEnabled"
          label="采集警告级运行日志"
          @update:model-value="onToggleWarnLog"
        />
        <FSwitch
          :model-value="debugLogEnabled"
          label="采集调试级运行日志"
          @update:model-value="onToggleDebugLog"
        />
        <div class="meta-line">存储健康：{{ diagnostics.storage.mode }} · {{ diagnostics.storage.health }}</div>
      </section>
    </template>

    <!-- AI 客服 -->
    <template v-else>
      <section class="panel">
        <FAlert tone="info" title="AI 客服">
          可直接描述遇到的故障现象；勾选附带脱敏诊断后会自动参考最近日志与配置状态回答。
        </FAlert>
        <FSwitch
          :model-value="supportSettings.includeDiagnostics"
          label="提问时附带脱敏诊断信息"
          @update:model-value="onToggleSupportDiagnostics"
        />
        <textarea v-model="supportQuestion" rows="4" placeholder="描述你的问题（例如：为什么剧情推进暂停了？追平提示同步未完成怎么办？）" />
        <div class="row-actions">
          <FButton variant="primary" :loading="supportBusy" :disabled="!supportQuestion.trim()" @click="onAskSupport">发送提问</FButton>
          <FButton variant="secondary" @click="onExportDiagnostics">导出脱敏诊断信息</FButton>
          <FButton variant="ghost" @click="section = 'diagnostics'">查看运行日志</FButton>
        </div>
        <div v-if="supportAnswer" class="answer-box">{{ supportAnswer }}</div>
      </section>
    </template>
  </div>
</template>

<style scoped>
.settings-view {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.panel {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 18px;
  border: 1px solid var(--acu-border);
  border-radius: var(--acu-radius-lg);
  background: var(--acu-bg-1);
}
.panel-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  font-size: var(--acu-font-base);
}
.item-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 12px;
  border: 1px solid var(--acu-border);
  border-radius: var(--acu-radius-md);
  background: var(--acu-bg-0);
}
.row-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.sub-form {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.grid-2 {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 8px;
}
input,
select,
textarea {
  min-height: 44px;
  padding: 8px 12px;
  border: 1px solid var(--acu-border-2);
  border-radius: var(--acu-radius-sm);
  background: var(--acu-bg-0);
  color: var(--acu-text-1);
  font-size: var(--acu-font-base);
}
.field-block {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.field-label {
  font-size: var(--acu-font-base);
  font-weight: 600;
}
.theme-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(140px, 1fr));
  gap: 8px;
}
.theme-chip {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 44px;
  padding: 0 12px;
  border: 1px solid var(--acu-border);
  border-radius: var(--acu-radius-md);
  background: var(--acu-bg-0);
  color: var(--acu-text-1);
  font-size: var(--acu-font-base);
  cursor: pointer;
}
.theme-chip.is-active {
  border-color: var(--acu-accent);
  background: var(--acu-accent-glow);
}
.swatch {
  width: 16px;
  height: 16px;
  border-radius: 999px;
}
.meta-line {
  font-size: var(--acu-font-secondary);
  color: var(--acu-text-2);
}
.log-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 300px;
  overflow-y: auto;
}
.log-row {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 8px 10px;
  border: 1px solid var(--acu-border);
  border-radius: var(--acu-radius-sm);
  background: var(--acu-bg-0);
  font-family: var(--acu-font-mono);
  font-size: var(--acu-font-secondary);
}
.log-meta {
  color: var(--acu-text-2);
}
.log-msg {
  word-break: break-word;
}
.answer-box {
  padding: 14px;
  border: 1px solid var(--acu-border);
  border-radius: var(--acu-radius-md);
  background: var(--acu-bg-0);
  white-space: pre-wrap;
  line-height: 1.55;
  font-size: var(--acu-font-base);
}
</style>

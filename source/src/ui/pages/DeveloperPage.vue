<template>
  <div class="ub-dev">
    <header class="dev-head">
      <div class="dev-head__titles">
        <h2 class="dev-head__title">{{ DEVELOPER_COPY.title }}</h2>
        <p class="dev-head__lead">{{ DEVELOPER_COPY.lead }}</p>
      </div>
      <UbTabs v-model="activeTab" :items="tabItems" aria-label="开发者视图" />
    </header>

    <!-- 运行日志 -->
    <div v-if="activeTab === 'logs'" class="dev-logs">
      <UbCard :title="LOGS_COPY.title" :subtitle="LOGS_COPY.description">
        <template #header-actions>
          <UbBadge :tone="devStore.debugMode ? 'accent' : 'neutral'" size="sm">
            {{ devStore.debugMode ? LOGS_COPY.collectOn : LOGS_COPY.collectOff }}
          </UbBadge>
        </template>

        <div class="dev-logs__toolbar">
          <div class="dev-logs__search">
            <UbInput
              :model-value="devStore.logSearch"
              type="search"
              :placeholder="LOGS_COPY.searchPlaceholder"
              :hint="LOGS_COPY.filterHint"
              @update:model-value="onSearchInput"
            />
          </div>
          <UbTabs
            :model-value="devStore.logLevelFilter"
            :items="levelTabItems"
            variant="segmented"
            aria-label="日志级别筛选"
            class="dev-logs__levels"
            @update:model-value="onLevelChange"
          />
        </div>

        <div class="dev-logs__actions">
          <span class="dev-logs__count">
            显示 {{ visibleLogs.length }} / {{ devStore.filteredLogCount }} 条 · 共 {{ devStore.logCount }} 条
            <template v-if="hiddenLogCount > 0">（仅渲染最近 {{ MAX_RENDERED_LOGS }} 条）</template>
          </span>
          <div class="dev-logs__buttons">
            <UbButton variant="ghost" size="sm" @click="devStore.refreshLogs()">
              {{ COMMON_ACTIONS.refresh }}
            </UbButton>
            <UbButton
              variant="secondary"
              size="sm"
              :disabled="devStore.filteredLogCount === 0"
              @click="copyLogs"
            >
              {{ LOGS_COPY.copy }}
            </UbButton>
            <UbButton
              variant="secondary"
              size="sm"
              :disabled="devStore.filteredLogCount === 0"
              @click="exportLogs"
            >
              {{ LOGS_COPY.export }}
            </UbButton>
            <UbButton
              variant="danger"
              size="sm"
              :disabled="devStore.logCount === 0"
              @click="clearLogs"
            >
              {{ LOGS_COPY.clear }}
            </UbButton>
          </div>
        </div>

        <UbEmptyState
          v-if="visibleLogs.length === 0"
          :title="LOGS_COPY.empty"
          :description="LOGS_COPY.filterHint"
          icon="fa-solid fa-file-lines"
        />
        <ol v-else class="dev-logs__list" role="log" aria-live="off">
          <li
            v-for="entry in visibleLogs"
            :key="entry.id"
            class="dev-log"
            :class="`dev-log--${entry.level}`"
          >
            <time class="dev-log__time" :datetime="new Date(entry.timestamp).toISOString()">
              {{ formatLogTime(entry.timestamp) }}
            </time>
            <span class="dev-log__level">{{ entry.level.toUpperCase() }}</span>
            <span class="dev-log__tag">{{ entry.tag }}</span>
            <span class="dev-log__message">{{ entry.message }}</span>
          </li>
        </ol>
      </UbCard>
    </div>

    <!-- SQL 控制台 -->
    <div v-else-if="activeTab === 'sql'" class="dev-sql">
      <SqlConsolePanel id-prefix="dev" />
    </div>

    <!-- 调试诊断 -->
    <div v-else class="dev-debug">
      <div class="dev-debug__grid">
        <UbCard
          :title="DEVELOPER_COPY.gatedFields.title"
          :subtitle="DEVELOPER_COPY.gatedFields.description"
        >
          <div class="dev-toggles">
            <UbSwitch
              :model-value="devStore.developerOptionsEnabled"
              :label="DEVELOPER_COPY.fields.developerOptionsEnabled.label"
              :description="DEVELOPER_COPY.fields.developerOptionsEnabled.hint"
              @update:model-value="devStore.setDeveloperOptionsEnabled($event)"
            />
            <UbSwitch
              :model-value="devStore.plotAdvanced"
              :label="DEVELOPER_COPY.fields.plotAdvanced.label"
              :description="DEVELOPER_COPY.fields.plotAdvanced.hint"
              @update:model-value="devStore.setPlotAdvanced($event)"
            />
            <UbSwitch
              :model-value="devStore.apiReconfirm"
              :label="DEVELOPER_COPY.fields.apiReconfirm.label"
              :description="DEVELOPER_COPY.fields.apiReconfirm.hint"
              @update:model-value="devStore.setApiReconfirm($event)"
            />
            <UbSwitch
              :model-value="devStore.warnLogEnabled"
              :label="DEVELOPER_COPY.fields.warnLogEnabled.label"
              :description="DEVELOPER_COPY.fields.warnLogEnabled.hint"
              @update:model-value="devStore.setWarnLogEnabled($event)"
            />
          </div>
          <p class="dev-note">{{ DEVELOPER_COPY.note }}</p>
        </UbCard>

        <UbCard title="调试开关" subtitle="控制日志采集与构建水印显示">
          <div class="dev-toggles">
            <UbSwitch
              :model-value="devStore.debugMode"
              label="Debug 日志采集"
              description="开启后记录 Debug 日志并临时采集 Warn；关闭后停止临时采集。"
              @update:model-value="onDebugToggle"
            />
            <UbSwitch
              :model-value="devStore.buildBadgeVisible"
              label="显示构建水印"
              description="在宿主界面显示当前构建版本与时间水印。"
              @update:model-value="devStore.setBuildBadgeVisible($event)"
            />
          </div>
          <div class="dev-badges">
            <UbBadge :tone="devStore.debugMode ? 'accent' : 'neutral'" size="sm">
              {{ devStore.debugMode ? 'Debug 已开启' : 'Debug 已关闭' }}
            </UbBadge>
            <UbBadge :tone="devStore.debugCaptureActive ? 'success' : 'neutral'" size="sm">
              {{ devStore.debugCaptureActive ? ADVANCED_TOOLS_COPY.debug.captureRunning : ADVANCED_TOOLS_COPY.debug.noCapture }}
            </UbBadge>
            <UbBadge :tone="devStore.buildBadgeVisible ? 'accent' : 'neutral'" size="sm">
              {{ devStore.buildBadgeVisible ? '水印可见' : '水印隐藏' }}
            </UbBadge>
          </div>
        </UbCard>
      </div>

      <UbCard title="运行时诊断快照" subtitle="包含构建信息、开发者选项、日志统计与 SQL 最近记录；导出文件附带运行时诊断。">
        <template #header-actions>
          <div class="dev-diag__actions">
            <UbButton variant="ghost" size="sm" @click="refreshDiagnostics">
              {{ COMMON_ACTIONS.refresh }}
            </UbButton>
            <UbButton variant="secondary" size="sm" @click="copyDiagnostics">
              {{ ADVANCED_TOOLS_COPY.debug.copySummary }}
            </UbButton>
            <UbButton
              variant="primary"
              size="sm"
              :loading="devStore.diagnosticsExporting"
              @click="exportDiagnostics"
            >
              {{ ADVANCED_TOOLS_COPY.debug.exportReport }}
            </UbButton>
          </div>
        </template>

        <div class="dev-stats">
          <div v-for="item in diagnosticStats" :key="item.label" class="dev-stat">
            <span class="dev-stat__label">{{ item.label }}</span>
            <span class="dev-stat__value">{{ item.value }}</span>
          </div>
        </div>

        <pre class="dev-diag__json">{{ diagnosticsText }}</pre>
        <p v-if="diagnosticsUpdatedAt" class="dev-diag__stamp">
          快照生成于 {{ formatSnapshotTime(diagnosticsUpdatedAt) }}
        </p>
      </UbCard>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { LogEntry, LogLevel } from '../../core/utils/logger';
import { readBuildStamp, readBuildVersion } from '../../core/constants';
import { ADVANCED_TOOLS_COPY, COMMON_ACTIONS, DEVELOPER_COPY, ERROR_HINTS } from '../copy';
import { downloadTextFile } from '../bootstrap/host-download';
import { requestConfirm, showUiToast } from '../bootstrap/toast-bus';
import {
  UbBadge,
  UbButton,
  UbCard,
  UbEmptyState,
  UbInput,
  UbSwitch,
  UbTabs,
} from '../primitives';
import { getUiRuntimeBridge, useDevStore } from '../stores';
import SqlConsolePanel from '../surfaces/SqlConsolePanel.vue';

const LOGS_COPY = ADVANCED_TOOLS_COPY.logs;
const MAX_RENDERED_LOGS = 400;

const devStore = useDevStore();

const activeTab = ref('logs');
const diagnosticsText = ref('');
const diagnosticsUpdatedAt = ref<number | null>(null);

const tabItems = computed(() => [
  {
    id: 'logs',
    label: LOGS_COPY.title,
    icon: 'fa-solid fa-list-ul',
    badge: devStore.logCount > 0 ? devStore.logCount : undefined,
  },
  { id: 'sql', label: ADVANCED_TOOLS_COPY.nav.sql, icon: 'fa-solid fa-terminal' },
  { id: 'debug', label: '调试诊断', icon: 'fa-solid fa-bug' },
]);

const levelTabItems = computed(() => {
  const counts = devStore.logCounts;
  const badgeOf = (count: number | undefined) => (count && count > 0 ? count : undefined);
  return [
    { id: 'all', label: LOGS_COPY.levels.all, badge: badgeOf(devStore.logCount) },
    { id: 'debug', label: LOGS_COPY.levels.debug, badge: badgeOf(counts.debug) },
    { id: 'info', label: LOGS_COPY.levels.info, badge: badgeOf(counts.info) },
    { id: 'warn', label: LOGS_COPY.levels.warn, badge: badgeOf(counts.warn) },
    { id: 'error', label: LOGS_COPY.levels.error, badge: badgeOf(counts.error) },
  ];
});

const visibleLogs = computed<LogEntry[]>(() =>
  devStore.filteredLogs.slice(-MAX_RENDERED_LOGS),
);
const hiddenLogCount = computed(() =>
  Math.max(0, devStore.filteredLogCount - visibleLogs.value.length),
);

const diagnosticStats = computed(() => [
  { label: '构建版本', value: readBuildVersion() },
  { label: '构建水印', value: readBuildStamp() },
  { label: '运行日志', value: String(devStore.logCount) },
  { label: '报错日志', value: String(devStore.logCounts.error ?? 0) },
  { label: '警告日志', value: String(devStore.logCounts.warn ?? 0) },
  { label: '调试采集', value: devStore.debugCaptureActive ? '进行中' : '未开启' },
  { label: 'SQL 历史', value: String(devStore.sqlHistory.length) },
]);

watch(activeTab, (tab) => {
  if (tab === 'debug') refreshDiagnostics();
});

onMounted(() => {
  devStore.refresh();
  devStore.connectLogSubscription();
  devStore.refreshLogs();
  refreshDiagnostics();
});

onBeforeUnmount(() => {
  devStore.disconnectLogSubscription();
});

function onSearchInput(value: string | number): void {
  devStore.setLogSearch(String(value));
}

function onLevelChange(value: string): void {
  devStore.setLogLevelFilter(value as LogLevel | 'all');
}

function onDebugToggle(enabled: boolean): void {
  devStore.setDebugMode(enabled);
  showUiToast({
    kind: 'info',
    text: enabled ? '已开启 Debug 日志采集。' : '已停止 Debug 日志采集。',
  });
}

async function copyLogs(): Promise<void> {
  if (devStore.filteredLogCount === 0) {
    showUiToast({ kind: 'info', text: LOGS_COPY.empty });
    return;
  }
  const ok = await devStore.copyLogs(true);
  showUiToast(
    ok
      ? { kind: 'success', text: LOGS_COPY.copied }
      : { kind: 'warning', text: ERROR_HINTS.copyFailed },
  );
}

function exportLogs(): void {
  if (devStore.filteredLogCount === 0) {
    showUiToast({ kind: 'info', text: LOGS_COPY.empty });
    return;
  }
  downloadTextFile(
    `unbirthdb-logs-${fileStamp()}.txt`,
    devStore.exportLogs(true),
    'text/plain;charset=utf-8',
  );
  showUiToast({ kind: 'success', text: '运行日志已导出。' });
}

async function clearLogs(): Promise<void> {
  if (devStore.logCount === 0) return;
  const confirmed = await requestConfirm({
    title: LOGS_COPY.clearConfirmTitle,
    message: LOGS_COPY.clearConfirmMessage,
    confirmLabel: LOGS_COPY.clearConfirmLabel,
    confirmVariant: 'danger',
  });
  if (!confirmed) return;
  devStore.clearLogs();
  showUiToast({ kind: 'success', text: '运行日志已清空。' });
}

function buildLocalRuntimeSnapshot(): string {
  const local = devStore.buildLocalDiagnostics();
  const bridge = getUiRuntimeBridge();
  if (!bridge) return JSON.stringify(local, null, 2);
  let runtimeInfo: unknown = null;
  try {
    runtimeInfo = {
      hostReady: bridge.runtime.isHostReady(),
      chatScope: bridge.runtime.getChatScope(),
      featureGates: bridge.runtime.getFeatureGates(),
    };
  } catch {
    runtimeInfo = null;
  }
  return JSON.stringify({ ...local, runtime: runtimeInfo }, null, 2);
}

function refreshDiagnostics(): void {
  diagnosticsText.value = buildLocalRuntimeSnapshot();
  diagnosticsUpdatedAt.value = Date.now();
}

async function copyDiagnostics(): Promise<void> {
  if (!diagnosticsText.value) refreshDiagnostics();
  try {
    const clipboard = (globalThis as {
      navigator?: { clipboard?: { writeText(text: string): Promise<void> } };
    }).navigator?.clipboard;
    if (!clipboard?.writeText) throw new Error('clipboard unavailable');
    await clipboard.writeText(diagnosticsText.value);
    showUiToast({ kind: 'success', text: ADVANCED_TOOLS_COPY.debug.copied });
  } catch {
    showUiToast({ kind: 'warning', text: ERROR_HINTS.copyFailed });
  }
}

async function exportDiagnostics(): Promise<void> {
  if (devStore.diagnosticsExporting) return;
  try {
    const text = await devStore.exportDiagnostics();
    if (!text) {
      showUiToast({ kind: 'error', text: ADVANCED_TOOLS_COPY.debug.exportFailed });
      return;
    }
    diagnosticsText.value = text;
    diagnosticsUpdatedAt.value = Date.now();
    showUiToast({ kind: 'success', text: ADVANCED_TOOLS_COPY.debug.exportSuccess });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error ?? '未知错误');
    showUiToast({ kind: 'error', text: `${ADVANCED_TOOLS_COPY.debug.exportFailed}：${message}` });
  }
}

function formatLogTime(timestamp: number): string {
  const date = new Date(timestamp);
  const time = date.toLocaleTimeString('zh-CN', { hour12: false });
  return `${time}.${String(date.getMilliseconds()).padStart(3, '0')}`;
}

function formatSnapshotTime(timestamp: number): string {
  return new Date(timestamp).toLocaleString('zh-CN', { hour12: false });
}

function fileStamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
}
</script>

<style scoped>
.ub-dev {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s4, 16px);
  min-width: 0;
  color: var(--ub-text, var(--acu-text-1, #e8ebf2));
}

.dev-head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  justify-content: space-between;
  gap: var(--ub-s3, 12px);
}

.dev-head__titles {
  flex: 1 1 260px;
  min-width: 0;
}

.dev-head__title {
  margin: 0;
  color: var(--ub-text, var(--acu-text-1, #e8ebf2));
  font-size: 20px;
  font-weight: 700;
  line-height: 1.35;
  letter-spacing: -0.01em;
}

.dev-head__lead {
  margin: 4px 0 0;
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-size: var(--ub-fs-sm, 13px);
  line-height: 1.55;
}

.dev-logs__toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: var(--ub-s3, 12px);
}

.dev-logs__search {
  flex: 1 1 240px;
  min-width: 0;
}

.dev-logs__levels {
  flex: 0 1 auto;
}

.dev-logs__actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--ub-s2, 8px);
  margin: var(--ub-s3, 12px) 0;
}

.dev-logs__count {
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-size: 12px;
  line-height: 1.5;
  font-variant-numeric: tabular-nums;
}

.dev-logs__buttons {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.dev-logs__list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  max-height: 520px;
  margin: 0;
  padding: 4px;
  overflow: auto;
  border: 1px solid var(--ub-border, var(--acu-border-2, #2c3342));
  border-radius: var(--ub-radius, var(--acu-radius-sm, 9px));
  background: var(--ub-input-bg, var(--acu-bg-0, #0f1218));
  list-style: none;
}

.dev-log {
  display: grid;
  grid-template-columns: 92px 58px minmax(72px, 120px) minmax(0, 1fr);
  align-items: baseline;
  gap: var(--ub-s2, 8px);
  padding: 5px 8px;
  border-radius: 6px;
  border-left: 2px solid transparent;
  font-family: var(--ub-font-mono, var(--acu-font-mono, Consolas, Menlo, monospace));
  font-size: 12px;
  line-height: 1.55;
}

.dev-log:hover {
  background: var(--ub-hover, var(--acu-hover-overlay, rgba(255, 255, 255, 0.05)));
}

.dev-log__time {
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.dev-log__level {
  font-weight: 700;
  letter-spacing: 0.02em;
}

.dev-log__tag {
  overflow: hidden;
  color: var(--ub-accent, var(--acu-accent, #6d8cff));
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dev-log__message {
  min-width: 0;
  color: var(--ub-text, var(--acu-text-1, #e8ebf2));
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.dev-log--debug {
  border-left-color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
}

.dev-log--debug .dev-log__level {
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
}

.dev-log--info {
  border-left-color: var(--ub-accent, var(--acu-accent, #6d8cff));
}

.dev-log--info .dev-log__level {
  color: var(--ub-accent, var(--acu-accent, #6d8cff));
}

.dev-log--warn {
  border-left-color: var(--ub-warn, var(--acu-warning, #e6a23c));
}

.dev-log--warn .dev-log__level {
  color: var(--ub-warn, var(--acu-warning, #e6a23c));
}

.dev-log--error {
  border-left-color: var(--ub-danger, var(--acu-danger, #f05a65));
}

.dev-log--error .dev-log__level {
  color: var(--ub-danger, var(--acu-danger, #f05a65));
}

.dev-debug {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s4, 16px);
  min-width: 0;
}

.dev-debug__grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
  gap: var(--ub-s4, 16px);
  align-items: start;
}

.dev-toggles {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s3, 12px);
}

.dev-note {
  margin: var(--ub-s3, 12px) 0 0;
  padding-top: var(--ub-s3, 12px);
  border-top: 1px solid var(--ub-border, var(--acu-border-2, #2c3342));
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-size: 12px;
  line-height: 1.55;
}

.dev-badges {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: var(--ub-s3, 12px);
  padding-top: var(--ub-s3, 12px);
  border-top: 1px solid var(--ub-border, var(--acu-border-2, #2c3342));
}

.dev-diag__actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.dev-stats {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(120px, 1fr));
  gap: var(--ub-s2, 8px);
  margin-bottom: var(--ub-s3, 12px);
}

.dev-stat {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  padding: 8px 10px;
  border: 1px solid var(--ub-border, var(--acu-border-2, #2c3342));
  border-radius: var(--ub-radius, var(--acu-radius-sm, 9px));
  background: var(--ub-surface-2, var(--acu-bg-2, #1e232d));
}

.dev-stat__label {
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-size: 11px;
  font-weight: 600;
  line-height: 1.4;
}

.dev-stat__value {
  overflow: hidden;
  color: var(--ub-text, var(--acu-text-1, #e8ebf2));
  font-size: 13px;
  font-weight: 700;
  line-height: 1.4;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}

.dev-diag__json {
  max-height: 360px;
  margin: 0;
  padding: var(--ub-s3, 12px);
  overflow: auto;
  border: 1px solid var(--ub-border, var(--acu-border-2, #2c3342));
  border-radius: var(--ub-radius, var(--acu-radius-sm, 9px));
  background: var(--ub-input-bg, var(--acu-bg-0, #0f1218));
  color: var(--ub-text, var(--acu-text-1, #e8ebf2));
  font-family: var(--ub-font-mono, var(--acu-font-mono, Consolas, Menlo, monospace));
  font-size: 12px;
  line-height: 1.55;
  white-space: pre;
  tab-size: 2;
}

.dev-diag__stamp {
  margin: var(--ub-s2, 8px) 0 0;
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-size: 11px;
}

@media (max-width: 720px) {
  .dev-log {
    grid-template-columns: 84px 52px minmax(0, 1fr);
  }

  .dev-log__tag {
    display: none;
  }

  .dev-logs__list {
    max-height: 400px;
  }
}
</style>

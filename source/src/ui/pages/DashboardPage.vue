<template>
  <div class="ub-dash">
    <header class="ub-dash__head">
      <div class="ub-dash__titles">
        <h2 class="ub-dash__title">仪表盘</h2>
        <p class="ub-dash__lead">{{ DASHBOARD_COPY.lead }}</p>
      </div>
      <UbButton variant="outline" size="sm" :loading="refreshing" @click="refreshAll(true)">
        刷新数据
      </UbButton>
    </header>

    <div class="ub-dash__stats">
      <UbCard title="当前聊天" subtitle="当前窗口绑定的聊天与隔离域">
        <div class="ub-stat">
          <div class="ub-stat__line">
            <span class="ub-stat__label">聊天</span>
            <span class="ub-stat__value ub-stat__value--mono" :title="chatLabel">{{ chatLabel }}</span>
          </div>
          <div class="ub-stat__line">
            <span class="ub-stat__label">隔离键</span>
            <span class="ub-stat__value ub-stat__value--mono" :title="isolationLabel">{{ isolationLabel }}</span>
          </div>
          <div class="ub-stat__foot">
            <UbBadge :tone="hasChat ? 'success' : 'warn'" size="sm">
              {{ hasChat ? '已加载聊天' : '未加载聊天' }}
            </UbBadge>
          </div>
        </div>
      </UbCard>

      <UbCard title="存储模式" subtitle="表格与历史记录保存位置">
        <div class="ub-stat">
          <div class="ub-stat__hero">
            <span class="ub-stat__big">{{ storageModeLabel }}</span>
            <UbBadge :tone="isSqlite ? 'accent' : 'neutral'" size="sm">
              {{ isSqlite ? '内嵌运行库' : '兼容模式' }}
            </UbBadge>
          </div>
          <p class="ub-stat__hint">
            {{ isSqlite
              ? 'SQLite (sql.js / WASM) 内嵌运行库，数据保存在当前聊天的完整存档中。'
              : 'Native 模式仅保留兼容，建议在「填表工作台」中切换到 SQLite。' }}
          </p>
        </div>
      </UbCard>

      <UbCard title="数据表" subtitle="当前聊天的表格概况">
        <div class="ub-stat">
          <div class="ub-stat__metrics">
            <div class="ub-metric">
              <span class="ub-metric__num">{{ sheetCount }}</span>
              <span class="ub-metric__unit">张表</span>
            </div>
            <div class="ub-metric">
              <span class="ub-metric__num">{{ rowCount }}</span>
              <span class="ub-metric__unit">行</span>
            </div>
          </div>
          <p v-if="tableStore.lastError" class="ub-stat__hint ub-stat__hint--danger">{{ tableStore.lastError }}</p>
          <p v-else-if="sheetCount === 0" class="ub-stat__hint">当前聊天还没有数据库表格，发送消息触发首次填表后会出现在这里。</p>
          <p v-else class="ub-stat__hint">已加载 {{ sheetCount }} 张表，共 {{ rowCount }} 行数据。</p>
        </div>
      </UbCard>

      <UbCard title="更新状态" subtitle="自动与手动填表运行状态">
        <template #header-actions>
          <UbButton variant="ghost" size="sm" @click="goFormFill">
            {{ DASHBOARD_COPY.quickActions.formFill }}
          </UbButton>
        </template>
        <div class="ub-stat">
          <div class="ub-stat__hero">
            <span class="ub-stat__big">{{ updateStateTitle }}</span>
            <UbBadge :tone="updateStateTone" size="sm">{{ updateStateBadge }}</UbBadge>
          </div>
          <p class="ub-stat__hint">{{ updateStateHint }}</p>
        </div>
      </UbCard>
    </div>

    <div class="ub-dash__columns">
      <UbCard title="常用开关" subtitle="仅影响当前会话，可随时切换">
        <div class="ub-dash__toggles">
          <UbSwitch
            :model-value="autoUpdateEnabled"
            :label="DASHBOARD_COPY.basicToggles.autoUpdate.label"
            :description="DASHBOARD_COPY.basicToggles.autoUpdate.description"
            :disabled="autoUpdateBusy"
            @update:model-value="onAutoUpdateChange"
          />
          <UbSwitch
            :model-value="flightModeEnabled"
            :label="FLIGHT_MODE_COPY.label"
            :description="FLIGHT_MODE_COPY.description"
            :disabled="flightModeBusy"
            @update:model-value="onFlightModeChange"
          />
        </div>
      </UbCard>

      <UbCard title="快捷入口" subtitle="常用操作一步直达">
        <div class="ub-dash__actions">
          <UbButton variant="primary" :loading="manualRunning" :disabled="tableStore.isUpdating" @click="triggerManualFill">
            手动填表
          </UbButton>
          <UbButton variant="secondary" :loading="worldbookStore.syncing" @click="syncWorldbook">
            同步世界书
          </UbButton>
          <UbButton variant="secondary" @click="openVisualizer">
            打开可视化编辑器
          </UbButton>
          <UbButton variant="outline" :loading="refreshing" @click="refreshAll(true)">
            刷新数据
          </UbButton>
        </div>
      </UbCard>
    </div>

    <UbCard title="最近状态" subtitle="填表进度与同步结果">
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

      <ul class="ub-status-list">
        <li v-for="item in recentStatuses" :key="item.key" class="ub-status-list__item">
          <span class="ub-status-list__dot" :class="`is-${item.tone}`" aria-hidden="true"></span>
          <div class="ub-status-list__body">
            <span class="ub-status-list__label">{{ item.label }}</span>
            <span class="ub-status-list__text">{{ item.text }}</span>
          </div>
          <UbBadge v-if="item.badge" :tone="item.badgeTone" size="sm">{{ item.badge }}</UbBadge>
        </li>
      </ul>
    </UbCard>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import type { ToastKind } from '../../core/types/ui';
import { UbBadge, UbButton, UbCard, UbSwitch } from '../primitives';
import { DASHBOARD_COPY, FLIGHT_MODE_COPY } from '../copy';
import { requestConfirm, showUiToast } from '../bootstrap/toast-bus';
import { useAppStore } from '../stores/app-store';
import { useSettingsStore } from '../stores/settings-store';
import { useTableStore } from '../stores/table-store';
import { useWorldbookStore } from '../stores/worldbook-store';
import { usePlotStore } from '../stores/plot-store';

const appStore = useAppStore();
const settingsStore = useSettingsStore();
const tableStore = useTableStore();
const worldbookStore = useWorldbookStore();
const plotStore = usePlotStore();

const refreshing = ref(false);
const autoUpdateBusy = ref(false);

const hasChat = computed(() => Boolean(settingsStore.chatKey));
const chatLabel = computed(() => settingsStore.chatKey || '未加载聊天');
const isolationLabel = computed(() => settingsStore.isolationKey || '—');

const isSqlite = computed(() => settingsStore.settings.storageMode === 'sqlite');
const storageModeLabel = computed(() => (isSqlite.value ? 'SQLite' : 'Native'));

const sheetCount = computed(() => tableStore.sheetCount);
const rowCount = computed(() =>
  tableStore.sheets.reduce((total, entry) => {
    const rows = Array.isArray(entry.sheet.content) ? entry.sheet.content : [];
    return total + Math.max(0, rows.length - 1);
  }, 0),
);

const autoUpdateEnabled = computed(() => settingsStore.settings.autoUpdateEnabled === true);
const manualRunning = computed(() => tableStore.isUpdating && tableStore.updateProgress.action === 'manual');
const flightModeEnabled = computed(() => plotStore.flightMode.enabled === true);
const flightModeBusy = computed(() => plotStore.flightMode.busy === true);

const progressPercent = computed<number | null>(() => {
  const raw = tableStore.updateProgress.progress;
  if (raw === null || raw === undefined || !Number.isFinite(raw)) return null;
  const pct = raw <= 1 ? raw * 100 : raw;
  return Math.max(0, Math.min(100, Math.round(pct)));
});

const updateStateTitle = computed(() => {
  if (tableStore.isUpdating) return '更新中';
  if (tableStore.isLoading) return '读取中';
  return '空闲';
});

const updateStateBadge = computed(() => {
  if (tableStore.isUpdating) return '运行中';
  if (tableStore.lastError) return '有错误';
  return '正常';
});

const updateStateTone = computed<'accent' | 'success' | 'danger'>(() => {
  if (tableStore.isUpdating) return 'accent';
  if (tableStore.lastError) return 'danger';
  return 'success';
});

const updateStateHint = computed(() => {
  if (tableStore.isUpdating) {
    const progress = progressPercent.value !== null ? `（${progressPercent.value}%）` : '';
    return `${actionLabel(tableStore.updateProgress.action)}${progress}，请耐心等待。`;
  }
  const result = tableStore.lastUpdateResult;
  if (result) {
    if (result.ok) {
      return `上次更新完成：变化 ${result.changedSheetKeys.length} 张表，目标 AI 楼层 ${result.aiFloor}。`;
    }
    return `上次更新失败：${result.error || '未知错误'}`;
  }
  if (tableStore.lastError) return tableStore.lastError;
  return '当前没有正在进行的填表任务。';
});

interface StatusRow {
  key: string;
  label: string;
  text: string;
  tone: 'neutral' | 'accent' | 'success' | 'warn' | 'danger';
  badge?: string;
  badgeTone?: 'neutral' | 'accent' | 'success' | 'warn' | 'danger';
}

const recentStatuses = computed<StatusRow[]>(() => {
  const rows: StatusRow[] = [];

  if (tableStore.isUpdating) {
    rows.push({
      key: 'table-progress',
      label: '表格更新',
      text: tableStore.updateProgress.message || `${actionLabel(tableStore.updateProgress.action)}进行中…`,
      tone: 'accent',
      badge: '运行中',
      badgeTone: 'accent',
    });
  } else if (tableStore.lastUpdateResult) {
    const result = tableStore.lastUpdateResult;
    rows.push({
      key: 'table-result',
      label: '上次填表',
      text: result.ok
        ? `完成，变化 ${result.changedSheetKeys.length} 张表。`
        : `失败：${result.error || '未知错误'}`,
      tone: result.ok ? 'success' : 'danger',
      badge: result.ok ? '完成' : '失败',
      badgeTone: result.ok ? 'success' : 'danger',
    });
  } else {
    rows.push({
      key: 'table-idle',
      label: '表格更新',
      text: '空闲，等待下次填表。',
      tone: 'neutral',
    });
  }

  const sync = worldbookStore.lastSync;
  if (worldbookStore.syncing) {
    rows.push({
      key: 'worldbook-sync',
      label: '世界书同步',
      text: '正在同步世界书…',
      tone: 'warn',
      badge: '同步中',
      badgeTone: 'warn',
    });
  } else if (sync) {
    rows.push({
      key: 'worldbook-sync',
      label: '世界书同步',
      text: describeSync(sync.status, sync.targetBook, sync.created, sync.updated, sync.deleted, sync.error),
      tone: syncTone(sync.status),
      badge: syncStatusLabel(sync.status),
      badgeTone: syncStatusBadgeTone(sync.status),
    });
  } else {
    rows.push({
      key: 'worldbook-idle',
      label: '世界书同步',
      text: worldbookStore.selectedTarget
        ? `目标世界书：${worldbookStore.selectedTarget}（尚未本次同步）`
        : '尚未选择目标世界书。',
      tone: 'neutral',
    });
  }

  if (worldbookStore.lastError) {
    rows.push({
      key: 'worldbook-error',
      label: '世界书',
      text: worldbookStore.lastError,
      tone: 'danger',
      badge: '错误',
      badgeTone: 'danger',
    });
  }
  if (plotStore.lastError) {
    rows.push({
      key: 'plot-error',
      label: '剧情推进',
      text: plotStore.lastError,
      tone: 'danger',
      badge: '错误',
      badgeTone: 'danger',
    });
  }
  if (tableStore.lastError) {
    rows.push({
      key: 'table-error',
      label: '表格',
      text: tableStore.lastError,
      tone: 'danger',
      badge: '错误',
      badgeTone: 'danger',
    });
  }

  return rows;
});

function toast(kind: ToastKind, text: string): void {
  showUiToast({ kind, text });
}

function actionLabel(action: string): string {
  const labels: Record<string, string> = {
    manual: '手动填表',
    batch: '批量填表',
    auto: '自动填表',
    resume: '继续重填',
    catch_up: '一键追平',
  };
  return labels[action] || (action ? `表格更新（${action}）` : '表格更新');
}

function syncStatusLabel(status: string): string {
  const labels: Record<string, string> = {
    'no-target': '无目标',
    stale: '待确认',
    unchanged: '无变化',
    updated: '已更新',
    failed: '失败',
  };
  return labels[status] || status;
}

function syncTone(status: string): StatusRow['tone'] {
  if (status === 'updated') return 'success';
  if (status === 'failed') return 'danger';
  if (status === 'no-target') return 'warn';
  return 'neutral';
}

function syncStatusBadgeTone(status: string): StatusRow['badgeTone'] {
  if (status === 'updated') return 'success';
  if (status === 'failed') return 'danger';
  if (status === 'no-target') return 'warn';
  return 'neutral';
}

function describeSync(
  status: string,
  target: string | null,
  created: number,
  updated: number,
  deleted: number,
  error?: string,
): string {
  if (status === 'failed') return error || '世界书同步失败。';
  if (status === 'no-target') return '未找到可同步的目标世界书。';
  if (status === 'unchanged') return '世界书已是最新，无需更新。';
  const book = target ? `「${target}」` : '';
  if (status === 'updated') return `${book}已同步：新增 ${created}、更新 ${updated}、删除 ${deleted}。`;
  return `${book}同步状态待确认。`;
}

async function onAutoUpdateChange(next: boolean): Promise<void> {
  if (autoUpdateBusy.value) return;
  autoUpdateBusy.value = true;
  try {
    const result = settingsStore.patch({ autoUpdateEnabled: next === true });
    if (result.ok) {
      toast('success', next ? '已开启自动更新。' : '已关闭自动更新，之后需要手动填表。');
    } else {
      toast('error', result.message || '设置保存失败。');
    }
  } finally {
    autoUpdateBusy.value = false;
  }
}

async function onFlightModeChange(next: boolean): Promise<void> {
  if (next) {
    const ok = await plotStore.setFlightMode(true);
    toast(ok ? 'success' : 'error', ok ? FLIGHT_MODE_COPY.enabled : plotStore.lastError || FLIGHT_MODE_COPY.enableFailed);
    return;
  }
  const confirmed = await requestConfirm({
    title: FLIGHT_MODE_COPY.disableTitle,
    message: FLIGHT_MODE_COPY.disableMessage,
    dangerMessage: FLIGHT_MODE_COPY.disableDanger,
    confirmLabel: FLIGHT_MODE_COPY.confirmDisable,
    confirmVariant: 'danger',
  });
  if (!confirmed) return;
  const ok = await plotStore.setFlightMode(false);
  toast(ok ? 'success' : 'error', ok ? FLIGHT_MODE_COPY.disabled : plotStore.lastError || FLIGHT_MODE_COPY.disableFailed);
}

function goFormFill(): void {
  appStore.setActivePage('form-fill');
}

async function triggerManualFill(): Promise<void> {
  if (tableStore.isUpdating) {
    toast('info', '正在更新表格，请稍候。');
    return;
  }
  const result = await tableStore.triggerManualUpdate();
  if (!result) {
    toast('error', tableStore.lastError || '手动填表失败。');
    return;
  }
  if (!result.ok) {
    toast('error', result.error || '手动填表失败。');
    return;
  }
  const changed = result.changedSheetKeys.length;
  toast('success', changed > 0 ? `手动填表完成：变化 ${changed} 张表。` : '手动填表完成。');
  if (result.warnings?.length) toast('warning', result.warnings.join('；'));
}

function openVisualizer(): void {
  appStore.setVisualizerOpen(true);
}

async function syncWorldbook(): Promise<void> {
  if (worldbookStore.syncing) return;
  const summary = await worldbookStore.syncNow();
  if (!summary) {
    toast('error', worldbookStore.lastError || '世界书同步失败。');
    return;
  }
  if (summary.status === 'failed') {
    toast('error', summary.error || '世界书同步失败。');
    return;
  }
  if (summary.status === 'no-target') {
    toast('warning', '未找到可同步的目标世界书，请先在填表规则中设置写入目标。');
    return;
  }
  if (summary.status === 'unchanged') {
    toast('success', '世界书已是最新，无需同步。');
    return;
  }
  toast(
    'success',
    summary.status === 'updated'
      ? `世界书同步完成：新增 ${summary.created}、更新 ${summary.updated}、删除 ${summary.deleted}。`
      : '世界书同步完成，状态待确认。',
  );
}

async function refreshAll(showFeedback = false): Promise<void> {
  if (refreshing.value) return;
  refreshing.value = true;
  try {
    await settingsStore.load();
    await Promise.all([tableStore.refresh(), worldbookStore.refresh(), plotStore.refresh()]);
    appStore.refreshHostReady();
    if (showFeedback) toast('success', '数据已刷新。');
  } catch (error) {
    if (showFeedback) toast('error', error instanceof Error ? error.message : '刷新数据失败。');
  } finally {
    refreshing.value = false;
  }
}

onMounted(() => {
  void refreshAll(false);
});
</script>

<style scoped>
.ub-dash {
  display: flex;
  flex-direction: column;
  gap: var(--acu-space-4, 16px);
  min-width: 0;
  color: var(--acu-text-1, #e8ebf2);
  font-size: var(--acu-font-size-body-lg, 13px);
}

.ub-dash__head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--acu-space-3, 12px);
  flex-wrap: wrap;
}

.ub-dash__titles {
  min-width: 0;
  flex: 1 1 260px;
}

.ub-dash__title {
  margin: 0;
  font-size: var(--acu-font-size-page-title, 22px);
  font-weight: 750;
  line-height: 1.25;
  letter-spacing: -0.02em;
}

.ub-dash__lead {
  margin: 6px 0 0;
  color: var(--acu-text-2, #bac2cb);
  font-size: var(--acu-font-size-body, 12px);
  line-height: 1.6;
}

.ub-dash__stats {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: var(--acu-space-3, 12px);
}

.ub-dash__columns {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
  gap: var(--acu-space-3, 12px);
  align-items: start;
}

.ub-stat {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}

.ub-stat__line {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  min-width: 0;
}

.ub-stat__label {
  flex: 0 0 auto;
  color: var(--acu-text-3, #8a949f);
  font-size: var(--acu-font-size-caption, 11px);
  font-weight: 600;
}

.ub-stat__value {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--acu-text-1, #e8ebf2);
  font-size: var(--acu-font-size-body-lg, 13px);
  font-weight: 600;
  text-align: right;
}

.ub-stat__value--mono {
  font-family: var(--acu-font-mono, Consolas, Menlo, monospace);
  font-size: var(--acu-font-size-body, 12px);
}

.ub-stat__hero {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  min-width: 0;
}

.ub-stat__big {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 22px;
  font-weight: 750;
  line-height: 1.15;
  letter-spacing: -0.02em;
}

.ub-stat__metrics {
  display: flex;
  align-items: baseline;
  gap: 20px;
}

.ub-metric {
  display: inline-flex;
  align-items: baseline;
  gap: 6px;
}

.ub-metric__num {
  font-size: 26px;
  font-weight: 750;
  line-height: 1.1;
  font-variant-numeric: tabular-nums;
  letter-spacing: -0.02em;
}

.ub-metric__unit {
  color: var(--acu-text-3, #8a949f);
  font-size: var(--acu-font-size-caption, 11px);
  font-weight: 600;
}

.ub-stat__hint {
  margin: 0;
  color: var(--acu-text-3, #8a949f);
  font-size: var(--acu-font-size-caption, 11px);
  line-height: 1.55;
  overflow-wrap: anywhere;
}

.ub-stat__hint--danger {
  color: var(--acu-danger, #d07a74);
}

.ub-stat__foot {
  display: flex;
  align-items: center;
  gap: 8px;
}

.ub-dash__toggles {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.ub-dash__actions {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: 10px;
}

.ub-dash__actions :deep(.ub-btn) {
  width: 100%;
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
  animation: ub-dash-indeterminate 1.2s ease-in-out infinite;
}

.ub-progress__msg {
  margin: 0;
  color: var(--acu-text-2, #bac2cb);
  font-size: var(--acu-font-size-caption, 12px);
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.ub-status-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.ub-status-list__item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 4px;
  border-bottom: 1px solid var(--acu-border, rgba(205, 217, 229, 0.07));
  min-width: 0;
}

.ub-status-list__item:last-child {
  border-bottom: 0;
}

.ub-status-list__dot {
  flex: 0 0 auto;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--acu-text-3, #8a949f);
}

.ub-status-list__dot.is-success { background: var(--acu-success, #8dba9a); }
.ub-status-list__dot.is-warn { background: var(--acu-warning, #c9a35e); }
.ub-status-list__dot.is-danger { background: var(--acu-danger, #d07a74); }
.ub-status-list__dot.is-accent { background: var(--acu-accent, #7fd6ca); }

.ub-status-list__body {
  display: flex;
  flex-direction: column;
  gap: 1px;
  flex: 1 1 auto;
  min-width: 0;
}

.ub-status-list__label {
  color: var(--acu-text-3, #8a949f);
  font-size: var(--acu-font-size-caption, 11px);
  font-weight: 650;
}

.ub-status-list__text {
  color: var(--acu-text-1, #e8ebf2);
  font-size: var(--acu-font-size-body, 12px);
  line-height: 1.5;
  overflow-wrap: anywhere;
}

@keyframes ub-dash-indeterminate {
  from { transform: translateX(-100%); }
  to { transform: translateX(260%); }
}

@media (max-width: 640px) {
  .ub-dash__stats {
    grid-template-columns: 1fr;
  }

  .ub-dash__columns {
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

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import {
  executeCatchUp,
  executeManualRefill,
  previewCatchUpPlan,
  previewManualRefill,
  restoreInterruptedTask,
  resumeInterruptedTask,
  retrySyncOnly,
  stopActiveRefill,
  type CatchUpPlanPreview,
  type ManualRefillPreview,
} from '../runtime/catchup';
import { setFrontendChatSwitchAbortHandler } from '../runtime/host-lifecycle';
import { readOrdinaryPresets, activateOrdinaryPreset, saveQuickOrdinaryModel } from '../runtime/settings';
import { readHomeSnapshot, type HomeSnapshot } from '../runtime/snapshot';
import { useFrontendDialogStore } from '../state/dialog-store';
import { useFrontendToastStore } from '../state/toast-store';
import { useFrontendUiStore } from '../state/ui-store';
import FAlert from '../ui/FAlert.vue';
import FBadge from '../ui/FBadge.vue';
import FButton from '../ui/FButton.vue';
import FSheet from '../ui/FSheet.vue';

const ui = useFrontendUiStore();
const toast = useFrontendToastStore();
const dialog = useFrontendDialogStore();

const snapshot = ref<HomeSnapshot>(readHomeSnapshot());
const selectedKeys = ref<string[]>(snapshot.value.unrecordedTables.map((t) => t.sheetKey));
const busy = ref(false);
const progressText = ref('');
const planPreview = ref<CatchUpPlanPreview | null>(null);
const previewSheetOpen = ref(false);
const refillSheetOpen = ref(false);
const refillPreview = ref<ManualRefillPreview | null>(null);
const refillExtraHint = ref('');
const refillSelectedKeys = ref<string[]>(snapshot.value.tables.map((t) => t.sheetKey));
let activeAbort: AbortController | null = null;

// 无模型内联连接表单
const quickPresetName = ref('');
const quickUrl = ref('');
const quickKey = ref('');
const quickModel = ref('');
const ordinaryPresets = computed(() => {
  void ui.refreshTick;
  return readOrdinaryPresets();
});

function refreshSnapshot(): void {
  const next = readHomeSnapshot();
  snapshot.value = next;
  const available = new Set(next.unrecordedTables.map((t) => t.sheetKey));
  const kept = selectedKeys.value.filter((k) => available.has(k));
  selectedKeys.value = kept.length > 0 ? kept : next.unrecordedTables.map((t) => t.sheetKey);
  const allTableKeys = new Set(next.tables.map((t) => t.sheetKey));
  const keptRefill = refillSelectedKeys.value.filter((k) => allTableKeys.has(k));
  refillSelectedKeys.value = keptRefill.length > 0 ? keptRefill : next.tables.map((t) => t.sheetKey);
}

setFrontendChatSwitchAbortHandler(() => {
  if (activeAbort && !activeAbort.signal.aborted) activeAbort.abort();
  stopActiveRefill();
  previewSheetOpen.value = false;
  refillSheetOpen.value = false;
});

watch(() => ui.refreshTick, () => refreshSnapshot());
watch(() => ui.detail, (detail) => {
  if (detail?.kind === 'catchup' && snapshot.value.hasRuntimeTables && snapshot.value.unrecordedTables.length > 0) {
    void openCatchUpPreview();
  }
});

onBeforeUnmount(() => {
  setFrontendChatSwitchAbortHandler(null);
  activeAbort?.abort();
});

function toggleTableSelection(sheetKey: string): void {
  const idx = selectedKeys.value.indexOf(sheetKey);
  if (idx >= 0) selectedKeys.value.splice(idx, 1);
  else selectedKeys.value.push(sheetKey);
}

async function handleQuickConnect(): Promise<void> {
  busy.value = true;
  try {
    const res = saveQuickOrdinaryModel({
      presetName: quickPresetName.value || quickModel.value || '默认模型',
      url: quickUrl.value,
      apiKey: quickKey.value,
      model: quickModel.value,
      bindCurrentChat: true,
    });
    toast.notify(res.ok ? 'success' : 'warning', res.message);
    if (res.ok) {
      quickKey.value = '';
      ui.bumpRefresh();
      refreshSnapshot();
    }
  } finally {
    busy.value = false;
  }
}

function handleActivatePreset(name: string): void {
  const res = activateOrdinaryPreset(name);
  toast.notify(res.ok ? 'success' : 'warning', res.message);
  if (res.ok) {
    ui.bumpRefresh();
    refreshSnapshot();
  }
}

async function openCatchUpPreview(): Promise<void> {
  if (busy.value) return;
  if (!selectedKeys.value.length) {
    toast.notify('warning', '请至少选择一张要追平的表格。');
    return;
  }
  busy.value = true;
  try {
    const res = await previewCatchUpPlan(selectedKeys.value);
    if (!res.ok) {
      toast.notify('warning', res.error);
      return;
    }
    if (!res.preview.waves.length) {
      toast.notify('info', '所选表都已经是最新的，不用再追平了。');
      refreshSnapshot();
      return;
    }
    planPreview.value = res.preview;
    previewSheetOpen.value = true;
  } finally {
    busy.value = false;
  }
}

async function confirmAndRunCatchUp(): Promise<void> {
  const preview = planPreview.value;
  if (!preview || busy.value) return;
  const accepted = await dialog.confirm({
    title: '确认追平所选表格',
    message: `将追平至第 ${preview.targetAiFloor} 条 AI 回复，共 ${preview.waves.length} 批。\n只会补写每张表上次完成后的新内容，不会覆盖已填部分。`,
    scopeSummary: preview.waves.map((w) => `第 ${w.index} 批：第 ${w.startAiFloor}~${w.endAiFloor} 条 AI 回复（${w.sheetNames.join('、')}）`).join('\n'),
    confirmLabel: '开始追平',
    cancelLabel: '取消',
  });
  if (!accepted) return;

  previewSheetOpen.value = false;
  busy.value = true;
  progressText.value = '准备开始追平…';
  activeAbort = new AbortController();
  const progressId = toast.notify('info', progressText.value, {
    durationMs: 0,
    dismissible: false,
    action: {
      label: '停止',
      variant: 'danger',
      dismissOnClick: false,
      onClick: () => {
        activeAbort?.abort();
        toast.update(progressId, 'warning', '正在停止，已写好的内容会保留…', { durationMs: 0, dismissible: false });
      },
    },
  });

  try {
    const outcome = await executeCatchUp(preview, {
      abortController: activeAbort,
      onProgress: (text) => {
        progressText.value = text;
        toast.update(progressId, 'info', text, {
          durationMs: 0,
          dismissible: false,
          action: {
            label: '停止',
            variant: 'danger',
            dismissOnClick: false,
            onClick: () => {
              activeAbort?.abort();
              toast.update(progressId, 'warning', '正在停止，已写好的内容会保留…', { durationMs: 0, dismissible: false });
            },
          },
        });
      },
    });
    const tone = outcome.ok ? 'success' : outcome.status === 'stopped' || outcome.status === 'sync_pending' ? 'warning' : 'error';
    toast.update(progressId, tone, outcome.message);
  } finally {
    activeAbort = null;
    busy.value = false;
    progressText.value = '';
    planPreview.value = null;
    refreshSnapshot();
  }
}

async function handleRetrySync(): Promise<void> {
  if (busy.value) return;
  busy.value = true;
  try {
    const res = await retrySyncOnly();
    toast.notify(res.ok ? 'success' : 'warning', res.message);
    refreshSnapshot();
  } finally {
    busy.value = false;
  }
}

async function handleResumeInterrupted(): Promise<void> {
  const info = snapshot.value.interrupted;
  if (!info || busy.value) return;
  busy.value = true;
  progressText.value = '正在继续上次任务…';
  try {
    const res = await resumeInterruptedTask(info.runId, (text) => { progressText.value = text; });
    toast.notify(res.ok ? 'success' : 'error', res.message);
  } finally {
    busy.value = false;
    progressText.value = '';
    refreshSnapshot();
  }
}

async function handleRestoreInterrupted(): Promise<void> {
  const info = snapshot.value.interrupted;
  if (!info || !info.canRestore || busy.value) return;
  const accepted = await dialog.confirm({
    title: '恢复重填前的数据',
    message: '将恢复本次重填清理的旧表格内容，并结束这次未完成的任务。',
    confirmLabel: '恢复旧数据',
    cancelLabel: '取消',
    confirmVariant: 'danger',
  });
  if (!accepted) return;
  busy.value = true;
  try {
    const res = await restoreInterruptedTask(info.runId);
    toast.notify(res.ok ? 'success' : 'error', res.message);
  } finally {
    busy.value = false;
    refreshSnapshot();
  }
}

function stopCurrentTask(): void {
  activeAbort?.abort();
  stopActiveRefill();
}

function toggleRefillKey(sheetKey: string): void {
  const idx = refillSelectedKeys.value.indexOf(sheetKey);
  if (idx >= 0) refillSelectedKeys.value.splice(idx, 1);
  else refillSelectedKeys.value.push(sheetKey);
}

async function openManualRefillDrawer(): Promise<void> {
  if (busy.value) return;
  const targetKeys = refillSelectedKeys.value.length ? refillSelectedKeys.value : snapshot.value.tables.map((t) => t.sheetKey);
  const res = await previewManualRefill(targetKeys);
  if (!res.ok) {
    toast.notify('warning', res.error);
    return;
  }
  refillPreview.value = res.preview;
  refillSelectedKeys.value = res.preview.context.requestedKeys.slice();
  refillSheetOpen.value = true;
}

async function confirmAndRunManualRefill(): Promise<void> {
  const current = refillPreview.value;
  if (!current || busy.value) return;
  if (!refillSelectedKeys.value.length) {
    toast.notify('warning', '请至少选择一张要重填的表格。');
    return;
  }
  const latestRes = await previewManualRefill(refillSelectedKeys.value);
  if (!latestRes.ok) {
    toast.notify('warning', latestRes.error);
    return;
  }
  const accepted = await dialog.confirm({
    title: '确认高风险手动重填',
    message: `将清理所选表在目标范围内的旧记录并重新填写。\n目标范围：${latestRes.preview.rangeLabel}\n写入位置：${latestRes.preview.injectionTargetLabel}`,
    dangerNote: latestRes.preview.checkpointRisk || '如本次已提交任何批次则不会回滚清理；请确认表选择无误。',
    confirmLabel: '确认并重填',
    cancelLabel: '取消',
    confirmVariant: 'danger',
  });
  if (!accepted) return;
  refillSheetOpen.value = false;
  busy.value = true;
  progressText.value = '正在准备手动重填…';
  try {
    const res = await executeManualRefill(latestRes.preview, {
      extraHint: refillExtraHint.value,
      onProgress: (text) => { progressText.value = text; },
    });
    if (res.ok) refillExtraHint.value = '';
    toast.notify(res.ok ? 'success' : 'error', res.message);
  } finally {
    busy.value = false;
    progressText.value = '';
    refillPreview.value = null;
    refreshSnapshot();
  }
}

function openTable(sheetKey?: string): void {
  ui.navigate('tables', sheetKey ? { kind: 'table-detail', targetId: sheetKey } : null);
}

function openSupport(): void {
  ui.navigate('settings', { kind: 'support', title: 'AI 客服' });
}

function openPausedReason(): void {
  ui.navigate('plot', { kind: 'decision-recall', title: '纪要召回' });
}

const latestRowsTable = computed(() =>
  snapshot.value.tables.find((t) => t.previewRows.length > 0) ?? null,
);
</script>

<template>
  <div class="chat-home">
    <!-- 场景 1：设置/状态读取失败（禁止用空值覆盖） -->
    <template v-if="snapshot.scenario === 'settings_error'">
      <FAlert tone="danger" :title="`${snapshot.readErrorScope || '状态读取'}失败`">
        <div>{{ snapshot.readErrorMessage }}</div>
        <div v-if="snapshot.stale" class="meta-line">当前下方仍保留最后一次已知状态（可能过期），未用空值覆盖任何配置。</div>
      </FAlert>
      <div class="action-bar">
        <FButton variant="primary" :loading="busy" @click="refreshSnapshot">重试读取</FButton>
        <FButton variant="secondary" @click="openSupport">打开 AI 客服</FButton>
      </div>
    </template>

    <!-- 场景 2：任务中断 -->
    <template v-else-if="snapshot.scenario === 'interrupted' && snapshot.interrupted">
      <FAlert tone="warning" title="上次任务未完成">
        <div>{{ snapshot.interrupted.savedSummary }}；{{ snapshot.interrupted.remainingSummary }}。</div>
      </FAlert>
      <div class="action-bar">
        <FButton variant="primary" :loading="busy" @click="handleResumeInterrupted">继续任务</FButton>
        <FButton v-if="snapshot.interrupted.canRestore" variant="secondary" :disabled="busy" @click="handleRestoreInterrupted">
          恢复旧数据
        </FButton>
        <FButton variant="ghost" @click="openSupport">打开 AI 客服</FButton>
      </div>
    </template>

    <!-- 场景 3：数据已保存，仅世界书同步挂起 -->
    <template v-else-if="snapshot.scenario === 'sync_pending'">
      <FAlert tone="warning" title="数据已保存，但世界书同步未完成">
        <div>{{ snapshot.syncPendingDetail }}</div>
      </FAlert>
      <div class="action-bar">
        <FButton variant="primary" :loading="busy" @click="handleRetrySync">仅重试同步</FButton>
        <FButton variant="ghost" @click="openSupport">打开 AI 客服</FButton>
      </div>
    </template>

    <!-- 场景 4：首次使用 / 没有可用模型 -->
    <template v-else-if="snapshot.scenario === 'no_model'">
      <section class="panel-block">
        <div class="block-head">
          <strong class="block-title">先连接可用模型</strong>
          <FBadge tone="warning">未就绪</FBadge>
        </div>

        <div v-if="ordinaryPresets.length" class="preset-list">
          <button
            v-for="preset in ordinaryPresets"
            :key="preset.name"
            type="button"
            class="preset-row"
            @click="handleActivatePreset(preset.name)"
          >
            <span>
              <strong>{{ preset.name }}</strong>
              <span class="meta-line">{{ preset.model || '未填模型' }}</span>
            </span>
            <FBadge tone="accent">选用</FBadge>
          </button>
        </div>

        <form class="quick-form" @submit.prevent="handleQuickConnect">
          <label class="field">
            <span>API 地址</span>
            <input v-model="quickUrl" type="url" required placeholder="https://api.example.com/v1" />
          </label>
          <label class="field">
            <span>模型名称</span>
            <input v-model="quickModel" type="text" required placeholder="例如 gpt-4o / claude-sonnet" />
          </label>
          <label class="field">
            <span>API 密钥（可选）</span>
            <input v-model="quickKey" type="password" autocomplete="off" placeholder="sk-..." />
          </label>
          <label v-if="ui.mode === 'advanced'" class="field">
            <span>预设名称（可选）</span>
            <input v-model="quickPresetName" type="text" placeholder="留空则使用模型名" />
          </label>
          <div class="action-bar">
            <FButton type="submit" variant="primary" :loading="busy">连接模型</FButton>
            <FButton variant="secondary" @click="ui.navigate('settings', { kind: 'backup', title: '备份与恢复' })">导入备份</FButton>
            <FButton variant="ghost" @click="openTable()">确认模板</FButton>
          </div>
        </form>
      </section>
    </template>

    <!-- 场景 5：当前没有聊天 -->
    <template v-else-if="snapshot.scenario === 'no_chat'">
      <FAlert tone="info" title="请先选择一个聊天">
        <div>打开聊天后即可查看故事记录与未填范围。全局模型、模板与备份现在就可以管理。</div>
      </FAlert>
      <div class="action-bar">
        <FButton variant="primary" @click="ui.navigate('settings', { kind: 'models', title: '模型与 API 预设' })">配置模型</FButton>
        <FButton variant="secondary" @click="ui.navigate('tables')">管理模板</FButton>
        <FButton variant="secondary" @click="ui.navigate('settings', { kind: 'backup', title: '备份与恢复' })">备份管理</FButton>
      </div>
    </template>

    <!-- 场景 6：有未记录内容（核心主流程） -->
    <template v-else-if="snapshot.scenario === 'unrecorded'">
      <section class="panel-block">
        <div class="block-head">
          <div>
            <div class="chat-name">{{ snapshot.chatId }}</div>
            <div class="meta-line">{{ snapshot.lastWriteSummary }} · 共 {{ snapshot.aiFloorCount }} 条 AI 回复</div>
          </div>
          <FBadge tone="warning">{{ snapshot.unrecordedTables.length }} 张表待记录</FBadge>
        </div>

        <div class="table-checklist">
          <label
            v-for="item in snapshot.unrecordedTables"
            :key="item.sheetKey"
            class="check-row"
            :class="{ 'is-selected': selectedKeys.includes(item.sheetKey) }"
          >
            <input
              type="checkbox"
              :checked="selectedKeys.includes(item.sheetKey)"
              @change="toggleTableSelection(item.sheetKey)"
            />
            <span class="check-row__body">
              <strong>{{ item.name }}</strong>
              <span class="meta-line">
                第 {{ item.lastUpdatedAiFloor + 1 }}~{{ item.lastUpdatedAiFloor + item.effectiveUnrecorded }} 条 AI 回复（{{ item.effectiveUnrecorded }} 条待补）
              </span>
            </span>
            <button type="button" class="link-btn" @click.prevent="openTable(item.sheetKey)">看表</button>
          </label>
        </div>

        <p v-if="snapshot.deferredSummary" class="meta-line">{{ snapshot.deferredSummary }}</p>

        <div class="action-bar">
          <FButton variant="primary" :loading="busy" :disabled="!selectedKeys.length" @click="openCatchUpPreview">
            追平所选表（{{ selectedKeys.length }}）
          </FButton>
          <FButton v-if="busy" variant="danger" @click="stopCurrentTask">停止</FButton>
          <FButton variant="secondary" @click="openTable()">查看表格</FButton>
          <FButton v-if="ui.mode === 'advanced'" variant="ghost" @click="openManualRefillDrawer">手动重填</FButton>
        </div>
        <p v-if="progressText" class="progress-line">{{ progressText }}</p>
      </section>
    </template>

    <!-- 场景 7：正常运行 -->
    <template v-else>
      <section class="panel-block">
        <div class="block-head">
          <div>
            <div class="chat-name">{{ snapshot.chatId }}</div>
            <div class="meta-line">{{ snapshot.lastWriteSummary }} · {{ snapshot.nextTriggerSummary }}</div>
          </div>
          <FBadge tone="success">已同步</FBadge>
        </div>
        <div class="action-bar">
          <FButton variant="primary" @click="openTable()">查看表格</FButton>
          <FButton variant="secondary" @click="refreshSnapshot">刷新状态</FButton>
          <FButton v-if="ui.mode === 'advanced' && snapshot.hasRuntimeTables" variant="ghost" @click="openManualRefillDrawer">手动重填</FButton>
        </div>
      </section>
    </template>

    <!-- 联动原因可就地查看：剧情推进已暂停 -->
    <FAlert v-if="snapshot.plotPausedByRecall" tone="info" title="剧情推进已暂停">
      <div>当前由「纪要召回 · 单独召回」接管，点开即可查看规则、绑定模型与影响范围。</div>
      <template #actions>
        <FButton variant="secondary" @click="openPausedReason">查看原因</FButton>
      </template>
    </FAlert>

    <!-- 最近已有表格内容（只读展示，缺失时留空不推测） -->
    <section v-if="latestRowsTable && snapshot.hasActiveChat" class="panel-block">
      <div class="block-head">
        <strong>{{ latestRowsTable.name }}（最近记录）</strong>
        <button type="button" class="link-btn" @click="openTable(latestRowsTable.sheetKey)">进入编辑</button>
      </div>
      <div class="table-scroll">
        <table class="mini-table">
          <thead>
            <tr>
              <th v-for="head in latestRowsTable.headers.slice(0, 5)" :key="head">{{ head }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(row, rIdx) in latestRowsTable.previewRows" :key="rIdx">
              <td v-for="(cell, cIdx) in row.slice(0, 5)" :key="cIdx">{{ cell }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <!-- 高手模式直接展示更多运行时上下文（切换模式不影响功能开关） -->
    <div v-if="ui.mode === 'advanced'" class="advanced-strip">
      <span>模型：{{ snapshot.activePresetName || snapshot.activeModelName || '未配置' }}</span>
      <span>隔离键：{{ snapshot.isolationKey || '默认' }}</span>
      <span>错误：{{ snapshot.errorCount }} · 警告：{{ snapshot.warnCount }}</span>
    </div>

    <!-- 追平范围预览抽屉 -->
    <FSheet
      :open="previewSheetOpen"
      title="追平范围预览"
      :subtitle="planPreview ? `目标至第 ${planPreview.targetAiFloor} 条 AI 回复，共 ${planPreview.waves.length} 批` : ''"
      @close="previewSheetOpen = false"
    >
      <template v-if="planPreview">
        <div v-for="wave in planPreview.waves" :key="wave.index" class="wave-item">
          <strong>第 {{ wave.index }} 批 · 第 {{ wave.startAiFloor }}~{{ wave.endAiFloor }} 条 AI 回复</strong>
          <div class="meta-line">{{ wave.sheetNames.join('、') }}</div>
        </div>
        <p class="meta-line">确认后会先核对聊天与表格状态；若期间切聊或改表，会自动停下且不写入旧结果。</p>
      </template>
      <template #footer>
        <FButton variant="secondary" @click="previewSheetOpen = false">取消</FButton>
        <FButton variant="primary" :loading="busy" @click="confirmAndRunCatchUp">确认并开始追平</FButton>
      </template>
    </FSheet>

    <!-- 手动重填抽屉（高手模式/工作台） -->
    <FSheet
      :open="refillSheetOpen"
      title="手动重填（高风险）"
      :subtitle="refillPreview ? `${refillPreview.rangeLabel} · ${refillPreview.injectionTargetLabel}` : ''"
      @close="refillSheetOpen = false"
    >
      <template v-if="refillPreview">
        <FAlert v-if="refillPreview.checkpointRisk" tone="danger" title="存档覆盖风险">
          {{ refillPreview.checkpointRisk }}
        </FAlert>
        <div class="table-checklist">
          <label
            v-for="item in snapshot.tables"
            :key="item.sheetKey"
            class="check-row"
            :class="{ 'is-selected': refillSelectedKeys.includes(item.sheetKey) }"
          >
            <input
              type="checkbox"
              :checked="refillSelectedKeys.includes(item.sheetKey)"
              @change="toggleRefillKey(item.sheetKey)"
            />
            <span class="check-row__body">
              <strong>{{ item.name }}</strong>
              <span class="meta-line">{{ item.sheetKey }}</span>
            </span>
          </label>
        </div>
        <label class="field">
          <span>额外填表要求（可选）</span>
          <input v-model="refillExtraHint" type="text" placeholder="例如：仅修正人物关系与时间线" />
        </label>
      </template>
      <template #footer>
        <FButton variant="secondary" @click="refillSheetOpen = false">取消</FButton>
        <FButton variant="danger" :loading="busy" :disabled="!refillSelectedKeys.length" @click="confirmAndRunManualRefill">
          确认并执行重填
        </FButton>
      </template>
    </FSheet>
  </div>
</template>

<style scoped>
.chat-home {
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.panel-block {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 18px;
  border: 1px solid var(--acu-border);
  border-radius: var(--acu-radius-lg);
  background: var(--acu-bg-1);
}
.block-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.block-title,
.chat-name {
  font-size: calc(var(--acu-font-base) * 1.12);
  font-weight: 700;
  color: var(--acu-text-1);
  word-break: break-word;
}
.meta-line {
  margin: 2px 0 0;
  font-size: var(--acu-font-secondary);
  color: var(--acu-text-2);
  line-height: 1.45;
}
.table-checklist,
.preset-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.check-row,
.preset-row {
  display: flex;
  align-items: center;
  gap: 12px;
  min-height: 48px;
  padding: 10px 12px;
  border: 1px solid var(--acu-border);
  border-radius: var(--acu-radius-md);
  background: var(--acu-bg-0);
  color: var(--acu-text-1);
  cursor: pointer;
}
.check-row.is-selected {
  border-color: var(--acu-accent);
  background: color-mix(in srgb, var(--acu-accent) 7%, var(--acu-bg-1));
}
.check-row input[type='checkbox'] {
  width: 22px;
  height: 22px;
  flex: 0 0 22px;
}
.check-row__body {
  flex: 1 1 auto;
  display: flex;
  flex-direction: column;
  min-width: 0;
}
.preset-row {
  justify-content: space-between;
  text-align: left;
  font-size: var(--acu-font-base);
}
.preset-row > span:first-child {
  display: flex;
  flex-direction: column;
}
.link-btn {
  min-width: 44px;
  min-height: 44px;
  padding: 0 10px;
  border: 0;
  border-radius: var(--acu-radius-sm);
  background: transparent;
  color: var(--acu-accent);
  font-size: var(--acu-font-base);
  font-weight: 600;
  cursor: pointer;
}
.action-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
}
.quick-form {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: var(--acu-font-base);
  font-weight: 600;
}
.field input {
  min-height: 44px;
  padding: 0 12px;
  border: 1px solid var(--acu-border-2);
  border-radius: var(--acu-radius-sm);
  background: var(--acu-bg-0);
  color: var(--acu-text-1);
  font-size: var(--acu-font-base);
}
.progress-line {
  margin: 0;
  font-size: var(--acu-font-base);
  color: var(--acu-accent);
}
.table-scroll {
  overflow-x: auto;
}
.mini-table {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--acu-font-secondary);
}
.mini-table th,
.mini-table td {
  padding: 8px 10px;
  border-bottom: 1px solid var(--acu-border);
  text-align: left;
  max-width: 240px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mini-table th {
  color: var(--acu-text-2);
  font-weight: 600;
}
.wave-item {
  padding: 12px;
  border: 1px solid var(--acu-border);
  border-radius: var(--acu-radius-md);
  background: var(--acu-bg-0);
}
.advanced-strip {
  display: flex;
  flex-wrap: wrap;
  gap: 16px;
  padding: 10px 14px;
  border: 1px dashed var(--acu-border-2);
  border-radius: var(--acu-radius-md);
  font-size: var(--acu-font-secondary);
  color: var(--acu-text-2);
}
</style>

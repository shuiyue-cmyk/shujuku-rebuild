<template>
  <UbPage :sections="sections" @before-jump="onBeforeJump">
    <ApiPresetEditor ref="apiEditorRef" id-prefix="basic-api" mode="compact" />

    <UbSection id="basic-update" title="自动填表" icon="fa-solid fa-arrows-rotate">
      <div class="ub-basic__bar">
        <div class="ub-basic__info">
          <strong class="ub-basic__value">{{ formFill.cadenceSummary.value }}</strong>
          <span class="ub-basic__meta">填表模型：{{ fillModelSummary }}</span>
        </div>
        <UbButton size="sm" :variant="updateOpen ? 'ghost' : 'primary'" @click="updateOpen = !updateOpen">
          {{ updateOpen ? '收起' : '调整' }}
        </UbButton>
      </div>
      <div v-if="updateOpen" class="ub-basic__panel">
        <UpdateSettingsSection :show-advanced="false" embedded />
      </div>
    </UbSection>

    <UbSection id="basic-table" title="表格模板" icon="fa-solid fa-table-cells">
      <div class="ub-basic__bar">
        <div class="ub-basic__info">
          <strong class="ub-basic__value">{{ templates.selectedChatPresetLabel.value }}</strong>
          <span class="ub-basic__meta">{{ templates.isChatOverridden.value ? '当前聊天独立生效' : '跟随全局默认' }}</span>
        </div>
        <UbButton size="sm" :variant="tableOpen ? 'ghost' : 'primary'" @click="tableOpen = !tableOpen">
          {{ tableOpen ? '收起' : '更换' }}
        </UbButton>
      </div>
      <div v-if="tableOpen" class="ub-basic__panel">
        <TableTemplateSection embedded />
      </div>
    </UbSection>

    <UbSection id="basic-plot" title="剧情推进" icon="fa-solid fa-route">
      <div class="ub-basic__bar">
        <div class="ub-basic__info">
          <strong class="ub-basic__value">{{ plotSummaryTitle }}</strong>
          <span class="ub-basic__meta">{{ plotSummaryMeta }}</span>
        </div>
        <UbButton
          size="sm"
          :variant="plotOpen ? 'ghost' : (plotPausedByRecall ? 'soft' : 'primary')"
          @click="plotOpen = !plotOpen"
        >
          {{ plotOpen ? '收起' : (plotPausedByRecall ? '查看原因' : '调整') }}
        </UbButton>
      </div>
      <div v-if="plotOpen" class="ub-basic__panel">
        <div v-if="plotPausedByRecall" class="ub-basic__paused">
          <UbCallout kind="warning">
            纪要召回正在单独运行，剧情推进已暂停。你可以前往高手模式的「纪要召回」调整用法，或将其切换为替换剧情任务。
          </UbCallout>
          <UbButton variant="primary" icon="fa-solid fa-ranking-star" @click="switchToExpertPage('decision-recall', '纪要召回')">
            切换到高手模式，查看纪要召回
          </UbButton>
        </div>
        <PlotPresetSection v-else embedded />
      </div>
    </UbSection>
  </UbPage>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useApiPresetSelectOptions } from '../../presentation-v2/composables/useApiPresetSelectOptions';
import { watchChatChanged_ACU } from '../../presentation-v2/composables/useChatChangedListener';
import { useFormFillSettings } from '../../presentation-v2/composables/useFormFillSettings';
import { useTableTemplatePresets } from '../../presentation-v2/composables/useTableTemplatePresets';
import { canLeaveCurrentPage } from '../../presentation-v2/composables/useUiCloseGuard';
import { basicConfigCopy } from '../../presentation-v2/copy/basic-config-copy';
import { FEATURE_FLAG_PLOT_PAUSED } from '../../presentation-v2/router/page-registry';
import { useDialogStore } from '../../presentation-v2/stores/dialog-store';
import { usePlotPresetStore } from '../../presentation-v2/stores/plot-preset-store';
import { useRouterStore } from '../../presentation-v2/stores/router-store';
import { useUiModeStore } from '../../presentation-v2/stores/ui-mode-store';
import ApiPresetEditor from '../parts/ApiPresetEditor.vue';
import PlotPresetSection from '../parts/PlotPresetSection.vue';
import TableTemplateSection from '../parts/TableTemplateSection.vue';
import UpdateSettingsSection from '../parts/UpdateSettingsSection.vue';
import UbButton from '../ui/UbButton.vue';
import UbCallout from '../ui/UbCallout.vue';
import UbPage from '../ui/UbPage.vue';
import UbSection from '../ui/UbSection.vue';

const apiEditorRef = ref<InstanceType<typeof ApiPresetEditor> | null>(null);
const updateOpen = ref(false);
const tableOpen = ref(false);
const plotOpen = ref(false);

const formFill = useFormFillSettings();
const templates = useTableTemplatePresets();
const plotStore = usePlotPresetStore();
const router = useRouterStore();
const uiMode = useUiModeStore();
const dialogStore = useDialogStore();
const { apiStore, followActiveApiLabel } = useApiPresetSelectOptions();

const sections = [
  { id: 'basic-api-preset', label: basicConfigCopy.nav.api },
  { id: 'basic-update', label: basicConfigCopy.nav.update },
  { id: 'basic-table', label: basicConfigCopy.nav.table },
  { id: 'basic-plot', label: basicConfigCopy.nav.plot },
];

const fillModelSummary = computed(() =>
  formFill.tableApiPreset.value || followActiveApiLabel.value,
);

const plotPausedByRecall = computed(() => router.featureGates[FEATURE_FLAG_PLOT_PAUSED] === true);

const plotSummaryTitle = computed(() => {
  const name = plotStore.activePresetName || '默认预设';
  if (plotPausedByRecall.value) return `${name} · 已暂停`;
  return plotStore.enabled ? name : `${name} · 已关闭`;
});

const plotSummaryMeta = computed(() => {
  if (plotPausedByRecall.value) return '纪要召回正在单独运行';
  if (!plotStore.enabled) return '当前未开启剧情推进';
  return plotStore.isChatOverridden ? '当前聊天独立预设' : '跟随全局默认';
});

function onBeforeJump(id: string): void {
  if (id.startsWith('basic-api')) apiEditorRef.value?.revealSection(id);
  else if (id === 'basic-update') updateOpen.value = true;
  else if (id === 'basic-table') tableOpen.value = true;
  else if (id === 'basic-plot') plotOpen.value = true;
}

async function switchToExpertPage(pageId: string, pageLabel: string): Promise<void> {
  const confirmed = await dialogStore.confirm({
    title: '切换到高手模式',
    message: `需要切换到高手模式才能查看「${pageLabel}」。确认后将先检查未保存修改，再进入该页面。`,
    confirmLabel: `切换并查看${pageLabel}`,
  });
  if (!confirmed) return;
  if (!(await canLeaveCurrentPage())) return;
  uiMode.setMode('advanced');
  router.syncFeatureGatesFromSettings();
  router.setActivePage(pageId);
}

function refreshAll(): void {
  apiStore.refreshFromSettings();
  formFill.refresh();
  templates.refresh();
  plotStore.refreshFromSettings();
  router.syncFeatureGatesFromSettings();
}

onMounted(refreshAll);
watchChatChanged_ACU(refreshAll);
</script>

<style scoped>
.ub-basic__bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--ub-s3);
  padding: var(--ub-s4);
}

.ub-basic__info {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.ub-basic__value {
  color: var(--ub-text);
  font-size: var(--ub-fs-md);
  font-weight: 700;
}

.ub-basic__meta {
  color: var(--ub-text-3);
  font-size: var(--ub-fs-xs);
}

.ub-basic__panel {
  border-top: 1px solid var(--ub-line-soft);
}

.ub-basic__paused {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--ub-s3);
  padding: var(--ub-s4);
}
</style>


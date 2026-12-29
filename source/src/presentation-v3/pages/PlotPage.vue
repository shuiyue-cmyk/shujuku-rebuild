<template>
  <UbPage :sections="sections" @before-jump="onBeforeJump">
    <UbCallout v-if="paused" kind="warning">
      {{ decisionRecallStore.engineLabel }}正在「单独召回」，剧情推进已暂停。
      到纪要召回页把用法换成「替换剧情推进的任务」，或在仪表盘关掉纪要召回，即可恢复。
      <UbButton size="sm" icon="fa-solid fa-ranking-star" @click="routerStore.setActivePage('decision-recall')">去纪要召回页</UbButton>
    </UbCallout>
    <div class="ub-plot__body" :class="{ 'is-paused': paused }" :inert="paused || undefined">
      <PlotPresetSection id="plot-preset" />
    </div>

    <UbSection
      v-if="decisionRecallStore.taskModeActive"
      id="plot-decision-recall"
      :title="decisionRecallStore.engineLabel"
      description="在「纪要召回」页选择引擎和召回条数。"
      icon="fa-solid fa-ranking-star"
    >
      <UbRow
        :label="`由${decisionRecallStore.engineLabel}执行 recall 任务`"
        hint="只接管「标签摘取」仅为 recall 且无其他写入标签的任务。任务名称和任务数量不限，其他任务继续调用原模型。"
      >
        <UbSwitch
          :model-value="decisionRecallStore.settings.replacePlotRecallTasks"
          :aria-label="`由${decisionRecallStore.engineLabel}执行 recall 任务`"
          @update:model-value="decisionRecallStore.patch({ replacePlotRecallTasks: $event })"
        />
      </UbRow>
      <UbCallout v-if="decisionRecallStore.settings.replacePlotRecallTasks" :kind="decisionRecallStore.replaceStatus.kind">
        {{ decisionRecallStore.replaceStatus.text }}
      </UbCallout>
    </UbSection>

    <UbDisclosure
      id="plot-experience"
      label="发送体验"
      :meta="plotPresetStore.pendingDisguiseEnabled ? '伪装发送楼层：开启' : '伪装发送楼层：关闭'"
      :expanded="experienceOpen"
      @toggle="experienceOpen = !experienceOpen"
    >
      <UbRow
        label="伪装发送楼层"
        hint="开启后，剧情推进或纪要召回等待期间在聊天区显示伪装的用户楼层与“思考中”楼层，并拦截重复发送；关闭则消息停在输入框直到规划完成。剧情推进暂停时这一项照样生效。"
      >
        <UbSwitch
          :model-value="plotPresetStore.pendingDisguiseEnabled"
          aria-label="等待期间显示伪装发送楼层"
          @update:model-value="plotPresetStore.setPendingDisguiseEnabled($event)"
        />
      </UbRow>
    </UbDisclosure>

    <div class="ub-plot__body" :class="{ 'is-paused': paused }" :inert="paused || undefined">
      <UbSection
        id="plot-worldbook"
        :title="plotCopy.panels.worldbook.title"
        :description="plotCopy.panels.worldbook.description"
        icon="fa-solid fa-book"
        padded
      >
        <UbCallout v-if="decisionRecallReplacing" kind="info">由{{ decisionRecallStore.engineLabel }}执行的任务不读这里选的世界书；其余任务照常使用。</UbCallout>
        <WorldbookSourcePicker
          :source="plotWorldbook.source.value"
          :selected-names="plotWorldbook.manualSelection.value"
          :names="worldbook.names.value"
          :status="worldbook.status.value"
          :error="worldbook.error.value"
          @update:source="onWorldbookSourceChange($event as WorldbookSource)"
          @toggle-book="onManualWorldbookToggle"
        />
        <p class="ub-plot__current">目前已选：<strong>{{ currentWorldbookLabel }}</strong></p>
        <WorldbookEntries
          id-prefix="plot"
          :groups="wbEntries.groups.value"
          :filter="entryFilter"
          :loading="wbEntries.status.value === 'loading'"
          :status="wbEntries.status.value"
          :error="wbEntries.error.value"
          :empty-text="entryEmptyText"
          @update:filter="entryFilter = $event"
          @select-all="wbEntries.selectAll($event)"
          @deselect-all="wbEntries.deselectAll($event)"
          @toggle="(bookName, uid, checked) => wbEntries.toggleEntry(bookName, uid, checked)"
          @toggle-group="wbEntries.toggleGroupExpanded($event)"
        />
      </UbSection>
    </div>
  </UbPage>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { watchChatChanged_ACU } from '../../presentation-v2/composables/useChatChangedListener';
import { usePlotWorldbookConfig } from '../../presentation-v2/composables/usePlotWorldbookConfig';
import { usePlotWorldbookEntries } from '../../presentation-v2/composables/usePlotWorldbookEntries';
import { useWorldbookSelector } from '../../presentation-v2/composables/useWorldbookSelector';
import { plotCopy } from '../../presentation-v2/copy/plot-copy';
import { usePlotPresetStore } from '../../presentation-v2/stores/plot-preset-store';
import { useRouterStore } from '../../presentation-v2/stores/router-store';
import { useDecisionRecallStore } from '../../presentation-v2/stores/decision-recall-store';
import { FEATURE_FLAG_PLOT_PAUSED } from '../../presentation-v2/router/page-registry';
import PlotPresetSection from '../parts/PlotPresetSection.vue';
import WorldbookEntries from '../parts/WorldbookEntries.vue';
import WorldbookSourcePicker from '../parts/WorldbookSourcePicker.vue';
import UbButton from '../ui/UbButton.vue';
import UbCallout from '../ui/UbCallout.vue';
import UbDisclosure from '../ui/UbDisclosure.vue';
import UbPage from '../ui/UbPage.vue';
import UbRow from '../ui/UbRow.vue';
import UbSection from '../ui/UbSection.vue';
import UbSwitch from '../ui/UbSwitch.vue';

type WorldbookSource = 'character' | 'manual';

const plotPresetStore = usePlotPresetStore();
const routerStore = useRouterStore();
const decisionRecallStore = useDecisionRecallStore();
/** 决策召回「单独召回」生效中：剧情推进暂停，整页灰掉不可编辑。 */
const paused = computed(() => routerStore.featureGates[FEATURE_FLAG_PLOT_PAUSED] === true);
/** 确实有任务交给决策召回：提醒这里选的世界书不用于这些任务。 */
const decisionRecallReplacing = computed(() => decisionRecallStore.replacingPlotTasks
  && decisionRecallStore.plotTaskStatus.matchedTaskNames.length > 0);
const worldbook = useWorldbookSelector();
const plotWorldbook = usePlotWorldbookConfig();
const wbEntries = usePlotWorldbookEntries();
const entryFilter = ref('');
const entryEmptyText = ref(plotCopy.worldbook.emptyDefault);
const experienceOpen = ref(false);

function onBeforeJump(id: string): void {
  if (id === 'plot-experience') experienceOpen.value = true;
}

const sections = computed(() => [
  { id: 'plot-preset', label: '预设' },
  ...(decisionRecallStore.taskModeActive ? [{ id: 'plot-decision-recall', label: decisionRecallStore.engineLabel }] : []),
  { id: 'plot-experience', label: '发送体验' },
  { id: 'plot-worldbook', label: '世界书' },
]);

const currentWorldbookLabel = computed(() => {
  if (plotWorldbook.source.value === 'character') {
    return worldbook.charPrimary.value ? `角色卡所有世界书 · 主册 ${worldbook.charPrimary.value}` : '角色卡所有世界书';
  }
  const names = plotWorldbook.manualSelection.value;
  return names.length ? names.join('、') : '（未选择）';
});

function resolveEntryEmptyText(names: string[]): string {
  if (plotWorldbook.source.value === 'character' && names.length === 0) return plotCopy.worldbook.emptyCharacter;
  if (plotWorldbook.source.value === 'manual' && plotWorldbook.manualSelection.value.length === 0) return plotCopy.worldbook.emptyManual;
  return plotCopy.worldbook.emptyDefault;
}

let entriesRefreshSeq = 0;
async function refreshWorldbookEntries(): Promise<void> {
  // 快速切换来源/勾选世界书时，晚到的旧解析结果不得覆盖新列表
  const seq = ++entriesRefreshSeq;
  let names: string[];
  try {
    names = await plotWorldbook.resolveBookNames();
  } catch {
    if (seq === entriesRefreshSeq) wbEntries.reportLoadFailure();
    return;
  }
  if (seq !== entriesRefreshSeq) return;
  entryEmptyText.value = resolveEntryEmptyText(names);
  await wbEntries.loadEntries(names);
}

function onWorldbookSourceChange(value: WorldbookSource): void {
  plotWorldbook.setSource(value);
  void refreshWorldbookEntries();
}

function onManualWorldbookToggle(name: string, checked: boolean): void {
  plotWorldbook.toggleManualBook(name, checked);
  void refreshWorldbookEntries();
}

async function refreshAll(): Promise<void> {
  plotPresetStore.refreshFromSettings();
  decisionRecallStore.refreshFromSettings();
  plotWorldbook.refreshFromSettings();
  await worldbook.refresh();
  await refreshWorldbookEntries();
}

onMounted(() => void refreshAll());
// 换预设或保存预设后，重新匹配交给决策召回的任务
watch(() => [plotPresetStore.activePresetName, plotPresetStore.presets], () => decisionRecallStore.refreshFromSettings());
watchChatChanged_ACU(() => void refreshAll());
</script>

<style scoped>
.ub-plot__body {
  display: contents;
}

.ub-plot__body.is-paused {
  display: block;
  opacity: 0.45;
  filter: grayscale(1);
  pointer-events: none;
  user-select: none;
}

.ub-plot__current {
  color: var(--ub-text-3);
  font-size: var(--ub-fs-xs);
  overflow-wrap: anywhere;
}

.ub-plot__current strong {
  color: var(--ub-text);
}
</style>

<template>
  <component :is="embedded ? 'div' : UbSection" v-bind="sectionProps">
    <div v-if="!embedded" class="ub-upd__summary">
      <span>{{ settings.cadenceSummary.value }}</span>
      <span>填表模型：{{ fillModelLabel }}</span>
    </div>
    <div v-if="streamingBlocksNativeTools" class="ub-upd__notice">
      <UbCallout kind="warning">流式输出已开，原生工具提交暂不可用。</UbCallout>
    </div>
    <UbRow label="填表 API 预设" hint="默认使用当前 API；选择后只影响填表。" :flagged="tableFillStale">
      <UbSelect
        :options="tableApiPresetOptions"
        :model-value="settings.tableApiPreset.value"
        :placeholder="followActiveApiLabel"
        aria-label="填表 API 预设"
        @update:model-value="setTableApiPreset"
      />
    </UbRow>
    <UbRow label="自动填表间隔" hint="累计到所选数量的可更新 AI 回复后，自动填表一次。">
      <UbSelect
        :options="updateEveryOptions"
        :model-value="settings.selectedUpdateInterval.value"
        :placeholder="customIntervalPlaceholder"
        aria-label="自动填表间隔"
        @update:model-value="applyUpdateEvery"
      />
    </UbRow>
    <UbRow :label="skipLatestLayerLabel" :hint="skipLatestLayerHint">
      <UbSwitch :model-value="skipLatestLayer" aria-label="最新层不填表" @update:model-value="setSkipLatestLayer" />
    </UbRow>

    <template v-if="showAdvanced">
      <UbDisclosure
        label="触发条件"
        :meta="settings.triggerSummary.value"
        :badge="settings.isTriggerCustomized.value ? '自定义' : '默认'"
        :badge-variant="settings.isTriggerCustomized.value ? 'accent' : 'neutral'"
        :expanded="triggerExpanded"
        flush
        @toggle="triggerExpanded = !triggerExpanded"
      >
        <UbRow v-for="field in triggerFields" :key="field.key" :label="field.label" :hint="field.hint">
          <UbInput
            type="number"
            :min="field.min"
            :step="field.step"
            :model-value="field.value"
            :aria-label="field.label"
            @change="settings.setNumber(field.key, $event)"
          />
        </UbRow>
      </UbDisclosure>

      <UbDisclosure
        label="批处理与重试"
        :meta="settings.batchRetrySummary.value"
        :badge="settings.isBatchRetryCustomized.value ? '自定义' : '默认'"
        :badge-variant="settings.isBatchRetryCustomized.value ? 'accent' : 'neutral'"
        :expanded="batchRetryExpanded"
        flush
        @toggle="batchRetryExpanded = !batchRetryExpanded"
      >
        <UbRow v-for="field in batchRetryFields" :key="field.key" :label="field.label" :hint="field.hint">
          <UbInput
            type="number"
            :min="field.min"
            :step="field.step"
            :model-value="field.value"
            :aria-label="field.label"
            @change="settings.setNumber(field.key, $event)"
          />
        </UbRow>
      </UbDisclosure>

      <UbDisclosure
        label="提交方式"
        :meta="submitModeSummary"
        :expanded="submitExpanded"
        flush
        @toggle="submitExpanded = !submitExpanded"
      >
        <UbRow
          label="原生工具提交"
          :hint="nativeToolsHint"
        >
          <UbSwitch
            :model-value="settings.nativeToolsEnabled.value"
            :disabled="settings.nativeToolsDisabled.value"
            aria-label="填表时调用 table_sql 原生工具"
            @update:model-value="settings.setNativeToolsEnabled($event)"
          />
        </UbRow>
      </UbDisclosure>
    </template>
    <UbRow
      v-else
      label="原生工具提交"
      :hint="nativeToolsHint"
    >
      <UbSwitch
        :model-value="settings.nativeToolsEnabled.value"
        :disabled="settings.nativeToolsDisabled.value"
        aria-label="填表时调用 table_sql 原生工具"
        @update:model-value="settings.setNativeToolsEnabled($event)"
      />
    </UbRow>
  </component>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useApiPresetSelectOptions } from '../../presentation-v2/composables/useApiPresetSelectOptions';
import { useApiPresetStaleness } from '../../presentation-v2/composables/useApiPresetStaleness';
import { watchChatChanged_ACU } from '../../presentation-v2/composables/useChatChangedListener';
import {
  FORM_FILL_INTERVAL_OPTIONS,
  useFormFillSettings,
  type NumberSettingKey,
} from '../../presentation-v2/composables/useFormFillSettings';
import { formFillCopy } from '../../presentation-v2/copy/form-fill-copy';
import { useDialogStore } from '../../presentation-v2/stores/dialog-store';
import UbCallout from '../ui/UbCallout.vue';
import UbDisclosure from '../ui/UbDisclosure.vue';
import UbInput from '../ui/UbInput.vue';
import UbRow from '../ui/UbRow.vue';
import UbSection from '../ui/UbSection.vue';
import UbSelect, { type UbSelectOption } from '../ui/UbSelect.vue';
import UbSwitch from '../ui/UbSwitch.vue';

const props = withDefaults(defineProps<{ id?: string; showAdvanced?: boolean; embedded?: boolean }>(), {
  id: undefined,
  showAdvanced: true,
  embedded: false,
});

const settings = useFormFillSettings();
const dialogStore = useDialogStore();
const { apiStore, followActiveApiLabel, apiPresetSelectOptions: tableApiPresetOptions } = useApiPresetSelectOptions();
// 防呆：API 预设在别处被改过时这一行标黄，手动重选一次即确认
const { isStale: tableFillStale, markConfirmed: markTableFillConfirmed } = useApiPresetStaleness('table-fill');

const triggerExpanded = ref(false);
const batchRetryExpanded = ref(false);
const submitExpanded = ref(false);

const sectionProps = computed(() => (props.embedded
  ? {}
  : {
      id: props.id,
      title: formFillCopy.panels.update.title,
      description: formFillCopy.panels.update.description,
      icon: 'fa-solid fa-arrows-rotate',
    }));

const updateEveryOptions: UbSelectOption[] = [...FORM_FILL_INTERVAL_OPTIONS];

const TRIGGER_KEYS = new Set<NumberSettingKey>([
  'autoUpdateThreshold',
  'autoUpdateFrequency',
  'skipUpdateFloors',
  'autoUpdateTokenThreshold',
]);

const BATCH_RETRY_KEYS = new Set<NumberSettingKey>([
  'updateBatchSize',
  'maxConcurrentGroups',
  'tableMaxRetries',
  'tableFillMinResponseLength',
]);

const triggerFields = computed(() => settings.numberFields.value.filter(field => TRIGGER_KEYS.has(field.key)));
const batchRetryFields = computed(() => settings.numberFields.value.filter(field => BATCH_RETRY_KEYS.has(field.key)));

function numberValue(key: NumberSettingKey): number {
  return settings.numberFields.value.find(field => field.key === key)?.value ?? 0;
}

const fillModelLabel = computed(() => settings.tableApiPreset.value || followActiveApiLabel.value);
const customIntervalPlaceholder = computed(() => {
  if (settings.selectedUpdateInterval.value !== 'custom') return '选择更新间隔';
  return `自定义（每 ${numberValue('autoUpdateFrequency')} 层）`;
});

const isCustomSkip = computed(() => numberValue('skipUpdateFloors') > 1);
const skipLatestLayer = computed(() => numberValue('skipUpdateFloors') >= 1);
const skipLatestLayerLabel = computed(() => (isCustomSkip.value ? `最新层不填表（跳过最新 ${numberValue('skipUpdateFloors')} 层）` : '最新层不填表'));
const skipLatestLayerHint = computed(() => {
  const skip = numberValue('skipUpdateFloors');
  if (skip > 1) {
    return `当前设置为跳过最新 ${skip} 层；关闭会改为不跳过，开启会改为只跳过最新 1 层。`;
  }
  return '开启后，最新一条 AI 回复先不写入表格，等下一层出现后再处理；经常重 roll 最新楼层时建议开启。';
});

const streamingBlocksNativeTools = computed(() =>
  settings.isEffectiveStreamingEnabled.value && settings.nativeToolsEnabled.value,
);

const submitModeSummary = computed(() => {
  if (streamingBlocksNativeTools.value) return '流式输出已开，原生工具暂不可用';
  if (settings.nativeToolsLockedReason.value) return '提示词已自定义';
  return settings.nativeToolsEnabled.value ? '原生工具提交' : '标准文本提交';
});

const nativeToolsHint = computed(() => {
  if (settings.nativeToolsLockedReason.value) return settings.nativeToolsLockedReason.value;
  if (settings.isEffectiveStreamingEnabled.value) {
    return '流式输出已开，原生工具提交暂不可用；关闭当前填表预设的流式输出后才会生效。';
  }
  return '模型可分批提交，收到回执后只补遗漏，调用结束工具后统一保存。整批无需修改时可直接结束。仅非流式请求生效。';
});

function setTableApiPreset(value: string): void {
  settings.setTableApiPreset(value);
  markTableFillConfirmed();
}

async function applyUpdateEvery(value: string): Promise<void> {
  const interval = Number(value);
  if (!Number.isFinite(interval) || interval < 1) return;
  if (settings.selectedUpdateInterval.value === 'custom') {
    const changes = settings.describeIntervalSwitchChanges(interval);
    if (changes.length) {
      const detail = changes.map(item => `· ${item.label}：${item.before} → ${item.after}`).join('\n');
      const confirmed = await dialogStore.confirm({
        title: '切换自动填表档位',
        message: `当前使用的是自定义频率。切换到「每 ${interval} 层」将联动调整以下 3 项参数：\n\n${detail}\n\n跳过最新回复数、最大并发更新组数和填表最大重试将保持原值不变。`,
        confirmLabel: '确认切换',
        cancelLabel: '取消',
      });
      if (!confirmed) return;
    }
  }
  settings.applyUpdateInterval(interval);
}

function setSkipLatestLayer(value: boolean): void {
  settings.setNumber('skipUpdateFloors', value ? 1 : 0);
}

function refreshAll(): void {
  settings.refresh();
  apiStore.refreshFromSettings();
}

onMounted(refreshAll);
watchChatChanged_ACU(refreshAll);
</script>

<style scoped>
.ub-upd__summary {
  display: flex;
  flex-wrap: wrap;
  gap: var(--ub-s2) var(--ub-s4);
  padding: var(--ub-s3) var(--ub-s4);
  border-bottom: 1px solid var(--ub-line-soft);
  background: var(--ub-sunken);
  color: var(--ub-text-2);
  font-size: var(--ub-fs-xs);
  font-weight: 600;
}

.ub-upd__notice {
  padding: var(--ub-s3) var(--ub-s4) 0;
}
</style>

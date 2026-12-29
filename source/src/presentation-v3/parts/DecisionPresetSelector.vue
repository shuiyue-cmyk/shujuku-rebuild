<template>
  <div class="ub-dp-select">
    <UbRow :label="label" :hint="effectiveHint">
      <div class="ub-dp-select__controls">
        <UbSelect
          :options="options"
          :model-value="modelValue"
          :aria-label="label"
          @update:model-value="emit('update:modelValue', $event)"
        />
        <UbButton size="sm" icon="fa-solid fa-gear" @click="goManagePresets">
          {{ hasPresets ? '管理预设' : '去 API 页新建' }}
        </UbButton>
      </div>
    </UbRow>
    <p v-if="resolved.status === 'ok'" class="ub-dp-select__summary">
      当前连接：<strong>{{ resolved.label }}</strong> · {{ resolved.model }}
    </p>
    <UbCallout v-else-if="showWarning" kind="warning">
      {{ warningText }}
    </UbCallout>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick } from 'vue';
import { useApiPresetStore } from '../../presentation-v2/stores/api-preset-store';
import { useRouterStore } from '../../presentation-v2/stores/router-store';
import { useUiModeStore } from '../../presentation-v2/stores/ui-mode-store';
import {
  formatDecisionPresetSummary_ACU,
  resolveDecisionPresetForFeature_ACU,
  type DecisionPresetFeatureKey_ACU,
} from '../../service/settings/decision-api-preset-service';
import UbButton from '../ui/UbButton.vue';
import UbCallout from '../ui/UbCallout.vue';
import UbRow from '../ui/UbRow.vue';
import UbSelect, { type UbSelectOption } from '../ui/UbSelect.vue';

const props = withDefaults(defineProps<{
  feature: DecisionPresetFeatureKey_ACU;
  modelValue: string;
  label?: string;
  hint?: string;
  unavailableSuffix?: string;
  showWarning?: boolean;
}>(), {
  label: '决策模型预设',
  hint: '从 API 页已保存的「决策模型」预设中选择；多个功能可共用同一个预设，也可分别绑定。',
  unavailableSuffix: '',
  showWarning: true,
});

const emit = defineEmits<{
  (e: 'update:modelValue', value: string): void;
}>();

const apiStore = useApiPresetStore();
const routerStore = useRouterStore();
const uiModeStore = useUiModeStore();

const hasPresets = computed(() => apiStore.decisionPresets.length > 0);

const options = computed<UbSelectOption[]>(() => {
  const list: UbSelectOption[] = [
    { value: '', label: '未选择' },
    ...apiStore.decisionPresets.map(preset => ({
      value: preset.id,
      label: `${preset.name}（${formatDecisionPresetSummary_ACU(preset)}）`,
    })),
  ];
  if (props.modelValue && !apiStore.decisionPresets.some(item => item.id === props.modelValue)) {
    list.push({ value: props.modelValue, label: '已失效的预设引用' });
  }
  return list;
});

const resolved = computed(() => {
  // 依赖 apiStore.decisionPresets 触发响应式重算。
  void apiStore.decisionPresets;
  return resolveDecisionPresetForFeature_ACU(props.feature, props.modelValue);
});

const effectiveHint = computed(() =>
  hasPresets.value
    ? props.hint
    : '还没有保存的决策模型预设。请前往 API 页新建预设并勾选「决策模型」。',
);

const warningText = computed(() => {
  const base = !hasPresets.value && resolved.value.status === 'unselected'
    ? '还没有可用的决策模型预设，请先去 API 页新建并勾选「决策模型」。'
    : resolved.value.message;
  return props.unavailableSuffix ? `${base}${props.unavailableSuffix}` : base;
});

async function goManagePresets(): Promise<void> {
  if (uiModeStore.isBasicMode) {
    routerStore.setActivePage('basic');
    await nextTick();
    document.getElementById('basic-api-preset')?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    return;
  }
  routerStore.setActivePage('api');
}
</script>

<style scoped>
.ub-dp-select {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s2);
}

.ub-dp-select__controls {
  display: flex;
  align-items: center;
  gap: var(--ub-s2);
  width: 100%;
  min-width: 0;
}

.ub-dp-select__controls > :first-child {
  flex: 1 1 auto;
  min-width: 0;
}

.ub-dp-select__summary {
  margin: 0;
  padding: 0 var(--ub-s4) var(--ub-s2);
  color: var(--ub-text-3);
  font-size: var(--ub-fs-xs);
  overflow-wrap: anywhere;
}

.ub-dp-select__summary strong {
  color: var(--ub-text);
}
</style>

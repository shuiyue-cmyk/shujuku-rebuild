<template>
  <div class="ub-row" :class="{ 'ub-row--stack': stack, 'ub-row--flag': flagged }" :data-ub-row="label">
    <div v-if="label || $slots.label || visibleHint || $slots.hint" class="ub-row__text">
      <div v-if="label || $slots.label" class="ub-row__label">
        <slot name="label">{{ label }}</slot>
      </div>
      <div v-if="visibleHint || $slots.hint" class="ub-row__hint">
        <slot name="hint">{{ visibleHint }}</slot>
      </div>
    </div>
    <div v-if="$slots.default" class="ub-row__control">
      <slot />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, inject } from 'vue';
import { showHelpKey } from '../composables/display-help';

/**
 * 设置行：左侧标题＋说明，右侧控件；stack 时控件换到下方占满整行（长输入框、多行文本）。
 * flagged 用于"需要用户再确认一次"的高亮（如 API 预设被别处修改后的防呆提示）。
 */
const props = withDefaults(defineProps<{
  label?: string;
  hint?: string;
  /** 状态与风险提示始终可见，动态内容也可用 hint 插槽。 */
  notice?: string;
  stack?: boolean;
  flagged?: boolean;
}>(), {
  label: undefined,
  hint: undefined,
  stack: false,
  flagged: false,
});

const showHelp = inject(showHelpKey, null);
const visibleHint = computed(() => props.notice || (props.flagged ? '预设已变更，请确认。' : showHelp?.value ? props.hint : ''));
</script>

<style scoped>
.ub-row {
  display: flex;
  align-items: center;
  gap: var(--ub-s3) var(--ub-s4);
  min-width: 0;
  padding: var(--ub-s3) var(--ub-s4);
}

.ub-row + .ub-row {
  border-top: 1px solid var(--ub-line-soft);
}

.ub-row--stack {
  flex-direction: column;
  align-items: stretch;
}

.ub-row--flag {
  background: var(--ub-warn-soft);
  box-shadow: inset 3px 0 0 var(--ub-warn);
}

.ub-row__text {
  flex: 1 1 auto;
  min-width: 0;
}

.ub-row__label {
  color: var(--ub-text);
  font-size: var(--ub-fs-md);
  font-weight: 600;
  line-height: 1.35;
}

.ub-row__hint {
  margin-top: var(--ub-s1);
  color: var(--ub-text-2);
  font-size: var(--ub-fs-sm);
  overflow-wrap: anywhere;
  line-height: 1.55;
}

.ub-row__control {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: var(--ub-s2);
  /* 控件区不随长说明按比例收缩（否则说明越长按钮越窄、只剩图标）；宽度上限交给 max-width */
  flex: 0 0 auto;
  min-width: 0;
  max-width: 62%;
}

.ub-row--stack .ub-row__control {
  justify-content: stretch;
  max-width: none;
  width: 100%;
}

.ub-row--stack .ub-row__control > :deep(*) {
  flex: 1 1 auto;
  min-width: 0;
}

@media (max-width: 560px) {
  .ub-row:not(.ub-row--stack) .ub-row__control {
    max-width: 55%;
  }
}

@container ub-section (max-width: 30em) {
  .ub-row:has(> .ub-row__control > :is(.ub-seg, .ub-mselect, .ub-select)) {
    flex-direction: column;
    align-items: stretch;
  }

  .ub-row:not(.ub-row--stack) .ub-row__control:has(> :is(.ub-seg, .ub-mselect, .ub-select)) {
    max-width: 100%;
  }

  .ub-row__control > :deep(.ub-seg) {
    width: 100%;
  }
}
</style>

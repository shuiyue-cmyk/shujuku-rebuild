<template>
  <div class="ub-mselect" :class="{ 'is-disabled': disabled }">
    <button
      type="button"
      class="ub-mselect__trigger"
      :class="{ 'is-placeholder': selectedOptions.length === 0 }"
      :disabled="disabled"
      :aria-label="ariaLabel || title"
      :title="fullTitle"
      aria-haspopup="dialog"
      :aria-expanded="open ? 'true' : 'false'"
      @click="openPanel"
    >
      <span class="ub-mselect__value">{{ displayLabel }}</span>
      <i class="fa-solid fa-chevron-down ub-mselect__caret" aria-hidden="true"></i>
    </button>

    <Teleport defer to="#ub-portal">
      <div
        v-if="open"
        class="ub-mselect-layer"
        data-tt-mobile-surface="backdrop"
        @click.self="closePanel"
        @keydown.esc.prevent="closePanel"
      >
        <div class="ub-mselect-panel" role="dialog" aria-modal="true" :aria-label="title">
          <header class="ub-mselect-panel__head">
            <span class="ub-mselect-panel__title">{{ title }}</span>
            <UbIconButton icon="fa-solid fa-xmark" size="sm" title="关闭" @click="closePanel" />
          </header>
          <p v-if="hint" class="ub-mselect-panel__hint">{{ hint }}</p>
          <ul class="ub-mselect-panel__list" role="listbox" aria-multiselectable="true">
            <li
              role="option"
              class="ub-mselect-panel__item ub-mselect-panel__item--none"
              :class="{ 'is-active': selectedOptions.length === 0 }"
              :aria-selected="selectedOptions.length === 0 ? 'true' : 'false'"
              data-mselect-clear
              @click="clearAll"
            >
              <span class="ub-mselect-panel__radio" aria-hidden="true">
                <i v-if="selectedOptions.length === 0" class="fa-solid fa-check"></i>
              </span>
              <span class="ub-mselect-panel__label">{{ emptyLabel }}</span>
            </li>
            <li
              v-for="opt in options"
              :key="opt.value"
              role="option"
              class="ub-mselect-panel__item"
              :class="{ 'is-active': isSelected(opt.value) }"
              :aria-selected="isSelected(opt.value) ? 'true' : 'false'"
              :data-mselect-value="opt.value"
              @click="toggle(opt.value)"
            >
              <span class="ub-mselect-panel__box" :class="{ 'is-on': isSelected(opt.value) }" aria-hidden="true">
                <i class="fa-solid fa-check"></i>
              </span>
              <span class="ub-mselect-panel__label">{{ opt.label }}</span>
            </li>
          </ul>
          <footer class="ub-mselect-panel__foot">
            <span class="ub-mselect-panel__count">
              {{ selectedOptions.length === 0 ? emptyLabel : `已选 ${selectedOptions.length} 项` }}
            </span>
            <div class="ub-mselect-panel__actions">
              <UbButton variant="ghost" size="sm" @click="toggleSelectAll">
                {{ allSelected ? '清空' : '全选' }}
              </UbButton>
              <UbButton variant="primary" size="sm" @click="closePanel">完成</UbButton>
            </div>
          </footer>
        </div>
      </div>
    </Teleport>
  </div>
</template>

<script lang="ts">
export interface UbMultiSelectOption {
  value: string;
  label: string;
}
</script>

<script setup lang="ts">
/**
 * 多选下拉选择器：闭合态样式对齐 UbSelect（与「思考强度」同款），
 * 展开后经 Teleport 在门户层展示可多选面板，兼容桌面端与移动端。
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { getAcuHostWindow } from '../../presentation-v2/bootstrap/host-document';
import UbButton from './UbButton.vue';
import UbIconButton from './UbIconButton.vue';

const props = withDefaults(defineProps<{
  options: UbMultiSelectOption[];
  modelValue: string[];
  title?: string;
  hint?: string;
  emptyLabel?: string;
  allLabel?: string;
  ariaLabel?: string;
  disabled?: boolean;
}>(), {
  title: '选择项',
  hint: undefined,
  emptyLabel: '不附加',
  allLabel: '全部功能',
  ariaLabel: undefined,
  disabled: false,
});

const emit = defineEmits<{ (e: 'update:modelValue', value: string[]): void }>();

const open = ref(false);
// 本地镜像选中项：快速连点两项时，不等父组件异步回传新 props 也能累加，避免丢掉前一次点击
const localValues = ref<string[]>([...props.modelValue]);

watch(
  () => props.modelValue,
  next => {
    localValues.value = [...next];
  },
);

const selectedSet = computed(() => new Set(localValues.value));
const selectedOptions = computed(() => props.options.filter(opt => selectedSet.value.has(opt.value)));
const allSelected = computed(() => props.options.length > 0 && selectedOptions.value.length === props.options.length);

const displayLabel = computed(() => {
  const list = selectedOptions.value;
  if (list.length === 0) return props.emptyLabel;
  if (allSelected.value) return props.allLabel;
  if (list.length <= 2) return list.map(o => o.label).join('、');
  return `${list[0].label}、${list[1].label} 等 ${list.length} 项`;
});

const fullTitle = computed(() => {
  const list = selectedOptions.value;
  return list.length === 0 ? props.emptyLabel : list.map(o => o.label).join('、');
});

function isSelected(value: string): boolean {
  return selectedSet.value.has(value);
}

function commitValues(values: string[]): void {
  localValues.value = values;
  emit('update:modelValue', values);
}

function toggle(value: string): void {
  if (props.disabled) return;
  const next = new Set(localValues.value);
  if (next.has(value)) next.delete(value);
  else next.add(value);
  commitValues(props.options.filter(o => next.has(o.value)).map(o => o.value));
}

function clearAll(): void {
  if (props.disabled) return;
  if (localValues.value.length > 0) commitValues([]);
}

function toggleSelectAll(): void {
  if (props.disabled) return;
  commitValues(allSelected.value ? [] : props.options.map(o => o.value));
}

function openPanel(): void {
  if (!props.disabled) open.value = true;
}

function closePanel(): void {
  open.value = false;
}

function onGlobalKeydown(ev: KeyboardEvent): void {
  if (ev.key === 'Escape') closePanel();
}

let keydownWindow: Window | undefined;
watch(open, isOpen => {
  if (typeof window === 'undefined') return;
  keydownWindow?.removeEventListener('keydown', onGlobalKeydown);
  keydownWindow = isOpen ? getAcuHostWindow() : undefined;
  keydownWindow?.addEventListener('keydown', onGlobalKeydown);
});

onBeforeUnmount(() => {
  keydownWindow?.removeEventListener('keydown', onGlobalKeydown);
});
</script>

<style scoped>
.ub-mselect {
  position: relative;
  display: inline-flex;
  align-items: center;
  min-width: 0;
  width: 100%;
  max-width: 100%;
}

.ub-mselect__trigger {
  position: relative;
  display: inline-flex;
  align-items: center;
  width: 100%;
  min-width: min(100%, calc(var(--ub-u) * 140));
  max-width: 100%;
  height: var(--ub-control-h);
  padding: 0 calc(var(--ub-s3) * 2 + 10px) 0 var(--ub-s3);
  border: 1px solid var(--ub-line);
  border-radius: var(--ub-r-control);
  background: var(--ub-input-bg);
  color: var(--ub-text);
  font: inherit;
  font-size: var(--ub-fs-sm);
  text-align: left;
  cursor: pointer;
  outline: none;
  transition: border-color 0.14s ease, box-shadow 0.14s ease;
}

.ub-mselect__trigger:hover:not(:disabled) {
  border-color: var(--ub-line-strong);
}

.ub-mselect__trigger:focus-visible {
  border-color: var(--ub-accent);
  box-shadow: 0 0 0 3px var(--ub-accent-soft);
}

.ub-mselect__trigger.is-placeholder {
  color: var(--ub-text-3);
}

.ub-mselect__trigger:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.ub-mselect__value {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ub-mselect__caret {
  position: absolute;
  right: var(--ub-s3);
  color: var(--ub-text-3);
  font-size: var(--ub-fs-xs);
  pointer-events: none;
}

.ub-mselect-layer {
  position: fixed;
  inset: 0;
  z-index: 9350;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: max(var(--ub-safe-top), 16px) 16px max(var(--ub-safe-bottom), 16px);
  background: var(--ub-scrim);
  animation: ub-fade-in 0.14s ease-out both;
}

.ub-mselect-panel {
  display: flex;
  flex-direction: column;
  width: min(420px, 100%);
  max-height: min(560px, 100%);
  border: 1px solid var(--ub-line-soft);
  border-radius: var(--ub-r-card);
  background: var(--ub-panel);
  box-shadow: var(--ub-overlay-shadow);
  overflow: hidden;
  animation: ub-pop-in 0.16s cubic-bezier(0.2, 0.8, 0.2, 1) both;
}

.ub-mselect-panel__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--ub-s2);
  padding: var(--ub-s3) var(--ub-s3) var(--ub-s2) var(--ub-s4);
}

.ub-mselect-panel__title {
  color: var(--ub-text);
  font-size: var(--ub-fs-md);
  font-weight: 700;
}

.ub-mselect-panel__hint {
  margin: 0;
  padding: 0 var(--ub-s4) var(--ub-s2);
  color: var(--ub-text-3);
  font-size: var(--ub-fs-xs);
  line-height: 1.5;
}

.ub-mselect-panel__list {
  flex: 1 1 auto;
  min-height: 0;
  margin: 0;
  padding: var(--ub-s1) var(--ub-s2) var(--ub-s2);
  list-style: none;
  overflow-y: auto;
}

.ub-mselect-panel__item {
  display: flex;
  align-items: center;
  gap: var(--ub-s2);
  min-height: calc(var(--ub-control-h) + 2px);
  padding: var(--ub-s1) var(--ub-s2);
  border-radius: var(--ub-r-control);
  cursor: pointer;
  user-select: none;
}

.ub-mselect-panel__item + .ub-mselect-panel__item {
  margin-top: 2px;
}

.ub-mselect-panel__item--none {
  margin-bottom: var(--ub-s2);
  padding-bottom: var(--ub-s2);
  border-bottom: 1px solid var(--ub-line-soft);
  border-radius: var(--ub-r-control) var(--ub-r-control) 0 0;
}

.ub-mselect-panel__item:hover {
  background: var(--ub-hover);
}

.ub-mselect-panel__item.is-active {
  background: var(--ub-accent-soft);
}

.ub-mselect-panel__radio {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: calc(var(--ub-u) * 18);
  height: calc(var(--ub-u) * 18);
  color: var(--ub-accent-ink);
  font-size: var(--ub-fs-xs);
}

.ub-mselect-panel__box {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: calc(var(--ub-u) * 18);
  height: calc(var(--ub-u) * 18);
  border: 1.5px solid var(--ub-line-strong);
  border-radius: calc(var(--ub-u) * 5);
  background: var(--ub-input-bg);
  color: transparent;
  font-size: calc(var(--ub-u) * 11);
  transition: background 0.12s ease, border-color 0.12s ease, color 0.12s ease;
}

.ub-mselect-panel__box.is-on {
  border-color: var(--ub-accent);
  background: var(--ub-accent);
  color: var(--ub-on-accent);
}

.ub-mselect-panel__label {
  flex: 1 1 auto;
  min-width: 0;
  color: var(--ub-text);
  font-size: var(--ub-fs-sm);
  font-weight: 500;
}

.ub-mselect-panel__item.is-active .ub-mselect-panel__label {
  font-weight: 600;
}

.ub-mselect-panel__foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--ub-s2);
  padding: var(--ub-s2) var(--ub-s3) var(--ub-s3) var(--ub-s4);
  border-top: 1px solid var(--ub-line-soft);
}

.ub-mselect-panel__count {
  color: var(--ub-text-3);
  font-size: var(--ub-fs-xs);
}

.ub-mselect-panel__actions {
  display: flex;
  align-items: center;
  gap: var(--ub-s2);
}
</style>

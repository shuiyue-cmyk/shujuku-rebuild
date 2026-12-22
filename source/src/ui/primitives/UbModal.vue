<template>
  <Teleport defer to="#ub-portal">
    <div
      v-if="open"
      class="ub-modal-layer"
      data-tt-mobile-surface="backdrop"
      @click.self="onBackdrop"
      @keydown.esc.stop.prevent="requestClose"
      @keydown.tab="onTab"
    >
      <section
        ref="panelRef"
        class="ub-modal"
        :class="[`ub-modal--${resolvedSize}`]"
        role="dialog"
        aria-modal="true"
        :aria-label="title"
        tabindex="-1"
        :style="{ '--ub-modal-width': resolvedWidth }"
      >
        <header class="ub-modal__head">
          <h3 v-if="title" class="ub-modal__title">{{ title }}</h3>
          <span v-else class="ub-modal__title-spacer"></span>
          <button type="button" class="ub-modal__close" aria-label="关闭" @click="requestClose">
            <i class="fa-solid fa-xmark" aria-hidden="true"></i>
          </button>
        </header>
        <div class="ub-modal__body">
          <slot />
        </div>
        <footer v-if="$slots.footer" class="ub-modal__foot">
          <slot name="footer" />
        </footer>
      </section>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';

const SIZE_WIDTH = { sm: '420px', md: '560px', lg: '760px' } as const;

const props = withDefaults(defineProps<{
  open: boolean;
  title?: string;
  width?: string;
  size?: 'sm' | 'md' | 'lg';
  closeOnBackdrop?: boolean;
}>(), {
  title: undefined,
  width: undefined,
  size: 'md',
  closeOnBackdrop: true,
});

const emit = defineEmits<{ (e: 'close'): void }>();

const panelRef = ref<HTMLElement | null>(null);
let previousFocus: HTMLElement | null = null;

const resolvedSize = computed(() => (props.size && props.size in SIZE_WIDTH ? props.size : 'md'));
const resolvedWidth = computed(() => props.width || SIZE_WIDTH[resolvedSize.value]);

function focusableElements(): HTMLElement[] {
  const root = panelRef.value;
  if (!root) return [];
  const nodes = root.querySelectorAll<HTMLElement>(
    'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
  );
  return Array.from(nodes).filter((el) => el.offsetParent !== null);
}

function restoreFocus(): void {
  const target = previousFocus;
  previousFocus = null;
  if (target && typeof target.focus === 'function') target.focus();
}

watch(() => props.open, (open) => {
  if (open) {
    nextTick(() => {
      const root = panelRef.value;
      if (!root || !props.open) return;
      const doc = root.ownerDocument;
      previousFocus = (doc?.activeElement as HTMLElement | null) ?? null;
      root.focus();
    });
    return;
  }
  restoreFocus();
}, { immediate: true });

onBeforeUnmount(() => {
  if (props.open) restoreFocus();
});

function requestClose(): void {
  if (!props.open) return;
  emit('close');
}

function onBackdrop(): void {
  if (props.closeOnBackdrop) requestClose();
}

function onTab(event: KeyboardEvent): void {
  const list = focusableElements();
  if (list.length === 0) {
    event.preventDefault();
    return;
  }
  const first = list[0];
  const last = list[list.length - 1];
  const active = panelRef.value?.ownerDocument?.activeElement ?? null;
  if (event.shiftKey) {
    if (active === first || active === panelRef.value) {
      event.preventDefault();
      last.focus();
    }
    return;
  }
  if (active === last) {
    event.preventDefault();
    first.focus();
  }
}
</script>

<style scoped>
.ub-modal-layer {
  position: fixed;
  inset: 0;
  z-index: 9400;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--acu-dialog-edge-gap, 16px);
  background: color-mix(in srgb, #000 52%, transparent);
  animation: ub-modal-fade-in 0.16s ease-out both;
}

.ub-modal {
  display: flex;
  flex-direction: column;
  width: min(var(--ub-modal-width), 100%);
  max-height: min(var(--acu-dialog-max-height, 86vh), 100%);
  min-height: 0;
  border: 1px solid var(--acu-border, rgba(128, 128, 128, 0.2));
  border-radius: var(--acu-radius-lg, 16px);
  background: var(--acu-bg-1, #1f1f23);
  color: var(--acu-text-1, #f4f4f5);
  box-shadow: var(--acu-shadow, 0 18px 50px rgba(0, 0, 0, 0.45));
  outline: none;
  animation: ub-modal-pop-in 0.18s cubic-bezier(0.2, 0.8, 0.2, 1) both;
}

.ub-modal__head {
  display: flex;
  align-items: center;
  gap: var(--acu-space-2, 8px);
  flex-shrink: 0;
  padding: var(--acu-space-4, 16px) var(--acu-space-4, 16px) var(--acu-space-3, 12px) var(--acu-space-5, 20px);
  border-bottom: 1px solid var(--acu-border, rgba(128, 128, 128, 0.2));
}

.ub-modal__title {
  flex: 1 1 auto;
  min-width: 0;
  margin: 0;
  overflow: hidden;
  font-size: var(--acu-font-size-panel-title, 16px);
  font-weight: 700;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ub-modal__title-spacer {
  flex: 1 1 auto;
}

.ub-modal__close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  width: var(--acu-icon-button-size-md, 32px);
  height: var(--acu-icon-button-size-md, 32px);
  border: 0;
  border-radius: var(--acu-radius-sm, 8px);
  background: transparent;
  color: var(--acu-text-2, #a1a1aa);
  font-size: 14px;
  cursor: pointer;
  transition: background 0.14s ease, color 0.14s ease;
}

.ub-modal__close:hover {
  background: var(--acu-hover-overlay, rgba(128, 128, 128, 0.14));
  color: var(--acu-text-1, #f4f4f5);
}

.ub-modal__close:focus-visible {
  outline: 2px solid var(--acu-accent, #d97757);
  outline-offset: 1px;
}

.ub-modal__body {
  display: flex;
  flex-direction: column;
  gap: var(--acu-space-3, 12px);
  flex: 1 1 auto;
  min-height: 0;
  padding: var(--acu-space-4, 16px) var(--acu-space-5, 20px);
  overflow-y: auto;
  overscroll-behavior: contain;
}

.ub-modal__body > :deep(*) {
  flex-shrink: 0;
}

.ub-modal__foot {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: var(--acu-space-2, 8px);
  flex-wrap: wrap;
  flex-shrink: 0;
  padding: var(--acu-space-3, 12px) var(--acu-space-5, 20px);
  border-top: 1px solid var(--acu-border, rgba(128, 128, 128, 0.2));
}

@keyframes ub-modal-fade-in {
  from { opacity: 0; }
  to { opacity: 1; }
}

@keyframes ub-modal-pop-in {
  from { opacity: 0; transform: translateY(8px) scale(0.98); }
  to { opacity: 1; transform: translateY(0) scale(1); }
}

@media (max-width: 760px) {
  .ub-modal-layer {
    padding: var(--acu-dialog-edge-gap-compact, 10px);
  }

  .ub-modal__head {
    padding-left: var(--acu-space-4, 16px);
  }

  .ub-modal__body {
    padding: var(--acu-space-3, 12px) var(--acu-space-4, 16px);
  }

  .ub-modal__foot {
    padding: var(--acu-space-3, 12px) var(--acu-space-4, 16px);
  }
}
</style>

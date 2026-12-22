<template>
  <Teleport defer to="#ub-portal">
    <div
      v-if="rendered"
      class="ub-drawer-layer"
      data-tt-mobile-surface="backdrop"
      :class="{ 'is-closing': closing }"
      @click.self="requestClose"
      @keydown.esc.stop.prevent="requestClose"
    >
      <aside
        ref="panelRef"
        class="ub-drawer"
        :class="`ub-drawer--${side}`"
        role="dialog"
        aria-modal="true"
        :aria-label="title"
        tabindex="-1"
        :style="{ '--ub-drawer-width': effectiveWidth }"
        @click.stop
      >
        <header class="ub-drawer__head">
          <div class="ub-drawer__heading">
            <slot name="header">
              <h3 v-if="title" class="ub-drawer__title">{{ title }}</h3>
            </slot>
          </div>
          <button type="button" class="ub-drawer__close" aria-label="关闭" @click="requestClose">
            <i class="fa-solid fa-xmark" aria-hidden="true"></i>
          </button>
        </header>
        <div class="ub-drawer__body">
          <slot />
        </div>
        <footer v-if="$slots.footer" class="ub-drawer__foot">
          <slot name="footer" />
        </footer>
      </aside>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';

const LEAVE_MS = 180;

const props = withDefaults(defineProps<{
  open: boolean;
  title?: string;
  side?: 'right' | 'left';
  width?: string;
  beforeClose?: () => boolean | Promise<boolean>;
}>(), {
  title: undefined,
  side: 'right',
  width: undefined,
  beforeClose: undefined,
});

const emit = defineEmits<{ (e: 'close'): void }>();

const panelRef = ref<HTMLElement | null>(null);
const rendered = ref(false);
const closing = ref(false);
let guardPending = false;
let leaveTimer: ReturnType<typeof setTimeout> | undefined;

const effectiveWidth = computed(() => props.width || 'var(--acu-drawer-width, 560px)');

function clearLeaveTimer(): void {
  if (leaveTimer !== undefined) {
    clearTimeout(leaveTimer);
    leaveTimer = undefined;
  }
}

watch(() => props.open, (open) => {
  clearLeaveTimer();
  if (open) {
    rendered.value = true;
    closing.value = false;
    nextTick(() => panelRef.value?.focus());
    return;
  }
  if (!rendered.value) return;
  closing.value = true;
  leaveTimer = setTimeout(() => {
    rendered.value = false;
    closing.value = false;
    leaveTimer = undefined;
  }, LEAVE_MS);
}, { immediate: true });

onBeforeUnmount(clearLeaveTimer);

async function passGuard(): Promise<boolean> {
  if (!props.beforeClose) return true;
  return await props.beforeClose();
}

async function requestClose(): Promise<void> {
  if (closing.value || guardPending) return;
  guardPending = true;
  try {
    if (await passGuard()) emit('close');
  } finally {
    guardPending = false;
  }
}
</script>

<style scoped>
.ub-drawer-layer {
  position: fixed;
  inset: 0;
  z-index: 9300;
  display: flex;
  justify-content: flex-end;
  background: color-mix(in srgb, #000 48%, transparent);
  animation: ub-drawer-fade-in 0.18s ease-out both;
}

.ub-drawer-layer.is-closing {
  animation: ub-drawer-fade-out 0.18s ease-in both;
}

.ub-drawer {
  display: flex;
  flex-direction: column;
  width: min(var(--ub-drawer-width), 100%);
  height: 100%;
  min-height: 0;
  background: var(--acu-bg-1, #1f1f23);
  color: var(--acu-text-1, #f4f4f5);
  box-shadow: var(--acu-shadow, -12px 0 36px rgba(0, 0, 0, 0.4));
  outline: none;
  animation: ub-drawer-in-right 0.22s cubic-bezier(0.2, 0.8, 0.2, 1) both;
}

.ub-drawer--left {
  animation-name: ub-drawer-in-left;
}

.is-closing .ub-drawer {
  animation-name: ub-drawer-out-right;
}

.is-closing .ub-drawer--left {
  animation-name: ub-drawer-out-left;
}

/* Header, tabs and footer keep their height while the body scrolls. */
.ub-drawer__head {
  display: flex;
  align-items: center;
  gap: var(--acu-space-2, 8px);
  flex-shrink: 0;
  padding: var(--acu-space-3, 12px) var(--acu-space-3, 12px) var(--acu-space-3, 12px) var(--acu-space-5, 20px);
  border-bottom: 1px solid var(--acu-border, rgba(128, 128, 128, 0.2));
}

.ub-drawer__heading {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 1 1 auto;
  min-width: 0;
}

.ub-drawer__title {
  margin: 0;
  overflow: hidden;
  font-size: var(--acu-font-size-panel-title, 16px);
  font-weight: 700;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ub-drawer__close {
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

.ub-drawer__close:hover {
  background: var(--acu-hover-overlay, rgba(128, 128, 128, 0.14));
  color: var(--acu-text-1, #f4f4f5);
}

.ub-drawer__close:focus-visible {
  outline: 2px solid var(--acu-accent, #d97757);
  outline-offset: 1px;
}

.ub-drawer__body {
  display: flex;
  flex-direction: column;
  gap: var(--acu-space-4, 16px);
  flex: 1 1 auto;
  min-height: 0;
  padding: var(--acu-space-5, 20px);
  overflow-y: auto;
  overscroll-behavior: contain;
}

.ub-drawer__body > :deep(*) {
  flex-shrink: 0;
}

.ub-drawer__foot {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: var(--acu-space-2, 8px);
  flex-wrap: wrap;
  flex-shrink: 0;
  padding: var(--acu-space-3, 12px) var(--acu-space-5, 20px);
  border-top: 1px solid var(--acu-border, rgba(128, 128, 128, 0.2));
  background: var(--acu-bg-2, #26262a);
}

@keyframes ub-drawer-fade-in {
  from { opacity: 0; }
  to { opacity: 1; }
}

@keyframes ub-drawer-fade-out {
  from { opacity: 1; }
  to { opacity: 0; }
}

@keyframes ub-drawer-in-right {
  from { transform: translateX(100%); }
  to { transform: translateX(0); }
}

@keyframes ub-drawer-out-right {
  from { transform: translateX(0); }
  to { transform: translateX(100%); }
}

@keyframes ub-drawer-in-left {
  from { transform: translateX(-100%); }
  to { transform: translateX(0); }
}

@keyframes ub-drawer-out-left {
  from { transform: translateX(0); }
  to { transform: translateX(-100%); }
}

@media (max-width: 760px) {
  .ub-drawer {
    width: 100%;
    animation-name: ub-drawer-in-up;
  }

  .is-closing .ub-drawer {
    animation-name: ub-drawer-out-down;
  }

  .ub-drawer__head {
    padding-left: var(--acu-space-4, 16px);
  }

  .ub-drawer__body {
    padding: var(--acu-space-4, 16px);
  }

  .ub-drawer__foot {
    padding: var(--acu-space-3, 12px) var(--acu-space-4, 16px);
  }

  @keyframes ub-drawer-in-up {
    from { transform: translateY(100%); }
    to { transform: translateY(0); }
  }

  @keyframes ub-drawer-out-down {
    from { transform: translateY(0); }
    to { transform: translateY(100%); }
  }
}
</style>

<script setup lang="ts">
withDefaults(defineProps<{
  open: boolean;
  title: string;
  subtitle?: string;
}>(), {
  subtitle: '',
});

const emit = defineEmits<{
  close: [];
}>();
</script>

<template>
  <div v-if="open" class="f-sheet-backdrop" @click.self="emit('close')">
    <aside class="f-sheet" role="dialog" :aria-label="title">
      <header class="f-sheet__header">
        <div class="f-sheet__titles">
          <h2 class="f-sheet__title">{{ title }}</h2>
          <p v-if="subtitle" class="f-sheet__subtitle">{{ subtitle }}</p>
        </div>
        <button type="button" class="f-sheet__close" aria-label="关闭详情" @click="emit('close')">关闭</button>
      </header>
      <div class="f-sheet__body">
        <slot />
      </div>
      <footer v-if="$slots.footer" class="f-sheet__footer">
        <slot name="footer" />
      </footer>
    </aside>
  </div>
</template>

<style scoped>
.f-sheet-backdrop {
  position: fixed;
  inset: 0;
  z-index: 40;
  display: flex;
  justify-content: flex-end;
  background: rgba(15, 23, 42, 0.36);
}
.f-sheet {
  display: flex;
  flex-direction: column;
  width: min(560px, 100vw);
  height: 100%;
  background: var(--acu-bg-1);
  border-left: 1px solid var(--acu-border);
  box-shadow: var(--acu-shadow);
  color: var(--acu-text-1);
}
.f-sheet__header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 18px;
  border-bottom: 1px solid var(--acu-border);
}
.f-sheet__titles {
  min-width: 0;
}
.f-sheet__title {
  margin: 0;
  font-size: calc(var(--acu-font-base) * 1.12);
  font-weight: 700;
}
.f-sheet__subtitle {
  margin: 2px 0 0;
  font-size: var(--acu-font-secondary);
  color: var(--acu-text-2);
}
.f-sheet__close {
  min-width: 44px;
  min-height: 44px;
  padding: 0 12px;
  border: 1px solid var(--acu-border);
  border-radius: var(--acu-radius-sm);
  background: var(--acu-bg-2);
  color: var(--acu-text-1);
  font-size: var(--acu-font-base);
  font-weight: 600;
  cursor: pointer;
}
.f-sheet__body {
  flex: 1 1 auto;
  overflow-y: auto;
  padding: 18px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.f-sheet__footer {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 10px;
  padding: 14px 18px;
  border-top: 1px solid var(--acu-border);
  background: var(--acu-bg-0);
}
@media (max-width: 760px) {
  .f-sheet {
    width: 100vw;
    border-left: 0;
  }
}
</style>

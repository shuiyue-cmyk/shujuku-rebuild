<template>
  <UbPage :lead="apiCopy.panels.preset.description" :sections="sections">
    <ApiPresetEditor id-prefix="api" @update:editing-kind="editingKind = $event" />
  </UbPage>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import { apiCopy } from '../../presentation-v2/copy/api-copy';
import ApiPresetEditor from '../parts/ApiPresetEditor.vue';
import UbPage from '../ui/UbPage.vue';

const editingKind = ref<'normal' | 'decision'>('normal');

const sections = computed(() =>
  editingKind.value === 'decision'
    ? [
        { id: 'api-preset', label: '预设' },
        { id: 'api-connection', label: '决策连接' },
      ]
    : [
        { id: 'api-preset', label: '预设' },
        { id: 'api-connection', label: '连接' },
        { id: 'api-generation', label: '生成参数' },
        { id: 'api-behavior', label: '请求行为' },
        { id: 'api-advanced', label: '请求改写' },
        { id: 'api-extra-prompts', label: '附加提示词' },
      ],
);
</script>

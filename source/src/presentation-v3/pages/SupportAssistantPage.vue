<template>
  <UbPage
    lead="配置独立 API 或复用现有预设，结合内置产品知识库与可选脱敏诊断快速定位使用和报错问题。"
    wide
  >
    <SupportAssistantSection id="ai-support-main" />
  </UbPage>
</template>

<script setup lang="ts">
import SupportAssistantSection from '../parts/SupportAssistantSection.vue';
import UbPage from '../ui/UbPage.vue';
</script>

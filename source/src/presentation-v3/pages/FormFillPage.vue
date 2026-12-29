<template>
  <UbPage :sections="sections" @before-jump="onBeforeJump">
    <UbSection
      id="ff-manual"
      :title="`当前聊天 · ${chatDisplayName}`"
      icon="fa-solid fa-table-list"
    >
      <template #actions>
        <UbBadge :variant="missingTableCount > 0 ? 'warning' : (dashboard.hasTables.value ? 'success' : 'neutral')">
          {{ missingBadgeLabel }}
        </UbBadge>
      </template>

      <div class="ub-ff-summary" aria-label="表格状态概览">
        <div class="ub-ff-summary__facts">
          <span>AI 回复累计 <strong>{{ dashboard.aiMessageCount.value }}</strong> 条</span>
          <span>完整存档：<strong>{{ manualUpdate.checkpointFloorsLabel.value }}</strong></span>
        </div>
        <UbButton size="sm" variant="ghost" icon="fa-solid fa-list-check" @click="detailsOpen = !detailsOpen">
          {{ detailsOpen ? '收起明细' : '查看明细' }}
        </UbButton>
      </div>

      <div v-if="!dashboard.hasTables.value" class="ub-ff-notes">
        <UbCallout kind="info">当前尚未加载数据库表格。</UbCallout>
      </div>

      <div v-if="detailsOpen" id="ff-status" class="ub-ff-table-wrap">
        <div class="ub-ff-table" role="table" aria-label="各表更新状态">
          <div class="ub-ff-table__row ub-ff-table__row--head" role="row">
            <span role="columnheader">表格</span>
            <span role="columnheader">频率</span>
            <span role="columnheader">未记录</span>
            <span role="columnheader">上次更新</span>
            <span role="columnheader">下次触发</span>
          </div>
          <div v-if="!dashboard.tableRows.value.length" class="ub-ff-table__empty" role="row">暂无数据</div>
          <div
            v-for="row in dashboard.tableRows.value"
            :key="row.key"
            class="ub-ff-table__row"
            :class="{ 'is-ready': row.ready, 'is-off': row.disabled }"
            role="row"
          >
            <span class="ub-ff-table__name" role="cell">{{ row.name }}</span>
            <span role="cell" data-label="频率">{{ row.frequencyLabel }}</span>
            <span role="cell" data-label="未记录">{{ row.unrecordedLabel }}</span>
            <span role="cell" data-label="上次更新">{{ row.lastUpdatedLabel }}</span>
            <span role="cell" data-label="下次触发">
              <UbBadge v-if="row.ready" variant="success">就绪</UbBadge>
              <template v-else>{{ row.nextTriggerLabel }}</template>
            </span>
          </div>
        </div>
      </div>

      <!-- 中断记录 / 世界书同步待重试 / 执行中状态：全部放在操作区上方 -->
      <div v-if="hasTopAlerts" class="ub-ff-alerts">
        <UbCallout v-if="manualUpdate.syncPendingDetail.value" kind="warning">
          <div class="ub-ff-alert-row">
            <span>{{ manualUpdate.syncPendingDetail.value }}</span>
            <UbButton
              size="sm"
              variant="primary"
              icon="fa-solid fa-rotate"
              :busy="manualUpdate.catchUpBusy.value"
              :disabled="isAnyBusy"
              @click="manualUpdate.retrySyncOnly"
            >
              {{ formFillCopy.panels.manual.syncRetryLabel }}
            </UbButton>
          </div>
        </UbCallout>

        <UbCallout v-if="manualUpdate.manualRefillResumeLabel.value" kind="info">
          <div class="ub-ff-alert-row">
            <span>{{ manualUpdate.manualRefillResumeLabel.value }}</span>
            <div class="ub-ff-alert-actions">
              <UbButton
                size="sm"
                variant="primary"
                icon="fa-solid fa-play"
                :disabled="isAnyBusy || !manualUpdate.runtimeReady.value"
                @click="manualUpdate.runManualRefillResume"
              >
                继续上次重填
              </UbButton>
              <UbButton
                v-if="manualUpdate.canRestoreManualRefill.value"
                size="sm"
                :disabled="isAnyBusy"
                @click="manualUpdate.restoreManualRefill"
              >
                恢复重填前状态
              </UbButton>
            </div>
          </div>
        </UbCallout>

        <UbCallout v-if="manualUpdate.vectorIndexWarning.value" kind="warning">
          交火模式纪要索引启用时不建议手动更新表格；特殊场景下仍可点击执行。
        </UbCallout>

        <UbCallout v-if="isAnyBusy" kind="info">
          <div class="ub-ff-alert-row">
            <span>{{ manualUpdate.progressStatusText.value || (manualUpdate.catchUpBusy.value ? '正在补齐未填内容…' : '正在执行手动填表…') }}</span>
            <UbButton size="sm" variant="danger" icon="fa-solid fa-stop" @click="manualUpdate.stopActiveRun">
              停止
            </UbButton>
          </div>
        </UbCallout>
      </div>

      <UbRow :label="`已选 ${manualUpdate.selectedManualTableKeys.value.length} 张表`" stack>
        <template #hint>{{ manualUpdate.selectedSheetSummary.value }}</template>
        <TablePicker
          :sheet-keys="manualUpdate.sheetKeys.value"
          :selected-keys="manualUpdate.selectedManualTableKeys.value"
          :sheet-names="manualUpdate.sheetNames.value"
          :disabled="!manualUpdate.runtimeReady.value"
          aria-label="手动填表目标表"
          empty-text="当前没有可手动填表的表格。"
          @update:selected-keys="manualUpdate.setManualSelectedKeys($event)"
          @select-all="manualUpdate.selectAllManualTables"
          @select-none="manualUpdate.selectNoManualTables"
        />
      </UbRow>

      <div class="ub-ff-run">
        <div class="ub-ff-run__buttons">
          <UbButton
            variant="primary"
            icon="fa-solid fa-forward-fast"
            :busy="manualUpdate.catchUpBusy.value"
            :disabled="runDisabled"
            @click="manualUpdate.runManualCatchUp"
          >
            {{ manualUpdate.catchUpBusy.value ? formFillCopy.panels.manual.catchUpBusyLabel : formFillCopy.panels.manual.catchUpLabel }}
          </UbButton>
          <UbButton
            :variant="refillModeOpen ? 'soft' : 'default'"
            icon="fa-solid fa-sliders"
            :aria-expanded="refillModeOpen ? 'true' : 'false'"
            @click="refillModeOpen = !refillModeOpen"
          >
            按范围重填
          </UbButton>
        </div>
        <p class="ub-ff-run__hint">
          {{ runDisabledReason || '追平只补各表上次更新后的内容，不会重填已经填好的部分。' }}
        </p>
      </div>

      <!-- 按范围重填：仅在点开后显示最近回复数、合并间隔、附加要求和独立计算的重填预计范围 -->
      <div v-if="refillModeOpen" class="ub-ff-refill">
        <div class="ub-ff-refill__note">
          <UbCallout kind="info">
            预计重填范围：{{ manualUpdate.manualRefillRangeLabel.value }} · 完整存档位置：{{ manualUpdate.checkpointFloorsLabel.value }}（仅用于按范围重填，不作为追平预览）。
          </UbCallout>
        </div>
        <UbRow label="手动处理最近 N 条 AI 回复" hint="从可用的 AI 回复中取最近 N 条执行手动填表。">
          <UbInput
            type="number"
            :min="0"
            :step="1"
            :model-value="manualUpdate.manualContextDepth.value"
            aria-label="手动处理最近 N 条 AI 回复"
            @change="manualUpdate.setManualContextDepth($event)"
          />
        </UbRow>
        <UbRow label="每 N 条 AI 回复合并为一次填表" hint="每次把多少条 AI 回复合并成一次填表。">
          <UbInput
            type="number"
            :min="1"
            :step="1"
            :model-value="manualUpdate.manualBatchSize.value"
            aria-label="每 N 条 AI 回复合并为一次填表"
            @change="manualUpdate.setManualBatchSize($event)"
          />
        </UbRow>
        <UbRow label="本次填表附加要求" hint="留空时不追加额外要求；只对这一次手动填表生效。" stack>
          <UbTextarea
            :model-value="manualUpdate.manualExtraHint.value"
            :rows="3"
            auto-resize
            :max-rows="10"
            placeholder="仅用于本次手动填表..."
            aria-label="本次填表附加要求"
            @update:model-value="manualUpdate.manualExtraHint.value = $event"
          />
        </UbRow>
        <div class="ub-ff-refill__exec">
          <UbButton
            variant="danger"
            icon="fa-solid fa-play"
            :busy="manualUpdate.manualUpdateBusy.value"
            :disabled="runDisabled"
            @click="manualUpdate.runManualUpdate"
          >
            {{
              manualUpdate.manualUpdateBusy.value
                ? '填表中...'
                : manualUpdate.vectorIndexWarning.value
                  ? '交火索引已启用（仍重填所选表）'
                  : '重填所选表'
            }}
          </UbButton>
        </div>
      </div>
    </UbSection>

    <UpdateSettingsSection id="ff-update" />

    <UbDisclosure
      id="ff-template"
      :label="tableCopy.panels.templatePreset.title"
      :meta="`当前聊天使用「${templates.selectedChatPresetLabel.value}」`"
      :expanded="templateOpen"
      @toggle="templateOpen = !templateOpen"
    >
      <TableTemplateSection embedded />
    </UbDisclosure>
  </UbPage>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { watchChatChanged_ACU } from '../../presentation-v2/composables/useChatChangedListener';
import { useDashboardPage } from '../../presentation-v2/composables/useDashboardPage';
import { useManualUpdate } from '../../presentation-v2/composables/useManualUpdate';
import { useTableTemplatePresets } from '../../presentation-v2/composables/useTableTemplatePresets';
import { useTemplateRuntimeChangeTick } from '../../presentation-v2/composables/useTemplateRuntimeChangeListener';
import { formFillCopy } from '../../presentation-v2/copy/form-fill-copy';
import { tableCopy } from '../../presentation-v2/copy/table-copy';
import TablePicker from '../parts/TablePicker.vue';
import TableTemplateSection from '../parts/TableTemplateSection.vue';
import UpdateSettingsSection from '../parts/UpdateSettingsSection.vue';
import UbBadge from '../ui/UbBadge.vue';
import UbButton from '../ui/UbButton.vue';
import UbCallout from '../ui/UbCallout.vue';
import UbDisclosure from '../ui/UbDisclosure.vue';
import UbInput from '../ui/UbInput.vue';
import UbPage from '../ui/UbPage.vue';
import UbRow from '../ui/UbRow.vue';
import UbSection from '../ui/UbSection.vue';
import UbTextarea from '../ui/UbTextarea.vue';

const dashboard = useDashboardPage();
const manualUpdate = useManualUpdate();
const templates = useTableTemplatePresets();

const detailsOpen = ref(false);
const refillModeOpen = ref(false);
const templateOpen = ref(false);

const sections = [
  { id: 'ff-manual', label: '补齐与重填' },
  { id: 'ff-update', label: formFillCopy.nav.update },
  { id: 'ff-template', label: tableCopy.panels.templatePreset.title },
];

const chatDisplayName = computed(() => dashboard.chatFileIdentifier.value || '未初始化');

const missingTableCount = computed(() =>
  dashboard.tableRows.value.filter(row => !row.disabled && (row.ready || (typeof row.unrecordedCount === 'number' && row.unrecordedCount > 0))).length,
);

const missingBadgeLabel = computed(() => {
  if (!dashboard.hasTables.value) return '未加载表格';
  return missingTableCount.value > 0 ? `${missingTableCount.value} 张表有漏填` : '已全部追平';
});

const isAnyBusy = computed(() => manualUpdate.manualUpdateBusy.value || manualUpdate.catchUpBusy.value);

const hasTopAlerts = computed(() => Boolean(
  manualUpdate.syncPendingDetail.value
  || manualUpdate.manualRefillResumeLabel.value
  || manualUpdate.vectorIndexWarning.value
  || isAnyBusy.value,
));

const runDisabled = computed(() =>
  isAnyBusy.value || !manualUpdate.selectedManualTableKeys.value.length,
);

const runDisabledReason = computed(() => {
  if (manualUpdate.catchUpBusy.value) return '正在追平，请等待当前任务完成或点击上方「停止」。';
  if (manualUpdate.manualUpdateBusy.value) return '正在执行手动填表，请等待完成或点击上方「停止」。';
  if (!manualUpdate.runtimeReady.value) return '表格运行时未就绪，等聊天表格加载完成后即可操作。';
  if (!manualUpdate.selectedManualTableKeys.value.length) return '请先在上方勾选至少一张要处理的表格。';
  return '';
});

function onBeforeJump(id: string): void {
  if (id === 'ff-template') templateOpen.value = true;
  if (id === 'ff-status') detailsOpen.value = true;
}

async function refreshAll(): Promise<void> {
  manualUpdate.refresh();
  templates.refresh();
  await dashboard.refresh();
}

onMounted(() => void refreshAll());
watchChatChanged_ACU(() => void refreshAll());
watch(useTemplateRuntimeChangeTick(), () => void refreshAll());
</script>

<style scoped>
.ub-ff-summary {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--ub-s2) var(--ub-s4);
  padding: var(--ub-s3) var(--ub-s4);
  border-bottom: 1px solid var(--ub-line-soft);
  background: var(--ub-sunken);
}

.ub-ff-summary__facts {
  display: flex;
  flex-wrap: wrap;
  gap: var(--ub-s2) var(--ub-s4);
  color: var(--ub-text-2);
  font-size: var(--ub-fs-xs);
  font-variant-numeric: tabular-nums;
}

.ub-ff-summary__facts strong {
  color: var(--ub-text);
}

.ub-ff-notes,
.ub-ff-alerts {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s2);
  padding: var(--ub-s3) var(--ub-s4) 0;
}

.ub-ff-alert-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--ub-s2);
}

.ub-ff-alert-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--ub-s2);
}

.ub-ff-table-wrap {
  overflow-x: auto;
  border-bottom: 1px solid var(--ub-line-soft);
}

.ub-ff-table {
  padding: var(--ub-s2) var(--ub-s3) var(--ub-s3);
  font-size: var(--ub-fs-xs);
}

.ub-ff-table__row {
  display: grid;
  grid-template-columns: minmax(0, 1.8fr) repeat(4, minmax(0, 1fr));
  align-items: center;
  gap: var(--ub-s2);
  padding: var(--ub-s2);
  border-radius: var(--ub-r-control);
  color: var(--ub-text-2);
  font-variant-numeric: tabular-nums;
}

.ub-ff-table__row--head {
  color: var(--ub-text-3);
  font-size: var(--ub-fs-2xs);
  font-weight: 700;
}

.ub-ff-table__row:not(.ub-ff-table__row--head):hover {
  background: var(--ub-hover);
}

.ub-ff-table__row.is-ready {
  background: var(--ub-ok-soft);
}

.ub-ff-table__row.is-off {
  opacity: 0.6;
}

.ub-ff-table__name {
  overflow: hidden;
  color: var(--ub-text);
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ub-ff-table__empty {
  padding: var(--ub-s4);
  color: var(--ub-text-3);
  text-align: center;
}

.ub-ff-run {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s2);
  padding: var(--ub-s3) var(--ub-s4) var(--ub-s4);
  border-top: 1px solid var(--ub-line-soft);
}

.ub-ff-run__buttons {
  display: flex;
  flex-wrap: wrap;
  gap: var(--ub-s2);
}

.ub-ff-run__hint {
  color: var(--ub-text-3);
  font-size: var(--ub-fs-xs);
}

.ub-ff-refill {
  border-top: 1px solid var(--ub-line-soft);
  background: color-mix(in srgb, var(--ub-sunken) 45%, transparent);
}

.ub-ff-refill__note {
  padding: var(--ub-s3) var(--ub-s4) 0;
}

.ub-ff-refill__exec {
  display: flex;
  justify-content: flex-end;
  padding: var(--ub-s3) var(--ub-s4) var(--ub-s4);
  border-top: 1px solid var(--ub-line-soft);
}

@media (max-width: 600px) {
  .ub-ff-table__row--head {
    display: none;
  }

  .ub-ff-table__row {
    grid-template-columns: repeat(4, minmax(0, 1fr));
    row-gap: var(--ub-s1);
    padding: var(--ub-s3) var(--ub-s2);
  }

  .ub-ff-table__row + .ub-ff-table__row {
    border-top: 1px solid var(--ub-line-soft);
    border-radius: 0;
  }

  .ub-ff-table__name {
    grid-column: 1 / -1;
  }

  .ub-ff-table__row [data-label]::before {
    content: attr(data-label);
    display: block;
    color: var(--ub-text-3);
    font-size: var(--ub-fs-2xs);
    font-weight: 700;
  }

  .ub-ff-run__buttons > * {
    flex: 1 1 100%;
  }
}
</style>

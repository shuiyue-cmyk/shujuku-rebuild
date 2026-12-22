<template>
  <div class="ub-page continuation-page">
    <header class="ub-page__head">
      <div class="ub-page__titles">
        <h1 class="ub-page__title">智能续写</h1>
        <p class="ub-page__lead">{{ CONTINUATION_COPY.lead }}</p>
      </div>
      <div class="ub-page__head-actions">
        <UbSwitch
          :model-value="store.enabled"
          label="启用智能续写"
          description="关闭后暂停自动续写流程。"
          @update:model-value="onToggleEnabled"
        />
        <UbButton variant="ghost" size="sm" :loading="refreshing" @click="refreshAll">
          <i class="fa-solid fa-rotate" aria-hidden="true"></i>刷新
        </UbButton>
      </div>
    </header>

    <div v-if="store.lastError" class="ub-alert ub-alert--danger" role="alert">
      <i class="fa-solid fa-triangle-exclamation" aria-hidden="true"></i>
      <span>{{ store.lastError }}</span>
    </div>

    <div class="continuation-layout">
      <div class="continuation-col">
        <UbCard :title="CONTINUATION_COPY.session.title" :subtitle="CONTINUATION_COPY.lead">
          <template #header-actions>
            <div class="card-actions">
              <UbBadge :tone="taskStatusTone" size="sm">{{ store.statusText || '未开始' }}</UbBadge>
              <UbBadge v-if="store.stopReason" size="sm">停止原因：{{ stopReasonText(store.stopReason) }}</UbBadge>
            </div>
          </template>

          <div class="stat-grid">
            <div class="stat-tile">
              <span class="stat-tile__label">当前阶段</span>
              <span class="stat-tile__value">{{ store.stageNumber ?? '—' }}</span>
            </div>
            <div class="stat-tile">
              <span class="stat-tile__label">{{ CONTINUATION_COPY.session.completedTurns }}</span>
              <span class="stat-tile__value">
                {{ store.completedTurns }}<small v-if="store.totalTurns !== null"> / {{ store.totalTurns }}</small>
              </span>
            </div>
            <div class="stat-tile">
              <span class="stat-tile__label">{{ CONTINUATION_COPY.session.deadline }}</span>
              <span class="stat-tile__value">{{ store.deadlineText || '未设置' }}</span>
            </div>
            <div class="stat-tile">
              <span class="stat-tile__label">资料预计</span>
              <span class="stat-tile__value stat-tile__value--sm">{{ store.materialTokenEstimateText }}</span>
            </div>
          </div>

          <div v-if="store.totalTurns && store.totalTurns > 0" class="progress-track" role="progressbar" :aria-valuenow="progressPercent" aria-valuemin="0" aria-valuemax="100">
            <span class="progress-track__bar" :style="{ width: `${progressPercent}%` }"></span>
          </div>

          <p v-if="store.awaitingHost" class="session-note">
            <i class="fa-solid fa-hourglass-half" aria-hidden="true"></i>
            {{ CONTINUATION_COPY.session.awaitingHost }}
          </p>

          <UbInput
            :model-value="store.messageDraft"
            :label="CONTINUATION_COPY.session.inputLabel"
            :placeholder="CONTINUATION_COPY.session.placeholder"
            type="textarea"
            :rows="3"
            :disabled="store.running"
            @update:model-value="onDraftInput"
          />

          <div class="control-row">
            <UbButton
              variant="primary"
              :loading="startBusy"
              :disabled="startDisabled"
              @click="onStart"
            >
              <i class="fa-solid fa-play" aria-hidden="true"></i>
              {{ store.task ? CONTINUATION_COPY.session.continue : CONTINUATION_COPY.session.start }}
            </UbButton>
            <UbButton
              v-if="store.task"
              variant="secondary"
              :loading="store.sending"
              :disabled="sendDisabled"
              @click="onSendInstruction"
            >
              <i class="fa-solid fa-paper-plane" aria-hidden="true"></i>
              {{ CONTINUATION_COPY.session.chatSend }}
            </UbButton>
            <UbButton
              variant="secondary"
              :loading="store.busyAction === 'pause'"
              :disabled="!canPause"
              @click="onPause"
            >
              <i class="fa-solid fa-pause" aria-hidden="true"></i>暂停续写
            </UbButton>
            <UbButton
              variant="danger"
              :loading="store.busyAction === 'stop'"
              :disabled="stopDisabled"
              @click="onStop"
            >
              <i class="fa-solid fa-stop" aria-hidden="true"></i>
              {{ CONTINUATION_COPY.session.stop }}
            </UbButton>
          </div>
          <p class="control-hint">
            {{ store.running ? CONTINUATION_COPY.session.runningHint : CONTINUATION_COPY.session.stopHint }}
          </p>

          <div v-if="showOutlineEditor" class="outline-editor">
            <div class="outline-editor__head">
              <h4 class="section-title">{{ CONTINUATION_COPY.outline.title }}</h4>
              <p class="section-desc">{{ CONTINUATION_COPY.outline.description }}</p>
            </div>
            <UbInput
              :model-value="store.outlineDraftText"
              type="textarea"
              :rows="8"
              :placeholder="OUTLINE_PLACEHOLDER"
              @update:model-value="onOutlineDraftInput"
            />
            <p v-if="store.outlineDraftError" class="field-error">{{ store.outlineDraftError }}</p>
            <div class="control-row">
              <UbButton
                variant="primary"
                size="sm"
                :loading="store.busyAction === 'accept_outline'"
                :disabled="!store.outlineDraftText.trim() || Boolean(store.busyAction)"
                @click="onApplyOutline"
              >
                {{ CONTINUATION_COPY.outline.apply }}
              </UbButton>
            </div>
          </div>
        </UbCard>

        <UbCard title="阶段产出" subtitle="查看当前阶段大纲、轮次安排与续写时间线。">
          <template #header-actions>
            <div class="card-actions">
              <UbBadge v-if="store.stageNumber !== null" tone="accent" size="sm">阶段 {{ store.stageNumber }}</UbBadge>
              <UbBadge v-if="store.totalTurns !== null" size="sm">
                {{ store.completedTurns }} / {{ store.totalTurns }} 轮
              </UbBadge>
            </div>
          </template>

          <UbEmptyState
            v-if="store.stages.length === 0"
            title="暂无阶段产出"
            :description="store.task ? '续写任务尚未生成阶段大纲。' : '开始续写后，这里会显示每个阶段的大纲与轮次安排。'"
            icon="fa-solid fa-diagram-project"
          />

          <div v-else class="stage-viewer">
            <div class="stage-tabs" role="tablist" aria-label="选择阶段">
              <button
                v-for="stage in store.stages"
                :key="stage.stageId"
                type="button"
                role="tab"
                class="stage-tab"
                :class="{ 'is-active': selectedStage?.stageId === stage.stageId }"
                :aria-selected="selectedStage?.stageId === stage.stageId ? 'true' : 'false'"
                @click="selectedStageId = stage.stageId"
              >
                <span>阶段 {{ stage.stageNumber }}</span>
                <UbBadge :tone="stageStatusTone(stage.status)" size="sm">{{ stageStatusLabel(stage.status) }}</UbBadge>
              </button>
            </div>

            <div v-if="selectedStage" class="stage-detail">
              <div class="stage-detail__head">
                <div class="stage-detail__titles">
                  <h4 class="stage-detail__title">{{ selectedOutline?.title || `阶段 ${selectedStage.stageNumber}` }}</h4>
                  <p v-if="selectedOutline?.goal" class="stage-detail__goal">{{ selectedOutline.goal }}</p>
                </div>
                <div v-if="selectedOutline" class="stage-detail__chips">
                  <UbBadge size="sm" tone="accent">{{ tempoLabel(selectedOutline.tempo) }}</UbBadge>
                  <UbBadge size="sm">共 {{ selectedOutline.totalTurns }} 轮</UbBadge>
                  <UbBadge size="sm">已完成 {{ selectedStage.completedTurns }} 轮</UbBadge>
                  <UbBadge v-if="selectedRevision" size="sm">{{ revisionReasonLabel(selectedRevision.reason) }}</UbBadge>
                </div>
              </div>

              <p v-if="selectedRevision?.replanInstruction" class="stage-detail__replan">
                重新规划说明：{{ selectedRevision.replanInstruction }}
              </p>

              <ol v-if="selectedOutline?.nodes.length" class="outline-nodes">
                <li v-for="(node, nodeIndex) in selectedOutline.nodes" :key="node.id" class="outline-node">
                  <div class="outline-node__head">
                    <span class="outline-node__index">{{ nodeIndex + 1 }}</span>
                    <span class="outline-node__title">{{ node.title }}</span>
                    <UbBadge size="sm">建议 {{ node.suggestedTurns }} 轮</UbBadge>
                  </div>
                  <p v-if="node.goal" class="outline-node__goal">{{ node.goal }}</p>
                  <ul v-if="node.turns.length" class="outline-turns">
                    <li v-for="turn in node.turns" :key="turn.id" class="outline-turn">
                      <span class="outline-turn__goal">{{ turn.goal }}</span>
                      <span class="outline-turn__tags">
                        <UbBadge size="sm" tone="accent">{{ pacingLabel(turn.pacing) }}</UbBadge>
                        <UbBadge v-if="turn.function" size="sm">{{ functionLabel(turn.function) }}</UbBadge>
                        <UbBadge v-if="turn.mainlineDelta" size="sm">{{ deltaLabel(turn.mainlineDelta) }}</UbBadge>
                      </span>
                    </li>
                  </ul>
                </li>
              </ol>
              <p v-else class="stage-detail__empty">该阶段还没有大纲节点。</p>

              <details v-if="selectedOutline" class="stage-json">
                <summary>查看大纲 JSON</summary>
                <pre>{{ prettyOutline }}</pre>
              </details>
            </div>

            <div v-if="timelineEntries.length" class="timeline">
              <h4 class="section-title">续写过程</h4>
              <ol class="timeline-list">
                <li v-for="entry in timelineEntries" :key="entry.id" class="timeline-item">
                  <span class="timeline-item__dot" :class="`timeline-item__dot--${entry.kind}`" aria-hidden="true"></span>
                  <span class="timeline-item__label">{{ timelineLabel(entry.kind) }}</span>
                  <span class="timeline-item__meta">{{ timelineDetail(entry) }}</span>
                  <time class="timeline-item__time">{{ formatTime(entry.at) }}</time>
                </li>
              </ol>
            </div>
          </div>
        </UbCard>

        <UbCard :title="CONTINUATION_COPY.settings.title" :subtitle="CONTINUATION_COPY.settings.description">
          <template #header-actions>
            <UbBadge :tone="settingsDirty ? 'warn' : 'neutral'" size="sm">
              {{ settingsDirty ? COMMON_LABELS.unsaved : COMMON_LABELS.saved }}
            </UbBadge>
          </template>

          <div class="settings-grid">
            <UbSelect
              :model-value="settingsDraft.stageSize"
              :label="CONTINUATION_COPY.settings.stageSize"
              :options="stageSizeOptions"
              @update:model-value="onStageSizeChange"
            />
            <UbInput
              v-if="settingsDraft.stageSize === 'custom'"
              type="number"
              :min="1"
              :model-value="settingsDraft.customTurnMin ?? ''"
              :label="CONTINUATION_COPY.settings.customTurnMin"
              @update:model-value="v => setNullableNumber((d, n) => { d.customTurnMin = n; }, v)"
            />
            <UbInput
              v-if="settingsDraft.stageSize === 'custom'"
              type="number"
              :min="1"
              :model-value="settingsDraft.customTurnMax ?? ''"
              :label="CONTINUATION_COPY.settings.customTurnMax"
              @update:model-value="v => setNullableNumber((d, n) => { d.customTurnMax = n; }, v)"
            />
            <UbInput
              type="number"
              :min="1"
              :model-value="settingsDraft.maxAutomaticStages"
              :label="CONTINUATION_COPY.settings.maxAutomaticStages"
              :disabled="!settingsDraft.autoNextStage"
              @update:model-value="v => setNumber((d, n) => { d.maxAutomaticStages = Math.max(1, Math.trunc(n)); }, v)"
            />
            <UbInput
              type="number"
              :min="0"
              :model-value="settingsDraft.totalDurationMinutes"
              :label="CONTINUATION_COPY.settings.totalDurationMinutes"
              hint="0 表示不限制总时长。"
              @update:model-value="v => setNumber((d, n) => { d.totalDurationMinutes = Math.max(0, Math.trunc(n)); }, v)"
            />
          </div>

          <div class="switch-stack">
            <UbSwitch
              :model-value="settingsDraft.outlinePreview"
              :label="CONTINUATION_COPY.settings.outlinePreview"
              description="大纲产出后先停下检查，可修改或确认后再执行。"
              @update:model-value="v => setBoolean(d => { d.outlinePreview = v; })"
            />
            <UbSwitch
              :model-value="settingsDraft.autoNextStage"
              :label="CONTINUATION_COPY.settings.autoNextStage"
              description="当前阶段完成后自动进入下一阶段，次数受自动阶段上限约束。"
              @update:model-value="v => setBoolean(d => { d.autoNextStage = v; })"
            />
          </div>

          <h4 class="section-title settings-section-title">{{ CONTINUATION_COPY.settings.workflow.title }}</h4>
          <div class="switch-stack">
            <UbSwitch
              :model-value="settingsDraft.workflow.autoFixEnabled"
              :label="CONTINUATION_COPY.settings.workflow.autoFixEnabled"
              description="资料校验失败时自动尝试修复违规模块。"
              @update:model-value="v => setBoolean(d => { d.workflow.autoFixEnabled = v; })"
            />
          </div>
          <div class="settings-grid">
            <UbInput
              type="number"
              :min="0"
              :model-value="settingsDraft.workflow.autoFixMaxAttempts"
              :label="CONTINUATION_COPY.settings.workflow.autoFixMaxAttempts"
              @update:model-value="v => setNumber((d, n) => { d.workflow.autoFixMaxAttempts = Math.max(0, Math.trunc(n)); }, v)"
            />
            <UbInput
              type="number"
              :min="0"
              :model-value="settingsDraft.workflow.reviseLimit"
              :label="CONTINUATION_COPY.settings.workflow.reviseLimit"
              @update:model-value="v => setNumber((d, n) => { d.workflow.reviseLimit = Math.max(0, Math.trunc(n)); }, v)"
            />
            <UbInput
              type="number"
              :min="0"
              :model-value="settingsDraft.workflow.repairMaxExtraReads"
              :label="CONTINUATION_COPY.settings.workflow.repairMaxExtraReads"
              @update:model-value="v => setNumber((d, n) => { d.workflow.repairMaxExtraReads = Math.max(0, Math.trunc(n)); }, v)"
            />
          </div>

          <h4 class="section-title settings-section-title">{{ CONTINUATION_COPY.settings.agentRunBudget.title }}</h4>
          <div class="settings-grid">
            <UbInput
              type="number"
              :min="1"
              :model-value="settingsDraft.agentRunBudget.maxIterations"
              :label="CONTINUATION_COPY.settings.agentRunBudget.maxIterations"
              @update:model-value="v => setNumber((d, n) => { d.agentRunBudget.maxIterations = Math.max(1, Math.trunc(n)); }, v)"
            />
            <UbInput
              type="number"
              :min="0"
              :model-value="settingsDraft.agentRunBudget.maxDelegations"
              :label="CONTINUATION_COPY.settings.agentRunBudget.maxDelegations"
              @update:model-value="v => setNumber((d, n) => { d.agentRunBudget.maxDelegations = Math.max(0, Math.trunc(n)); }, v)"
            />
            <UbInput
              type="number"
              :min="0"
              :model-value="settingsDraft.agentRunBudget.maxSameAgent"
              :label="CONTINUATION_COPY.settings.agentRunBudget.maxSameAgent"
              @update:model-value="v => setNumber((d, n) => { d.agentRunBudget.maxSameAgent = Math.max(0, Math.trunc(n)); }, v)"
            />
            <UbInput
              type="number"
              :min="1"
              :model-value="settingsDraft.agentRunBudget.maxConcurrent"
              :label="CONTINUATION_COPY.settings.agentRunBudget.maxConcurrent"
              @update:model-value="v => setNumber((d, n) => { d.agentRunBudget.maxConcurrent = Math.max(1, Math.trunc(n)); }, v)"
            />
            <UbInput
              type="number"
              :min="0"
              :model-value="settingsDraft.agentRunBudget.maxReads"
              :label="CONTINUATION_COPY.settings.agentRunBudget.maxReads"
              @update:model-value="v => setNumber((d, n) => { d.agentRunBudget.maxReads = Math.max(0, Math.trunc(n)); }, v)"
            />
            <UbInput
              type="number"
              :min="0"
              :model-value="settingsDraft.agentRunBudget.maxExtraReads"
              :label="CONTINUATION_COPY.settings.agentRunBudget.maxExtraReads"
              @update:model-value="v => setNumber((d, n) => { d.agentRunBudget.maxExtraReads = Math.max(0, Math.trunc(n)); }, v)"
            />
          </div>

          <template #footer>
            <UbButton variant="primary" :loading="settingsSaving" :disabled="!settingsDirty" @click="saveSettings">
              {{ COMMON_ACTIONS.saveSettings }}
            </UbButton>
            <UbButton variant="ghost" :disabled="settingsSaving" @click="resetSettingsDraft">
              {{ COMMON_ACTIONS.resetDefault }}
            </UbButton>
            <span class="footer-note">修改会写入全局续写设置，下次开始或继续续写时生效。</span>
          </template>
        </UbCard>
      </div>

      <div class="continuation-col">
        <UbCard :title="CONTINUATION_COPY.materials.title" :subtitle="CONTINUATION_COPY.materials.description">
          <template #header-actions>
            <UbBadge tone="accent" size="sm">{{ store.materialTokenEstimateText }}</UbBadge>
          </template>

          <div class="material-toolbar">
            <UbButton
              size="sm"
              variant="ghost"
              :disabled="store.materialRows.every(row => row.selected)"
              @click="store.selectAllMaterialModules()"
            >
              {{ COMMON_ACTIONS.selectAll }}
            </UbButton>
            <UbButton
              size="sm"
              variant="ghost"
              :disabled="store.materialRows.every(row => !row.selected)"
              @click="store.clearMaterialSelection()"
            >
              {{ COMMON_ACTIONS.deselectAll }}
            </UbButton>
          </div>

          <ul class="material-list">
            <li
              v-for="row in store.materialRows"
              :key="row.module"
              class="material-row"
              :class="{ 'is-selected': row.selected }"
            >
              <label class="material-row__check">
                <input
                  type="checkbox"
                  :checked="row.selected"
                  @change="store.toggleMaterialModule(row.module)"
                >
                <span class="material-row__body">
                  <span class="material-row__title">{{ row.label }}</span>
                  <span class="material-row__meta">
                    <UbBadge size="sm">{{ row.items.length }} 条</UbBadge>
                    <span>约 {{ row.tokenEstimate }} tokens</span>
                  </span>
                </span>
              </label>
              <p v-if="row.items.length" class="material-row__items">
                {{ row.items.slice(0, 3).map(item => item.title).join('、') }}{{ row.items.length > 3 ? ` 等 ${row.items.length} 条` : '' }}
              </p>
              <p v-else class="material-row__items is-empty">{{ CONTINUATION_COPY.materials.emptyModule }}</p>
            </li>
          </ul>

          <div class="material-summary">
            <span>已选 {{ selectedModuleCount }} / {{ store.materialRows.length }} 个模块</span>
            <strong>{{ store.materialTokenEstimateText }}</strong>
          </div>

          <template #footer>
            <UbButton size="sm" variant="secondary" :loading="materialsBusy === 'refresh'" @click="onRefreshMaterials">
              {{ COMMON_ACTIONS.refresh }}
            </UbButton>
            <UbButton size="sm" variant="secondary" :loading="materialsBusy === 'import'" @click="onImportMaterials">
              {{ CONTINUATION_COPY.materials.importMaterials }}
            </UbButton>
            <UbButton size="sm" variant="outline" :loading="materialsBusy === 'export'" @click="onExportMaterials">
              {{ CONTINUATION_COPY.materials.exportMaterials }}
            </UbButton>
            <UbButton size="sm" variant="ghost" :disabled="!store.materials.length" @click="onClearMaterials">
              {{ CONTINUATION_COPY.materials.clearMaterials }}
            </UbButton>
          </template>
        </UbCard>

        <UbCard :title="CONTINUATION_COPY.fixCards.title" :subtitle="CONTINUATION_COPY.fixCards.description">
          <template #header-actions>
            <UbBadge
              v-if="store.pendingFixCards.length"
              :tone="store.openPendingFixCards.length ? 'warn' : 'neutral'"
              size="sm"
            >
              {{ store.openPendingFixCards.length }} 待处理
            </UbBadge>
          </template>

          <UbEmptyState
            v-if="fixCards.length === 0"
            :title="CONTINUATION_COPY.fixCards.empty"
            description="当 Agent 写入资料未通过校验时，会在这里生成待修复卡片。"
            icon="fa-solid fa-screwdriver-wrench"
          />

          <ul v-else class="fix-list">
            <li
              v-for="card in fixCards"
              :key="card.id"
              class="fix-card"
              :class="[`fix-card--${card.state}`]"
            >
              <div class="fix-card__head">
                <strong class="fix-card__title">{{ card.title }}</strong>
                <UbBadge :tone="fixStateTone(card.state)" size="sm">{{ fixStateLabel(card.state) }}</UbBadge>
                <span class="fix-card__attempts">
                  {{ CONTINUATION_COPY.fixCards.attempts }}：{{ card.attempts }}
                </span>
              </div>
              <p v-if="card.detail" class="fix-card__detail">{{ card.detail }}</p>
              <p class="fix-card__meta">{{ card.meta }}</p>
              <div v-if="card.state === 'pending'" class="fix-card__actions">
                <UbButton
                  size="sm"
                  variant="primary"
                  :loading="isFixBusy('apply', card.id)"
                  :disabled="fixBusy !== null && !isFixBusy('apply', card.id)"
                  @click="onFixAction('apply', card.id)"
                >
                  应用修复
                </UbButton>
                <UbButton
                  size="sm"
                  variant="secondary"
                  :loading="isFixBusy('retry', card.id)"
                  :disabled="fixBusy !== null && !isFixBusy('retry', card.id)"
                  @click="onFixAction('retry', card.id)"
                >
                  {{ COMMON_ACTIONS.retry }}
                </UbButton>
                <UbButton
                  size="sm"
                  variant="ghost"
                  :loading="isFixBusy('dismiss', card.id)"
                  :disabled="fixBusy !== null && !isFixBusy('dismiss', card.id)"
                  @click="onFixAction('dismiss', card.id)"
                >
                  忽略
                </UbButton>
              </div>
            </li>
          </ul>
        </UbCard>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type {
  ContinuationAgentApiPresets,
  ContinuationAgentPrompts,
  ContinuationSettings,
  ContinuationStage,
  ContinuationStageStatus,
  ContinuationStopReason,
  ContinuationTaskStatus,
  ContinuationTimelineEntry,
} from '../../core/types';
import { COMMON_ACTIONS, COMMON_LABELS, CONTINUATION_COPY } from '../copy';
import { downloadJsonFile } from '../bootstrap/host-download';
import { requestConfirm, showUiToast } from '../bootstrap/toast-bus';
import { UbBadge, UbButton, UbCard, UbEmptyState, UbInput, UbSelect, UbSwitch } from '../primitives';
import { useContinuationStore } from '../stores/continuation-store';
import { useSettingsStore } from '../stores/settings-store';

const store = useContinuationStore();
const settingsStore = useSettingsStore();

const OUTLINE_PLACEHOLDER = `{
  "schemaVersion": 1,
  "title": "阶段标题",
  "goal": "阶段目标",
  "tempo": "mixed",
  "totalTurns": 4,
  "nodes": []
}`;

const AGENT_PROMPT_KEYS = [
  'main',
  'arcArchitect',
  'maintainer',
  'mainlinePlanner',
  'beatPlanner',
  'reviewer',
  'finalReviewer',
  'webResearcher',
  'instructionComposer',
  'requirementsMaintainer',
] as const;

const AGENT_API_ROLES = [
  'main',
  'outline',
  'arcArchitect',
  'maintainer',
  'mainlinePlanner',
  'beatPlanner',
  'reviewer',
  'finalReviewer',
  'webResearcher',
  'instructionComposer',
  'requirementsMaintainer',
] as const;

const TASK_STATUS_TONES: Record<ContinuationTaskStatus, 'neutral' | 'accent' | 'success' | 'warn' | 'danger'> = {
  drafting: 'accent',
  awaiting_outline_review: 'warn',
  paused: 'neutral',
  running: 'accent',
  stopping_after_inflight: 'warn',
  completed: 'success',
  abandoned: 'neutral',
  failed: 'danger',
};

const STAGE_STATUS_TONES: Record<ContinuationStageStatus, 'neutral' | 'accent' | 'success' | 'warn' | 'danger'> = {
  planning: 'accent',
  awaiting_review: 'warn',
  running: 'accent',
  completed: 'success',
  abandoned: 'neutral',
  failed: 'danger',
};

const STAGE_STATUS_KEYS: Record<ContinuationStageStatus, keyof typeof CONTINUATION_COPY.stageStatus> = {
  planning: 'planning',
  awaiting_review: 'awaitingReview',
  running: 'running',
  completed: 'completed',
  abandoned: 'abandoned',
  failed: 'failed',
};

const STOP_REASON_LABELS: Record<ContinuationStopReason, string> = {
  manual: CONTINUATION_COPY.stopReasons.manual,
  duration_reached: CONTINUATION_COPY.stopReasons.durationReached,
  stage_limit_reached: CONTINUATION_COPY.stopReasons.stageLimitReached,
  outline_validation_failed: CONTINUATION_COPY.stopReasons.outlineValidationFailed,
  internal_ai_retry_exhausted: CONTINUATION_COPY.stopReasons.internalAiRetryExhausted,
  generation_retry_exhausted: CONTINUATION_COPY.stopReasons.generationRetryExhausted,
  host_input_unavailable: CONTINUATION_COPY.stopReasons.hostInputUnavailable,
  api_preset_missing: CONTINUATION_COPY.stopReasons.apiPresetMissing,
  state_invalid: CONTINUATION_COPY.stopReasons.stateInvalid,
  chat_changed: CONTINUATION_COPY.stopReasons.chatChanged,
  completed: CONTINUATION_COPY.stopReasons.completed,
};

const PACING_LABELS: Record<string, string> = {
  setup: '铺垫',
  pressure: '施压',
  turn: '转折',
  cooldown: '缓冲',
};

const FUNCTION_LABELS: Record<string, string> = {
  daily_bond: '日常关系',
  daily_world: '日常世界',
  recovery: '恢复',
  preparation: '准备',
  training: '训练',
  economy: '经营',
  side_thread: '支线',
  conflict: '冲突',
  reveal: '揭露',
  payoff: '回收',
  transition: '过渡',
};

const DELTA_LABELS: Record<string, string> = {
  hold: '维持主线',
  micro: '微推进',
  step: '推进',
  milestone: '里程碑',
};

const TEMPO_LABELS: Record<string, string> = {
  buildup: '蓄势',
  mixed: '混合',
  surge: '高潮冲击',
  aftermath: '余波',
};

const REVISION_REASON_LABELS: Record<string, string> = {
  initial: '首次规划',
  auto_next_stage: '自动进入下一阶段',
  manual_replan: '手动重新规划',
};

const TIMELINE_LABELS: Record<string, string> = {
  task_created: '任务创建',
  outline_ready: '大纲就绪',
  turn_sent: '已发送轮次',
  turn_completed: '轮次完成',
  turn_retry: '轮次重试',
  stage_completed: '阶段完成',
  paused: '已暂停',
  stopped: '已停止',
  failed: '失败',
};

const FIX_STATE_LABELS: Record<string, string> = {
  pending: '待处理',
  applied: '已应用',
  dismissed: '已忽略',
};

const FIX_STATE_TONES: Record<string, 'neutral' | 'success' | 'warn'> = {
  pending: 'warn',
  applied: 'success',
  dismissed: 'neutral',
};

function cloneValue<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function createDefaultContinuationSettings(): ContinuationSettings {
  const agentPrompts = Object.fromEntries(
    AGENT_PROMPT_KEYS.map(key => [key, []]),
  ) as unknown as ContinuationAgentPrompts;
  const agentApiPresets = Object.fromEntries(
    AGENT_API_ROLES.map(role => [role, { mode: 'inherit' as const, presetName: '' }]),
  ) as unknown as ContinuationAgentApiPresets;
  return {
    stageSize: 'standard',
    customTurnMin: null,
    customTurnMax: null,
    storyArcVolumePlan: 'medium',
    customStoryArcVolumeCount: null,
    outlinePreview: false,
    autoNextStage: true,
    maxAutomaticStages: 6,
    loopTags: '',
    loopDelaySeconds: 5,
    totalDurationMinutes: 0,
    retryDelaySeconds: 0,
    generationRetryLimit: 3,
    internalAiRetryLimit: 1,
    minGenerationTokens: 1000,
    maxConsecutivePressureTurns: 8,
    storyWindowFloors: 20,
    agentHistoryTokenBudget: 120000,
    storyTailFloors: 2,
    agentReadTokenBudget: '20%',
    agentReadFallbackTokens: 6000,
    finalReview: { enabled: false, readTokenBudget: '50%', maxExtraReads: 6 },
    workflow: { autoFixEnabled: true, autoFixMaxAttempts: 3, reviseLimit: 3, repairMaxExtraReads: 2 },
    webResearch: {
      enabled: false,
      sources: { moegirl: true, wikipediaZh: true, wikipediaEn: false, baidu: false },
      searchProvider: 'searxng',
      searxngBaseUrl: '',
      maxToolRounds: 8,
      maxPages: 8,
      pageCharLimit: 4000,
      blockedDomains: '',
    },
    contextExtractRules: [],
    contextExcludeRules: [],
    agentRunBudget: {
      maxIterations: 8,
      maxDelegations: 6,
      maxSameAgent: 2,
      maxConcurrent: 3,
      maxReads: 8,
      maxExtraReads: 3,
    },
    apiPresetMode: 'current',
    fixedApiPresetName: '',
    promptCacheEnabled: true,
    agentApiPresets,
    outlinePrompt: [],
    agentPrompts,
  };
}

function loadContinuationSettings(): ContinuationSettings {
  const base = createDefaultContinuationSettings();
  const raw = settingsStore.settings.continuationGlobalSettings ?? settingsStore.settings.continuationSettings;
  if (!raw) return base;
  return {
    ...base,
    ...cloneValue(raw),
    workflow: { ...base.workflow, ...(raw.workflow ?? {}) },
    finalReview: { ...base.finalReview, ...(raw.finalReview ?? {}) },
    webResearch: {
      ...base.webResearch,
      ...(raw.webResearch ?? {}),
      sources: { ...base.webResearch.sources, ...(raw.webResearch?.sources ?? {}) },
    },
    agentRunBudget: { ...base.agentRunBudget, ...(raw.agentRunBudget ?? {}) },
    agentApiPresets: { ...base.agentApiPresets, ...(raw.agentApiPresets ?? {}) },
    agentPrompts: { ...base.agentPrompts, ...(raw.agentPrompts ?? {}) },
  };
}

function parseNumberInput(value: string | number): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const trimmed = value.trim();
  if (!trimmed || trimmed === '-') return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

const refreshing = ref(false);
const materialsBusy = ref<string | null>(null);
const fixBusy = ref<string | null>(null);
const settingsSaving = ref(false);
const selectedStageId = ref<string | null>(null);
const settingsDraft = ref<ContinuationSettings>(loadContinuationSettings());
const settingsDirty = ref(false);
let clockTimer: ReturnType<typeof setInterval> | null = null;

const stageSizeOptions = computed(() =>
  (Object.entries(CONTINUATION_COPY.settings.stageSizeOptions) as Array<[ContinuationSettings['stageSize'], string]>)
    .map(([value, label]) => ({ value, label })),
);

const startBusy = computed(() => store.busyAction === 'create' || store.busyAction === 'continue');
const canPause = computed(() =>
  store.running && store.sessionStatus !== 'stopping_after_inflight' && store.busyAction === null,
);
const canStop = computed(() =>
  store.running || store.sessionStatus === 'drafting' || store.sessionStatus === 'stopping_after_inflight',
);
const startDisabled = computed(() =>
  Boolean(store.busyAction) || store.running || (!store.task && !store.messageDraft.trim()),
);
const sendDisabled = computed(() =>
  Boolean(store.busyAction) || store.sending || !store.messageDraft.trim(),
);
const stopDisabled = computed(() =>
  !canStop.value || (store.busyAction !== null && store.busyAction !== 'stop'),
);
const showOutlineEditor = computed(() =>
  store.sessionStatus === 'awaiting_outline_review'
  || Boolean(store.outlineDraftText)
  || Boolean(store.outlineDraftError),
);
const taskStatusTone = computed(() => (store.sessionStatus ? TASK_STATUS_TONES[store.sessionStatus] : 'neutral'));
const progressPercent = computed(() => {
  const total = store.totalTurns;
  if (!total || total <= 0) return 0;
  return Math.min(100, Math.round((store.completedTurns / total) * 100));
});

const selectedModuleCount = computed(() => store.materialRows.filter(row => row.selected).length);

const selectedStage = computed<ContinuationStage | null>(() => {
  const list = store.stages;
  if (!list.length) return null;
  return list.find(stage => stage.stageId === selectedStageId.value)
    ?? store.activeStage
    ?? list[list.length - 1];
});
const selectedRevision = computed(() => {
  const stage = selectedStage.value;
  if (!stage) return null;
  return stage.revisions.find(revision => revision.revision === stage.activeRevision)
    ?? stage.revisions[stage.revisions.length - 1]
    ?? null;
});
const selectedOutline = computed(() => selectedRevision.value?.outline ?? null);
const prettyOutline = computed(() => (selectedOutline.value ? JSON.stringify(selectedOutline.value, null, 2) : ''));
const timelineEntries = computed(() => [...store.entries].reverse());
const fixCards = computed(() => [...store.pendingFixCards].sort((a, b) => {
  const rank = (state: string): number => (state === 'pending' ? 0 : 1);
  return rank(a.state) - rank(b.state);
}));

watch(
  () => store.activeStage?.stageId ?? null,
  stageId => {
    if (stageId) selectedStageId.value = stageId;
  },
  { immediate: true },
);

watch(
  () => [settingsStore.settings.continuationGlobalSettings, settingsStore.settings.continuationSettings] as const,
  () => {
    if (!settingsDirty.value) settingsDraft.value = loadContinuationSettings();
  },
  { deep: true },
);

function onDraftInput(value: string | number): void {
  store.setMessageDraft(String(value));
}

function onOutlineDraftInput(value: string | number): void {
  store.setOutlineDraftText(String(value));
}

function setNumber(apply: (draft: ContinuationSettings, value: number) => void, value: string | number): void {
  const parsed = parseNumberInput(value);
  if (parsed === null) return;
  apply(settingsDraft.value, parsed);
  settingsDirty.value = true;
}

function setNullableNumber(
  apply: (draft: ContinuationSettings, value: number | null) => void,
  value: string | number,
): void {
  const parsed = parseNumberInput(value);
  apply(settingsDraft.value, parsed === null ? null : Math.max(0, Math.trunc(parsed)));
  settingsDirty.value = true;
}

function setBoolean(apply: (draft: ContinuationSettings) => void): void {
  apply(settingsDraft.value);
  settingsDirty.value = true;
}

function onStageSizeChange(value: string | number): void {
  settingsDraft.value.stageSize = String(value) as ContinuationSettings['stageSize'];
  settingsDirty.value = true;
}

function markExternalError(fallback: string): void {
  showUiToast({ kind: 'error', text: store.lastError || fallback });
}

async function onToggleEnabled(value: boolean): Promise<void> {
  const ok = await store.setEnabled(value);
  if (ok) {
    showUiToast({ kind: 'success', text: value ? '已启用智能续写。' : '已关闭智能续写。' });
  } else {
    markExternalError('切换智能续写开关失败。');
  }
}

async function refreshAll(): Promise<void> {
  refreshing.value = true;
  try {
    await store.refresh();
  } finally {
    refreshing.value = false;
  }
}

async function onStart(): Promise<void> {
  const hadTask = Boolean(store.task);
  const ok = await store.startRun();
  if (ok) {
    showUiToast({ kind: 'success', text: hadTask ? '已提交续写指令。' : '已开始续写任务。' });
  } else {
    markExternalError(CONTINUATION_COPY.session.sendFailed);
  }
}

async function onSendInstruction(): Promise<void> {
  const ok = await store.sendMessage();
  if (ok) {
    showUiToast({ kind: 'success', text: '已发送续写指令。' });
  } else {
    markExternalError(CONTINUATION_COPY.session.sendFailed);
  }
}

async function onPause(): Promise<void> {
  const ok = await store.pauseRun();
  if (ok) showUiToast({ kind: 'info', text: '已暂停续写。' });
  else markExternalError('暂停续写失败。');
}

async function onStop(): Promise<void> {
  const ok = await store.stop();
  if (ok) showUiToast({ kind: 'info', text: CONTINUATION_COPY.session.stopRequested });
  else markExternalError('停止续写失败。');
}

async function onApplyOutline(): Promise<void> {
  const ok = await store.applyOutline();
  if (ok) {
    showUiToast({ kind: 'success', text: CONTINUATION_COPY.outline.applySuccess });
  } else {
    markExternalError(store.outlineDraftError || CONTINUATION_COPY.outline.applyFailed);
  }
}

async function onRefreshMaterials(): Promise<void> {
  if (materialsBusy.value) return;
  materialsBusy.value = 'refresh';
  try {
    await store.refreshMaterials();
  } finally {
    materialsBusy.value = null;
  }
}

async function onImportMaterials(): Promise<void> {
  if (materialsBusy.value) return;
  materialsBusy.value = 'import';
  try {
    const ok = await store.importMaterials();
    if (ok) {
      showUiToast({ kind: 'success', text: CONTINUATION_COPY.materials.importSuccess });
    } else {
      markExternalError(CONTINUATION_COPY.materials.importFailed);
    }
  } finally {
    materialsBusy.value = null;
  }
}

async function onExportMaterials(): Promise<void> {
  if (materialsBusy.value) return;
  materialsBusy.value = 'export';
  try {
    const data = await store.exportMaterials();
    if (data === null || data === undefined) {
      markExternalError(CONTINUATION_COPY.materials.exportFailed);
      return;
    }
    downloadJsonFile(`unbirth-continuation-materials-${new Date().toISOString().slice(0, 10)}.json`, data);
    showUiToast({ kind: 'success', text: CONTINUATION_COPY.materials.exportSuccess });
  } finally {
    materialsBusy.value = null;
  }
}

async function onClearMaterials(): Promise<void> {
  const confirmed = await requestConfirm({
    title: CONTINUATION_COPY.materials.clearConfirmTitle,
    message: CONTINUATION_COPY.materials.clearConfirmMessage,
    confirmLabel: CONTINUATION_COPY.materials.clearConfirmLabel,
    confirmVariant: 'danger',
  });
  if (!confirmed) return;
  store.clearMaterials();
  showUiToast({ kind: 'success', text: CONTINUATION_COPY.materials.clearSuccess });
}

function isFixBusy(action: 'apply' | 'dismiss' | 'retry', id: string): boolean {
  return fixBusy.value === `${action}:${id}`;
}

async function onFixAction(action: 'apply' | 'dismiss' | 'retry', id: string): Promise<void> {
  if (fixBusy.value) return;
  fixBusy.value = `${action}:${id}`;
  let ok = false;
  try {
    if (action === 'apply') ok = await store.applyPendingFix(id);
    else if (action === 'dismiss') ok = await store.dismissPendingFix(id);
    else ok = await store.retryPendingFix(id);
  } finally {
    fixBusy.value = null;
  }
  if (ok) {
    const text = action === 'apply'
      ? '已应用待修复资料。'
      : action === 'dismiss'
        ? '已忽略待修复资料。'
        : '已重试待修复资料。';
    showUiToast({ kind: 'success', text });
  } else {
    const fallback = action === 'apply'
      ? '应用待修复项失败。'
      : action === 'dismiss'
        ? '忽略待修复项失败。'
        : '重试待修复项失败。';
    markExternalError(fallback);
  }
}

async function saveSettings(): Promise<void> {
  if (settingsSaving.value) return;
  settingsSaving.value = true;
  try {
    const next = cloneValue(settingsDraft.value);
    const result = settingsStore.patch({
      continuationGlobalSettings: next,
      continuationSettings: next,
    });
    if (!result.ok) {
      showUiToast({ kind: 'error', text: result.message || CONTINUATION_COPY.settings.saveFailed });
      return;
    }
    settingsDirty.value = false;
    settingsDraft.value = loadContinuationSettings();
    showUiToast({ kind: 'success', text: CONTINUATION_COPY.settings.saved });
    const warning = result.postCommitWarnings?.[0];
    if (warning) showUiToast({ kind: 'warning', text: warning });
  } finally {
    settingsSaving.value = false;
  }
}

function resetSettingsDraft(): void {
  settingsDraft.value = createDefaultContinuationSettings();
  settingsDirty.value = true;
}

function stopReasonText(reason: ContinuationStopReason | string | null): string {
  if (!reason) return '';
  return STOP_REASON_LABELS[reason as ContinuationStopReason] ?? String(reason);
}

function stageStatusLabel(status: ContinuationStageStatus): string {
  return CONTINUATION_COPY.stageStatus[STAGE_STATUS_KEYS[status] ?? 'planning'];
}

function stageStatusTone(status: ContinuationStageStatus): 'neutral' | 'accent' | 'success' | 'warn' | 'danger' {
  return STAGE_STATUS_TONES[status] ?? 'neutral';
}

function fixStateLabel(state: string): string {
  return FIX_STATE_LABELS[state] ?? state;
}

function fixStateTone(state: string): 'neutral' | 'success' | 'warn' {
  return FIX_STATE_TONES[state] ?? 'neutral';
}

function pacingLabel(value: string): string {
  return PACING_LABELS[value] ?? value;
}

function functionLabel(value: string): string {
  return FUNCTION_LABELS[value] ?? value;
}

function deltaLabel(value: string): string {
  return DELTA_LABELS[value] ?? value;
}

function tempoLabel(value: string): string {
  return TEMPO_LABELS[value] ?? value;
}

function revisionReasonLabel(reason: string): string {
  return REVISION_REASON_LABELS[reason] ?? reason;
}

function timelineLabel(kind: string): string {
  return TIMELINE_LABELS[kind] ?? kind;
}

function timelineDetail(entry: ContinuationTimelineEntry): string {
  const parts: string[] = [];
  if (typeof entry.revision === 'number') parts.push(`修订 r${entry.revision}`);
  if (typeof entry.messageIndex === 'number') parts.push(`楼层 ${entry.messageIndex}`);
  if (entry.errorCode) parts.push(entry.errorCode);
  return parts.join(' · ');
}

function formatTime(at: number): string {
  try {
    return new Date(at).toLocaleTimeString('zh-CN', { hour12: false });
  } catch {
    return '';
  }
}

onMounted(() => {
  void store.refresh();
  store.connectSubscription();
  store.refreshClock();
  clockTimer = setInterval(() => store.refreshClock(), 1000);
});

onBeforeUnmount(() => {
  store.disconnectSubscription();
  if (clockTimer !== null) {
    clearInterval(clockTimer);
    clockTimer = null;
  }
});
</script>

<style scoped>
.continuation-page {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s4, 16px);
  min-width: 0;
  color: var(--ub-text, var(--acu-text-1, #e8ebf2));
}

.ub-page__head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--ub-s4, 16px);
  flex-wrap: wrap;
}

.ub-page__titles {
  min-width: 0;
}

.ub-page__title {
  margin: 0;
  font-size: 20px;
  font-weight: 700;
  letter-spacing: -0.01em;
  line-height: 1.3;
}

.ub-page__lead {
  margin: 6px 0 0;
  max-width: 72ch;
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-size: var(--ub-fs-sm, 13px);
  line-height: 1.6;
}

.ub-page__head-actions {
  display: flex;
  align-items: center;
  gap: var(--ub-s3, 12px);
  flex-wrap: wrap;
  min-width: 0;
}

.ub-alert {
  display: flex;
  align-items: flex-start;
  gap: var(--ub-s2, 8px);
  padding: 10px 12px;
  border: 1px solid var(--ub-border, #2c3342);
  border-radius: var(--ub-radius, 10px);
  font-size: var(--ub-fs-sm, 13px);
  line-height: 1.55;
  overflow-wrap: anywhere;
}

.ub-alert--danger {
  border-color: color-mix(in srgb, var(--ub-danger, #f05a65) 45%, transparent);
  background: color-mix(in srgb, var(--ub-danger, #f05a65) 10%, transparent);
  color: var(--ub-danger, #f05a65);
}

.continuation-layout {
  display: grid;
  grid-template-columns: minmax(0, 1.15fr) minmax(0, 0.85fr);
  gap: var(--ub-s4, 16px);
  align-items: start;
}

.continuation-col {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s4, 16px);
  min-width: 0;
}

.card-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
  flex-wrap: wrap;
}

.stat-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: var(--ub-s2, 8px);
  margin-bottom: var(--ub-s3, 12px);
}

.stat-tile {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  padding: 10px 12px;
  border: 1px solid var(--ub-border, #2c3342);
  border-radius: var(--ub-radius, 10px);
  background: var(--ub-surface-2, #1e232d);
}

.stat-tile__label {
  color: var(--ub-text-muted, #8d96a8);
  font-size: var(--ub-fs-xs, 12px);
  line-height: 1.4;
}

.stat-tile__value {
  color: var(--ub-text, #e8ebf2);
  font-size: 16px;
  font-weight: 700;
  line-height: 1.3;
  overflow-wrap: anywhere;
}

.stat-tile__value small {
  color: var(--ub-text-muted, #8d96a8);
  font-size: 12px;
  font-weight: 500;
}

.stat-tile__value--sm {
  font-size: 13px;
}

.progress-track {
  height: 6px;
  margin-bottom: var(--ub-s3, 12px);
  border-radius: 999px;
  background: var(--ub-surface-2, #1e232d);
  overflow: hidden;
}

.progress-track__bar {
  display: block;
  height: 100%;
  border-radius: inherit;
  background: var(--ub-accent, #6d8cff);
  transition: width 0.24s ease;
}

.session-note {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 0 0 var(--ub-s3, 12px);
  padding: 8px 10px;
  border-radius: var(--ub-radius, 9px);
  background: var(--ub-accent-soft, color-mix(in srgb, var(--ub-accent, #6d8cff) 12%, transparent));
  color: var(--ub-accent, #6d8cff);
  font-size: var(--ub-fs-xs, 12px);
  line-height: 1.5;
}

.control-row {
  display: flex;
  align-items: center;
  gap: var(--ub-s2, 8px);
  flex-wrap: wrap;
  margin-top: var(--ub-s3, 12px);
}

.control-hint {
  margin: 8px 0 0;
  color: var(--ub-text-muted, #8d96a8);
  font-size: var(--ub-fs-xs, 12px);
  line-height: 1.5;
}

.outline-editor {
  margin-top: var(--ub-s4, 16px);
  padding-top: var(--ub-s4, 16px);
  border-top: 1px solid var(--ub-border, #232a37);
}

.outline-editor__head {
  margin-bottom: var(--ub-s2, 8px);
}

.section-title {
  margin: 0;
  color: var(--ub-text, #e8ebf2);
  font-size: var(--ub-fs-md, 14px);
  font-weight: 700;
  line-height: 1.4;
}

.section-desc {
  margin: 4px 0 0;
  color: var(--ub-text-muted, #8d96a8);
  font-size: var(--ub-fs-xs, 12px);
  line-height: 1.55;
}

.field-error {
  margin: 6px 0 0;
  color: var(--ub-danger, #f05a65);
  font-size: var(--ub-fs-xs, 12px);
}

.stage-tabs {
  display: flex;
  align-items: stretch;
  gap: var(--ub-s2, 8px);
  margin-bottom: var(--ub-s3, 12px);
  overflow-x: auto;
  padding-bottom: 2px;
}

.stage-tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: 0 0 auto;
  padding: 6px 10px;
  border: 1px solid var(--ub-border, #2c3342);
  border-radius: var(--ub-radius, 9px);
  background: var(--ub-surface-2, #1e232d);
  color: var(--ub-text-muted, #b8c0cf);
  font: inherit;
  font-size: var(--ub-fs-xs, 12px);
  font-weight: 600;
  cursor: pointer;
  transition: border-color 0.14s ease, background-color 0.14s ease, color 0.14s ease;
}

.stage-tab:hover {
  border-color: var(--ub-accent, #6d8cff);
  color: var(--ub-text, #e8ebf2);
}

.stage-tab:focus-visible {
  outline: 2px solid var(--ub-accent, #6d8cff);
  outline-offset: 2px;
}

.stage-tab.is-active {
  border-color: var(--ub-accent, #6d8cff);
  background: var(--ub-accent-soft, color-mix(in srgb, var(--ub-accent, #6d8cff) 14%, transparent));
  color: var(--ub-accent, #6d8cff);
}

.stage-detail {
  padding: 12px;
  border: 1px solid var(--ub-border, #2c3342);
  border-radius: var(--ub-radius, 10px);
  background: var(--ub-surface-2, #1e232d);
}

.stage-detail__head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--ub-s2, 8px);
  flex-wrap: wrap;
}

.stage-detail__titles {
  min-width: 0;
}

.stage-detail__title {
  margin: 0;
  font-size: 14px;
  font-weight: 700;
  line-height: 1.4;
}

.stage-detail__goal {
  margin: 4px 0 0;
  color: var(--ub-text-muted, #b8c0cf);
  font-size: var(--ub-fs-xs, 12px);
  line-height: 1.55;
  overflow-wrap: anywhere;
}

.stage-detail__chips {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.stage-detail__replan {
  margin: 10px 0 0;
  padding: 8px 10px;
  border-left: 3px solid var(--ub-warn, #e6a23c);
  border-radius: 4px;
  background: var(--ub-warn-soft, color-mix(in srgb, var(--ub-warn, #e6a23c) 12%, transparent));
  color: var(--ub-text-muted, #b8c0cf);
  font-size: var(--ub-fs-xs, 12px);
  line-height: 1.55;
  overflow-wrap: anywhere;
}

.stage-detail__empty {
  margin: 10px 0 0;
  color: var(--ub-text-muted, #8d96a8);
  font-size: var(--ub-fs-xs, 12px);
}

.outline-nodes {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin: 12px 0 0;
  padding: 0;
  list-style: none;
}

.outline-node {
  padding: 10px;
  border: 1px solid var(--ub-border, #2c3342);
  border-radius: var(--ub-radius, 9px);
  background: var(--ub-surface, #161a22);
}

.outline-node__head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.outline-node__index {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 20px;
  height: 20px;
  border-radius: 999px;
  background: var(--ub-accent-soft, color-mix(in srgb, var(--ub-accent, #6d8cff) 16%, transparent));
  color: var(--ub-accent, #6d8cff);
  font-size: 11px;
  font-weight: 700;
}

.outline-node__title {
  flex: 1 1 auto;
  min-width: 0;
  font-size: 13px;
  font-weight: 700;
  overflow-wrap: anywhere;
}

.outline-node__goal {
  margin: 6px 0 0;
  color: var(--ub-text-muted, #b8c0cf);
  font-size: var(--ub-fs-xs, 12px);
  line-height: 1.55;
  overflow-wrap: anywhere;
}

.outline-turns {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 8px 0 0;
  padding: 0;
  list-style: none;
}

.outline-turn {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  padding: 6px 8px;
  border-radius: 6px;
  background: var(--ub-surface-2, #1e232d);
  font-size: var(--ub-fs-xs, 12px);
  line-height: 1.5;
}

.outline-turn__goal {
  flex: 1 1 180px;
  min-width: 0;
  overflow-wrap: anywhere;
}

.outline-turn__tags {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
}

.stage-json {
  margin-top: 12px;
  font-size: var(--ub-fs-xs, 12px);
}

.stage-json summary {
  color: var(--ub-text-muted, #b8c0cf);
  font-weight: 600;
  cursor: pointer;
}

.stage-json pre {
  margin: 8px 0 0;
  max-height: 220px;
  padding: 10px;
  overflow: auto;
  border: 1px solid var(--ub-border, #2c3342);
  border-radius: 8px;
  background: var(--ub-input-bg, #0f1218);
  color: var(--ub-text-muted, #b8c0cf);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11px;
  line-height: 1.55;
  white-space: pre-wrap;
  word-break: break-word;
}

.timeline {
  margin-top: var(--ub-s4, 16px);
  padding-top: var(--ub-s3, 12px);
  border-top: 1px solid var(--ub-border, #232a37);
}

.timeline-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 8px 0 0;
  padding: 0;
  max-height: 220px;
  overflow-y: auto;
  list-style: none;
}

.timeline-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 0;
  font-size: var(--ub-fs-xs, 12px);
  line-height: 1.5;
}

.timeline-item__dot {
  flex: 0 0 auto;
  width: 7px;
  height: 7px;
  border-radius: 999px;
  background: var(--ub-text-muted, #8d96a8);
}

.timeline-item__dot--turn_completed,
.timeline-item__dot--stage_completed {
  background: var(--ub-success, #35c27e);
}

.timeline-item__dot--outline_ready,
.timeline-item__dot--turn_sent {
  background: var(--ub-accent, #6d8cff);
}

.timeline-item__dot--failed {
  background: var(--ub-danger, #f05a65);
}

.timeline-item__dot--paused,
.timeline-item__dot--stopped,
.timeline-item__dot--turn_retry {
  background: var(--ub-warn, #e6a23c);
}

.timeline-item__label {
  flex: 0 0 auto;
  font-weight: 600;
}

.timeline-item__meta {
  flex: 1 1 auto;
  min-width: 0;
  color: var(--ub-text-muted, #8d96a8);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.timeline-item__time {
  flex: 0 0 auto;
  color: var(--ub-text-muted, #8d96a8);
  font-variant-numeric: tabular-nums;
}

.material-toolbar {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  margin-bottom: var(--ub-s2, 8px);
}

.material-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.material-row {
  padding: 10px;
  border: 1px solid var(--ub-border, #2c3342);
  border-radius: var(--ub-radius, 9px);
  background: var(--ub-surface-2, #1e232d);
  transition: border-color 0.14s ease, background-color 0.14s ease;
}

.material-row.is-selected {
  border-color: color-mix(in srgb, var(--ub-accent, #6d8cff) 55%, var(--ub-border, #2c3342));
  background: color-mix(in srgb, var(--ub-accent, #6d8cff) 7%, var(--ub-surface-2, #1e232d));
}

.material-row__check {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  cursor: pointer;
  user-select: none;
}

.material-row__check input[type='checkbox'] {
  flex: 0 0 auto;
  width: 16px;
  height: 16px;
  margin: 2px 0 0;
  accent-color: var(--ub-accent, #6d8cff);
  cursor: pointer;
}

.material-row__body {
  display: flex;
  flex-direction: column;
  gap: 4px;
  flex: 1 1 auto;
  min-width: 0;
}

.material-row__title {
  font-size: 13px;
  font-weight: 600;
  line-height: 1.4;
}

.material-row__meta {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  color: var(--ub-text-muted, #8d96a8);
  font-size: var(--ub-fs-xs, 12px);
  line-height: 1.4;
}

.material-row__items {
  margin: 6px 0 0 26px;
  color: var(--ub-text-muted, #8d96a8);
  font-size: var(--ub-fs-xs, 12px);
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.material-row__items.is-empty {
  opacity: 0.72;
}

.material-summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--ub-s2, 8px);
  flex-wrap: wrap;
  margin-top: var(--ub-s3, 12px);
  padding: 8px 10px;
  border-radius: var(--ub-radius, 9px);
  background: var(--ub-surface-2, #1e232d);
  color: var(--ub-text-muted, #b8c0cf);
  font-size: var(--ub-fs-xs, 12px);
}

.material-summary strong {
  color: var(--ub-accent, #6d8cff);
}

.fix-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.fix-card {
  padding: 10px 12px;
  border: 1px solid var(--ub-border, #2c3342);
  border-radius: var(--ub-radius, 10px);
  background: var(--ub-surface-2, #1e232d);
}

.fix-card--applied {
  opacity: 0.72;
}

.fix-card--dismissed {
  opacity: 0.58;
}

.fix-card__head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.fix-card__title {
  font-size: 13px;
  font-weight: 700;
  line-height: 1.4;
}

.fix-card__attempts {
  margin-left: auto;
  color: var(--ub-text-muted, #8d96a8);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}

.fix-card__detail {
  margin: 8px 0 0;
  color: var(--ub-text, #e8ebf2);
  font-size: var(--ub-fs-xs, 12px);
  line-height: 1.55;
  overflow-wrap: anywhere;
}

.fix-card__meta {
  margin: 6px 0 0;
  color: var(--ub-text-muted, #8d96a8);
  font-size: 11px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.fix-card__actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  margin-top: 10px;
}

.settings-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}

.switch-stack {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin-top: var(--ub-s3, 12px);
}

.settings-section-title {
  margin-top: var(--ub-s4, 16px);
  padding-top: var(--ub-s3, 12px);
  border-top: 1px solid var(--ub-border, #232a37);
}

.settings-section-title + .switch-stack,
.settings-section-title + .settings-grid {
  margin-top: 10px;
}

.footer-note {
  flex: 1 1 200px;
  min-width: 0;
  color: var(--ub-text-muted, #8d96a8);
  font-size: 11px;
  line-height: 1.5;
}

@media (max-width: 1020px) {
  .continuation-layout {
    grid-template-columns: minmax(0, 1fr);
  }
}

@media (max-width: 640px) {
  .stat-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .settings-grid {
    grid-template-columns: minmax(0, 1fr);
  }

  .ub-page__head-actions {
    width: 100%;
  }
}

@media (prefers-reduced-motion: reduce) {
  .progress-track__bar,
  .stage-tab,
  .material-row {
    transition: none;
  }
}
</style>

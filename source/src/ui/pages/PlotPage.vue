<template>
  <div class="ub-page ub-plot-page">
    <header class="ub-page__head">
      <div class="ub-page__heading">
        <h2 class="ub-page__title">{{ PAGE_BY_ID.plot.title }}</h2>
        <p class="ub-page__lead">{{ PLOT_COPY.lead }}</p>
      </div>
      <div class="ub-page__head-actions">
        <UbBadge :tone="plotStore.enabled ? 'success' : 'neutral'">
          {{ plotStore.enabled ? STATUS_LABELS.enabled : STATUS_LABELS.disabled }}
        </UbBadge>
        <UbButton variant="secondary" size="sm" :loading="plotStore.busyAction === 'refresh'" @click="refreshAll">
          {{ COMMON_ACTIONS.refresh }}
        </UbButton>
      </div>
    </header>

    <p v-if="plotStore.lastError" class="ub-inline-error ub-page__error">
      <i class="fa-solid fa-triangle-exclamation" aria-hidden="true"></i>
      {{ plotStore.lastError }}
    </p>

    <UbTabs v-model="activeTab" :items="tabItems" variant="tabs" aria-label="剧情推进分栏" />

    <!-- ══ 剧情推进 ══ -->
    <div v-if="activeTab === 'plot'" class="ub-tab-panel">
      <UbCard :title="PLOT_COPY.basic.title">
        <div class="ub-switch-stack">
          <UbSwitch
            :model-value="plotStore.enabled"
            label="开启剧情推进"
            description="默认开启。关闭后不再执行剧情推进任务，仅保留其余已开启功能。"
            @update:model-value="onPlotEnabled"
          />
          <UbSwitch
            :model-value="plotStore.pendingDisguiseEnabled"
            :label="PLOT_COPY.disguise.pendingDisguiseEnabled"
            :description="PLOT_COPY.disguise.description"
            @update:model-value="onPendingDisguise"
          />
        </div>
      </UbCard>

      <UbCard :title="PLOT_COPY.preset.title" :subtitle="PLOT_COPY.preset.description">
        <template #header-actions>
          <UbBadge v-if="presetDirty" tone="warn">{{ STATUS_LABELS.dirty }}</UbBadge>
          <UbBadge v-if="activePreset && plotStore.defaultPresetName === activePreset.name" tone="accent">
            {{ STATUS_LABELS.globalDefault }}
          </UbBadge>
        </template>

        <UbEmptyState
          v-if="!plotStore.presets.length"
          :title="PLOT_COPY.preset.noPreset"
          :description="PLOT_COPY.preset.description"
          icon="fa-solid fa-route"
        >
          <template #action>
            <UbButton variant="primary" @click="openNewPresetModal">{{ PLOT_COPY.preset.createFromDefault }}</UbButton>
          </template>
        </UbEmptyState>

        <template v-else>
          <div class="ub-form-grid">
            <UbSelect
              :label="PLOT_COPY.preset.choosePreset"
              :model-value="plotStore.activePresetName"
              :options="presetSelectOptions"
              :placeholder="PLOT_COPY.preset.choosePreset"
              @update:model-value="onSwitchPreset"
            />
            <UbSelect
              :label="PLOT_COPY.preset.plotApiPreset"
              :model-value="plotStore.pageApiPresetName"
              :options="pageApiPresetOptions"
              :hint="PLOT_COPY.preset.plotApiPresetHint"
              @update:model-value="onPageApiPresetChange"
            />
          </div>
          <div class="ub-actions-row">
            <UbButton variant="primary" :loading="plotStore.busyAction === 'save-preset'" :disabled="!activePreset" @click="onSavePreset">
              {{ COMMON_ACTIONS.save }}
            </UbButton>
            <UbButton variant="secondary" @click="openNewPresetModal">{{ PLOT_COPY.preset.createFromDefault }}</UbButton>
            <UbButton variant="secondary" :disabled="!activePreset" @click="onDuplicatePreset">复制预设</UbButton>
            <UbButton variant="secondary" :disabled="!activePreset" @click="openRenamePresetModal">{{ COMMON_ACTIONS.rename }}</UbButton>
            <UbButton
              variant="outline"
              :disabled="!activePreset || plotStore.defaultPresetName === activePreset.name"
              @click="onSetDefaultPreset"
            >
              {{ PLOT_COPY.preset.setDefault }}
            </UbButton>
            <UbButton variant="secondary" @click="onExportPresets">{{ PLOT_COPY.preset.exportJson }}</UbButton>
            <UbButton variant="secondary" @click="triggerImport">{{ PLOT_COPY.preset.importJson }}</UbButton>
            <UbButton variant="danger" :disabled="!activePreset" @click="onDeletePreset">{{ PLOT_COPY.preset.deletePreset }}</UbButton>
            <input ref="importInput" class="ub-hidden-file" type="file" accept="application/json,.json" @change="onImportFile" />
          </div>
        </template>
      </UbCard>

      <UbCard v-if="activePreset" :title="PLOT_COPY.tasks.title" :subtitle="PLOT_COPY.tasks.description">
        <template #header-actions>
          <UbButton variant="primary" size="sm" @click="addTask">{{ PLOT_COPY.tasks.addTask }}</UbButton>
        </template>

        <UbEmptyState
          v-if="!plotStore.activeTasks.length"
          :title="PLOT_COPY.tasks.empty"
          :description="PLOT_COPY.tasks.description"
          icon="fa-solid fa-list-check"
        />

        <ul v-else class="ub-task-list">
          <li
            v-for="task in plotStore.activeTasks"
            :key="task.id"
            class="ub-task"
            :class="{ 'is-expanded': expandedTaskId === task.id, 'is-disabled': !task.enabled }"
          >
            <div class="ub-task__head">
              <UbSwitch
                :model-value="task.enabled"
                @update:model-value="(value) => updateTask(task.id, { enabled: value })"
              />
              <button
                type="button"
                class="ub-task__toggle"
                :aria-expanded="expandedTaskId === task.id"
                @click="toggleTask(task)"
              >
                <span class="ub-task__name">{{ task.name || '未命名任务' }}</span>
                <UbBadge size="sm" tone="neutral">{{ PLOT_COPY.tasks.stage }} {{ task.stage || 0 }}</UbBadge>
                <UbBadge size="sm" tone="accent">{{ PLOT_COPY.tasks.order }} {{ task.order ?? 0 }}</UbBadge>
                <UbBadge v-if="task.extractTags" size="sm" tone="success">{{ task.extractTags }}</UbBadge>
                <i class="ub-task__chevron fa-solid fa-chevron-down" aria-hidden="true"></i>
              </button>
              <div class="ub-task__actions">
                <UbButton variant="ghost" size="sm" title="上移" @click="moveTask(task.id, -1)">↑</UbButton>
                <UbButton variant="ghost" size="sm" title="下移" @click="moveTask(task.id, 1)">↓</UbButton>
                <UbButton variant="ghost" size="sm" @click="onDeleteTask(task)">{{ COMMON_ACTIONS.delete }}</UbButton>
              </div>
            </div>

            <div v-if="expandedTaskId === task.id" class="ub-task__body">
              <div class="ub-form-grid">
                <UbInput
                  :model-value="task.name"
                  :label="PLOT_COPY.tasks.taskName"
                  :placeholder="PLOT_COPY.tasks.taskNamePlaceholder"
                  @update:model-value="(value) => updateTask(task.id, { name: String(value) })"
                />
                <UbSelect
                  :label="PLOT_COPY.tasks.taskApiPreset"
                  :model-value="plotStore.taskApiOverrides[task.id] ?? ''"
                  :options="taskApiPresetOptions"
                  :hint="PLOT_COPY.tasks.taskApiPresetHint"
                  @update:model-value="(value) => onTaskApiPresetChange(task.id, value)"
                />
                <UbInput
                  :model-value="task.description"
                  :label="PLOT_COPY.tasks.taskDescription"
                  :placeholder="PLOT_COPY.tasks.taskDescriptionPlaceholder"
                  :hint="PLOT_COPY.tasks.taskDescriptionHint"
                  @update:model-value="(value) => updateTask(task.id, { description: String(value) })"
                />
                <UbInput
                  :model-value="task.triggerWhen"
                  :label="PLOT_COPY.tasks.triggerWhen"
                  :placeholder="PLOT_COPY.tasks.triggerWhenPlaceholder"
                  :hint="PLOT_COPY.tasks.triggerWhenHint"
                  @update:model-value="(value) => updateTask(task.id, { triggerWhen: String(value) })"
                />
              </div>

              <div class="ub-form-grid ub-form-grid--4">
                <UbInput
                  type="number"
                  :min="0"
                  :model-value="task.stage"
                  :label="PLOT_COPY.tasks.stage"
                  :hint="PLOT_COPY.tasks.stageHint"
                  @update:model-value="(value) => onTaskStageInput(task, value)"
                />
                <UbInput
                  type="number"
                  :min="0"
                  :model-value="task.order"
                  :label="PLOT_COPY.tasks.order"
                  :hint="PLOT_COPY.tasks.orderHint"
                  @update:model-value="(value) => onTaskOrderInput(task, value)"
                />
                <UbInput
                  type="number"
                  :min="0"
                  :model-value="task.minLength"
                  :label="PLOT_COPY.tasks.minLength"
                  :hint="PLOT_COPY.tasks.minLengthHint"
                  @update:model-value="(value) => updateTask(task.id, { minLength: Math.max(0, Math.round(toNumber(value, task.minLength ?? 0))) })"
                />
                <UbInput
                  type="number"
                  :min="0"
                  :model-value="task.maxRetries"
                  :label="PLOT_COPY.tasks.maxRetries"
                  :hint="PLOT_COPY.tasks.maxRetriesHint"
                  @update:model-value="(value) => updateTask(task.id, { maxRetries: Math.max(0, Math.round(toNumber(value, task.maxRetries ?? 0))) })"
                />
              </div>

              <div class="ub-form-grid">
                <UbInput
                  :model-value="task.extractTags"
                  placeholder="recall,supplement"
                  :label="PLOT_COPY.tasks.extractTags"
                  :hint="PLOT_COPY.tasks.extractTagsHint"
                  @update:model-value="(value) => updateTask(task.id, { extractTags: String(value) })"
                />
                <UbInput
                  :model-value="task.extractInjectTags"
                  :label="PLOT_COPY.tasks.extractInjectTags"
                  :hint="PLOT_COPY.tasks.extractInjectTagsHint"
                  @update:model-value="(value) => updateTask(task.id, { extractInjectTags: String(value) })"
                />
              </div>

              <UbSwitch
                :model-value="task.allowEmptyTags"
                :label="PLOT_COPY.tasks.allowEmptyTags"
                :description="PLOT_COPY.tasks.allowEmptyTagsHint"
                @update:model-value="(value) => updateTask(task.id, { allowEmptyTags: value })"
              />

              <UbInput
                type="textarea"
                :rows="3"
                :model-value="task.finalDirectiveTemplate"
                :label="PLOT_COPY.tasks.finalDirectiveTemplate"
                :hint="PLOT_COPY.tasks.finalDirectiveHint"
                @update:model-value="(value) => updateTask(task.id, { finalDirectiveTemplate: String(value) })"
              />

              <div class="ub-prompt-editor">
                <div class="ub-prompt-editor__head">
                  <h5>{{ PLOT_COPY.tasks.promptSegments }}</h5>
                  <UbButton variant="ghost" size="sm" @click="addPromptSegment(task)">{{ COMMON_ACTIONS.add }}</UbButton>
                </div>
                <p v-if="!task.promptGroup.length" class="ub-inline-hint">{{ PLOT_COPY.prompts.empty }}</p>
                <div v-for="(segment, index) in task.promptGroup" :key="index" class="ub-prompt-segment">
                  <div class="ub-prompt-segment__top">
                    <UbInput
                      :model-value="segment.role"
                      label="角色"
                      placeholder="system / user / assistant"
                      @update:model-value="(value) => updatePromptSegment(task, index, { role: String(value) })"
                    />
                    <UbButton variant="ghost" size="sm" @click="removePromptSegment(task, index)">
                      {{ COMMON_ACTIONS.remove }}
                    </UbButton>
                  </div>
                  <UbInput
                    type="textarea"
                    :rows="3"
                    :model-value="segment.content"
                    placeholder="提示词段内容"
                    @update:model-value="(value) => updatePromptSegment(task, index, { content: String(value) })"
                  />
                </div>
              </div>
            </div>
          </li>
        </ul>
      </UbCard>
    </div>

    <!-- ══ 自动循环 ══ -->
    <div v-if="activeTab === 'loop'" class="ub-tab-panel">
      <UbCard v-if="!activePreset" :title="PLOT_COPY.loop.title" :subtitle="PLOT_COPY.loop.description">
        <UbEmptyState
          :title="PLOT_COPY.preset.noPreset"
          description="循环设置保存在剧情推进预设中，请先在「剧情推进」标签创建或选择预设。"
          icon="fa-solid fa-rotate"
        />
      </UbCard>

      <template v-else>
        <UbCard :title="PLOT_COPY.loop.title" :subtitle="PLOT_COPY.loop.description">
          <template #header-actions>
            <UbBadge v-if="loopDirty" tone="warn">{{ STATUS_LABELS.dirty }}</UbBadge>
            <UbBadge tone="accent">{{ activePreset.name }}</UbBadge>
          </template>

          <div class="ub-form-grid ub-form-grid--3">
            <UbInput
              type="number"
              :min="1"
              :max="1000"
              :model-value="loopMaxIterations"
              label="最大迭代次数"
              hint="自动循环最多连续执行的轮数上限，达到后按阶段上限停止。"
              @update:model-value="onLoopMaxIterationsInput"
            />
            <UbInput
              type="number"
              :min="0"
              :step="1"
              :model-value="loopDraft.loopDelay"
              :label="PLOT_COPY.loop.loopDelay"
              @update:model-value="onLoopDelayInput"
            />
            <UbInput
              type="number"
              :min="0"
              :step="1"
              :model-value="loopDraft.retryDelay"
              :label="PLOT_COPY.loop.retryDelay"
              @update:model-value="onLoopRetryDelayInput"
            />
            <UbInput
              type="number"
              :min="0"
              :step="1"
              :model-value="loopDraft.loopTotalDuration"
              :label="PLOT_COPY.loop.loopTotalDuration"
              @update:model-value="onLoopTotalDurationInput"
            />
            <UbInput
              type="number"
              :min="0"
              :step="1"
              :model-value="loopDraft.maxRetries"
              :label="PLOT_COPY.loop.maxRetries"
              @update:model-value="onLoopMaxRetriesInput"
            />
            <UbInput
              :model-value="loopDraft.loopTags"
              :label="PLOT_COPY.loop.loopTags"
              :hint="PLOT_COPY.loop.loopTagsHint"
              @update:model-value="onLoopTagsInput"
            />
          </div>

          <UbSwitch
            class="ub-loop-stop"
            :model-value="loopStopOnError"
            label="出错时停止"
            description="开启后单轮执行出错即停止循环；关闭时按重试设置自动重试。"
            @update:model-value="onLoopStopOnErrorChange"
          />

          <div class="ub-actions-row">
            <UbButton
              variant="primary"
              :loading="plotStore.busyAction === 'save-preset'"
              :disabled="!loopDirty"
              @click="onSaveLoopSettings"
            >
              {{ COMMON_ACTIONS.save }}
            </UbButton>
            <UbButton variant="secondary" :disabled="!loopDirty" @click="loadLoopDraft">放弃修改</UbButton>
          </div>
        </UbCard>

        <UbCard title="自动循环控制" subtitle="循环间隔、重试间隔与总时长来自当前预设的循环设置；最大迭代次数与出错停止为本地界面配置。">
          <template #header-actions>
            <UbBadge :tone="autoLoopStatus.tone">{{ autoLoopStatus.label }}</UbBadge>
          </template>

          <div class="ub-stat-grid">
            <div class="ub-stat">
              <span class="ub-stat__label">当前轮次</span>
              <span class="ub-stat__value">{{ autoLoop.currentIteration }}</span>
            </div>
            <div class="ub-stat">
              <span class="ub-stat__label">重试次数</span>
              <span class="ub-stat__value">{{ autoLoop.retryCount }}</span>
            </div>
            <div class="ub-stat">
              <span class="ub-stat__label">开始时间</span>
              <span class="ub-stat__value">{{ formatDateTime(autoLoop.startedAt) }}</span>
            </div>
            <div class="ub-stat">
              <span class="ub-stat__label">截止时间</span>
              <span class="ub-stat__value">{{ formatDateTime(autoLoop.deadlineAt) }}</span>
            </div>
            <div class="ub-stat">
              <span class="ub-stat__label">剩余时间</span>
              <span class="ub-stat__value">{{ remainingText }}</span>
            </div>
            <div class="ub-stat">
              <span class="ub-stat__label">上次运行</span>
              <span class="ub-stat__value">{{ formatDateTime(autoLoop.lastRunAt) }}</span>
            </div>
            <div class="ub-stat">
              <span class="ub-stat__label">停止原因</span>
              <span class="ub-stat__value">{{ autoLoop.stopReason ? stopReasonLabel(autoLoop.stopReason) : '—' }}</span>
            </div>
            <div class="ub-stat">
              <span class="ub-stat__label">错误</span>
              <span class="ub-stat__value" :class="{ 'is-error': !!autoLoop.lastError }">{{ autoLoop.lastError || '—' }}</span>
            </div>
          </div>

          <div class="ub-actions-row">
            <UbButton
              variant="primary"
              :loading="plotStore.autoLoopBusy"
              :disabled="plotStore.autoLoopBusy || autoLoop.active"
              @click="onStartLoop"
            >
              <i class="fa-solid fa-play" aria-hidden="true"></i>
              {{ PLOT_COPY.loop.start }}
            </UbButton>
            <UbButton
              variant="outline"
              :disabled="plotStore.autoLoopBusy || !autoLoop.active"
              @click="onPauseLoop"
            >
              <i class="fa-solid fa-pause" aria-hidden="true"></i>
              暂停循环
            </UbButton>
            <UbButton
              variant="danger"
              :disabled="plotStore.autoLoopBusy || (!autoLoop.active && !autoLoop.enabled)"
              @click="onStopLoop"
            >
              <i class="fa-solid fa-stop" aria-hidden="true"></i>
              {{ PLOT_COPY.loop.stop }}
            </UbButton>
            <UbButton variant="ghost" @click="plotStore.refreshAutoLoop()">{{ COMMON_ACTIONS.refresh }}</UbButton>
          </div>
        </UbCard>
      </template>
    </div>

    <!-- ══ 本地纪要召回 ══ -->
    <div v-if="activeTab === 'recall'" class="ub-tab-panel">
      <UbCard :title="DECISION_RECALL_COPY.title" :subtitle="DECISION_RECALL_COPY.lead">
        <template #header-actions>
          <UbBadge v-if="plotStore.decisionRecall.standaloneActive" tone="warn">{{ PLOT_COPY.pausedHint }}</UbBadge>
          <UbBadge :tone="plotStore.decisionRecall.enabled ? 'success' : 'neutral'">
            {{ plotStore.decisionRecall.enabled ? STATUS_LABELS.enabled : STATUS_LABELS.disabled }}
          </UbBadge>
        </template>

        <div class="ub-switch-stack">
          <UbSwitch
            :model-value="recallConfig.enabled"
            label="启用纪要召回"
            :description="DECISION_RECALL_COPY.usage.standaloneHint"
            @update:model-value="(value) => patchRecall({ enabled: value }, true)"
          />
        </div>

        <div class="ub-form-grid">
          <UbSelect
            :label="DECISION_RECALL_COPY.engines.label"
            :model-value="recallConfig.engine"
            :options="recallEngineOptions"
            :hint="recallConfig.engine === 'local' ? DECISION_RECALL_COPY.engineHints.local : DECISION_RECALL_COPY.engineHints.model"
            @update:model-value="onRecallEngineChange"
          />
          <UbSelect
            :label="DECISION_RECALL_COPY.modes.label"
            :model-value="recallConfig.mode"
            :options="recallModeOptions"
            :hint="recallConfig.mode === 'standalone' ? DECISION_RECALL_COPY.modeHints.standalone : DECISION_RECALL_COPY.modeHints.plotTask"
            @update:model-value="onRecallModeChange"
          />
          <UbInput
            type="number"
            :min="1"
            :max="45"
            :model-value="recallConfig.recallCount"
            :label="DECISION_RECALL_COPY.rule.recallCount"
            :hint="DECISION_RECALL_COPY.rule.recallCountHint"
            @update:model-value="(value) => onRecallNumberInput('recallCount', value)"
          />
          <UbInput
            type="number"
            :min="0"
            :max="5"
            :model-value="recallConfig.localFixedCount"
            :label="DECISION_RECALL_COPY.rule.localFixedCount"
            :hint="DECISION_RECALL_COPY.rule.localFixedCountHint"
            @update:model-value="(value) => onRecallNumberInput('localFixedCount', value)"
          />
          <UbInput
            type="number"
            :min="0"
            :max="200000"
            :step="500"
            :model-value="recallTokenBudget"
            label="Token 预算"
            hint="单次召回注入的纪要 Token 上限；0 表示不限制。"
            @update:model-value="onRecallTokenBudgetInput"
          />
          <UbSelect
            label="世界书来源"
            :model-value="recallWorldbookSource"
            :options="recallWorldbookSourceOptions"
            :hint="DECISION_RECALL_COPY.worldbook.description"
            @update:model-value="onRecallWorldbookSourceChange"
          />
        </div>

        <UbInput
          v-if="recallWorldbookSource === 'manual'"
          :model-value="recallManualBooks"
          label="手动指定世界书"
          placeholder="逗号分隔世界书名称"
          @update:model-value="onRecallManualBooksInput"
        />
      </UbCard>

      <UbCard
        v-if="recallConfig.engine === 'model'"
        :title="DECISION_RECALL_COPY.model.title"
        :subtitle="DECISION_RECALL_COPY.model.description"
      >
        <div class="ub-form-grid">
          <UbSelect
            :label="DECISION_RECALL_COPY.providers.label"
            :model-value="recallConfig.provider"
            :options="recallProviderOptions"
            @update:model-value="onRecallProviderChange"
          />
          <template v-if="recallConfig.provider === 'custom'">
            <UbInput
              :model-value="recallConfig.customUrl"
              :label="DECISION_RECALL_COPY.model.customUrl"
              :placeholder="DECISION_RECALL_COPY.model.customUrlPlaceholder"
              @update:model-value="(value) => patchRecall({ customUrl: String(value) })"
            />
            <UbInput
              type="password"
              :model-value="recallConfig.customApiKey"
              :label="DECISION_RECALL_COPY.model.customApiKey"
              @update:model-value="(value) => patchRecall({ customApiKey: String(value) })"
            />
            <UbInput
              :model-value="recallConfig.customModel"
              :label="DECISION_RECALL_COPY.model.customModel"
              @update:model-value="(value) => patchRecall({ customModel: String(value) })"
            />
          </template>
          <template v-else-if="recallConfig.provider === 'openrouter'">
            <UbInput
              type="password"
              :model-value="recallConfig.openrouterApiKey"
              :label="`${DECISION_RECALL_COPY.providers.openrouter}${DECISION_RECALL_COPY.model.apiKeySuffix}`"
              @update:model-value="(value) => patchRecall({ openrouterApiKey: String(value) })"
            />
            <UbInput
              :model-value="recallConfig.openrouterModel"
              :label="DECISION_RECALL_COPY.model.customModel"
              @update:model-value="(value) => patchRecall({ openrouterModel: String(value) })"
            />
          </template>
          <template v-else-if="recallConfig.provider === 'siliconflow'">
            <UbInput
              type="password"
              :model-value="recallConfig.siliconflowApiKey"
              :label="`${DECISION_RECALL_COPY.providers.siliconflow}${DECISION_RECALL_COPY.model.apiKeySuffix}`"
              @update:model-value="(value) => patchRecall({ siliconflowApiKey: String(value) })"
            />
            <UbInput
              :model-value="recallConfig.siliconflowModel"
              :label="DECISION_RECALL_COPY.model.customModel"
              @update:model-value="(value) => patchRecall({ siliconflowModel: String(value) })"
            />
          </template>
          <template v-else>
            <UbInput
              type="password"
              :model-value="recallConfig.aihubmixApiKey"
              :label="`${DECISION_RECALL_COPY.providers.aihubmix}${DECISION_RECALL_COPY.model.apiKeySuffix}`"
              @update:model-value="(value) => patchRecall({ aihubmixApiKey: String(value) })"
            />
            <UbInput
              :model-value="recallConfig.aihubmixModel"
              :label="DECISION_RECALL_COPY.model.customModel"
              @update:model-value="(value) => patchRecall({ aihubmixModel: String(value) })"
            />
          </template>
        </div>
      </UbCard>

      <UbCard :title="DECISION_RECALL_COPY.rule.title" :subtitle="DECISION_RECALL_COPY.rule.description" collapsible :default-collapsed="true">
        <div class="ub-form-grid">
          <UbInput
            type="number"
            :min="0"
            :max="10"
            :model-value="recallConfig.contextAiFloors"
            :label="DECISION_RECALL_COPY.rule.contextAiFloors"
            :hint="DECISION_RECALL_COPY.rule.contextAiFloorsHint"
            @update:model-value="(value) => onRecallNumberInput('contextAiFloors', value)"
          />
          <UbInput
            type="number"
            :min="1"
            :max="50"
            :model-value="recallConfig.batchSize"
            :label="DECISION_RECALL_COPY.rule.batchSize"
            :hint="DECISION_RECALL_COPY.rule.batchSizeHint"
            @update:model-value="(value) => onRecallNumberInput('batchSize', value)"
          />
          <UbInput
            type="number"
            :min="1"
            :max="10"
            :model-value="recallConfig.judgeRuns"
            :label="DECISION_RECALL_COPY.rule.judgeRuns"
            :hint="DECISION_RECALL_COPY.rule.judgeRunsHint"
            @update:model-value="(value) => onRecallNumberInput('judgeRuns', value)"
          />
          <UbInput
            type="number"
            :min="1"
            :max="100"
            :model-value="recallConfig.concurrency"
            :label="DECISION_RECALL_COPY.rule.concurrency"
            :hint="DECISION_RECALL_COPY.rule.concurrencyHint"
            @update:model-value="(value) => onRecallNumberInput('concurrency', value)"
          />
          <UbInput
            type="number"
            :min="0"
            :max="5"
            :model-value="recallConfig.maxRetries"
            :label="DECISION_RECALL_COPY.rule.maxRetries"
            @update:model-value="(value) => onRecallNumberInput('maxRetries', value)"
          />
          <UbSelect
            :label="DECISION_RECALL_COPY.rule.scoringContent"
            :model-value="recallConfig.scoringContent"
            :options="recallScoringOptions"
            @update:model-value="onRecallScoringChange"
          />
        </div>
      </UbCard>

      <UbCard :title="DECISION_RECALL_COPY.directive.title" :subtitle="DECISION_RECALL_COPY.directive.description" collapsible :default-collapsed="true">
        <UbInput
          type="textarea"
          :rows="6"
          :model-value="recallConfig.directive"
          :label="DECISION_RECALL_COPY.directive.label"
          :placeholder="DECISION_RECALL_COPY.directive.placeholder"
          @update:model-value="(value) => patchRecall({ directive: String(value) })"
        />
      </UbCard>

      <UbCard
        :title="DECISION_RECALL_COPY.test.title"
        :subtitle="recallConfig.engine === 'local' ? DECISION_RECALL_COPY.test.descriptionLocal : DECISION_RECALL_COPY.test.descriptionModel"
      >
        <UbInput
          type="textarea"
          :rows="3"
          :model-value="plotStore.recallTestInput"
          :label="DECISION_RECALL_COPY.test.inputLabel"
          :placeholder="DECISION_RECALL_COPY.test.inputPlaceholder"
          @update:model-value="onRecallTestInput"
        />
        <div class="ub-actions-row">
          <UbButton variant="primary" :loading="plotStore.recallTestBusy" @click="onRunRecallTest">
            {{ plotStore.recallTestBusy ? DECISION_RECALL_COPY.test.running : DECISION_RECALL_COPY.test.run }}
          </UbButton>
          <UbButton v-if="plotStore.recallTestBusy" variant="danger" @click="plotStore.cancelRecallTest()">
            {{ COMMON_ACTIONS.stop }}
          </UbButton>
        </div>
        <div v-if="plotStore.recallTestOutput" class="ub-recall-output">
          <h5>{{ COMMON_LABELS.result }}</h5>
          <pre>{{ plotStore.recallTestOutput }}</pre>
        </div>
      </UbCard>
    </div>

    <!-- ══ 飞行模式 ══ -->
    <div v-if="activeTab === 'flight'" class="ub-tab-panel">
      <UbCard :title="PLOT_COPY.flightMode.label" :subtitle="PLOT_COPY.flightMode.description">
        <template #header-actions>
          <UbBadge :tone="plotStore.flightMode.enabled ? 'warn' : 'neutral'">
            {{ plotStore.flightMode.enabled ? STATUS_LABELS.enabled : STATUS_LABELS.disabled }}
          </UbBadge>
        </template>

        <UbSwitch
          :model-value="plotStore.flightMode.enabled"
          :disabled="plotStore.flightMode.busy"
          :label="PLOT_COPY.flightMode.label"
          :description="PLOT_COPY.flightMode.description"
          @update:model-value="onFlightToggle"
        />

        <div class="ub-flight-notes">
          <p class="ub-flight-note">
            <i class="fa-solid fa-circle-info" aria-hidden="true"></i>
            <span>仅对当前会话生效，不影响其他聊天；状态随聊天单独保存。</span>
          </p>
          <p class="ub-flight-note">
            <i class="fa-solid fa-circle-info" aria-hidden="true"></i>
            <span>开启后抑制剧情推进，并在「大总结」新增时隐藏已归纳的纪要行。</span>
          </p>
          <p class="ub-flight-note is-danger">
            <i class="fa-solid fa-triangle-exclamation" aria-hidden="true"></i>
            <span>关闭飞行模式会跨全部历史永久删除「大总结」表及其内容，此操作不可逆。</span>
          </p>
        </div>
      </UbCard>
    </div>

    <UbModal
      :open="nameModal.open"
      :title="nameModal.mode === 'new' ? PLOT_COPY.preset.createFromDefault : COMMON_ACTIONS.rename"
      size="sm"
      @close="closeNameModal"
    >
      <UbInput
        :model-value="nameModal.value"
        :label="PLOT_COPY.preset.presetName"
        :placeholder="PLOT_COPY.preset.presetName"
        @update:model-value="(value) => (nameModal.value = String(value))"
      />
      <p v-if="nameModal.error" class="ub-inline-error">{{ nameModal.error }}</p>
      <template #footer>
        <UbButton variant="ghost" @click="closeNameModal">{{ DIALOG_DEFAULTS.cancel }}</UbButton>
        <UbButton variant="primary" @click="submitPresetNameModal">{{ DIALOG_DEFAULTS.confirm }}</UbButton>
      </template>
    </UbModal>
  </div>
</template>
<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import {
  DECISION_RECALL_PROVIDERS,
  type DecisionRecallConfig,
  type DecisionRecallProvider,
  type DecisionRecallWorldbookSource,
  type PlotPreset,
  type PlotTask,
  type PromptSegment,
} from '../../core/types';
import { useApiStore } from '../stores/api-store';
import { usePlotStore } from '../stores/plot-store';
import {
  UbBadge,
  UbButton,
  UbCard,
  UbEmptyState,
  UbInput,
  UbModal,
  UbSelect,
  UbSwitch,
  UbTabs,
} from '../primitives';
import {
  COMMON_ACTIONS,
  COMMON_LABELS,
  DECISION_RECALL_COPY,
  DIALOG_DEFAULTS,
  PAGE_BY_ID,
  PLOT_COPY,
  STATUS_LABELS,
} from '../copy';
import { requestConfirm, showToast } from '../bootstrap/toast-bus';
import { downloadJson } from '../bootstrap/host-download';
import { readUiSection, writeUiSection } from '../bootstrap/ui-state';

type PlotTabId = 'plot' | 'loop' | 'recall' | 'flight';
type BadgeTone = 'neutral' | 'accent' | 'success' | 'warn' | 'danger';

interface PlotPageLocalState {
  autoLoopMaxIterations?: number;
  autoLoopStopOnError?: boolean;
  recallTokenBudget?: number;
  recallWorldbookSource?: DecisionRecallWorldbookSource;
  recallManualBooks?: string;
}

const plotStore = usePlotStore();
const apiStore = useApiStore();

const activeTab = ref<PlotTabId>('plot');

function toNumber(value: string | number, fallback: number): number {
  if (value === '' || value === '-') return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function readInt(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.round(parsed)));
}

function clonePreset(preset: PlotPreset): PlotPreset {
  return JSON.parse(JSON.stringify(preset)) as PlotPreset;
}

// ── UI-local persisted state ─────────────────────────────────────────────────

const localState = readUiSection<PlotPageLocalState>('plotPage') ?? {};

function isWorldbookSource(value: unknown): value is DecisionRecallWorldbookSource {
  return value === 'character' || value === 'active' || value === 'manual';
}

const loopMaxIterations = ref(readInt(localState.autoLoopMaxIterations, 10, 1, 1000));
const loopStopOnError = ref(localState.autoLoopStopOnError !== false);
const recallTokenBudget = ref(readInt(localState.recallTokenBudget, 0, 0, 200000));
const recallWorldbookSource = ref<DecisionRecallWorldbookSource>(
  isWorldbookSource(localState.recallWorldbookSource) ? localState.recallWorldbookSource : 'character',
);
const recallManualBooks = ref(typeof localState.recallManualBooks === 'string' ? localState.recallManualBooks : '');

function persistLocalState(): void {
  const next: PlotPageLocalState = {
    autoLoopMaxIterations: loopMaxIterations.value,
    autoLoopStopOnError: loopStopOnError.value,
    recallTokenBudget: recallTokenBudget.value,
    recallWorldbookSource: recallWorldbookSource.value,
    recallManualBooks: recallManualBooks.value,
  };
  writeUiSection('plotPage', next);
}

watch(
  [loopMaxIterations, loopStopOnError, recallTokenBudget, recallWorldbookSource, recallManualBooks],
  persistLocalState,
);

// ── Tabs & shared select options ─────────────────────────────────────────────

const tabItems = computed(() => [
  { id: 'plot', label: PLOT_COPY.tabs.plot, badge: plotStore.activeTasks.length || undefined },
  { id: 'loop', label: PLOT_COPY.nav.loop, badge: plotStore.autoLoop.active ? '运行' : undefined },
  { id: 'recall', label: '本地纪要召回', badge: plotStore.decisionRecall.enabled ? '开' : undefined },
  { id: 'flight', label: PLOT_COPY.flightMode.label, badge: plotStore.flightMode.enabled ? '开' : undefined },
]);

const activePreset = computed(() => plotStore.activePreset);
const editingPresetName = computed(() => activePreset.value?.name ?? plotStore.activePresetName);

const presetSelectOptions = computed(() =>
  plotStore.presets.map((preset) => ({
    value: preset.name,
    label: preset.name === plotStore.defaultPresetName
      ? `${preset.name} · ${STATUS_LABELS.globalDefault}`
      : preset.name,
  })),
);

const pageApiPresetOptions = computed(() => [
  { value: '', label: PLOT_COPY.preset.followActiveApi },
  ...apiStore.presets.map((preset) => ({ value: preset.name, label: preset.name })),
]);

const taskApiPresetOptions = computed(() => [
  { value: '', label: PLOT_COPY.tasks.taskApiPresetInherit },
  ...apiStore.presets.map((preset) => ({ value: preset.name, label: preset.name })),
]);

// ── Plot preset CRUD ─────────────────────────────────────────────────────────

const presetDirty = ref(false);
const expandedTaskId = ref<string | null>(null);
const importInput = ref<HTMLInputElement | null>(null);

const nameModal = reactive<{
  open: boolean;
  mode: 'new' | 'rename';
  value: string;
  error: string;
}>({ open: false, mode: 'new', value: '', error: '' });

function uniquePresetName(base: string): string {
  const taken = new Set(plotStore.presets.map((preset) => preset.name));
  if (!taken.has(base)) return base;
  let index = 2;
  while (taken.has(`${base} ${index}`)) index += 1;
  return `${base} ${index}`;
}

async function onSwitchPreset(value: string | number): Promise<void> {
  const name = String(value);
  if (!name || name === plotStore.activePresetName) return;
  const ok = await plotStore.switchPreset(name);
  if (ok) {
    presetDirty.value = false;
    expandedTaskId.value = null;
    showToast('success', PLOT_COPY.preset.applied);
  } else {
    showToast('error', plotStore.lastError || PLOT_COPY.preset.applyFailed);
  }
}

function openNewPresetModal(): void {
  nameModal.open = true;
  nameModal.mode = 'new';
  nameModal.value = `新预设 ${plotStore.presets.length + 1}`;
  nameModal.error = '';
}

function openRenamePresetModal(): void {
  if (!activePreset.value) return;
  nameModal.open = true;
  nameModal.mode = 'rename';
  nameModal.value = activePreset.value.name;
  nameModal.error = '';
}

function closeNameModal(): void {
  nameModal.open = false;
  nameModal.error = '';
}

async function submitPresetNameModal(): Promise<void> {
  const name = nameModal.value.trim();
  if (!name) {
    nameModal.error = '预设名称不能为空。';
    return;
  }
  if (nameModal.mode === 'new') {
    if (plotStore.presets.some((preset) => preset.name === name)) {
      nameModal.error = `预设「${name}」已存在。`;
      return;
    }
    const preset: PlotPreset = {
      name,
      promptGroup: [],
      extractTags: 'recall',
      contextExtractRules: [],
      contextExcludeRules: [],
      plotTasks: [],
    };
    const ok = await plotStore.savePreset(preset);
    if (!ok) {
      nameModal.error = plotStore.lastError || PLOT_COPY.preset.saveFailed;
      return;
    }
    closeNameModal();
    await plotStore.switchPreset(name);
    presetDirty.value = false;
    expandedTaskId.value = null;
    showToast('success', PLOT_COPY.preset.saved);
    return;
  }

  const source = activePreset.value;
  if (!source) return;
  if (name === source.name) {
    closeNameModal();
    return;
  }
  if (plotStore.presets.some((preset) => preset.name === name)) {
    nameModal.error = `预设「${name}」已存在。`;
    return;
  }
  const next = clonePreset(source);
  next.name = name;
  const ok = await plotStore.savePreset(next, source.name);
  if (!ok) {
    nameModal.error = plotStore.lastError || PLOT_COPY.preset.saveFailed;
    return;
  }
  closeNameModal();
  presetDirty.value = false;
  showToast('success', PLOT_COPY.preset.saved);
}

async function onDuplicatePreset(): Promise<void> {
  const source = activePreset.value;
  if (!source) return;
  const copy = clonePreset(source);
  copy.name = uniquePresetName(`${source.name} 副本`);
  const stamp = Date.now().toString(36);
  copy.plotTasks = (copy.plotTasks ?? []).map((task, index) => ({
    ...task,
    id: `plot-task-${stamp}-${index}-${Math.random().toString(36).slice(2, 6)}`,
  }));
  const ok = await plotStore.savePreset(copy);
  if (!ok) {
    showToast('error', plotStore.lastError || PLOT_COPY.preset.saveFailed);
    return;
  }
  await plotStore.switchPreset(copy.name);
  presetDirty.value = false;
  expandedTaskId.value = null;
  showToast('success', PLOT_COPY.preset.saved);
}

async function onSavePreset(): Promise<void> {
  const source = activePreset.value;
  if (!source) return;
  const ok = await plotStore.savePreset(clonePreset(source), source.name);
  if (ok) {
    presetDirty.value = false;
    showToast('success', PLOT_COPY.preset.saved);
  } else {
    showToast('error', plotStore.lastError || PLOT_COPY.preset.saveFailed);
  }
}

async function onSetDefaultPreset(): Promise<void> {
  const source = activePreset.value;
  if (!source) return;
  const ok = await plotStore.setDefaultPreset(source.name);
  if (ok) showToast('success', `已将「${source.name}」设为全局默认剧情推进预设。`);
  else showToast('error', plotStore.lastError || '设为全局默认失败。');
}

async function onDeletePreset(): Promise<void> {
  const source = activePreset.value;
  if (!source) return;
  const confirmed = await requestConfirm({
    title: PLOT_COPY.preset.deleteConfirmTitle,
    message: PLOT_COPY.preset.deleteConfirmMessage,
    confirmLabel: PLOT_COPY.preset.deleteConfirmLabel,
    cancelLabel: DIALOG_DEFAULTS.cancel,
    confirmVariant: 'danger',
  });
  if (!confirmed) return;
  const ok = await plotStore.deletePreset(source.name);
  if (!ok) {
    showToast('error', plotStore.lastError || '删除剧情推进预设失败。');
    return;
  }
  presetDirty.value = false;
  expandedTaskId.value = null;
  showToast('success', PLOT_COPY.preset.deleted);
}

async function onExportPresets(): Promise<void> {
  try {
    const presets = await plotStore.exportPresets();
    if (!presets.length) {
      showToast('warning', PLOT_COPY.preset.noPreset);
      return;
    }
    downloadJson('plot-presets.json', presets);
    showToast('success', PLOT_COPY.preset.exportSuccess);
  } catch {
    showToast('error', '剧情推进预设导出失败');
  }
}

function triggerImport(): void {
  importInput.value?.click();
}

async function onImportFile(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement | null;
  const file = input?.files?.[0];
  if (!file) return;
  try {
    const text = await file.text();
    const count = await plotStore.importPresets(text);
    if (count > 0) showToast('success', `${PLOT_COPY.preset.importSuccess}（${count} 个）`);
    else showToast('error', plotStore.lastError || PLOT_COPY.preset.importFailed);
  } catch {
    showToast('error', PLOT_COPY.preset.importFailed);
  } finally {
    if (input) input.value = '';
  }
}

async function onPlotEnabled(value: boolean): Promise<void> {
  const ok = await plotStore.setEnabled(value);
  if (!ok) showToast('error', plotStore.lastError || '剧情推进开关保存失败。');
}

async function onPendingDisguise(value: boolean): Promise<void> {
  const ok = await plotStore.setPendingDisguise(value);
  if (!ok) showToast('error', plotStore.lastError || '发送体验开关保存失败。');
}

async function onPageApiPresetChange(value: string | number): Promise<void> {
  const ok = await plotStore.setPageApiPreset(String(value));
  if (!ok) showToast('error', plotStore.lastError || '剧情推进 API 预设保存失败。');
}

// ── Plot tasks ───────────────────────────────────────────────────────────────

function updateTask(taskId: string, patch: Partial<PlotTask>): void {
  if (plotStore.updateTask(editingPresetName.value, taskId, patch)) presetDirty.value = true;
}

function addTask(): void {
  const task = plotStore.addTask(editingPresetName.value);
  if (!task) {
    showToast('warning', '请先创建或选择剧情推进预设。');
    return;
  }
  presetDirty.value = true;
  expandedTaskId.value = task.id;
}

async function onDeleteTask(task: PlotTask): Promise<void> {
  const confirmed = await requestConfirm({
    title: PLOT_COPY.tasks.deleteConfirmTitle,
    message: PLOT_COPY.tasks.deleteConfirmMessage,
    confirmLabel: PLOT_COPY.tasks.deleteConfirmLabel,
    cancelLabel: DIALOG_DEFAULTS.cancel,
    confirmVariant: 'danger',
  });
  if (!confirmed) return;
  if (plotStore.deleteTask(editingPresetName.value, task.id)) {
    presetDirty.value = true;
    if (expandedTaskId.value === task.id) expandedTaskId.value = null;
  }
}

function moveTask(taskId: string, delta: number): void {
  if (plotStore.moveTask(editingPresetName.value, taskId, delta)) presetDirty.value = true;
}

function toggleTask(task: PlotTask): void {
  expandedTaskId.value = expandedTaskId.value === task.id ? null : task.id;
}

function addPromptSegment(task: PlotTask): void {
  const next: PromptSegment[] = [...task.promptGroup, { role: 'user', content: '', deletable: true }];
  updateTask(task.id, { promptGroup: next });
}

function updatePromptSegment(task: PlotTask, index: number, patch: Partial<PromptSegment>): void {
  const next = task.promptGroup.map((segment, current) =>
    current === index ? { ...segment, ...patch } : segment,
  );
  updateTask(task.id, { promptGroup: next });
}

function removePromptSegment(task: PlotTask, index: number): void {
  updateTask(task.id, { promptGroup: task.promptGroup.filter((_, current) => current !== index) });
}

function onTaskStageInput(task: PlotTask, value: string | number): void {
  updateTask(task.id, { stage: Math.max(0, Math.round(toNumber(value, task.stage ?? 0))) });
}

function onTaskOrderInput(task: PlotTask, value: string | number): void {
  updateTask(task.id, { order: Math.max(0, Math.round(toNumber(value, task.order ?? 0))) });
}

async function onTaskApiPresetChange(taskId: string, value: string | number): Promise<void> {
  const ok = await plotStore.setTaskApiPreset(taskId, String(value));
  if (!ok) showToast('error', plotStore.lastError || '任务 API 预设保存失败。');
}

// ── Auto loop ────────────────────────────────────────────────────────────────

const autoLoop = computed(() => plotStore.autoLoop);
const loopDraft = reactive({
  loopTags: '',
  loopDelay: 5,
  retryDelay: 3,
  loopTotalDuration: 0,
  maxRetries: 3,
});
const loopDirty = ref(false);
const nowTick = ref(Date.now());

function loadLoopDraft(): void {
  const loop = activePreset.value?.loopSettings ?? {};
  loopDraft.loopTags = String(loop.loopTags ?? '');
  loopDraft.loopDelay = toNumber(loop.loopDelay ?? 5, 5);
  loopDraft.retryDelay = toNumber(loop.retryDelay ?? 3, 3);
  loopDraft.loopTotalDuration = toNumber(loop.loopTotalDuration ?? 0, 0);
  loopDraft.maxRetries = toNumber(loop.maxRetries ?? 3, 3);
  loopDirty.value = false;
}

async function onSaveLoopSettings(): Promise<void> {
  const preset = activePreset.value;
  if (!preset) {
    showToast('warning', '请先选择剧情推进预设。');
    return;
  }
  const next = clonePreset(preset);
  next.loopSettings = {
    ...(next.loopSettings ?? {}),
    loopTags: loopDraft.loopTags,
    loopDelay: Math.max(0, Math.round(toNumber(loopDraft.loopDelay, 5))),
    retryDelay: Math.max(0, Math.round(toNumber(loopDraft.retryDelay, 3))),
    loopTotalDuration: Math.max(0, Math.round(toNumber(loopDraft.loopTotalDuration, 0))),
    maxRetries: Math.max(0, Math.round(toNumber(loopDraft.maxRetries, 3))),
  };
  const ok = await plotStore.savePreset(next, preset.name);
  if (ok) {
    loopDirty.value = false;
    showToast('success', PLOT_COPY.preset.saved);
  } else {
    showToast('error', plotStore.lastError || PLOT_COPY.preset.saveFailed);
  }
}

function onLoopMaxIterationsInput(value: string | number): void {
  loopMaxIterations.value = Math.min(1000, Math.max(1, Math.round(toNumber(value, loopMaxIterations.value))));
}

function onLoopStopOnErrorChange(value: boolean): void {
  loopStopOnError.value = value;
}

function onLoopDelayInput(value: string | number): void {
  loopDraft.loopDelay = toNumber(value, loopDraft.loopDelay);
  loopDirty.value = true;
}

function onLoopRetryDelayInput(value: string | number): void {
  loopDraft.retryDelay = toNumber(value, loopDraft.retryDelay);
  loopDirty.value = true;
}

function onLoopTotalDurationInput(value: string | number): void {
  loopDraft.loopTotalDuration = toNumber(value, loopDraft.loopTotalDuration);
  loopDirty.value = true;
}

function onLoopMaxRetriesInput(value: string | number): void {
  loopDraft.maxRetries = toNumber(value, loopDraft.maxRetries);
  loopDirty.value = true;
}

function onLoopTagsInput(value: string | number): void {
  loopDraft.loopTags = String(value);
  loopDirty.value = true;
}

const STOP_REASON_LABELS: Readonly<Record<string, string>> = {
  manual: '手动停止',
  disabled: '功能已关闭',
  completed: '自然完成',
  duration_reached: '达到总时长',
  stage_limit_reached: '达到最大迭代次数',
  retry_exhausted: '重试耗尽',
  error: '执行出错',
};

function stopReasonLabel(reason: string): string {
  return STOP_REASON_LABELS[reason] ?? reason;
}

const autoLoopStatus = computed<{ label: string; tone: BadgeTone }>(() => {
  const loop = autoLoop.value;
  if (loop.active) return { label: PLOT_COPY.loop.running, tone: 'success' };
  if (loop.enabled) return { label: STATUS_LABELS.paused, tone: 'warn' };
  if (loop.stopReason) return { label: `${PLOT_COPY.loop.stopped}（${stopReasonLabel(loop.stopReason)}）`, tone: 'neutral' };
  return { label: STATUS_LABELS.idle, tone: 'neutral' };
});

const remainingText = computed(() => {
  const deadline = autoLoop.value.deadlineAt;
  if (typeof deadline !== 'number' || !Number.isFinite(deadline)) return '—';
  const remaining = Math.max(0, deadline - nowTick.value);
  const totalSeconds = Math.floor(remaining / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
});

function formatDateTime(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—';
  return new Date(ms).toLocaleString('zh-CN', { hour12: false });
}

async function onStartLoop(): Promise<void> {
  const ok = await plotStore.startAutoLoop();
  if (ok) {
    showToast('success', PLOT_COPY.loop.startSuccess);
    void plotStore.refreshAutoLoop();
  } else {
    showToast('error', plotStore.lastError || PLOT_COPY.loop.startFailed);
  }
}

async function onPauseLoop(): Promise<void> {
  const ok = await plotStore.pauseAutoLoop();
  if (ok) showToast('info', '自动循环已暂停。');
  else showToast('error', plotStore.lastError || '自动循环暂停失败。');
}

async function onStopLoop(): Promise<void> {
  const ok = await plotStore.stopAutoLoop();
  if (ok) {
    showToast('success', PLOT_COPY.loop.stopSuccess);
    void plotStore.refreshAutoLoop();
  } else {
    showToast('error', plotStore.lastError || PLOT_COPY.loop.stopFailed);
  }
}

// ── Decision recall ──────────────────────────────────────────────────────────

const recallConfig = computed(() => plotStore.decisionRecallConfig);

const recallEngineOptions = [
  { value: 'local', label: DECISION_RECALL_COPY.engines.local },
  { value: 'model', label: DECISION_RECALL_COPY.engines.model },
];

const recallModeOptions = [
  { value: 'standalone', label: DECISION_RECALL_COPY.modes.standalone },
  { value: 'plot_task', label: DECISION_RECALL_COPY.modes.plotTask },
];

const recallScoringOptions = [
  { value: 'summary', label: DECISION_RECALL_COPY.rule.scoringOptions.summary },
  { value: 'full', label: DECISION_RECALL_COPY.rule.scoringOptions.full },
];

const recallProviderOptions = DECISION_RECALL_PROVIDERS.map((provider) => ({
  value: provider,
  label: DECISION_RECALL_COPY.providers[provider],
}));

const recallWorldbookSourceOptions = [
  { value: 'character', label: DECISION_RECALL_COPY.worldbook.sources.character },
  { value: 'active', label: DECISION_RECALL_COPY.worldbook.sources.active },
  { value: 'manual', label: DECISION_RECALL_COPY.worldbook.sources.manual },
];

async function patchRecall(patch: Partial<DecisionRecallConfig>, notify = false): Promise<void> {
  const ok = await plotStore.patchDecisionRecall(patch);
  if (!ok) {
    showToast('error', `${DECISION_RECALL_COPY.toasts.saveFailed}${plotStore.lastError ? `：${plotStore.lastError}` : ''}`);
  } else if (notify) {
    showToast('success', DECISION_RECALL_COPY.toasts.saved);
  }
}

function onRecallEngineChange(value: string | number): void {
  void patchRecall({ engine: value === 'local' ? 'local' : 'model' }, true);
}

function onRecallModeChange(value: string | number): void {
  void patchRecall({ mode: value === 'plot_task' ? 'plot_task' : 'standalone' }, true);
}

function onRecallScoringChange(value: string | number): void {
  void patchRecall({ scoringContent: value === 'summary' ? 'summary' : 'full' });
}

function onRecallProviderChange(value: string | number): void {
  const candidate = String(value);
  const provider: DecisionRecallProvider = (DECISION_RECALL_PROVIDERS as readonly string[]).includes(candidate)
    ? (candidate as DecisionRecallProvider)
    : 'custom';
  void patchRecall({ provider }, true);
}

type RecallNumberField =
  | 'recallCount'
  | 'localFixedCount'
  | 'contextAiFloors'
  | 'batchSize'
  | 'judgeRuns'
  | 'concurrency'
  | 'maxRetries';

const RECALL_NUMBER_LIMITS: Record<RecallNumberField, { min: number; max: number }> = {
  recallCount: { min: 1, max: 45 },
  localFixedCount: { min: 0, max: 5 },
  contextAiFloors: { min: 0, max: 10 },
  batchSize: { min: 1, max: 50 },
  judgeRuns: { min: 1, max: 10 },
  concurrency: { min: 1, max: 100 },
  maxRetries: { min: 0, max: 5 },
};

function onRecallNumberInput(field: RecallNumberField, value: string | number): void {
  const current = recallConfig.value[field];
  const fallback = typeof current === 'number' && Number.isFinite(current) ? current : 0;
  const limits = RECALL_NUMBER_LIMITS[field];
  const next = Math.min(limits.max, Math.max(limits.min, Math.round(toNumber(value, fallback))));
  void patchRecall({ [field]: next } as Partial<DecisionRecallConfig>);
}

function onRecallTokenBudgetInput(value: string | number): void {
  recallTokenBudget.value = Math.min(200000, Math.max(0, Math.round(toNumber(value, recallTokenBudget.value))));
}

function onRecallWorldbookSourceChange(value: string | number): void {
  const raw = String(value);
  recallWorldbookSource.value = raw === 'active' || raw === 'manual' ? raw : 'character';
}

function onRecallManualBooksInput(value: string | number): void {
  recallManualBooks.value = String(value);
}

function onRecallTestInput(value: string | number): void {
  plotStore.recallTestInput = String(value);
}

function onRunRecallTest(): void {
  if (!plotStore.recallTestInput.trim()) {
    showToast('warning', '请先填写模拟用户输入。');
    return;
  }
  void plotStore.runRecallTest();
}

// ── Flight mode ──────────────────────────────────────────────────────────────

async function onFlightToggle(next: boolean): Promise<void> {
  if (next === plotStore.flightMode.enabled) return;
  if (!next) {
    const confirmed = await requestConfirm({
      title: PLOT_COPY.flightMode.disableTitle,
      message: PLOT_COPY.flightMode.disableMessage,
      dangerMessage: PLOT_COPY.flightMode.disableDanger,
      confirmLabel: PLOT_COPY.flightMode.confirmDisable,
      cancelLabel: DIALOG_DEFAULTS.cancel,
      confirmVariant: 'danger',
    });
    if (!confirmed) return;
  }
  const ok = await plotStore.setFlightMode(next);
  if (ok) {
    showToast(next ? 'success' : 'info', next ? PLOT_COPY.flightMode.enabled : PLOT_COPY.flightMode.disabled);
  } else {
    showToast('error', plotStore.lastError || (next ? PLOT_COPY.flightMode.enableFailed : PLOT_COPY.flightMode.disableFailed));
  }
}

// ── Lifecycle ────────────────────────────────────────────────────────────────

async function refreshAll(): Promise<void> {
  await Promise.all([plotStore.refresh(), apiStore.refresh()]);
  loadLoopDraft();
  void plotStore.refreshAutoLoop();
}

let tickTimer: ReturnType<typeof setInterval> | null = null;
let pollCounter = 0;

watch(activeTab, (tab) => {
  if (tab === 'loop') void plotStore.refreshAutoLoop();
});

watch(
  () => plotStore.activePresetName,
  (name, previous) => {
    if (name === previous) return;
    presetDirty.value = false;
    expandedTaskId.value = null;
    loadLoopDraft();
  },
);

onMounted(() => {
  void refreshAll();
  tickTimer = setInterval(() => {
    nowTick.value = Date.now();
    pollCounter += 1;
    if (activeTab.value === 'loop' || plotStore.autoLoop.active) {
      if (pollCounter % 2 === 0) void plotStore.refreshAutoLoop();
    }
  }, 1000);
});

onBeforeUnmount(() => {
  if (tickTimer !== null) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
});
</script>
<style scoped>
.ub-page {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s4, 16px);
  min-width: 0;
  padding: var(--ub-s4, 16px);
  color: var(--ub-text, var(--acu-text-1, #e8ebf2));
}

.ub-page__head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--ub-s3, 12px);
  flex-wrap: wrap;
}

.ub-page__heading {
  min-width: 0;
}

.ub-page__title {
  margin: 0;
  font-size: var(--ub-fs-lg, 18px);
  font-weight: 700;
  letter-spacing: -0.01em;
}

.ub-page__lead {
  margin: 4px 0 0;
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-size: var(--ub-fs-sm, 13px);
  line-height: 1.55;
}

.ub-page__head-actions {
  display: flex;
  align-items: center;
  gap: var(--ub-s2, 8px);
}

.ub-page__error {
  display: flex;
  align-items: center;
  gap: var(--ub-s2, 8px);
  padding: var(--ub-s2, 8px) var(--ub-s3, 12px);
  border: 1px solid color-mix(in srgb, var(--ub-danger, #f05a65) 40%, transparent);
  border-radius: var(--ub-radius, var(--acu-radius-sm, 9px));
  background: var(--ub-danger-soft, color-mix(in srgb, var(--ub-danger, #f05a65) 12%, transparent));
}

.ub-tab-panel {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s4, 16px);
  min-width: 0;
}

.ub-form-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--ub-s3, 12px);
}

.ub-form-grid--3 {
  grid-template-columns: repeat(3, minmax(0, 1fr));
}

.ub-form-grid--4 {
  grid-template-columns: repeat(4, minmax(0, 1fr));
}

.ub-switch-stack {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s3, 12px);
}

.ub-actions-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--ub-s2, 8px);
  margin-top: var(--ub-s3, 12px);
}

.ub-hidden-file {
  display: none;
}

.ub-inline-hint {
  margin: 0;
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-size: var(--ub-fs-xs, 12px);
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.ub-inline-error {
  margin: 0;
  color: var(--ub-danger, var(--acu-danger, #f05a65));
  font-size: var(--ub-fs-xs, 12px);
  line-height: 1.5;
  overflow-wrap: anywhere;
}

/* ── Tasks ─────────────────────────────────────────────────────────────── */

.ub-task-list {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s2, 8px);
  margin: 0;
  padding: 0;
  list-style: none;
}

.ub-task {
  border: 1px solid var(--ub-border, var(--acu-border-2, #2c3342));
  border-radius: var(--ub-radius, var(--acu-radius-sm, 9px));
  background: var(--ub-surface-2, var(--acu-bg-2, #1e232d));
  overflow: hidden;
}

.ub-task.is-expanded {
  border-color: color-mix(in srgb, var(--ub-accent, #6d8cff) 45%, var(--ub-border, #2c3342));
}

.ub-task.is-disabled .ub-task__name {
  opacity: 0.55;
}

.ub-task__head {
  display: flex;
  align-items: center;
  gap: var(--ub-s2, 8px);
  padding: var(--ub-s2, 8px) var(--ub-s3, 12px);
}

.ub-task__toggle {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--ub-s2, 8px);
  flex: 1 1 auto;
  min-width: 0;
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}

.ub-task__toggle:focus-visible {
  outline: 2px solid var(--ub-accent, var(--acu-accent, #6d8cff));
  outline-offset: 2px;
  border-radius: 4px;
}

.ub-task__name {
  min-width: 0;
  overflow: hidden;
  font-size: var(--ub-fs-sm, 13px);
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ub-task__chevron {
  margin-left: auto;
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-size: 11px;
  transition: transform 0.16s ease;
}

.ub-task.is-expanded .ub-task__chevron {
  transform: rotate(180deg);
}

.ub-task__actions {
  display: flex;
  align-items: center;
  gap: 2px;
  flex: 0 0 auto;
}

.ub-task__body {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s3, 12px);
  padding: var(--ub-s3, 12px);
  border-top: 1px solid var(--ub-border, var(--acu-border-2, #2c3342));
  background: var(--ub-surface, var(--acu-bg-1, #161a22));
}

.ub-prompt-editor {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s2, 8px);
  padding: var(--ub-s3, 12px);
  border: 1px dashed var(--ub-border, var(--acu-border-2, #2c3342));
  border-radius: var(--ub-radius, var(--acu-radius-sm, 9px));
}

.ub-prompt-editor__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--ub-s2, 8px);
}

.ub-prompt-editor__head h5 {
  margin: 0;
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-size: var(--ub-fs-xs, 12px);
  font-weight: 700;
}

.ub-prompt-segment {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s2, 8px);
  padding: var(--ub-s2, 8px);
  border-radius: var(--ub-radius, var(--acu-radius-sm, 9px));
  background: var(--ub-surface-2, var(--acu-bg-2, #1e232d));
}

.ub-prompt-segment__top {
  display: flex;
  align-items: flex-end;
  gap: var(--ub-s2, 8px);
}

.ub-prompt-segment__top > :deep(.ub-field) {
  flex: 1 1 auto;
}

/* ── Auto loop ─────────────────────────────────────────────────────────── */

.ub-loop-stop {
  margin-top: var(--ub-s3, 12px);
}

.ub-stat-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: var(--ub-s2, 8px);
}

.ub-stat {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  padding: var(--ub-s2, 8px) var(--ub-s3, 12px);
  border: 1px solid var(--ub-border, var(--acu-border-2, #2c3342));
  border-radius: var(--ub-radius, var(--acu-radius-sm, 9px));
  background: var(--ub-surface-2, var(--acu-bg-2, #1e232d));
}

.ub-stat__label {
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-size: var(--ub-fs-2xs, 11px);
  font-weight: 600;
}

.ub-stat__value {
  min-width: 0;
  overflow: hidden;
  font-size: var(--ub-fs-sm, 13px);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ub-stat__value.is-error {
  color: var(--ub-danger, var(--acu-danger, #f05a65));
  white-space: normal;
  overflow-wrap: anywhere;
}

/* ── Decision recall ───────────────────────────────────────────────────── */

.ub-recall-output {
  margin-top: var(--ub-s3, 12px);
}

.ub-recall-output h5 {
  margin: 0 0 6px;
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-size: var(--ub-fs-xs, 12px);
  font-weight: 700;
}

.ub-recall-output pre {
  max-height: 320px;
  margin: 0;
  padding: var(--ub-s3, 12px);
  overflow: auto;
  border: 1px solid var(--ub-border, var(--acu-border-2, #2c3342));
  border-radius: var(--ub-radius, var(--acu-radius-sm, 9px));
  background: var(--ub-input-bg, var(--acu-bg-0, #0f1218));
  color: var(--ub-text, var(--acu-text-1, #e8ebf2));
  font-family: var(--ub-font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  font-size: var(--ub-fs-xs, 12px);
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
}

/* ── Flight mode ───────────────────────────────────────────────────────── */

.ub-flight-notes {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s2, 8px);
  margin-top: var(--ub-s3, 12px);
}

.ub-flight-note {
  display: flex;
  align-items: flex-start;
  gap: var(--ub-s2, 8px);
  margin: 0;
  padding: var(--ub-s2, 8px) var(--ub-s3, 12px);
  border-radius: var(--ub-radius, var(--acu-radius-sm, 9px));
  background: var(--ub-surface-2, var(--acu-bg-2, #1e232d));
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-size: var(--ub-fs-xs, 12px);
  line-height: 1.55;
}

.ub-flight-note i {
  margin-top: 2px;
  flex: 0 0 auto;
}

.ub-flight-note.is-danger {
  background: var(--ub-danger-soft, color-mix(in srgb, var(--ub-danger, #f05a65) 12%, transparent));
  color: var(--ub-danger, var(--acu-danger, #f05a65));
}

@media (max-width: 860px) {
  .ub-form-grid--4 {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@media (max-width: 720px) {
  .ub-form-grid,
  .ub-form-grid--3,
  .ub-form-grid--4 {
    grid-template-columns: minmax(0, 1fr);
  }

  .ub-task__head {
    flex-wrap: wrap;
  }
}

@media (prefers-reduced-motion: reduce) {
  .ub-task__chevron {
    transition: none;
  }
}
</style>

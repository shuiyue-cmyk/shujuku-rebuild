<template>
  <div class="ub-page optimization-page" data-ub-page="optimization">
    <header class="page-head">
      <div class="page-head__titles">
        <h2 class="page-head__title">正文优化</h2>
        <p class="page-head__lead">{{ OPTIMIZATION_COPY.lead }}</p>
      </div>
      <div class="page-head__actions">
        <UbBadge :tone="draft.enabled ? 'success' : 'neutral'">
          {{ draft.enabled ? '已启用' : '未启用' }}
        </UbBadge>
        <UbBadge :tone="draft.autoApply ? 'accent' : 'neutral'" size="sm">
          {{ draft.autoApply ? '自动应用' : '手动确认' }}
        </UbBadge>
        <UbButton variant="primary" :loading="saving" @click="saveConfig">
          {{ COMMON_ACTIONS.saveSettings }}
        </UbButton>
      </div>
    </header>

    <!-- Basic settings -->
    <section id="optimization-basic" data-ub-section="basic">
      <UbCard
        :title="OPTIMIZATION_COPY.contentReplace.basic.title"
        :subtitle="OPTIMIZATION_COPY.contentReplace.basic.description"
      >
        <div class="switch-list">
          <UbSwitch
            :model-value="draft.enabled"
            :label="OPTIMIZATION_COPY.contentReplace.basic.enabled"
            description="开启后每轮 AI 正文生成完成后自动检查并优化回复内容。"
            @update:model-value="value => setBool('enabled', value)"
          />
          <UbSwitch
            :model-value="draft.autoApply"
            :label="OPTIMIZATION_COPY.contentReplace.mode.autoApply"
            :description="OPTIMIZATION_COPY.contentReplace.mode.autoApplyHint + '（生成后自动应用）'"
            @update:model-value="value => setBool('autoApply', value)"
          />
          <UbSwitch
            :model-value="draft.seamlessMode"
            :label="OPTIMIZATION_COPY.contentReplace.mode.seamlessMode"
            :description="OPTIMIZATION_COPY.contentReplace.mode.seamlessModeHint"
            @update:model-value="value => setBool('seamlessMode', value)"
          />
          <UbSwitch
            :model-value="draft.showDiff"
            :label="OPTIMIZATION_COPY.contentReplace.mode.showDiff"
            :description="OPTIMIZATION_COPY.contentReplace.mode.showDiffHint"
            @update:model-value="value => setBool('showDiff', value)"
          />
        </div>

        <div class="form-grid form-grid--spaced">
          <UbSelect
            :model-value="draft.apiPreset"
            :options="apiPresetOptions"
            :label="OPTIMIZATION_COPY.contentReplace.basic.apiPreset"
            :hint="OPTIMIZATION_COPY.contentReplace.basic.apiPresetHint"
            @update:model-value="value => setString('apiPreset', String(value))"
          />
          <div class="switch-cell">
            <UbSwitch
              :model-value="draft.parallelMode"
              :label="OPTIMIZATION_COPY.contentReplace.basic.parallelMode"
              :description="OPTIMIZATION_COPY.contentReplace.basic.parallelModeHint"
              @update:model-value="value => setBool('parallelMode', value)"
            />
          </div>
          <div class="switch-cell">
            <UbSwitch
              :model-value="draft.ignoreMvuUpdate"
              :label="OPTIMIZATION_COPY.contentReplace.basic.ignoreMvuUpdate"
              :description="OPTIMIZATION_COPY.contentReplace.basic.ignoreMvuUpdateHint"
              @update:model-value="value => setBool('ignoreMvuUpdate', value)"
            />
          </div>
          <UbInput
            type="number"
            :min="0"
            :step="1"
            :model-value="draft.minLength"
            :label="OPTIMIZATION_COPY.contentReplace.basic.minLength"
            :hint="OPTIMIZATION_COPY.contentReplace.basic.minLengthHint"
            @update:model-value="value => setNumber('minLength', value)"
          />
          <UbInput
            type="number"
            :min="1"
            :step="1"
            :model-value="draft.maxOptimizations"
            :label="OPTIMIZATION_COPY.contentReplace.basic.maxOptimizations"
            hint="单轮最多接受并应用的优化建议数量。"
            @update:model-value="value => setNumber('maxOptimizations', value)"
          />
          <UbInput
            type="number"
            :min="1"
            :step="1"
            :model-value="draft.loopCount"
            :label="OPTIMIZATION_COPY.contentReplace.basic.loopCount"
            hint="对同一段正文重复执行优化的轮数。"
            @update:model-value="value => setNumber('loopCount', value)"
          />
          <UbInput
            type="number"
            :min="0"
            :step="1"
            :model-value="draft.retryCount"
            :label="OPTIMIZATION_COPY.contentReplace.basic.retryCount"
            hint="请求失败或格式不合格时的重试次数。"
            @update:model-value="value => setNumber('retryCount', value)"
          />
        </div>
      </UbCard>
    </section>

    <!-- Prompt presets & editor -->
    <section id="optimization-prompt" data-ub-section="prompt">
      <UbCard
        title="提示词预设与编辑"
        subtitle="选择已保存的正文优化提示词预设，或直接编辑当前提示词段。编辑后请保存配置；另存为预设会同时写入预设列表。"
      >
        <div class="preset-bar">
          <UbSelect
            :model-value="selectedPresetName"
            :options="presetOptions"
            :label="OPTIMIZATION_COPY.contentReplace.preset.choosePreset"
            @update:model-value="value => (selectedPresetName = String(value))"
          />
          <div class="preset-bar__buttons">
            <UbButton
              variant="secondary"
              :loading="presetBusy"
              :disabled="!selectedPresetName"
              @click="applySelectedPreset"
            >
              应用预设
            </UbButton>
            <UbButton
              variant="danger"
              :disabled="!selectedPresetName || presetBusy"
              @click="deleteSelectedPreset"
            >
              {{ OPTIMIZATION_COPY.contentReplace.preset.deletePreset }}
            </UbButton>
          </div>
        </div>

        <div class="preset-save">
          <UbInput
            :model-value="presetNameInput"
            :label="OPTIMIZATION_COPY.contentReplace.preset.presetName"
            placeholder="输入预设名称，例如：润色对话但不改剧情"
            @update:model-value="value => (presetNameInput = String(value))"
          />
          <UbButton variant="primary" :loading="presetBusy" @click="saveAsPreset">
            另存为预设
          </UbButton>
        </div>
        <p v-if="presetError" class="inline-note is-error">{{ presetError }}</p>

        <div class="section-heading">
          <h4 class="section-heading__title">提示词段</h4>
          <UbButton variant="secondary" size="sm" @click="addSegment">添加提示词段</UbButton>
        </div>

        <p v-if="!draft.promptGroup.length" class="inline-note is-muted">暂无提示词段，可点击「添加提示词段」新建。</p>
        <div v-else class="segment-list">
          <article v-for="(segment, index) in draft.promptGroup" :key="index" class="segment-card">
            <header class="segment-card__head">
              <div class="segment-card__controls">
                <UbSelect
                  :model-value="segment.role"
                  :options="ROLE_OPTIONS"
                  label="角色"
                  @update:model-value="value => updateSegment(index, 'role', String(value))"
                />
                <UbSwitch
                  :model-value="segment.enabled !== false"
                  label="启用此段"
                  @update:model-value="value => updateSegmentEnabled(index, value)"
                />
              </div>
              <UbButton
                v-if="segment.deletable"
                variant="ghost"
                size="sm"
                @click="removeSegment(index)"
              >
                删除
              </UbButton>
              <UbBadge v-else tone="neutral" size="sm">主段</UbBadge>
            </header>
            <UbInput
              type="textarea"
              :rows="4"
              :model-value="segment.content"
              placeholder="输入该提示词段的内容…"
              @update:model-value="value => updateSegment(index, 'content', String(value))"
            />
          </article>
        </div>
      </UbCard>
    </section>

    <!-- Tag & boundary rules -->
    <section id="optimization-filter" data-ub-section="filter">
      <UbCard
        :title="OPTIMIZATION_COPY.contentReplace.filter.title"
        :subtitle="OPTIMIZATION_COPY.contentReplace.filter.description"
      >
        <div class="form-grid">
          <UbInput
            type="textarea"
            :rows="2"
            :model-value="draft.extractTags"
            :label="OPTIMIZATION_COPY.contentReplace.filter.extractLabel"
            :hint="OPTIMIZATION_COPY.contentReplace.filter.extractHint"
            @update:model-value="value => setString('extractTags', String(value))"
          />
          <UbInput
            type="textarea"
            :rows="2"
            :model-value="draft.excludeTags"
            :label="OPTIMIZATION_COPY.contentReplace.filter.excludeLabel"
            :hint="OPTIMIZATION_COPY.contentReplace.filter.excludeHint"
            @update:model-value="value => setString('excludeTags', String(value))"
          />
        </div>

        <div class="rules-grid">
          <div class="rules-col">
            <div class="rules-head">
              <h4>{{ OPTIMIZATION_COPY.contentReplace.filter.extractRulesLabel }}</h4>
              <UbButton variant="secondary" size="sm" @click="addRule('extractRules')">
                {{ OPTIMIZATION_COPY.contentReplace.filter.addExtractRule }}
              </UbButton>
            </div>
            <p v-if="!draft.extractRules.length" class="inline-note is-muted">
              {{ OPTIMIZATION_COPY.contentReplace.filter.empty }}
            </p>
            <div v-for="(rule, index) in draft.extractRules" :key="`extract-${index}`" class="rule-row">
              <UbInput
                :model-value="rule.start"
                :placeholder="OPTIMIZATION_COPY.contentReplace.filter.startPlaceholder"
                @update:model-value="value => updateRule('extractRules', index, 'start', String(value))"
              />
              <UbInput
                :model-value="rule.end"
                :placeholder="OPTIMIZATION_COPY.contentReplace.filter.endPlaceholder"
                @update:model-value="value => updateRule('extractRules', index, 'end', String(value))"
              />
              <UbButton variant="ghost" size="sm" @click="removeRule('extractRules', index)">
                {{ OPTIMIZATION_COPY.contentReplace.filter.removeRule }}
              </UbButton>
            </div>
          </div>

          <div class="rules-col">
            <div class="rules-head">
              <h4>{{ OPTIMIZATION_COPY.contentReplace.filter.excludeRulesLabel }}</h4>
              <UbButton variant="secondary" size="sm" @click="addRule('excludeRules')">
                {{ OPTIMIZATION_COPY.contentReplace.filter.addExcludeRule }}
              </UbButton>
            </div>
            <p v-if="!draft.excludeRules.length" class="inline-note is-muted">
              {{ OPTIMIZATION_COPY.contentReplace.filter.empty }}
            </p>
            <div v-for="(rule, index) in draft.excludeRules" :key="`exclude-${index}`" class="rule-row">
              <UbInput
                :model-value="rule.start"
                :placeholder="OPTIMIZATION_COPY.contentReplace.filter.startPlaceholder"
                @update:model-value="value => updateRule('excludeRules', index, 'start', String(value))"
              />
              <UbInput
                :model-value="rule.end"
                :placeholder="OPTIMIZATION_COPY.contentReplace.filter.endPlaceholder"
                @update:model-value="value => updateRule('excludeRules', index, 'end', String(value))"
              />
              <UbButton variant="ghost" size="sm" @click="removeRule('excludeRules', index)">
                {{ OPTIMIZATION_COPY.contentReplace.filter.removeRule }}
              </UbButton>
            </div>
          </div>
        </div>
      </UbCard>
    </section>

    <!-- Decision gate -->
    <section id="optimization-decision" data-ub-section="decision">
      <UbCard
        :title="OPTIMIZATION_COPY.contentReplace.decision.title"
        :subtitle="OPTIMIZATION_COPY.contentReplace.decision.description"
      >
        <div class="form-grid">
          <div class="switch-cell span-2">
            <UbSwitch
              :model-value="draft.decisionGate.enabled"
              :label="OPTIMIZATION_COPY.contentReplace.decision.enabled"
              description="正文生成后先判定质量，达到阈值才替换；判定失败或超时会照常替换。"
              @update:model-value="value => setDecisionBool('enabled', value)"
            />
          </div>
          <UbSelect
            :model-value="draft.decisionGate.provider"
            :options="DECISION_PROVIDER_OPTIONS"
            :label="OPTIMIZATION_COPY.contentReplace.decision.provider"
            :disabled="!draft.decisionGate.enabled"
            @update:model-value="onDecisionProviderChange"
          />
          <UbInput
            type="number"
            :min="0"
            :max="100"
            :step="1"
            :model-value="draft.decisionGate.threshold"
            :label="OPTIMIZATION_COPY.contentReplace.decision.threshold"
            :hint="OPTIMIZATION_COPY.contentReplace.decision.thresholdHint"
            :disabled="!draft.decisionGate.enabled"
            @update:model-value="value => setDecisionNumber('threshold', value)"
          />
          <template v-if="draft.decisionGate.provider === 'openrouter'">
            <UbInput
              type="password"
              :model-value="draft.decisionGate.apiKey"
              :label="OPTIMIZATION_COPY.contentReplace.decision.apiKey"
              placeholder="sk-or-..."
              :disabled="!draft.decisionGate.enabled"
              @update:model-value="value => setDecisionString('apiKey', String(value))"
            />
            <UbInput
              :model-value="draft.decisionGate.model"
              :label="OPTIMIZATION_COPY.contentReplace.decision.model"
              placeholder="例如 deepseek/deepseek-chat-v3-0324"
              :disabled="!draft.decisionGate.enabled"
              @update:model-value="value => setDecisionString('model', String(value))"
            />
          </template>
          <template v-else>
            <UbInput
              type="password"
              :model-value="draft.decisionGate.siliconflowApiKey"
              :label="OPTIMIZATION_COPY.contentReplace.decision.siliconflowApiKey"
              placeholder="sk-..."
              :disabled="!draft.decisionGate.enabled"
              @update:model-value="value => setDecisionString('siliconflowApiKey', String(value))"
            />
            <UbInput
              :model-value="draft.decisionGate.siliconflowModel"
              :label="OPTIMIZATION_COPY.contentReplace.decision.siliconflowModel"
              placeholder="例如 deepseek-ai/DeepSeek-V3"
              :disabled="!draft.decisionGate.enabled"
              @update:model-value="value => setDecisionString('siliconflowModel', String(value))"
            />
          </template>
        </div>
      </UbCard>
    </section>

    <!-- Manual test / dry-run preview -->
    <section id="optimization-test" data-ub-section="test">
      <UbCard
        :title="OPTIMIZATION_COPY.contentReplace.test.title"
        :subtitle="OPTIMIZATION_COPY.contentReplace.test.description"
      >
        <UbInput
          type="textarea"
          :rows="6"
          :model-value="store.optimizationTestText"
          :label="OPTIMIZATION_COPY.contentReplace.test.testText"
          :placeholder="OPTIMIZATION_COPY.contentReplace.test.placeholder"
          @update:model-value="onTestTextInput"
        />

        <div class="test-actions">
          <UbButton
            variant="primary"
            :loading="store.optimizationTestBusy"
            :disabled="store.optimizationTestBusy || !store.optimizationTestText.trim()"
            @click="runTest"
          >
            {{ store.optimizationTestBusy ? OPTIMIZATION_COPY.contentReplace.test.running : OPTIMIZATION_COPY.contentReplace.test.runTest }}
          </UbButton>
          <UbButton v-if="store.optimizationTestBusy" variant="secondary" @click="store.cancelOptimization()">
            取消测试
          </UbButton>
          <UbButton
            variant="ghost"
            :disabled="store.optimizationTestBusy || (!result && !store.optimizationError)"
            @click="clearResult"
          >
            清空结果
          </UbButton>
          <span class="test-hint">预览模式：仅计算并展示结果，不会写回聊天。</span>
        </div>

        <p v-if="store.optimizationError" class="inline-note is-error">{{ store.optimizationError }}</p>

        <div v-if="result" class="result-block">
          <div class="result-block__head">
            <h4 class="result-block__title">{{ OPTIMIZATION_COPY.contentReplace.test.result }}</h4>
            <UbBadge :tone="resultTone(result)">{{ resultStatusLabel(result) }}</UbBadge>
          </div>

          <p v-if="result.summary" class="result-summary">{{ result.summary }}</p>

          <div class="result-meta">
            <span>应用 <strong>{{ result.appliedCount ?? 0 }}</strong> 项</span>
            <template v-if="result.failedCount !== undefined">
              <span class="meta-sep">·</span>
              <span>失败 {{ result.failedCount }} 项</span>
            </template>
            <template v-if="result.retryExhausted">
              <span class="meta-sep">·</span>
              <span>重试已耗尽</span>
            </template>
            <template v-if="result.noOp">
              <span class="meta-sep">·</span>
              <span>未产生修改</span>
            </template>
            <template v-if="result.cancelled">
              <span class="meta-sep">·</span>
              <span>{{ result.cancelReason || '已取消' }}</span>
            </template>
          </div>

          <p v-if="result.error" class="inline-note is-error">{{ result.error }}</p>

          <div v-if="result.success" class="preview-grid">
            <div class="preview-pane">
              <h5 class="preview-pane__title">原文（测试文本）</h5>
              <pre class="preview-pane__body">{{ lastTestedText || '—' }}</pre>
            </div>
            <div class="preview-pane preview-pane--after">
              <h5 class="preview-pane__title">{{ OPTIMIZATION_COPY.contentReplace.test.optimizedText }}</h5>
              <pre class="preview-pane__body">{{ result.optimizedContent || OPTIMIZATION_COPY.contentReplace.test.noChanges }}</pre>
            </div>
          </div>

          <template v-if="changes.length">
            <div class="section-heading">
              <h4 class="section-heading__title">优化明细（{{ changes.length }} 项）</h4>
            </div>
            <div class="change-list">
              <article v-for="(item, index) in changes" :key="index" class="change-card">
                <header class="change-card__head">
                  <UbBadge tone="accent" size="sm">优化 {{ index + 1 }}</UbBadge>
                  <span v-if="item.strategy" class="change-card__strategy">策略：{{ item.strategy }}</span>
                </header>
                <div class="diff-grid">
                  <div class="diff-pane diff-pane--before">
                    <span class="diff-pane__label">原文</span>
                    <p class="diff-pane__text">{{ item.original }}</p>
                  </div>
                  <div class="diff-pane diff-pane--after">
                    <span class="diff-pane__label">优化后</span>
                    <p class="diff-pane__text">{{ item.optimized }}</p>
                  </div>
                </div>
                <p v-if="item.reason || item.description || item.plan || item.note" class="change-card__note">
                  {{ item.reason || item.description || item.plan || item.note }}
                </p>
              </article>
            </div>
          </template>

          <p
            v-else-if="result.success && !result.optimizedContent"
            class="inline-note is-muted"
          >
            {{ OPTIMIZATION_COPY.contentReplace.test.noChanges }}
          </p>

          <div class="preview-actions">
            <UbButton
              variant="primary"
              :disabled="!optimizedPreview || store.optimizationTestBusy"
              @click="applyResultToTestText"
            >
              应用结果
            </UbButton>
            <UbButton
              variant="secondary"
              :loading="store.optimizationUndoBusy"
              @click="handleUndo"
            >
              撤销上次优化
            </UbButton>
            <UbButton variant="ghost" :disabled="store.optimizationTestBusy" @click="clearResult">
              清空预览
            </UbButton>
          </div>
          <p class="inline-note is-muted">
            「应用结果」会把优化后文本填入上方测试文本，便于继续修改或复测；「撤销上次优化」会调用运行时回退上次已应用到聊天的正文优化。
          </p>
        </div>
      </UbCard>
    </section>

    <div class="page-actions">
      <UbButton variant="secondary" :disabled="saving" @click="resetDraft">重置为已保存</UbButton>
      <UbButton variant="primary" :loading="saving" @click="saveConfig">
        {{ COMMON_ACTIONS.saveSettings }}
      </UbButton>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import type { ContentOptimizationConfig, ContentOptimizationResult, PromptSegment } from '../../core/types';
import { COMMON_ACTIONS, OPTIMIZATION_COPY } from '../copy';
import { requestConfirm, showUiToast } from '../bootstrap/toast-bus';
import {
  UbBadge,
  UbButton,
  UbCard,
  UbInput,
  UbSelect,
  UbSwitch,
} from '../primitives';
import { useApiStore, useSettingsStore, useVectorStore } from '../stores';

type BoolKey =
  | 'enabled'
  | 'seamlessMode'
  | 'autoApply'
  | 'showDiff'
  | 'parallelMode'
  | 'ignoreMvuUpdate';

type NumberKey = 'minLength' | 'maxOptimizations' | 'loopCount' | 'retryCount';

type StringKey = 'apiPreset' | 'extractTags' | 'excludeTags';

type RuleKey = 'extractRules' | 'excludeRules';

type DecisionBoolKey = 'enabled';

type DecisionNumberKey = 'threshold';

type DecisionStringKey = 'apiKey' | 'model' | 'siliconflowApiKey' | 'siliconflowModel';

const ROLE_OPTIONS = [
  { value: 'system', label: '系统' },
  { value: 'user', label: '用户' },
  { value: 'assistant', label: '助手' },
];

const DECISION_PROVIDER_OPTIONS = [
  { value: 'openrouter', label: OPTIMIZATION_COPY.contentReplace.decision.providers.openrouter },
  { value: 'siliconflow', label: OPTIMIZATION_COPY.contentReplace.decision.providers.siliconflow },
];

const store = useVectorStore();
const apiStore = useApiStore();
const settingsStore = useSettingsStore();

const draft = reactive<ContentOptimizationConfig>(clone(store.optimizationConfig));
const saving = ref(false);
const presetBusy = ref(false);
const presetError = ref<string | null>(null);
const selectedPresetName = ref('');
const presetNameInput = ref('');
const lastTestedText = ref('');

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function syncDraft(): void {
  const next = clone(store.optimizationConfig);
  Object.assign(draft, next);
  if (
    selectedPresetName.value
    && !(next.promptPresets ?? []).some((item) => item.name === selectedPresetName.value)
  ) {
    selectedPresetName.value = '';
  }
}

function resetDraft(): void {
  syncDraft();
  presetError.value = null;
  showUiToast({ kind: 'info', text: '已恢复为上次保存的正文优化配置。' });
}

function setBool(key: BoolKey, value: boolean): void {
  draft[key] = Boolean(value);
}

function setString(key: StringKey, value: string): void {
  draft[key] = value;
}

function setNumber(key: NumberKey, value: string | number): void {
  if (value === '' || value === '-') return;
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric)) return;
  const min = key === 'minLength' || key === 'retryCount' ? 0 : 1;
  draft[key] = Math.max(min, numeric);
}

function setDecisionBool(key: DecisionBoolKey, value: boolean): void {
  draft.decisionGate[key] = Boolean(value);
}

function setDecisionNumber(key: DecisionNumberKey, value: string | number): void {
  if (value === '' || value === '-') return;
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric)) return;
  draft.decisionGate[key] = Math.min(100, Math.max(0, numeric));
}

function setDecisionString(key: DecisionStringKey, value: string): void {
  draft.decisionGate[key] = value;
}

function onDecisionProviderChange(value: string | number): void {
  const provider = String(value);
  if (provider === 'openrouter' || provider === 'siliconflow') {
    draft.decisionGate.provider = provider;
  }
}

function updateSegment(index: number, field: 'role' | 'content', value: string): void {
  const segment = draft.promptGroup[index];
  if (!segment) return;
  segment[field] = value;
}

function updateSegmentEnabled(index: number, value: boolean): void {
  const segment = draft.promptGroup[index];
  if (!segment) return;
  segment.enabled = Boolean(value);
}

function addSegment(): void {
  const segment: PromptSegment = { role: 'user', content: '', deletable: true };
  draft.promptGroup.push(segment);
}

function removeSegment(index: number): void {
  const segment = draft.promptGroup[index];
  if (!segment || !segment.deletable) return;
  draft.promptGroup.splice(index, 1);
}

function addRule(key: RuleKey): void {
  draft[key].push({ start: '', end: '' });
}

function removeRule(key: RuleKey, index: number): void {
  draft[key].splice(index, 1);
}

function updateRule(key: RuleKey, index: number, field: 'start' | 'end', value: string): void {
  const rule = draft[key][index];
  if (!rule) return;
  rule[field] = value;
}

const apiPresetOptions = computed(() => [
  { value: '', label: '跟随当前 API' },
  ...apiStore.presets.map((preset) => ({ value: preset.name, label: preset.name })),
]);

const presetOptions = computed(() => [
  { value: '', label: '当前提示词（未选择预设）' },
  ...store.optimizationPresets.map((preset) => ({ value: preset.name, label: preset.name })),
]);

const result = computed<ContentOptimizationResult | null>(() => store.optimizationLastResult);
const changes = computed(() => result.value?.optimizations ?? []);
const optimizedPreview = computed(() => String(result.value?.optimizedContent ?? ''));

async function saveConfig(): Promise<void> {
  if (saving.value) return;
  saving.value = true;
  try {
    const payload = clone(draft);
    const ok = await store.updateOptimizationConfig(payload);
    if (ok) {
      syncDraft();
      showUiToast({ kind: 'success', text: OPTIMIZATION_COPY.contentReplace.preset.saved });
    } else {
      showUiToast({ kind: 'error', text: OPTIMIZATION_COPY.contentReplace.preset.saveFailed });
    }
  } finally {
    saving.value = false;
  }
}

async function applySelectedPreset(): Promise<void> {
  const name = selectedPresetName.value;
  if (!name || presetBusy.value) return;
  presetBusy.value = true;
  presetError.value = null;
  try {
    const ok = await store.applyOptimizationPreset(name);
    if (ok) {
      const preset = store.optimizationPresets.find((item) => item.name === name);
      if (preset) draft.promptGroup = clone(preset.promptGroup);
      showUiToast({ kind: 'success', text: `已应用预设「${name}」。` });
    } else {
      presetError.value = `应用预设「${name}」失败。`;
    }
  } finally {
    presetBusy.value = false;
  }
}

async function saveAsPreset(): Promise<void> {
  if (presetBusy.value) return;
  const name = presetNameInput.value.trim();
  if (!name) {
    presetError.value = '请输入预设名称。';
    return;
  }
  presetBusy.value = true;
  presetError.value = null;
  try {
    const ok = await store.saveOptimizationPreset({
      name,
      promptGroup: clone(draft.promptGroup),
    });
    if (ok) {
      draft.promptPresets = clone(store.optimizationConfig.promptPresets ?? []);
      selectedPresetName.value = name;
      presetNameInput.value = '';
      showUiToast({ kind: 'success', text: `预设「${name}」已保存。` });
    } else {
      presetError.value = OPTIMIZATION_COPY.contentReplace.preset.saveFailed;
    }
  } finally {
    presetBusy.value = false;
  }
}

async function deleteSelectedPreset(): Promise<void> {
  const name = selectedPresetName.value;
  if (!name || presetBusy.value) return;
  const confirmed = await requestConfirm({
    title: OPTIMIZATION_COPY.contentReplace.preset.deleteConfirmTitle,
    message: OPTIMIZATION_COPY.contentReplace.preset.deleteConfirmMessage,
    confirmLabel: OPTIMIZATION_COPY.contentReplace.preset.deleteConfirmLabel,
    confirmVariant: 'danger',
  });
  if (!confirmed) return;
  presetBusy.value = true;
  presetError.value = null;
  try {
    const ok = await store.deleteOptimizationPreset(name);
    if (ok) {
      selectedPresetName.value = '';
      draft.promptPresets = clone(store.optimizationConfig.promptPresets ?? []);
      showUiToast({ kind: 'success', text: `预设「${name}」已删除。` });
    } else {
      presetError.value = `删除预设「${name}」失败。`;
    }
  } finally {
    presetBusy.value = false;
  }
}

function onTestTextInput(value: string | number): void {
  store.optimizationTestText = String(value);
}

async function runTest(): Promise<void> {
  if (store.optimizationTestBusy) return;
  const text = store.optimizationTestText;
  if (!text.trim()) {
    showUiToast({ kind: 'warning', text: OPTIMIZATION_COPY.contentReplace.test.emptyText });
    return;
  }
  lastTestedText.value = text;
  const next = await store.runOptimizationTest();
  if (next?.success) {
    const count = next.appliedCount ?? next.optimizations?.length ?? 0;
    showUiToast({ kind: 'success', text: `测试完成：应用 ${count} 项优化。` });
  } else if (next && !next.cancelled) {
    showUiToast({ kind: 'error', text: next.error || OPTIMIZATION_COPY.contentReplace.test.failed });
  } else if (!next && store.optimizationError) {
    showUiToast({ kind: 'error', text: store.optimizationError });
  }
}

function applyResultToTestText(): void {
  if (!optimizedPreview.value) {
    showUiToast({ kind: 'warning', text: '当前结果没有可应用的优化后文本。' });
    return;
  }
  store.optimizationTestText = optimizedPreview.value;
  showUiToast({ kind: 'success', text: '已将优化结果应用到测试文本。' });
}

async function handleUndo(): Promise<void> {
  if (store.optimizationUndoBusy) return;
  const ok = await store.undoOptimization();
  showUiToast({
    kind: ok ? 'success' : 'error',
    text: store.lastAction?.message || store.optimizationError || (ok ? '已撤销上次正文优化。' : '撤销正文优化失败。'),
  });
}

function clearResult(): void {
  store.clearOptimizationResult();
  lastTestedText.value = '';
}

function resultTone(value: ContentOptimizationResult): 'neutral' | 'accent' | 'success' | 'warn' | 'danger' {
  if (value.cancelled) return 'warn';
  if (!value.success) return 'danger';
  if (value.noOp) return 'neutral';
  return 'success';
}

function resultStatusLabel(value: ContentOptimizationResult): string {
  if (value.cancelled) return '已取消';
  if (!value.success) return '失败';
  if (value.noOp) return '无修改';
  return '成功';
}

onMounted(async () => {
  await Promise.all([store.refresh(), settingsStore.load()]);
  syncDraft();
});
</script>

<style scoped>
.optimization-page {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s4, 16px);
  min-width: 0;
}

.page-head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--ub-s3, 12px);
}

.page-head__titles {
  flex: 1 1 280px;
  min-width: 0;
}

.page-head__title {
  margin: 0;
  color: var(--ub-text, var(--acu-text-1, #e8ebf2));
  font-size: 20px;
  font-weight: 700;
  line-height: 1.35;
  letter-spacing: -0.01em;
}

.page-head__lead {
  margin: 4px 0 0;
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-size: var(--ub-fs-sm, 13px);
  line-height: 1.55;
}

.page-head__actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: var(--ub-s2, 8px);
}

.switch-list {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s3, 12px);
  padding-bottom: var(--ub-s3, 12px);
  border-bottom: 1px solid var(--ub-border, var(--acu-border-2, #2c3342));
}

.form-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--ub-s3, 12px);
  align-items: start;
}

.form-grid--spaced {
  margin-top: var(--ub-s3, 12px);
}

.span-2 {
  grid-column: 1 / -1;
}

.switch-cell {
  display: flex;
  align-items: center;
  min-height: var(--ub-control-h, 36px);
}

.inline-note {
  margin: var(--ub-s3, 12px) 0 0;
  font-size: var(--ub-fs-xs, 12px);
  line-height: 1.55;
  overflow-wrap: anywhere;
}

.inline-note.is-error {
  color: var(--ub-danger, var(--acu-danger, #f05a65));
}

.inline-note.is-muted {
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
}

.preset-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: var(--ub-s3, 12px);
}

.preset-bar > :first-child {
  flex: 1 1 240px;
  min-width: 0;
}

.preset-bar__buttons {
  display: flex;
  flex-wrap: wrap;
  gap: var(--ub-s2, 8px);
  padding-bottom: 2px;
}

.preset-save {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: var(--ub-s2, 8px);
  margin-top: var(--ub-s3, 12px);
}

.preset-save > :first-child {
  flex: 1 1 240px;
  min-width: 0;
}

.preset-save > :last-child {
  margin-bottom: 2px;
}

.section-heading {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--ub-s2, 8px);
  margin-top: var(--ub-s4, 16px);
  margin-bottom: var(--ub-s2, 8px);
}

.section-heading__title {
  margin: 0;
  color: var(--ub-text, var(--acu-text-1, #e8ebf2));
  font-size: var(--ub-fs-sm, 13px);
  font-weight: 700;
}

.segment-list {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s2, 8px);
}

.segment-card {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s2, 8px);
  padding: var(--ub-s3, 12px);
  border: 1px solid var(--ub-border, var(--acu-border-2, #2c3342));
  border-radius: var(--ub-radius, var(--acu-radius-sm, 9px));
  background: var(--ub-surface-2, var(--acu-bg-2, #1e232d));
}

.segment-card__head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  justify-content: space-between;
  gap: var(--ub-s2, 8px);
}

.segment-card__controls {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: var(--ub-s3, 12px);
  flex: 1 1 280px;
  min-width: 0;
}

.segment-card__controls > :first-child {
  flex: 0 1 160px;
}

.segment-card__controls > :last-child {
  padding-bottom: 6px;
}

.rules-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--ub-s4, 16px);
  margin-top: var(--ub-s4, 16px);
}

.rules-col {
  min-width: 0;
}

.rules-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--ub-s2, 8px);
  margin-bottom: var(--ub-s2, 8px);
}

.rules-head h4 {
  margin: 0;
  color: var(--ub-text, var(--acu-text-1, #e8ebf2));
  font-size: var(--ub-fs-sm, 13px);
  font-weight: 700;
}

.rule-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) auto;
  align-items: end;
  gap: var(--ub-s2, 8px);
  margin-bottom: var(--ub-s2, 8px);
}

.test-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--ub-s2, 8px);
  margin-top: var(--ub-s3, 12px);
}

.test-hint {
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-size: var(--ub-fs-xs, 12px);
  line-height: 1.5;
}

.result-block {
  margin-top: var(--ub-s4, 16px);
  padding-top: var(--ub-s4, 16px);
  border-top: 1px solid var(--ub-border, var(--acu-border-2, #2c3342));
}

.result-block__head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--ub-s2, 8px);
}

.result-block__title {
  margin: 0;
  color: var(--ub-text, var(--acu-text-1, #e8ebf2));
  font-size: var(--ub-fs-md, 14px);
  font-weight: 700;
}

.result-summary {
  margin: var(--ub-s2, 8px) 0 0;
  color: var(--ub-text-muted, var(--acu-text-2, #b8c0cf));
  font-size: var(--ub-fs-sm, 13px);
  line-height: 1.6;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.result-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-top: var(--ub-s2, 8px);
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-size: var(--ub-fs-xs, 12px);
  line-height: 1.6;
}

.result-meta strong {
  color: var(--ub-text, var(--acu-text-1, #e8ebf2));
}

.meta-sep {
  opacity: 0.5;
}

.preview-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--ub-s3, 12px);
  margin-top: var(--ub-s3, 12px);
}

.preview-pane {
  display: flex;
  flex-direction: column;
  min-width: 0;
  border: 1px solid var(--ub-border, var(--acu-border-2, #2c3342));
  border-radius: var(--ub-radius, var(--acu-radius-sm, 9px));
  background: var(--ub-surface-2, var(--acu-bg-2, #1e232d));
  overflow: hidden;
}

.preview-pane--after {
  border-color: var(--ub-accent, var(--acu-accent, #6d8cff));
}

.preview-pane__title {
  margin: 0;
  padding: 8px 12px;
  border-bottom: 1px solid var(--ub-border, var(--acu-border-2, #2c3342));
  color: var(--ub-text-muted, var(--acu-text-2, #b8c0cf));
  font-size: var(--ub-fs-xs, 12px);
  font-weight: 700;
}

.preview-pane__body {
  margin: 0;
  padding: 10px 12px;
  max-height: 320px;
  overflow: auto;
  color: var(--ub-text, var(--acu-text-1, #e8ebf2));
  font-family: var(--ub-font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  font-size: var(--ub-fs-xs, 12px);
  line-height: 1.65;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.change-list {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s2, 8px);
}

.change-card {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s2, 8px);
  padding: var(--ub-s3, 12px);
  border: 1px solid var(--ub-border, var(--acu-border-2, #2c3342));
  border-radius: var(--ub-radius, var(--acu-radius-sm, 9px));
  background: var(--ub-surface-2, var(--acu-bg-2, #1e232d));
}

.change-card__head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--ub-s2, 8px);
}

.change-card__strategy {
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-size: var(--ub-fs-xs, 12px);
}

.diff-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--ub-s2, 8px);
}

.diff-pane {
  min-width: 0;
  padding: 8px 10px;
  border-left: 2px solid var(--ub-border, var(--acu-border-2, #2c3342));
  border-radius: 0 6px 6px 0;
  background: var(--ub-surface, var(--acu-bg-1, #161a22));
}

.diff-pane--before {
  border-left-color: var(--ub-danger, var(--acu-danger, #f05a65));
}

.diff-pane--after {
  border-left-color: var(--ub-success, var(--acu-success, #35c27e));
}

.diff-pane__label {
  display: block;
  margin-bottom: 4px;
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-size: var(--ub-fs-xs, 12px);
  font-weight: 700;
}

.diff-pane__text {
  margin: 0;
  color: var(--ub-text, var(--acu-text-1, #e8ebf2));
  font-size: var(--ub-fs-sm, 13px);
  line-height: 1.6;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.change-card__note {
  margin: 0;
  color: var(--ub-text-muted, var(--acu-text-2, #b8c0cf));
  font-size: var(--ub-fs-xs, 12px);
  line-height: 1.55;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.preview-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--ub-s2, 8px);
  margin-top: var(--ub-s3, 12px);
}

.page-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: var(--ub-s2, 8px);
  padding-top: var(--ub-s2, 8px);
}

@media (max-width: 720px) {
  .form-grid,
  .rules-grid,
  .preview-grid,
  .diff-grid {
    grid-template-columns: minmax(0, 1fr);
  }

  .span-2 {
    grid-column: auto;
  }

  .rule-row {
    grid-template-columns: minmax(0, 1fr);
  }

  .page-actions {
    justify-content: stretch;
  }

  .page-actions > * {
    flex: 1 1 auto;
  }
}
</style>

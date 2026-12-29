<script setup lang="ts">
import { ref, watch } from 'vue';
import {
  readPlotPipelineSnapshot,
  saveDecisionRecallConfig,
  saveFavoriteWorldbooks,
  saveTokenSavingsConfig,
  saveVectorConfig,
  selectPlotPreset,
  setDecisionRecallMode,
  setFlightMode,
  toggleAgentEnabled,
  toggleContentReplace,
  toggleContinuation,
  toggleDecisionRecallEnabled,
  togglePlotEnabled,
  toggleVectorMode,
  type PlotPipelineSnapshot,
} from '../runtime/plot';
import { useFrontendDialogStore } from '../state/dialog-store';
import { useFrontendToastStore } from '../state/toast-store';
import { useFrontendUiStore } from '../state/ui-store';
import FAlert from '../ui/FAlert.vue';
import FBadge from '../ui/FBadge.vue';
import FButton from '../ui/FButton.vue';
import FSegmented from '../ui/FSegmented.vue';
import FSheet from '../ui/FSheet.vue';
import FSwitch from '../ui/FSwitch.vue';

const ui = useFrontendUiStore();
const toast = useFrontendToastStore();
const dialog = useFrontendDialogStore();

const state = ref<PlotPipelineSnapshot>(readPlotPipelineSnapshot());
const activeStage = ref<string | null>(ui.detail?.kind || null);

// 表单草稿
const recallDraft = ref({ ...state.value.recall });
const vectorDraft = ref({ ...state.value.vector });
const favBooksText = ref(state.value.agentFavoriteBooks.join('\n'));
const selectedPlotPresetName = ref(state.value.activePlotPreset);
const tokenConcurrency = ref(state.value.tokenSavingsConcurrency);

function syncDrafts(): void {
  recallDraft.value = { ...state.value.recall };
  vectorDraft.value = { ...state.value.vector };
  favBooksText.value = state.value.agentFavoriteBooks.join('\n');
  selectedPlotPresetName.value = state.value.activePlotPreset;
  tokenConcurrency.value = state.value.tokenSavingsConcurrency;
}

function refresh(): void {
  state.value = readPlotPipelineSnapshot();
  syncDrafts();
}

watch(() => ui.refreshTick, refresh);
watch(() => ui.detail, (detail) => {
  if (detail?.kind) activeStage.value = detail.kind;
});

function openStage(stage: string): void {
  syncDrafts();
  activeStage.value = stage;
}

function closeStage(): void {
  activeStage.value = null;
  ui.closeDetail();
}

function onTogglePlot(val: boolean): void {
  togglePlotEnabled(val);
  refresh();
  toast.notify('success', val ? '已开启剧情推进。' : '已关闭剧情推进。');
}

function onSelectPlotPreset(): void {
  const res = selectPlotPreset(selectedPlotPresetName.value);
  toast.notify(res.ok ? 'success' : 'error', res.message);
  if (res.ok) refresh();
}

function onToggleRecall(val: boolean): void {
  toggleDecisionRecallEnabled(val);
  refresh();
  toast.notify('success', val ? '已开启纪要召回。' : '已关闭纪要召回，剧情推进恢复正常。');
}

function onChangeRecallMode(mode: string): void {
  const next = mode === 'plot_task' ? 'plot_task' : 'standalone';
  setDecisionRecallMode(next);
  refresh();
  toast.notify(
    'success',
    next === 'standalone'
      ? '已切换为「单独召回」，剧情推进已暂停。'
      : '已切换为「替换剧情推进任务」，剧情推进流程恢复。',
  );
}

function onSaveRecallDetail(): void {
  const res = saveDecisionRecallConfig({ ...recallDraft.value });
  toast.notify(res.ok ? 'success' : 'error', res.message);
  if (res.ok) refresh();
}

function onToggleVector(val: boolean): void {
  toggleVectorMode(val);
  refresh();
  toast.notify('success', val ? '已开启交火模式。' : '已关闭交火模式。');
}

function onSaveVectorDetail(): void {
  const res = saveVectorConfig({
    embeddingEndpoint: vectorDraft.value.embeddingEndpoint,
    embeddingModel: vectorDraft.value.embeddingModel,
    embeddingApiKey: vectorDraft.value.embeddingApiKey,
    rerankEndpoint: vectorDraft.value.rerankEndpoint,
    rerankModel: vectorDraft.value.rerankModel,
    rerankApiKey: vectorDraft.value.rerankApiKey,
  });
  toast.notify(res.ok ? 'success' : 'error', res.message);
  if (res.ok) refresh();
}

function onToggleAgent(val: boolean): void {
  toggleAgentEnabled(val);
  refresh();
  toast.notify('success', val ? '已开启世界书 Agent。' : '已关闭世界书 Agent。');
}

function onSaveFavBooks(): void {
  const res = saveFavoriteWorldbooks(favBooksText.value);
  toast.notify(res.ok ? 'success' : 'error', res.message);
  if (res.ok) refresh();
}

async function onToggleFlightMode(enabled: boolean): Promise<void> {
  if (!enabled) {
    const ok = await dialog.confirm({
      title: '关闭飞行模式',
      message: '关闭飞行模式可能会清理其关联的临时汇总表，是否继续？',
      confirmLabel: '确认关闭',
      confirmVariant: 'danger',
    });
    if (!ok) return;
  }
  const res = await setFlightMode(enabled);
  toast.notify(res.ok ? 'success' : 'warning', res.message);
  refresh();
}

function onToggleReplace(val: boolean): void {
  toggleContentReplace(val);
  refresh();
  toast.notify('success', val ? '已开启正文替换。' : '已关闭正文替换。');
}

function onToggleTokenSavings(val: boolean): void {
  saveTokenSavingsConfig({ enabled: val });
  refresh();
  toast.notify('success', val ? '已开启 Token 节省。' : '已关闭 Token 节省。');
}

function onSaveTokenSavingsDetail(): void {
  saveTokenSavingsConfig({ concurrency: tokenConcurrency.value });
  refresh();
  toast.notify('success', 'Token 节省配置已保存。');
}

function onToggleContinuation(val: boolean): void {
  toggleContinuation(val);
  refresh();
  toast.notify('success', val ? '已开启智能续写。' : '已关闭智能续写。');
}

const recallModeOptions = [
  { value: 'standalone', label: '单独召回（暂停剧情推进）' },
  { value: 'plot_task', label: '替换剧情推进任务' },
] as const;

const recallEngineOptions = [
  { value: 'model', label: '决策模型' },
  { value: 'local', label: '本地算法' },
] as const;

const stageTitle = (stage: string | null): string => {
  switch (stage) {
    case 'decision-recall': return '纪要召回规则';
    case 'plot-planning': return '剧情推进与预设';
    case 'agent': return '世界书 Agent';
    case 'vector': return '交火模式配置';
    case 'replace': return '正文替换';
    case 'token-savings': return 'Token 节省';
    case 'continuation': return '智能续写会话区';
    default: return '环节详情';
  }
};
</script>

<template>
  <div class="plot-view">
    <FAlert v-if="state.plotPausedByRecall" tone="warning" title="剧情推进已暂停">
      <div>{{ state.plotPausedReason }}</div>
      <template #actions>
        <FButton variant="secondary" @click="openStage('decision-recall')">调整召回规则</FButton>
      </template>
    </FAlert>

    <section class="stage-group">
      <h2 class="group-label">本轮读取与召回</h2>
      <div class="stage-list">
        <button type="button" class="stage-card" @click="openStage('decision-recall')">
          <div class="stage-card__top">
            <strong>纪要召回</strong>
            <FBadge :tone="state.recallEnabled ? 'accent' : 'neutral'">
              {{ state.recallEnabled ? (state.recallMode === 'standalone' ? '单独召回' : '替换任务') : '未开启' }}
            </FBadge>
          </div>
          <span class="meta-line">{{ state.recall.engine === 'local' ? '本地算法' : `模型：${state.recallPresetName}` }}</span>
        </button>

        <button type="button" class="stage-card" @click="openStage('vector')">
          <div class="stage-card__top">
            <strong>交火模式</strong>
            <FBadge :tone="state.vectorEnabled ? 'success' : 'neutral'">{{ state.vectorEnabled ? '已开启' : '未开启' }}</FBadge>
          </div>
          <span class="meta-line">
            {{ state.vector.validationErrors.length ? `配置待补齐（${state.vector.validationErrors.length} 项）` : '向量索引与重排增强召回' }}
          </span>
        </button>

        <button type="button" class="stage-card" @click="openStage('agent')">
          <div class="stage-card__top">
            <strong>世界书 Agent</strong>
            <FBadge :tone="state.agentEnabled ? 'success' : 'neutral'">{{ state.agentEnabled ? '已开启' : '未开启' }}</FBadge>
          </div>
          <span class="meta-line">常用世界书 {{ state.agentFavoriteBooks.length }} 本</span>
        </button>
      </div>
    </section>

    <section class="stage-group">
      <h2 class="group-label">规划推进</h2>
      <div class="stage-list">
        <button type="button" class="stage-card" @click="openStage('plot-planning')">
          <div class="stage-card__top">
            <strong>剧情推进</strong>
            <FBadge :tone="state.plotPausedByRecall ? 'warning' : state.plotEnabled ? 'success' : 'neutral'">
              {{ state.plotPausedByRecall ? '已暂停' : state.plotEnabled ? '运行中' : '已关闭' }}
            </FBadge>
          </div>
          <span class="meta-line">
            {{ state.plotPausedByRecall ? '点击查看导致暂停的召回规则' : `当前预设：${state.activePlotPreset || '默认'}` }}
          </span>
        </button>
      </div>
    </section>

    <section class="stage-group">
      <h2 class="group-label">生成后处理</h2>
      <div class="stage-list">
        <button type="button" class="stage-card" @click="openStage('replace')">
          <div class="stage-card__top">
            <strong>正文替换</strong>
            <FBadge :tone="state.contentReplaceEnabled ? 'success' : 'neutral'">{{ state.contentReplaceEnabled ? '已开启' : '未开启' }}</FBadge>
          </div>
          <span class="meta-line">按规则润色或替换最新回复正文</span>
        </button>

        <button type="button" class="stage-card" @click="openStage('token-savings')">
          <div class="stage-card__top">
            <strong>Token 节省</strong>
            <FBadge :tone="state.tokenSavingsEnabled ? 'success' : 'neutral'">{{ state.tokenSavingsEnabled ? '已开启' : '未开启' }}</FBadge>
          </div>
          <span class="meta-line">{{ state.autoChronicleCompression ? '自动纪要压缩已启用' : '按需压缩长纪要' }}</span>
        </button>
      </div>
    </section>

    <section class="stage-group">
      <h2 class="group-label">独立会话区</h2>
      <div class="stage-list">
        <button type="button" class="stage-card" @click="openStage('continuation')">
          <div class="stage-card__top">
            <strong>智能续写</strong>
            <FBadge :tone="state.continuationEnabled ? 'accent' : 'neutral'">{{ state.continuationEnabled ? '已开启' : '未开启' }}</FBadge>
          </div>
          <span class="meta-line">独立于当前聊天自动填表流程</span>
        </button>
      </div>
    </section>

    <FSheet :open="activeStage !== null" :title="stageTitle(activeStage)" @close="closeStage">
      <template v-if="activeStage === 'decision-recall'">
        <FSwitch
          :model-value="state.recallEnabled"
          label="启用纪要召回"
          description="启用后按本轮语境筛选相关纪要。"
          @update:model-value="onToggleRecall"
        />
        <div class="field-block">
          <span class="field-label">召回引擎</span>
          <FSegmented v-model="recallDraft.engine" :options="recallEngineOptions" aria-label="召回引擎" />
        </div>
        <div class="field-block">
          <span class="field-label">召回模式</span>
          <FSegmented
            :model-value="state.recallMode"
            :options="recallModeOptions"
            aria-label="召回模式"
            @update:model-value="onChangeRecallMode"
          />
        </div>
        <label v-if="recallDraft.engine === 'model'" class="field">
          <span>绑定决策模型预设（与普通预设隔离）</span>
          <select v-model="recallDraft.decisionPresetId">
            <option value="">未选择</option>
            <option v-for="p in state.decisionPresets" :key="p.id" :value="p.id">{{ p.name }}（{{ p.model }}）</option>
          </select>
        </label>
        <div class="grid-2">
          <label class="field">
            <span>召回条数</span>
            <input v-model.number="recallDraft.recallCount" type="number" min="1" max="45" />
          </label>
          <label class="field">
            <span>参考最近 AI 楼数</span>
            <input v-model.number="recallDraft.contextAiFloors" type="number" min="0" max="10" />
          </label>
          <label class="field">
            <span>并发数</span>
            <input v-model.number="recallDraft.concurrency" type="number" min="1" max="100" />
          </label>
          <label class="field">
            <span>每批条数</span>
            <input v-model.number="recallDraft.batchSize" type="number" min="1" max="50" />
          </label>
        </div>
        <label class="field">
          <span>注入指令模板</span>
          <textarea v-model="recallDraft.directive" rows="4" />
        </label>
        <div class="row-actions">
          <FButton variant="primary" @click="onSaveRecallDetail">保存召回参数</FButton>
          <FButton variant="secondary" @click="ui.navigate('settings', { kind: 'models', title: '模型与 API 预设' })">管理决策预设</FButton>
        </div>
      </template>

      <template v-else-if="activeStage === 'plot-planning'">
        <FAlert v-if="state.plotPausedByRecall" tone="warning" title="当前因召回规则暂停">
          {{ state.plotPausedReason }}
        </FAlert>
        <FSwitch
          :model-value="state.plotEnabled"
          label="启用剧情推进"
          description="关闭不会删除预设或任务。"
          @update:model-value="onTogglePlot"
        />
        <label class="field">
          <span>剧情推进预设</span>
          <select v-model="selectedPlotPresetName">
            <option value="">默认预设</option>
            <option v-for="name in state.plotPresets" :key="name" :value="name">{{ name }}</option>
          </select>
        </label>
        <FButton variant="secondary" @click="onSelectPlotPreset">应用剧情预设</FButton>
        <FSwitch
          :model-value="state.flightModeActive"
          label="飞行模式（大总结加速）"
          description="开启后隐藏旧纪要并切入大总结视图。"
          @update:model-value="onToggleFlightMode"
        />
        <FButton v-if="state.plotPausedByRecall" variant="secondary" @click="openStage('decision-recall')">
          就地调整召回规则
        </FButton>
      </template>

      <template v-else-if="activeStage === 'vector'">
        <FSwitch
          :model-value="state.vectorEnabled"
          label="启用交火模式"
          description="使用向量嵌入与重排增强纪要召回。"
          @update:model-value="onToggleVector"
        />
        <FAlert v-if="state.vector.validationErrors.length" tone="warning" title="配置未完成">
          {{ state.vector.validationErrors.join('；') }}
        </FAlert>
        <label class="field">
          <span>Embedding 地址</span>
          <input v-model="vectorDraft.embeddingEndpoint" type="url" placeholder="https://..." />
        </label>
        <label class="field">
          <span>Embedding 模型</span>
          <input v-model="vectorDraft.embeddingModel" type="text" placeholder="text-embedding-3-small" />
        </label>
        <label class="field">
          <span>Embedding 密钥</span>
          <input v-model="vectorDraft.embeddingApiKey" type="password" autocomplete="off" />
        </label>
        <label class="field">
          <span>Rerank 地址（可选）</span>
          <input v-model="vectorDraft.rerankEndpoint" type="url" placeholder="https://..." />
        </label>
        <label class="field">
          <span>Rerank 模型（可选）</span>
          <input v-model="vectorDraft.rerankModel" type="text" />
        </label>
        <FButton variant="primary" @click="onSaveVectorDetail">保存交火配置</FButton>
      </template>

      <template v-else-if="activeStage === 'agent'">
        <FSwitch
          :model-value="state.agentEnabled"
          label="启用世界书 Agent"
          description="使用双引擎决策模型智能挑选世界书条目。"
          @update:model-value="onToggleAgent"
        />
        <label class="field">
          <span>常用世界书（每行一本）</span>
          <textarea v-model="favBooksText" rows="5" placeholder="世界书名称 A&#10;世界书名称 B" />
        </label>
        <div class="row-actions">
          <FButton variant="primary" @click="onSaveFavBooks">保存常用世界书</FButton>
          <FButton variant="secondary" @click="ui.navigate('settings', { kind: 'models', title: '模型与 API 预设' })">配置决策模型</FButton>
        </div>
      </template>

      <template v-else-if="activeStage === 'replace'">
        <FSwitch
          :model-value="state.contentReplaceEnabled"
          label="启用正文替换"
          description="在回复完成后按规则替换正文。"
          @update:model-value="onToggleReplace"
        />
      </template>

      <template v-else-if="activeStage === 'token-savings'">
        <FSwitch
          :model-value="state.tokenSavingsEnabled"
          label="启用 Token 节省"
          description="对长纪要执行可审阅压缩。"
          @update:model-value="onToggleTokenSavings"
        />
        <FSwitch
          :model-value="state.autoChronicleCompression"
          label="填表后自动压缩新纪要"
          @update:model-value="v => { saveTokenSavingsConfig({ autoChronicle: v }); refresh(); }"
        />
        <label class="field">
          <span>压缩并发数</span>
          <input v-model.number="tokenConcurrency" type="number" min="1" max="16" />
        </label>
        <FButton variant="secondary" @click="onSaveTokenSavingsDetail">保存参数</FButton>
      </template>

      <template v-else-if="activeStage === 'continuation'">
        <FSwitch
          :model-value="state.continuationEnabled"
          label="启用智能续写"
          description="提供独立的续写大纲与会话工作区。"
          @update:model-value="onToggleContinuation"
        />
        <FAlert tone="info" title="独立工作区说明">
          智能续写状态与自动填表隔离，不会修改当前聊天的已填进度。
        </FAlert>
      </template>
    </FSheet>
  </div>
</template>

<style scoped>
.plot-view {
  display: flex;
  flex-direction: column;
  gap: 18px;
}
.stage-group {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.group-label {
  margin: 0;
  font-size: var(--acu-font-secondary);
  font-weight: 700;
  color: var(--acu-text-2);
}
.stage-list {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
  gap: 12px;
}
.stage-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-height: 82px;
  padding: 16px;
  border: 1px solid var(--acu-border);
  border-radius: var(--acu-radius-lg);
  background: var(--acu-bg-1);
  color: var(--acu-text-1);
  text-align: left;
  cursor: pointer;
}
.stage-card:hover {
  border-color: var(--acu-border-2);
}
.stage-card__top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: var(--acu-font-base);
}
.meta-line {
  font-size: var(--acu-font-secondary);
  color: var(--acu-text-2);
}
.field-block,
.field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: var(--acu-font-base);
  font-weight: 600;
}
.field input,
.field select,
.field textarea {
  min-height: 44px;
  padding: 8px 12px;
  border: 1px solid var(--acu-border-2);
  border-radius: var(--acu-radius-sm);
  background: var(--acu-bg-0);
  color: var(--acu-text-1);
  font-size: var(--acu-font-base);
}
.grid-2 {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 10px;
}
.row-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
</style>

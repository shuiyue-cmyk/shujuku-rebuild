<template>
  <div class="ub-page vector-page" data-ub-page="vector-index">
    <header class="page-head">
      <div class="page-head__titles">
        <h2 class="page-head__title">交火模式</h2>
        <p class="page-head__lead">{{ VECTOR_COPY.lead }}</p>
      </div>
      <div class="page-head__actions">
        <UbBadge :tone="draft.enabled ? 'success' : 'neutral'">
          {{ draft.enabled ? '已启用' : '未启用' }}
        </UbBadge>
        <UbBadge :tone="statusTone(vectorStore.status.status)" size="sm">
          {{ statusLabel(vectorStore.status.status) }}
        </UbBadge>
        <UbButton variant="primary" :loading="vectorStore.configBusy" @click="saveConfig">
          {{ COMMON_ACTIONS.saveSettings }}
        </UbButton>
      </div>
    </header>

    <!-- Index status -->
    <section id="vector-status" data-ub-section="status">
      <UbCard :title="VECTOR_COPY.status.title" :subtitle="VECTOR_COPY.status.description">
        <template #header-actions>
          <UbButton
            variant="primary"
            size="sm"
            :loading="buildingMode === 'full'"
            :disabled="vectorStore.buildBusy || vectorStore.maintenanceBusy"
            @click="handleBuild('full')"
          >
            {{ buildingMode === 'full' ? VECTOR_COPY.status.building : VECTOR_COPY.status.buildNow }}
          </UbButton>
          <UbButton
            variant="secondary"
            size="sm"
            :loading="buildingMode === 'incremental'"
            :disabled="vectorStore.buildBusy || vectorStore.maintenanceBusy"
            @click="handleBuild('incremental')"
          >
            {{ buildingMode === 'incremental' ? '同步中…' : '增量同步' }}
          </UbButton>
          <UbButton
            variant="ghost"
            size="sm"
            :disabled="vectorStore.maintenanceBusy || vectorStore.buildBusy"
            @click="handleClearCache"
          >
            {{ VECTOR_COPY.status.clearCache }}
          </UbButton>
          <UbButton
            variant="danger"
            size="sm"
            :disabled="vectorStore.maintenanceBusy || vectorStore.buildBusy"
            @click="handleDeleteIndex"
          >
            {{ VECTOR_COPY.status.deleteIndex }}
          </UbButton>
        </template>

        <div class="stat-grid">
          <div class="stat">
            <span class="stat__label">{{ VECTOR_COPY.status.indexStatus }}</span>
            <span class="stat__value">
              <UbBadge :tone="statusTone(vectorStore.status.status)">{{ statusLabel(vectorStore.status.status) }}</UbBadge>
            </span>
          </div>
          <div class="stat">
            <span class="stat__label">{{ VECTOR_COPY.status.rowCount }}</span>
            <span class="stat__value">{{ vectorStore.status.rowCount }}</span>
          </div>
          <div class="stat">
            <span class="stat__label">{{ VECTOR_COPY.status.chunkCount }}</span>
            <span class="stat__value">{{ vectorStore.status.chunkCount }}</span>
          </div>
          <div class="stat">
            <span class="stat__label">向量维度</span>
            <span class="stat__value">{{ vectorStore.status.dimension || '—' }}</span>
          </div>
          <div class="stat">
            <span class="stat__label">向量模型</span>
            <span class="stat__value stat__value--ellipsis" :title="vectorStore.status.model || draft.embeddingModel">
              {{ vectorStore.status.model || draft.embeddingModel || '—' }}
            </span>
          </div>
          <div class="stat">
            <span class="stat__label">{{ VECTOR_COPY.status.updatedAt }}</span>
            <span class="stat__value">{{ formatTime(vectorStore.status.updatedAt) }}</span>
          </div>
          <div class="stat">
            <span class="stat__label">{{ VECTOR_COPY.status.chatKey }}</span>
            <span class="stat__value stat__value--ellipsis" :title="settingsStore.chatKey">{{ settingsStore.chatKey || '—' }}</span>
          </div>
          <div class="stat">
            <span class="stat__label">{{ VECTOR_COPY.status.isolationKey }}</span>
            <span class="stat__value stat__value--ellipsis" :title="settingsStore.isolationKey">
              {{ settingsStore.isolationKey || 'default' }}
            </span>
          </div>
          <div class="stat">
            <span class="stat__label">{{ VECTOR_COPY.status.vectorNamespace }}</span>
            <span class="stat__value stat__value--ellipsis" :title="vectorStore.status.scopeKey || draft.vectorNamespace">
              {{ vectorStore.status.scopeKey || draft.vectorNamespace || '—' }}
            </span>
          </div>
          <div class="stat">
            <span class="stat__label">实时状态</span>
            <span class="stat__value">
              <UbBadge :tone="vectorStore.subscriptionConnected ? 'success' : 'neutral'" size="sm">
                {{ vectorStore.subscriptionConnected ? '已订阅' : '未订阅' }}
              </UbBadge>
            </span>
          </div>
        </div>

        <div class="status-foot">
          <UbSwitch
            :model-value="draft.enabled"
            label="启用交火模式"
            description="开启后为纪要建立向量索引并按需召回相关记忆；关闭不会影响基础表格更新。修改后请保存配置。"
            @update:model-value="value => setBool('enabled', value)"
          />
        </div>

        <p
          v-if="vectorStore.lastAction"
          class="inline-note"
          :class="vectorStore.lastAction.ok ? 'is-success' : 'is-error'"
        >
          {{ vectorStore.lastAction.message }}
        </p>
      </UbCard>
    </section>

    <!-- Embedding config -->
    <section id="vector-embedding" data-ub-section="embedding">
      <UbCard :title="VECTOR_COPY.embedding.title" :subtitle="VECTOR_COPY.embedding.description">
        <div class="form-grid">
          <UbSelect
            label="向量化服务商"
            :model-value="embeddingProvider"
            :options="EMBEDDING_PROVIDER_OPTIONS"
            hint="选择常用服务商可自动填入端点与模型，也可选「自定义」手动填写。"
            @update:model-value="onProviderChange"
          />
          <UbInput
            :model-value="draft.embeddingModel"
            :label="VECTOR_COPY.embedding.embeddingModel"
            placeholder="例如 text-embedding-3-small / BAAI/bge-m3"
            @update:model-value="value => (draft.embeddingModel = String(value))"
          />
          <UbInput
            class="span-2"
            :model-value="draft.embeddingEndpoint"
            :label="VECTOR_COPY.embedding.embeddingEndpoint"
            placeholder="https://api.openai.com/v1/embeddings"
            @update:model-value="value => (draft.embeddingEndpoint = String(value))"
          />
          <UbInput
            class="span-2"
            type="password"
            :model-value="draft.embeddingApiKey"
            :label="VECTOR_COPY.embedding.embeddingApiKey"
            placeholder="sk-..."
            @update:model-value="value => (draft.embeddingApiKey = String(value))"
          />
          <UbInput
            type="number"
            :min="1"
            :step="1"
            :model-value="draft.summaryIndexArchiveMaxConcurrency"
            :label="VECTOR_COPY.embedding.summaryIndexArchiveMaxConcurrency"
            hint="每条向量化请求处理的纪要行数。"
            @update:model-value="value => setNumber('summaryIndexArchiveMaxConcurrency', value)"
          />
          <UbInput
            type="number"
            :min="1"
            :step="1"
            :model-value="draft.summaryIndexArchiveEmbeddingConcurrency"
            :label="VECTOR_COPY.embedding.summaryIndexArchiveEmbeddingConcurrency"
            hint="同时发出的向量化请求数量上限。"
            @update:model-value="value => setNumber('summaryIndexArchiveEmbeddingConcurrency', value)"
          />
        </div>
        <p v-if="embeddingIncomplete" class="inline-note is-warn">
          向量化服务尚未配置完整：请至少填写向量化 URL 与模型名后再构建索引。
        </p>
      </UbCard>
    </section>

    <!-- Rerank config -->
    <section id="vector-rerank" data-ub-section="rerank">
      <UbCard :title="VECTOR_COPY.rerank.title" :subtitle="VECTOR_COPY.rerank.description">
        <template #header-actions>
          <UbSwitch
            :model-value="rerankVisible"
            label="启用重排"
            @update:model-value="setRerankEnabled"
          />
        </template>

        <div v-if="rerankVisible" class="form-grid">
          <UbInput
            class="span-2"
            :model-value="draft.rerankEndpoint"
            :label="VECTOR_COPY.rerank.rerankEndpoint"
            placeholder="https://api.siliconflow.cn/v1/rerank"
            @update:model-value="value => (draft.rerankEndpoint = String(value))"
          />
          <UbInput
            :model-value="draft.rerankModel"
            :label="VECTOR_COPY.rerank.rerankModel"
            placeholder="例如 BAAI/bge-reranker-v2-m3"
            @update:model-value="value => (draft.rerankModel = String(value))"
          />
          <UbInput
            type="password"
            :model-value="draft.rerankApiKey"
            :label="VECTOR_COPY.rerank.rerankApiKey"
            placeholder="sk-..."
            @update:model-value="value => (draft.rerankApiKey = String(value))"
          />
          <UbInput
            type="number"
            :min="1"
            :step="1"
            :model-value="draft.rerankBatchSize"
            :label="VECTOR_COPY.rerank.rerankBatchSize"
            hint="每次重排请求最多送入的候选文档数。"
            @update:model-value="value => setNumber('rerankBatchSize', value)"
          />
          <UbInput
            class="span-2"
            type="textarea"
            :rows="3"
            :model-value="draft.rerankInstruction"
            :label="VECTOR_COPY.rerank.rerankInstruction"
            @update:model-value="value => (draft.rerankInstruction = String(value))"
          />
          <p v-if="rerankPairInvalid" class="inline-note is-error span-2">
            {{ VECTOR_COPY.recall.configErrors.rerankPairRequired }}
          </p>
        </div>
        <p v-else class="inline-note is-muted">
          重排未启用：召回结果将直接按向量 / BM25 / RRF 融合分数排序。开启后需同时填写重排 URL 与模型名。
        </p>
      </UbCard>
    </section>

    <!-- Retrieval parameters -->
    <section id="vector-recall" data-ub-section="recall">
      <UbCard :title="VECTOR_COPY.recall.title" :subtitle="VECTOR_COPY.recall.description">
        <div class="form-grid">
          <UbInput
            type="number"
            :min="1"
            :step="1"
            :model-value="draft.topK"
            :label="VECTOR_COPY.recall.topK"
            @update:model-value="value => setNumber('topK', value)"
          />
          <UbInput
            type="number"
            :min="0"
            :max="1"
            :step="0.01"
            :model-value="draft.minScore"
            :label="VECTOR_COPY.recall.minScore"
            hint="低于该分数的召回结果会被丢弃，范围 0 ~ 1。"
            @update:model-value="value => setNumber('minScore', value)"
          />
          <UbInput
            type="number"
            :min="1"
            :step="1"
            :model-value="draft.recallCandidateLimit"
            :label="VECTOR_COPY.recall.recallCandidateLimit"
            hint="参与排序的候选纪要数量上限。"
            @update:model-value="value => setNumber('recallCandidateLimit', value)"
          />
          <UbInput
            type="number"
            :min="0"
            :step="1"
            :model-value="draft.summaryIndexArchiveMaxInputChars"
            label="召回输入预算（单条最大字符数）"
            hint="限制单条内容送入向量化的最大字符预算；越大越完整，Token 消耗越高。"
            @update:model-value="value => setNumber('summaryIndexArchiveMaxInputChars', value)"
          />
          <UbInput
            type="number"
            :min="0"
            :step="1"
            :model-value="draft.recentFixedInjectCount"
            :label="VECTOR_COPY.recall.recentFixedInjectCount"
            hint="始终保留的最近纪要条数，不受最低分数影响。"
            @update:model-value="value => setNumber('recentFixedInjectCount', value)"
          />
          <UbInput
            type="number"
            :min="1"
            :step="1"
            :model-value="draft.summaryIndexKeywordMinRows"
            :label="VECTOR_COPY.recall.summaryIndexKeywordMinRows"
            hint="纪要总行数达到该值后才执行关键词生成与语义召回。"
            @update:model-value="value => setNumber('summaryIndexKeywordMinRows', value)"
          />
          <div class="switch-cell span-2">
            <UbSwitch
              :model-value="draft.hybridRetrievalEnabled"
              :label="VECTOR_COPY.recall.hybridRetrievalEnabled"
              description="结合向量相似度与 BM25 关键词分数，使用 RRF 融合排序。"
              @update:model-value="value => setBool('hybridRetrievalEnabled', value)"
            />
          </div>
          <UbInput
            type="number"
            :min="1"
            :step="1"
            :model-value="draft.bm25CandidateLimit"
            :label="VECTOR_COPY.recall.bm25CandidateLimit"
            :disabled="!draft.hybridRetrievalEnabled"
            @update:model-value="value => setNumber('bm25CandidateLimit', value)"
          />
          <UbInput
            type="number"
            :min="1"
            :step="1"
            :model-value="draft.rrfK"
            :label="VECTOR_COPY.recall.rrfK"
            :disabled="!draft.hybridRetrievalEnabled"
            @update:model-value="value => setNumber('rrfK', value)"
          />
        </div>
        <p v-if="candidateBelowTopK" class="inline-note is-warn">
          {{ VECTOR_COPY.recall.configErrors.candidateBelowTopK }}
        </p>
      </UbCard>
    </section>

    <!-- Scope & archive -->
    <section id="vector-scope" data-ub-section="scope">
      <UbCard :title="VECTOR_COPY.scope.title" :subtitle="VECTOR_COPY.scope.description">
        <div class="form-grid">
          <UbInput
            :model-value="draft.vectorNamespace"
            :label="VECTOR_COPY.scope.vectorNamespace"
            hint="用于区分不同索引命名空间；修改后需要重建索引才能生效。"
            @update:model-value="value => (draft.vectorNamespace = String(value))"
          />
          <UbInput
            :model-value="scopeSummary"
            label="当前聊天范围"
            readonly
            hint="索引按当前聊天与隔离域分别保存，切换聊天后会读取各自的索引。"
          />
          <div class="switch-cell">
            <UbSwitch
              :model-value="draft.summaryIndexV2WriteEnabled"
              :label="VECTOR_COPY.archive.summaryIndexV2WriteEnabled"
              description="使用 V2 结构写入索引与检查点。"
              @update:model-value="value => setBool('summaryIndexV2WriteEnabled', value)"
            />
          </div>
          <UbInput
            type="textarea"
            :rows="2"
            :model-value="v2AllowlistText"
            :label="VECTOR_COPY.archive.summaryIndexV2WriteScopeAllowlist"
            :hint="VECTOR_COPY.scope.allowlistHint"
            :disabled="!draft.summaryIndexV2WriteEnabled"
            @update:model-value="value => (v2AllowlistText = String(value))"
          />
          <div class="switch-cell">
            <UbSwitch
              :model-value="draft.summaryIndexContentPackWriteEnabled"
              :label="VECTOR_COPY.archive.summaryIndexContentPackWriteEnabled"
              description="按内容包结构写入摘要索引。"
              @update:model-value="value => setBool('summaryIndexContentPackWriteEnabled', value)"
            />
          </div>
          <UbInput
            type="textarea"
            :rows="2"
            :model-value="contentPackAllowlistText"
            :label="VECTOR_COPY.archive.summaryIndexContentPackWriteScopeAllowlist"
            :hint="VECTOR_COPY.scope.allowlistHint"
            :disabled="!draft.summaryIndexContentPackWriteEnabled"
            @update:model-value="value => (contentPackAllowlistText = String(value))"
          />
        </div>
      </UbCard>
    </section>

    <section id="vector-archive" data-ub-section="archive">
      <UbCard :title="VECTOR_COPY.archive.title" :subtitle="VECTOR_COPY.archive.description">
        <div class="form-grid">
          <UbInput
            type="number"
            :min="1"
            :step="1"
            :model-value="draft.summaryChunkSentenceCount"
            :label="VECTOR_COPY.archive.summaryChunkSentenceCount"
            @update:model-value="value => setNumber('summaryChunkSentenceCount', value)"
          />
          <div class="switch-cell">
            <UbSwitch
              :model-value="draft.summaryIndexChunkChronicleBySentence === true"
              :label="VECTOR_COPY.archive.summaryIndexChunkChronicleBySentence"
              description="按句子切分纪要内容后再分块归档。"
              @update:model-value="value => setBool('summaryIndexChunkChronicleBySentence', value)"
            />
          </div>
          <div class="switch-cell">
            <UbSwitch
              :model-value="draft.summaryIndexRollingDeltaEnabled"
              :label="VECTOR_COPY.archive.summaryIndexRollingDeltaEnabled"
              description="仅上传发生变化的增量内容，减少重复向量化。"
              @update:model-value="value => setBool('summaryIndexRollingDeltaEnabled', value)"
            />
          </div>
          <UbInput
            type="number"
            :min="1"
            :step="1"
            :model-value="draft.summaryIndexRollingDeltaFoldThreshold"
            :label="VECTOR_COPY.archive.summaryIndexRollingDeltaFoldThreshold"
            :disabled="!draft.summaryIndexRollingDeltaEnabled"
            @update:model-value="value => setNumber('summaryIndexRollingDeltaFoldThreshold', value)"
          />
        </div>
      </UbCard>
    </section>

    <section id="vector-keyword" data-ub-section="keyword">
      <UbCard :title="VECTOR_COPY.keyword.title" :subtitle="VECTOR_COPY.keyword.description">
        <div class="form-grid">
          <div class="switch-cell span-2">
            <UbSwitch
              :model-value="draft.keywordGenerationEnabled"
              :label="VECTOR_COPY.keyword.keywordGenerationEnabled"
              description="发送前用轻量 AI 生成召回关键词；失败时自动回退，不影响发送。"
              @update:model-value="value => setBool('keywordGenerationEnabled', value)"
            />
          </div>
          <UbSelect
            :model-value="draft.keywordApiPreset"
            :options="apiPresetOptions"
            :label="VECTOR_COPY.keyword.keywordApiPreset"
            :disabled="!draft.keywordGenerationEnabled"
            @update:model-value="value => (draft.keywordApiPreset = String(value))"
          />
          <UbInput
            type="number"
            :min="1"
            :step="1"
            :model-value="draft.keywordContextPairCount"
            :label="VECTOR_COPY.keyword.keywordContextPairCount"
            :disabled="!draft.keywordGenerationEnabled"
            @update:model-value="value => setNumber('keywordContextPairCount', value)"
          />
          <UbInput
            type="number"
            :min="1"
            :step="1"
            :model-value="draft.keywordGenerationMaxAttempts"
            :label="VECTOR_COPY.keyword.keywordGenerationMaxAttempts"
            :disabled="!draft.keywordGenerationEnabled"
            @update:model-value="value => setNumber('keywordGenerationMaxAttempts', value)"
          />
        </div>
      </UbCard>
    </section>

    <!-- Semantic search tester -->
    <section id="vector-search" data-ub-section="search">
      <UbCard title="语义搜索测试" subtitle="输入查询文本，按当前召回参数执行一次只读测试，不会写入聊天或索引。">
        <div class="search-bar">
          <UbInput
            class="search-bar__input"
            type="textarea"
            :rows="2"
            :model-value="vectorStore.searchQuery"
            placeholder="输入用户消息或剧情关键词，例如：我回到旧宅，想起那天的约定。"
            @update:model-value="onSearchInput"
            @keydown.enter.exact.prevent="handleSearch"
          />
          <div class="search-bar__actions">
            <UbButton variant="primary" :loading="vectorStore.searchBusy" :disabled="!canSearch" @click="handleSearch">
              语义搜索
            </UbButton>
            <UbButton v-if="vectorStore.searchBusy" variant="secondary" @click="vectorStore.cancelSearch()">
              取消
            </UbButton>
            <UbButton variant="ghost" :disabled="vectorStore.searchBusy || !vectorStore.searchResult" @click="clearSearch">
              清空结果
            </UbButton>
          </div>
        </div>

        <p v-if="vectorStore.searchError" class="inline-note is-error">{{ vectorStore.searchError }}</p>

        <template v-if="vectorStore.searchResult">
          <div class="result-meta">
            <span>命中 <strong>{{ vectorStore.searchResult.hits.length }}</strong> 条</span>
            <span class="meta-sep">·</span>
            <span>
              重排：
              <UbBadge :tone="rerankTone(vectorStore.searchResult.rerankStatus)" size="sm">
                {{ rerankLabel(vectorStore.searchResult.rerankStatus) }}
              </UbBadge>
            </span>
            <template v-if="vectorStore.searchResult.denseCandidateCount !== undefined">
              <span class="meta-sep">·</span>
              <span>向量候选 {{ vectorStore.searchResult.denseCandidateCount }}</span>
            </template>
            <template v-if="vectorStore.searchResult.sparseCandidateCount !== undefined">
              <span class="meta-sep">·</span>
              <span>BM25 候选 {{ vectorStore.searchResult.sparseCandidateCount }}</span>
            </template>
            <template v-if="vectorStore.searchResult.fusionCandidateCount !== undefined">
              <span class="meta-sep">·</span>
              <span>融合候选 {{ vectorStore.searchResult.fusionCandidateCount }}</span>
            </template>
            <template v-if="vectorStore.searchResult.rerankDocumentCount !== undefined">
              <span class="meta-sep">·</span>
              <span>重排文档 {{ vectorStore.searchResult.rerankDocumentCount }}</span>
            </template>
          </div>

          <p v-if="vectorStore.searchResult.rerankError" class="inline-note is-warn">
            重排提示：{{ vectorStore.searchResult.rerankError }}
          </p>

          <div v-if="hits.length" class="hit-list">
            <article v-for="(hit, index) in hits" :key="hitKey(hit, index)" class="hit-card">
              <header class="hit-card__head">
                <div class="hit-card__title">
                  <span class="hit-rank">#{{ hit.rank ?? index + 1 }}</span>
                  <UbBadge :tone="sourceTone(hit.source)" size="sm">{{ sourceLabel(hit.source) }}</UbBadge>
                  <span class="hit-code">{{ hit.row.indexCode || hit.row.rowKey }}</span>
                </div>
                <span class="hit-score">{{ formatScore(hit.score) }}</span>
              </header>
              <div class="score-bar" aria-hidden="true">
                <span class="score-bar__fill" :style="{ width: `${scorePercent(hit.score)}%` }"></span>
              </div>
              <p class="hit-summary">{{ hit.row.summary || '（无概要）' }}</p>
              <dl v-if="hitScores(hit).length" class="hit-scores">
                <div v-for="item in hitScores(hit)" :key="item.label" class="hit-scores__item">
                  <dt>{{ item.label }}</dt>
                  <dd>{{ item.value }}</dd>
                </div>
              </dl>
              <p v-if="hit.chunk?.text" class="hit-chunk">{{ hit.chunk.text }}</p>
              <footer v-if="hit.row.timeSpan || hit.row.location" class="hit-card__meta">
                <span v-if="hit.row.timeSpan">时间：{{ hit.row.timeSpan }}</span>
                <span v-if="hit.row.location">地点：{{ hit.row.location }}</span>
                <span v-if="hit.row.rowOrder !== undefined">顺序：{{ hit.row.rowOrder }}</span>
              </footer>
            </article>
          </div>
          <UbEmptyState
            v-else
            title="没有命中任何纪要"
            description="可以降低最低分数、提高候选上限，或确认索引已构建完成。"
            icon="fa-solid fa-magnifying-glass"
          />
        </template>

        <UbEmptyState
          v-else
          title="语义搜索测试"
          description="输入一段测试文本并执行搜索，查看每条召回纪要、来源与得分。"
          icon="fa-solid fa-magnifying-glass"
        />
      </UbCard>
    </section>

    <div class="page-actions">
      <UbButton variant="secondary" :disabled="vectorStore.configBusy" @click="resetDraft">重置为已保存</UbButton>
      <UbButton variant="primary" :loading="vectorStore.configBusy" @click="saveConfig">
        {{ COMMON_ACTIONS.saveSettings }}
      </UbButton>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue';
import type {
  VectorIndexConfig,
  VectorIndexStatus,
  VectorRerankStatus,
  VectorSearchHit,
} from '../../core/types';
import { COMMON_ACTIONS, VECTOR_COPY } from '../copy';
import { requestConfirm, showUiToast } from '../bootstrap/toast-bus';
import {
  UbBadge,
  UbButton,
  UbCard,
  UbEmptyState,
  UbInput,
  UbSelect,
  UbSwitch,
} from '../primitives';
import { useApiStore, useSettingsStore, useVectorStore } from '../stores';

type NumberKey =
  | 'topK'
  | 'minScore'
  | 'recallCandidateLimit'
  | 'summaryIndexKeywordMinRows'
  | 'recentFixedInjectCount'
  | 'bm25CandidateLimit'
  | 'rrfK'
  | 'summaryIndexArchiveMaxConcurrency'
  | 'summaryIndexArchiveMaxInputChars'
  | 'summaryIndexArchiveEmbeddingConcurrency'
  | 'rerankBatchSize'
  | 'summaryChunkSentenceCount'
  | 'summaryIndexRollingDeltaFoldThreshold'
  | 'keywordContextPairCount'
  | 'keywordGenerationMaxAttempts';

type BoolKey =
  | 'enabled'
  | 'hybridRetrievalEnabled'
  | 'summaryIndexV2WriteEnabled'
  | 'summaryIndexContentPackWriteEnabled'
  | 'summaryIndexChunkChronicleBySentence'
  | 'summaryIndexRollingDeltaEnabled'
  | 'keywordGenerationEnabled';

const EMBEDDING_PROVIDERS = [
  { value: 'custom', label: '自定义', endpoint: '', model: '' },
  { value: 'openai', label: 'OpenAI', endpoint: 'https://api.openai.com/v1/embeddings', model: 'text-embedding-3-small' },
  { value: 'siliconflow', label: '硅基流动', endpoint: 'https://api.siliconflow.cn/v1/embeddings', model: 'BAAI/bge-m3' },
  { value: 'jina', label: 'Jina AI', endpoint: 'https://api.jina.ai/v1/embeddings', model: 'jina-embeddings-v3' },
  { value: 'ollama', label: 'Ollama（本地）', endpoint: 'http://127.0.0.1:11434/v1/embeddings', model: 'nomic-embed-text' },
] as const;

const EMBEDDING_PROVIDER_OPTIONS = EMBEDDING_PROVIDERS.map((item) => ({
  value: item.value,
  label: item.label,
}));

const vectorStore = useVectorStore();
const settingsStore = useSettingsStore();
const apiStore = useApiStore();

const draft = reactive<VectorIndexConfig>(clone(storeConfig()));
const v2AllowlistText = ref('');
const contentPackAllowlistText = ref('');
const embeddingProvider = ref<string>('custom');
const rerankVisible = ref(false);
const buildingMode = ref<'full' | 'incremental' | null>(null);

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function storeConfig(): VectorIndexConfig {
  return vectorStore.config;
}

function detectProvider(endpoint: string): string {
  const normalized = String(endpoint ?? '').trim().toLowerCase();
  if (!normalized) return 'custom';
  const match = EMBEDDING_PROVIDERS.find(
    (item) => item.value !== 'custom' && item.endpoint.toLowerCase() === normalized,
  );
  return match ? match.value : 'custom';
}

function parseScopeList(text: string): string[] {
  return text
    .split(/[\n,，]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function syncDraft(): void {
  const next = clone(vectorStore.config);
  Object.assign(draft, next);
  v2AllowlistText.value = (next.summaryIndexV2WriteScopeAllowlist ?? []).join('\n');
  contentPackAllowlistText.value = (next.summaryIndexContentPackWriteScopeAllowlist ?? []).join('\n');
  embeddingProvider.value = detectProvider(next.embeddingEndpoint);
  rerankVisible.value = Boolean(next.rerankEndpoint || next.rerankModel);
}

function resetDraft(): void {
  syncDraft();
  showUiToast({ kind: 'info', text: '已恢复为上次保存的向量配置。' });
}

function setBool(key: BoolKey, value: boolean): void {
  draft[key] = Boolean(value);
}

function setNumber(key: NumberKey, value: string | number): void {
  if (value === '' || value === '-') return;
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric)) return;
  if (key === 'minScore') {
    draft.minScore = Math.min(1, Math.max(0, numeric));
    return;
  }
  draft[key] = Math.max(0, numeric);
}

watch(
  () => draft.embeddingEndpoint,
  (endpoint) => {
    const detected = detectProvider(endpoint);
    if (detected !== embeddingProvider.value) embeddingProvider.value = detected;
  },
);

function onProviderChange(value: string | number): void {
  const key = String(value);
  embeddingProvider.value = key;
  const provider = EMBEDDING_PROVIDERS.find((item) => item.value === key);
  if (provider && provider.value !== 'custom') {
    draft.embeddingEndpoint = provider.endpoint;
    draft.embeddingModel = provider.model;
  }
}

function setRerankEnabled(value: boolean): void {
  rerankVisible.value = value;
  if (!value) {
    draft.rerankEndpoint = '';
    draft.rerankModel = '';
  }
}

const apiPresetOptions = computed(() => [
  { value: '', label: '跟随当前 API' },
  ...apiStore.presets.map((preset) => ({ value: preset.name, label: preset.name })),
]);

const embeddingIncomplete = computed(
  () => draft.enabled && (!draft.embeddingEndpoint.trim() || !draft.embeddingModel.trim()),
);

const rerankPairInvalid = computed(() => {
  const hasEndpoint = Boolean(draft.rerankEndpoint.trim());
  const hasModel = Boolean(draft.rerankModel.trim());
  return hasEndpoint !== hasModel;
});

const candidateBelowTopK = computed(
  () => draft.recallCandidateLimit > 0 && draft.recallCandidateLimit < draft.topK,
);

const scopeSummary = computed(
  () => `聊天 ${settingsStore.chatKey || '未加载'} · 隔离域 ${settingsStore.isolationKey || 'default'}`,
);

const searchQuery = computed(() => vectorStore.searchQuery);
const canSearch = computed(() => searchQuery.value.trim().length > 0 && !vectorStore.searchBusy);
const hits = computed(() => vectorStore.searchResult?.hits ?? []);

function onSearchInput(value: string | number): void {
  vectorStore.setSearchQuery(String(value));
}

async function saveConfig(): Promise<void> {
  if (vectorStore.configBusy) return;
  const payload: VectorIndexConfig = {
    ...clone(draft),
    summaryIndexV2WriteScopeAllowlist: parseScopeList(v2AllowlistText.value),
    summaryIndexContentPackWriteScopeAllowlist: parseScopeList(contentPackAllowlistText.value),
  };
  const ok = await vectorStore.updateConfig(payload);
  if (ok) {
    syncDraft();
    showUiToast({ kind: 'success', text: VECTOR_COPY.toasts.saved });
  } else {
    showUiToast({ kind: 'error', text: vectorStore.lastAction?.message || VECTOR_COPY.toasts.saveFailed });
  }
}

async function handleBuild(mode: 'full' | 'incremental'): Promise<void> {
  if (vectorStore.buildBusy) return;
  buildingMode.value = mode;
  try {
    const ok = mode === 'incremental'
      ? await vectorStore.syncIncremental()
      : await vectorStore.buildNow();
    showUiToast({
      kind: ok ? 'success' : 'error',
      text: vectorStore.lastAction?.message || (ok ? '索引构建完成。' : '索引构建失败。'),
    });
  } finally {
    buildingMode.value = null;
  }
}

async function handleClearCache(): Promise<void> {
  if (vectorStore.maintenanceBusy) return;
  const confirmed = await requestConfirm({
    title: VECTOR_COPY.status.clearConfirmTitle,
    message: VECTOR_COPY.status.clearConfirmMessage,
    confirmLabel: VECTOR_COPY.status.clearConfirmLabel,
    confirmVariant: 'primary',
  });
  if (!confirmed) return;
  const ok = await vectorStore.clearCache();
  showUiToast({
    kind: ok ? 'success' : 'error',
    text: vectorStore.lastAction?.message || (ok ? VECTOR_COPY.status.clearSuccess : VECTOR_COPY.status.clearFailed),
  });
}

async function handleDeleteIndex(): Promise<void> {
  if (vectorStore.maintenanceBusy) return;
  const confirmed = await requestConfirm({
    title: VECTOR_COPY.status.deleteConfirmTitle,
    message: VECTOR_COPY.status.deleteConfirmMessage,
    dangerMessage: VECTOR_COPY.status.deleteIndexHint,
    confirmLabel: VECTOR_COPY.status.deleteConfirmLabel,
    confirmVariant: 'danger',
  });
  if (!confirmed) return;
  const ok = await vectorStore.deleteIndex();
  showUiToast({
    kind: ok ? 'success' : 'error',
    text: vectorStore.lastAction?.message || (ok ? VECTOR_COPY.status.deleteSuccess : VECTOR_COPY.status.deleteFailed),
  });
}

async function handleSearch(): Promise<void> {
  if (vectorStore.searchBusy) return;
  const result = await vectorStore.runSearch();
  if (!result && vectorStore.searchError) {
    showUiToast({ kind: 'error', text: vectorStore.searchError });
  }
}

function clearSearch(): void {
  vectorStore.clearSearchResult();
}

function statusLabel(status: VectorIndexStatus): string {
  const labels = VECTOR_COPY.status.statusLabels as Record<string, string>;
  return labels[status] ?? status;
}

function statusTone(status: VectorIndexStatus): 'neutral' | 'accent' | 'success' | 'warn' | 'danger' {
  if (status === 'ready') return 'success';
  if (status === 'building' || status === 'uploading' || status === 'delete_pending') return 'accent';
  if (status === 'none' || status === 'missing' || status === 'superseded') return 'warn';
  return 'danger';
}

function rerankLabel(status: VectorRerankStatus | undefined): string {
  if (!status) return '—';
  const labels = VECTOR_COPY.rerank.statusLabels as Record<string, string>;
  return labels[status] ?? status;
}

function rerankTone(status: VectorRerankStatus | undefined): 'neutral' | 'accent' | 'success' | 'warn' | 'danger' {
  if (status === 'applied') return 'success';
  if (status === 'not_configured' || status === 'skipped_within_topk' || status === 'no_candidates') return 'neutral';
  return 'danger';
}

function sourceLabel(source: VectorSearchHit['source']): string {
  switch (source) {
    case 'dense':
      return '向量';
    case 'sparse':
      return 'BM25';
    case 'hybrid':
      return '混合';
    case 'rerank':
      return '重排';
    case 'recent_fixed':
      return '固定最近';
    default:
      return source;
  }
}

function sourceTone(source: VectorSearchHit['source']): 'neutral' | 'accent' | 'success' | 'warn' | 'danger' {
  switch (source) {
    case 'dense':
    case 'rerank':
      return 'accent';
    case 'hybrid':
      return 'success';
    case 'recent_fixed':
      return 'warn';
    default:
      return 'neutral';
  }
}

function formatScore(score: number | undefined): string {
  if (typeof score !== 'number' || !Number.isFinite(score)) return '—';
  return score.toFixed(4);
}

function scorePercent(score: number | undefined): number {
  if (typeof score !== 'number' || !Number.isFinite(score)) return 0;
  return Math.max(0, Math.min(100, Math.round(score * 100)));
}

function hitScores(hit: VectorSearchHit): Array<{ label: string; value: string }> {
  const items: Array<{ label: string; value: string }> = [];
  if (typeof hit.denseScore === 'number') items.push({ label: '向量分', value: formatScore(hit.denseScore) });
  if (typeof hit.sparseScore === 'number') items.push({ label: 'BM25', value: formatScore(hit.sparseScore) });
  if (typeof hit.rerankScore === 'number') items.push({ label: '重排分', value: formatScore(hit.rerankScore) });
  return items;
}

function hitKey(hit: VectorSearchHit, index: number): string {
  return `${hit.row.rowKey}:${hit.chunk?.chunkId ?? ''}:${index}`;
}

function formatTime(value: number | string | null): string {
  if (value === null || value === undefined || value === '') return '—';
  let millis: number;
  if (typeof value === 'number') {
    millis = value > 1e12 ? value : value * 1000;
  } else {
    const parsed = Date.parse(value);
    if (Number.isNaN(parsed)) return value;
    millis = parsed;
  }
  if (!Number.isFinite(millis) || millis <= 0) return '—';
  try {
    return new Date(millis).toLocaleString('zh-CN', { hour12: false });
  } catch {
    return String(value);
  }
}

onMounted(async () => {
  await Promise.all([vectorStore.refresh(), settingsStore.load()]);
  syncDraft();
});
</script>

<style scoped>
.vector-page {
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

.stat-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: var(--ub-s2, 8px);
}

.stat {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  padding: 10px 12px;
  border: 1px solid var(--ub-border, var(--acu-border-2, #2c3342));
  border-radius: var(--ub-radius, var(--acu-radius-sm, 9px));
  background: var(--ub-surface-2, var(--acu-bg-2, #1e232d));
}

.stat__label {
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-size: var(--ub-fs-xs, 12px);
  font-weight: 600;
  line-height: 1.4;
}

.stat__value {
  color: var(--ub-text, var(--acu-text-1, #e8ebf2));
  font-size: var(--ub-fs-sm, 13px);
  font-weight: 600;
  line-height: 1.5;
  font-variant-numeric: tabular-nums;
  min-width: 0;
}

.stat__value--ellipsis {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.status-foot {
  margin-top: var(--ub-s3, 12px);
  padding-top: var(--ub-s3, 12px);
  border-top: 1px solid var(--ub-border, var(--acu-border-2, #2c3342));
}

.form-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--ub-s3, 12px);
  align-items: start;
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

.inline-note.is-success {
  color: var(--ub-success, var(--acu-success, #35c27e));
}

.inline-note.is-error {
  color: var(--ub-danger, var(--acu-danger, #f05a65));
}

.inline-note.is-warn {
  color: var(--ub-warn, var(--acu-warning, #e6a23c));
}

.inline-note.is-muted {
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
}

.search-bar {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s2, 8px);
}

.search-bar__actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--ub-s2, 8px);
}

.result-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-top: var(--ub-s3, 12px);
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

.hit-list {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s2, 8px);
  margin-top: var(--ub-s3, 12px);
}

.hit-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  padding: var(--ub-s3, 12px);
  border: 1px solid var(--ub-border, var(--acu-border-2, #2c3342));
  border-radius: var(--ub-radius, var(--acu-radius-sm, 9px));
  background: var(--ub-surface-2, var(--acu-bg-2, #1e232d));
}

.hit-card__head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.hit-card__title {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.hit-rank {
  color: var(--ub-accent, var(--acu-accent, #6d8cff));
  font-size: var(--ub-fs-xs, 12px);
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}

.hit-code {
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-size: var(--ub-fs-xs, 12px);
  font-family: var(--ub-font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 100%;
}

.hit-score {
  color: var(--ub-text, var(--acu-text-1, #e8ebf2));
  font-size: var(--ub-fs-xs, 12px);
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}

.score-bar {
  position: relative;
  height: 4px;
  border-radius: 999px;
  background: var(--ub-border, var(--acu-border-2, #2c3342));
  overflow: hidden;
}

.score-bar__fill {
  display: block;
  height: 100%;
  border-radius: inherit;
  background: linear-gradient(90deg, var(--ub-accent, var(--acu-accent, #6d8cff)), var(--ub-success, var(--acu-success, #35c27e)));
  transition: width 0.2s ease;
}

.hit-summary {
  margin: 0;
  color: var(--ub-text, var(--acu-text-1, #e8ebf2));
  font-size: var(--ub-fs-sm, 13px);
  line-height: 1.6;
  overflow-wrap: anywhere;
}

.hit-chunk {
  margin: 0;
  padding: 8px 10px;
  border-left: 2px solid var(--ub-accent, var(--acu-accent, #6d8cff));
  border-radius: 0 6px 6px 0;
  background: var(--ub-surface, var(--acu-bg-1, #161a22));
  color: var(--ub-text-muted, var(--acu-text-2, #b8c0cf));
  font-size: var(--ub-fs-xs, 12px);
  line-height: 1.65;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.hit-scores {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin: 0;
}

.hit-scores__item {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--ub-surface, var(--acu-bg-1, #161a22));
  font-size: var(--ub-fs-xs, 12px);
}

.hit-scores__item dt {
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
}

.hit-scores__item dd {
  margin: 0;
  color: var(--ub-text, var(--acu-text-1, #e8ebf2));
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.hit-card__meta {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  color: var(--ub-text-muted, var(--acu-text-3, #8d96a8));
  font-size: var(--ub-fs-xs, 12px);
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
  .form-grid {
    grid-template-columns: minmax(0, 1fr);
  }

  .span-2 {
    grid-column: auto;
  }

  .page-actions {
    justify-content: stretch;
  }

  .page-actions > * {
    flex: 1 1 auto;
  }
}

@media (prefers-reduced-motion: reduce) {
  .score-bar__fill {
    transition: none;
  }
}
</style>

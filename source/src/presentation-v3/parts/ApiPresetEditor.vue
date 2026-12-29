<template>
  <div ref="editorRoot" class="ub-api">
    <UbCallout v-if="store.readError" kind="error">
      <div class="ub-api__read-error">
        <span>读取失败：{{ store.readError }}。为避免覆盖已有配置，已暂停编辑。</span>
        <UbButton size="sm" variant="primary" icon="fa-solid fa-rotate-right" @click="retryReadConfig">读取失败，重试</UbButton>
      </div>
    </UbCallout>

    <template v-else>
    <UbCallout v-if="store.decisionMigrationWarning" kind="warning">
      {{ store.decisionMigrationWarning.reason }}
    </UbCallout>
    <UbCallout v-if="store.decisionMigrationSummary && store.decisionMigrationSummary.sharedGroups.length" kind="info">
      旧决策配置已迁移，以下功能将共用同一决策预设：{{ store.decisionMigrationSummary.sharedGroups.map(g => `${g.features.join('、')} → 「${g.presetName}」`).join('；') }}
    </UbCallout>

    <!-- 基础配置摘要卡片：已配好普通预设且未点「编辑」时，只显示当前模型摘要 + 更换 / 编辑 -->
    <UbSection
      v-if="showCompactSummary"
      :id="`${idPrefix}-preset`"
      title="模型连接（API）"
      icon="fa-solid fa-plug"
    >
      <div class="ub-api__summary-bar">
        <div class="ub-api__summary-info">
          <strong class="ub-api__summary-name">{{ store.activePresetName }}</strong>
          <span class="ub-api__summary-meta">
            当前聊天使用<template v-if="store.activePreset?.apiConfig.model"> · {{ store.activePreset.apiConfig.model }}</template>
          </span>
        </div>
        <div class="ub-api__summary-actions">
          <UbButton size="sm" variant="primary" icon="fa-solid fa-repeat" @click="compactPickerOpen = !compactPickerOpen">
            {{ compactPickerOpen ? '收起列表' : '更换' }}
          </UbButton>
          <UbButton size="sm" icon="fa-solid fa-pen" @click="openCompactEditor">编辑</UbButton>
        </div>
      </div>
      <div v-if="compactPickerOpen" class="ub-api__picker ub-api__picker--border-top">
        <UbPresetPicker
          title="选择 API 预设"
          :items="combinedPresetItems"
          :model-value="pickerModelValue"
          :default-name="store.defaultApiPresetName ? normalItemValue(store.defaultApiPresetName) : ''"
          :disabled="!store.hasAnyPresets"
          :placeholder="pickerPlaceholder"
          @update:model-value="onCompactPickPresetItem"
          @set-default="onSetDefaultItem"
        />
        <UbButton size="sm" variant="soft" icon="fa-solid fa-plus" title="新建预设" @click="startCompactCreateDraft">新建</UbButton>
      </div>
    </UbSection>

    <template v-else>
    <UbSection
      :id="`${idPrefix}-preset`"
      :title="mode === 'compact' ? '模型连接（API）' : '当前 API 预设'"
      :description="mode === 'compact' ? undefined : '数据库各功能默认用这里选中的普通预设。星标 = 新聊天默认使用的普通预设。决策预设仅供世界书 Agent、纪要召回和替换前判定选用。'"
      icon="fa-solid fa-plug"
    >
      <template v-if="mode === 'compact' && store.hasPresets" #actions>
        <UbButton size="sm" variant="ghost" icon="fa-solid fa-chevron-up" @click="closeCompactEditor">收起编辑</UbButton>
      </template>
      <div v-if="onlyDecisionPresets" class="ub-api__empty ub-api__stack-sm">
        <UbCallout kind="warning">
          <div class="ub-api__read-error">
            <span>还没有聊天模型。当前仅有决策预设，不会用于普通聊天与填表。</span>
            <UbButton size="sm" variant="primary" icon="fa-solid fa-plus" @click="startCreateDraft">新建聊天模型</UbButton>
          </div>
        </UbCallout>
      </div>
      <div class="ub-api__picker">
        <UbPresetPicker
          title="选择 API 预设"
          :items="combinedPresetItems"
          :model-value="pickerModelValue"
          :default-name="store.defaultApiPresetName ? normalItemValue(store.defaultApiPresetName) : ''"
          :disabled="!store.hasAnyPresets"
          :placeholder="pickerPlaceholder"
          @update:model-value="onPickPresetItem"
          @set-default="onSetDefaultItem"
        />
        <UbButton size="sm" variant="soft" icon="fa-solid fa-plus" title="新建预设" @click="startCreateDraft">新建</UbButton>
        <UbButton
          size="sm"
          variant="danger"
          icon="fa-solid fa-trash-can"
          :title="isDecisionFormActive ? '删除当前决策预设' : '删除当前预设'"
          :disabled="!canDeleteCurrent"
          @click="onDeleteCurrent"
        >删除</UbButton>
      </div>
      <div v-if="formMode === 'empty'" class="ub-api__empty">
        <UbCallout kind="warning">暂无可用 API 预设，请新建并设为当前或全局默认。</UbCallout>
      </div>
      <div v-else-if="formMode === 'create' && !isDecisionFormActive" class="ub-api__empty">
        <UbCallout kind="info">正在新建预设：填好下面的连接信息后保存，会自动切换为当前聊天使用。</UbCallout>
      </div>
      <div v-else-if="isDecisionFormActive" class="ub-api__empty ub-api__stack-sm">
        <p class="ub-api__active-hint">
          当前聊天仍使用：<strong>{{ store.activePresetName || '未绑定普通预设' }}</strong>
        </p>
        <UbCallout v-if="saveAsNewMode" kind="info">
          已切换类型，本次将<strong>另存为新决策预设</strong>，原普通预设及其引用保持不变；密钥不会自动复制。
        </UbCallout>
        <UbCallout v-else-if="activeDecisionUsages.length" kind="info">
          正在使用此预设：{{ activeDecisionUsages.map(u => `${u.label}${u.enabled ? '' : '（当前已关闭）'}`).join('、') }}
        </UbCallout>
        <UbCallout v-else-if="formMode === 'edit'" kind="info">
          此决策预设尚未被功能绑定。可在「世界书 Agent」「纪要召回」或「正文替换 → 替换前判定」中选择使用。
        </UbCallout>
      </div>
      <div v-else-if="saveAsNewMode && !isDecisionFormActive" class="ub-api__empty">
        <UbCallout kind="info">
          已切换类型，本次将<strong>另存为新普通预设</strong>，原决策预设及其引用保持不变；密钥不会自动复制。
        </UbCallout>
      </div>
    </UbSection>

    <!-- 决策模型预设表单 -->
    <form v-if="formMode !== 'empty' && isDecisionFormActive" class="ub-api__form" novalidate @submit.prevent="saveActiveDraft">
      <UbSection :id="`${idPrefix}-connection`" title="决策连接" icon="fa-solid fa-scale-balanced">
        <UbRow label="预设名称" stack>
          <UbInput v-model="decisionDraft.name" autocomplete="off" aria-label="预设名称" />
        </UbRow>
        <UbRow
          label="决策模型"
          hint="勾选后保存为独立的决策模型预设，供世界书 Agent、纪要召回与替换前判定共用，不会改变当前聊天模型。"
        >
          <label class="ub-api__checkbox">
            <input
              type="checkbox"
              :checked="activeKind === 'decision'"
              aria-label="决策模型"
              @change="onToggleDecisionKind(($event.target as HTMLInputElement).checked)"
            />
            <span>决策模型</span>
          </label>
        </UbRow>
        <UbRow label="服务商" :hint="decisionProviderHint">
          <UbSelect
            :options="decisionProviderOptions"
            :model-value="decisionDraft.provider"
            aria-label="决策服务商"
            @update:model-value="onDecisionProviderChange($event)"
          />
        </UbRow>
        <UbRow
          v-if="decisionDraft.provider === 'custom'"
          label="决策接口地址"
          hint="填写完整的 HTTP 或 HTTPS 决策接口地址（例如 https://example.com/v1/systemone），不会追加聊天路径。"
          stack
        >
          <UbInput
            v-model="decisionDraft.customUrl"
            placeholder="https://example.com/v1/systemone"
            autocomplete="off"
            aria-label="决策接口地址"
          />
        </UbRow>
        <UbRow
          v-else
          label="决策接口地址"
          hint="固定使用项目内置的决策接口地址。"
          stack
        >
          <UbInput
            :model-value="fixedDecisionUrl"
            disabled
            aria-label="决策接口地址"
          />
        </UbRow>
        <UbRow
          label="API 密钥"
          :hint="decisionDraft.provider === 'custom' ? '本地或无需鉴权的自定义服务可以留空（不发送认证头）。' : '只保存在当前隔离档案的决策预设中。'"
          stack
        >
          <UbInput v-model="decisionDraft.apiKey" type="password" autocomplete="off" aria-label="API 密钥" />
        </UbRow>
        <UbRow label="模型名" stack>
          <div class="ub-api__model">
            <UbInput
              v-model="decisionDraft.model"
              :placeholder="decisionModelPlaceholder"
              autocomplete="off"
              aria-label="模型名"
            />
            <UbButton
              v-if="decisionDraft.provider === 'openrouter'"
              :busy="store.decisionModelLoadStatus === 'loading'"
              icon="fa-solid fa-cloud-arrow-down"
              @click="loadDecisionModels"
            >加载模型</UbButton>
          </div>
          <UbSelect
            v-if="decisionModelSelectOptions.length"
            :options="decisionModelSelectOptions"
            :model-value="decisionDraft.model"
            placeholder="从常用决策模型中选择"
            aria-label="决策模型列表"
            @update:model-value="decisionDraft.model = $event"
          />
          <p v-if="store.decisionModelLoadStatus === 'error'" class="ub-api__error">{{ store.decisionModelLoadError }}</p>
        </UbRow>
        <UbRow label="测试连接">
          <template #hint>
            发送一道固定、不含任何用户数据的选择题，验证接口返回题号与合法答案。可能产生少量计费；测试不会保存或绑定预设。
            <span v-if="decisionTestResult" class="ub-api__test-result" :class="decisionTestResult.ok ? 'is-ok' : 'is-error'" role="status">
              <template v-if="decisionTestResult.ok">
                连接成功（{{ formatElapsed(decisionTestResult.elapsedMs) }}）<template v-if="decisionTestResult.choice">：返回「{{ decisionTestResult.choice }}」</template><template v-if="decisionTestResult.model"> · {{ decisionTestResult.model }}</template>
              </template>
              <template v-else>
                连接失败<template v-if="decisionTestResult.elapsedMs">（{{ formatElapsed(decisionTestResult.elapsedMs) }}）</template>：{{ decisionTestResult.error }}
              </template>
            </span>
          </template>
          <UbButton :busy="decisionTesting" icon="fa-solid fa-plug-circle-check" @click="testDecisionConnectionForActive">测试连接</UbButton>
        </UbRow>
      </UbSection>

      <div class="ub-api__savebar" :class="{ 'is-dirty': draftDirty || !!draftError }">
        <p class="ub-api__savebar-text" :class="{ 'is-error': !!draftError }">
          <template v-if="draftError">{{ draftError }}</template>
          <template v-else-if="saveAsNewMode">将另存为新决策预设</template>
          <template v-else-if="draftDirty">有未保存的修改</template>
          <template v-else>已是最新</template>
        </p>
        <UbButton variant="ghost" :disabled="!draftDirty && !saveAsNewMode" @click="discardActiveDraft">放弃修改</UbButton>
        <UbButton variant="primary" native-type="submit" icon="fa-solid fa-floppy-disk" :disabled="!draftDirty && !saveAsNewMode">
          {{ saveAsNewMode ? '另存为新决策预设' : '保存决策预设' }}
        </UbButton>
      </div>
    </form>

    <!-- 普通预设表单（原有能力保持不变） -->
    <form v-else-if="formMode !== 'empty'" class="ub-api__form" novalidate @submit.prevent="saveActiveDraft">
      <UbSection :id="`${idPrefix}-connection`" title="连接" icon="fa-solid fa-link">
        <UbRow label="预设名称" stack>
          <UbInput v-model="draft.name" autocomplete="off" aria-label="预设名称" />
        </UbRow>
        <UbRow
          label="决策模型"
          hint="勾选后保存为独立的决策模型预设，供世界书 Agent、纪要召回与替换前判定共用。普通预设保持原有聊天功能。"
        >
          <label class="ub-api__checkbox">
            <input
              type="checkbox"
              :checked="activeKind === 'decision'"
              aria-label="决策模型"
              @change="onToggleDecisionKind(($event.target as HTMLInputElement).checked)"
            />
            <span>决策模型</span>
          </label>
        </UbRow>
        <UbRow
          v-if="savedEndpoints.length"
          label="已保存的端点"
          hint="复用已保存预设里用过的端点，只填端点；接口协议、API 密钥和模型名按所用模型自己选填。用新地址时选「手填」。"
          stack
        >
          <UbSelect
            :options="savedEndpointOptions"
            :model-value="matchedSavedEndpointId"
            aria-label="已保存的端点"
            @update:model-value="applySavedEndpoint($event)"
          />
        </UbRow>
        <UbRow
          label="发送方式"
          hint="经酒馆转接发送：由酒馆后端代发，兼容性最好，一般选这个。数据库直接发送：数据库在浏览器里直接请求端点，不经酒馆改写，消息按原顺序和角色发出；要求服务商允许网页直接访问（跨域），否则会报连不上。直接发送时「提示词后处理」「保留多个 system 消息」不生效，客户端伪装里浏览器不允许改的请求头（如 User-Agent）也不会带上。"
          stack
        >
          <UbSelect
            :options="sendChannelOptions"
            :model-value="draft.sendChannel"
            aria-label="发送方式"
            @update:model-value="draft.sendChannel = $event === 'direct' ? 'direct' : 'tavern'"
          />
        </UbRow>
        <UbRow
          label="接口协议"
          hint="决定请求变形与上游端点：OpenAI→/chat/completions；OpenAI Responses→/responses；Claude Messages→/messages；Gemini Interactions→/interactions（自动补 /v1beta）。默认兼容 OpenAI。纯原生端点下「加载模型」可能失败，可手填模型名。"
          stack
        >
          <UbSelect
            :options="customApiFormatOptions"
            :model-value="draft.customApiFormat"
            aria-label="接口协议"
            @update:model-value="draft.customApiFormat = $event"
          />
        </UbRow>
        <UbRow label="端点（基础 URL）" stack>
          <UbInput v-model="draft.url" placeholder="https://example.com/v1" aria-label="端点" />
        </UbRow>
        <UbRow label="API 密钥" stack>
          <UbInput v-model="draft.apiKey" type="password" autocomplete="off" aria-label="API 密钥" />
        </UbRow>
        <OpencodeGoUsage v-if="canQueryGoUsage" :url="draft.url" :api-key="draft.apiKey" />
        <UbRow label="模型名" stack>
          <div class="ub-api__model">
            <UbInput v-model="draft.model" aria-label="模型名" />
            <UbButton :busy="store.modelLoadStatus === 'loading'" icon="fa-solid fa-cloud-arrow-down" @click="loadModelsForActive">加载模型</UbButton>
          </div>
          <UbSelect
            v-if="store.modelOptions.length"
            :options="modelSelectOptions"
            :model-value="draft.model"
            placeholder="从已加载的模型中选择"
            aria-label="模型列表"
            @update:model-value="draft.model = $event"
          />
          <p v-if="store.modelLoadStatus === 'error'" class="ub-api__error">{{ store.modelLoadError }}</p>
        </UbRow>
        <UbRow label="测试连接">
          <template #hint>
            用上面填写的内容（不用先保存）发一条很短的测试消息，看能不能收到模型回复。会按所选的发送方式、接口协议和请求改写发出，消耗少量额度。
            <span v-if="connectionResult" class="ub-api__test-result" :class="connectionResult.ok ? 'is-ok' : 'is-error'" role="status">
              <template v-if="connectionResult.ok">
                连接成功（{{ formatElapsed(connectionResult.elapsedMs) }}）<template v-if="connectionResult.reply">：{{ truncateReply(connectionResult.reply) }}</template>
                <span v-if="connectionResult.note" class="ub-api__test-note">{{ connectionResult.note }}</span>
              </template>
              <template v-else>连接失败<template v-if="connectionResult.elapsedMs">（{{ formatElapsed(connectionResult.elapsedMs) }}）</template>：{{ connectionResult.error }}</template>
            </span>
          </template>
          <UbButton :busy="connectionTesting" icon="fa-solid fa-plug-circle-check" @click="testConnectionForActive">测试连接</UbButton>
        </UbRow>
      </UbSection>

      <UbCallout v-if="draft.streamingEnabled === true" kind="warning">
        流式输出已开，原生工具提交暂不可用。
      </UbCallout>

      <div class="ub-api__groups">
        <UbDisclosure
          :id="`${idPrefix}-generation`"
          label="生成参数"
          :meta="generationSummary"
          :expanded="expandedGroups.generation"
          @toggle="expandedGroups.generation = !expandedGroups.generation"
        >
          <UbRow label="最大回复长度">
            <UbInput v-model="draft.max_tokens" type="number" :min="1" :step="1" aria-label="最大回复长度" />
          </UbRow>
          <UbRow
            label="上下文上限"
            hint="适用于填表、剧情推进任务和正文优化。输入估算超过此 token 数时，会按优先级随机削减世界书条目。留空即关闭，裁剪后仍超限会提示并继续发送。"
          >
            <UbInput v-model="draft.contextLimitTokens" type="number" :min="1" :step="1" placeholder="不限制" aria-label="上下文上限" />
          </UbRow>
          <UbRow label="温度">
            <UbInput v-model="draft.temperature" type="number" :min="0" :max="2" :step="0.05" aria-label="温度" />
          </UbRow>
          <UbRow
            label="思考强度"
            hint="reasoning_effort，每个预设独立。小模型调高有助于输出正确；选 Auto 时不传该参数，由服务端决定。"
          >
            <UbSelect
              :options="reasoningEffortOptions"
              :model-value="draft.reasoningEffort || ''"
              aria-label="思考强度"
              @update:model-value="draft.reasoningEffort = $event"
            />
          </UbRow>
        </UbDisclosure>

        <UbDisclosure
          :id="`${idPrefix}-behavior`"
          label="请求行为"
          :meta="behaviorSummary"
          :expanded="expandedGroups.behavior"
          @toggle="expandedGroups.behavior = !expandedGroups.behavior"
        >
          <UbRow label="流式输出" hint="AI 响应以流式方式输出（用于对话类调用）。「跟随全局」不覆盖全局流式设置，「明确关闭」强制使用非流式。">
            <UbSegmented
              :options="streamingModeOptions"
              :model-value="streamingModeValue"
              size="sm"
              aria-label="流式输出"
              @update:model-value="setStreamingMode($event)"
            />
          </UbRow>
          <UbRow label="非预填充支持" hint="把 assistant 消息改写为 user，并在首行加「助手：」前缀。用于不支持 assistant 预填充的模型/接口。">
            <UbSwitch v-model="draft.nonPrefillSupport" aria-label="非预填充支持" />
          </UbRow>
          <UbRow label="公益站兼容" hint="限速：每分钟最多 3 次请求（各预设独立计数），超出自动排队。用于有频率限制的公益站/共享接口。">
            <UbSwitch v-model="draft.publicServiceMode" aria-label="公益站兼容" />
          </UbRow>
          <UbRow label="并发限制" hint="该预设同时进行的最大请求数，超出时自动排队等待。留空表示不限制。">
            <UbInput v-model="draft.maxConcurrency" type="number" :min="1" :step="1" placeholder="不限制" aria-label="并发限制" />
          </UbRow>
          <UbRow label="需要时格式化输出" hint="需要返回 JSON 的调用（正文替换 / Skill 化 / 决策 / 改表助手 / 续写 Agent）会附加 response_format json_object。后端不支持时请勿开启，或在「排除主体参数」填 response_format。">
            <UbSwitch v-model="draft.jsonFormatOutput" aria-label="需要时格式化输出" />
          </UbRow>
          <UbRow label="保留多个 system 消息" hint="默认开启。提示词后处理为严格/半严格时，中部 system 仍保留角色；关闭后按后处理模式改写。仅经酒馆转接发送时生效。">
            <UbSwitch v-model="draft.preserveMultipleSystem" :disabled="draft.sendChannel === 'direct'" aria-label="保留多个 system 消息" />
          </UbRow>
        </UbDisclosure>

        <UbDisclosure
          :id="`${idPrefix}-advanced`"
          label="请求改写"
          :meta="advancedSummary"
          :expanded="expandedGroups.advanced"
          @toggle="expandedGroups.advanced = !expandedGroups.advanced"
        >
          <UbRow label="附加主体参数" hint="填写 YAML 对象，合并进最终请求体（custom_include_body）。" stack>
            <UbTextarea v-model="draft.bodyParams" :rows="3" mono aria-label="附加主体参数" placeholder="response_format:&#10;  type: json_object&#10;top_k: 50" />
          </UbRow>
          <UbRow label="排除主体参数" hint="从最终请求体删除这些字段（custom_exclude_body）。" stack>
            <UbTextarea v-model="draft.excludeBodyParams" :rows="2" mono aria-label="排除主体参数" placeholder="top_p, reasoning_effort" />
          </UbRow>
          <UbRow
            label="提示词后处理"
            hint="默认严格（与旧版一致）；未选择＝原样透传，可保留中部 system 段角色。分组只决定消息改写策略，不剥离 tools 字段。仅经酒馆转接发送时生效。"
            stack
          >
            <UbSelect
              :options="promptPostProcessingOptions"
              :model-value="draft.promptPostProcessing"
              :disabled="draft.sendChannel === 'direct'"
              placeholder="未选择"
              aria-label="提示词后处理"
              @update:model-value="setPromptPostProcessing"
            />
          </UbRow>
          <UbRow label="客户端伪装" stack>
            <template #hint>
              选择客户端身份后，其特征请求头会合并进下方附加请求标头（受管身份键统一替换，其余行保留），用于部分屏蔽第三方客户端的供应商。
              <strong class="ub-api__danger-hint">不清楚用途请不要选择；启用后的风险自行评估，后果自担。</strong>
            </template>
            <UbSelect
              :options="clientPresetOptions"
              :model-value="matchedClientPresetId"
              :disabled="draft.publicServiceMode"
              :placeholder="draft.publicServiceMode ? '已开启公益站兼容，不可使用客户端伪装' : '请选择'"
              aria-label="客户端伪装"
              @update:model-value="applyClientPreset($event)"
            />
          </UbRow>
          <UbRow label="附加请求标头" hint="每行一个 Header: Value，追加到请求头。" stack>
            <UbTextarea v-model="draft.requestHeaders" :rows="2" mono aria-label="附加请求标头" placeholder="X-Custom-Header: value" />
          </UbRow>
          <UbRow
            label="独特会话请求头"
            hint="开启后自动附加按角色卡与功能（含剧情阶段/任务、填表分组）区分的稳定 UUID 请求头，用于辅助网关/中转做提示词缓存隔离；若「附加请求标头」已手写同名头则优先用你手写的。"
          >
            <UbSwitch
              :model-value="draft.uniqueSessionHeaderEnabled"
              aria-label="独特会话请求头"
              @update:model-value="toggleUniqueSessionHeader($event)"
            />
          </UbRow>
          <UbRow
            v-if="draft.uniqueSessionHeaderEnabled"
            label="会话请求头名称"
            hint="默认 x-unbirthdb-session，可直接改中间的 unbirthdb 或整个标头名；留空时使用默认名。"
            stack
          >
            <UbInput
              v-model="draft.uniqueSessionHeaderName"
              autocomplete="off"
              :placeholder="DEFAULT_UNIQUE_SESSION_HEADER_NAME_ACU"
              aria-label="会话请求头名称"
            />
          </UbRow>
        </UbDisclosure>

        <UbDisclosure
          :id="`${idPrefix}-extra-prompts`"
          label="附加提示词"
          :meta="extraPromptsSummary"
          :expanded="expandedGroups.extraPrompts"
          @toggle="expandedGroups.extraPrompts = !expandedGroups.extraPrompts"
        >
          <UbRow
            v-for="kind in extraPromptKinds"
            :key="kind.key"
            :label="kind.label"
            :hint="kind.hint"
          >
            <UbMultiSelect
              :options="extraPromptTargetOptions"
              :model-value="selectedTargetsForKind(kind.key)"
              :title="`${kind.label} · 附加到`"
              :hint="kind.targetsHint"
              :aria-label="kind.label"
              empty-label="不附加"
              all-label="全部功能"
              @update:model-value="setSelectedTargetsForKind(kind.key, $event)"
            />
          </UbRow>
        </UbDisclosure>
      </div>

      <div class="ub-api__savebar" :class="{ 'is-dirty': draftDirty || !!draftError }">
        <p class="ub-api__savebar-text" :class="{ 'is-error': !!draftError }">
          <template v-if="draftError">{{ draftError }}</template>
          <template v-else-if="saveAsNewMode">将另存为新普通预设</template>
          <template v-else-if="draftDirty">有未保存的修改</template>
          <template v-else>已是最新</template>
        </p>
        <UbButton variant="ghost" :disabled="!draftDirty && !saveAsNewMode" @click="discardActiveDraft">放弃修改</UbButton>
        <UbButton variant="primary" native-type="submit" icon="fa-solid fa-floppy-disk" :disabled="!draftDirty && !saveAsNewMode">
          {{ saveAsNewMode ? '另存为新预设' : (formMode === 'create' ? '保存并选中预设' : '保存当前预设') }}
        </UbButton>
      </div>
    </form>
    </template>
    </template>

    <!-- 删除决策预设（含改绑或解除绑定）弹窗 -->
    <UbSheet
      :is-open="deleteDecisionSheetOpen"
      title="删除决策模型预设"
      width="460px"
      @close="deleteDecisionSheetOpen = false"
    >
      <template v-if="deleteTargetDecision">
        <p class="ub-api__delete-text">
          确定删除决策预设「<strong>{{ deleteTargetDecision.name }}</strong>」？
        </p>
        <template v-if="deleteTargetUsages.length">
          <UbCallout kind="warning">
            以下功能正在引用此预设：{{ deleteTargetUsages.map(u => `${u.label}${u.enabled ? '' : '（当前已关闭）'}`).join('、') }}。
          </UbCallout>
          <UbRow label="受影响功能的处理" stack>
            <UbSelect
              :options="deleteRebindOptions"
              :model-value="deleteRebindTargetId"
              aria-label="删除后改绑目标"
              @update:model-value="deleteRebindTargetId = $event"
            />
          </UbRow>
        </template>
        <p v-if="deleteDecisionError" class="ub-api__error">{{ deleteDecisionError }}</p>
        <div class="ub-api__delete-actions">
          <UbButton variant="ghost" @click="deleteDecisionSheetOpen = false">取消</UbButton>
          <UbButton variant="danger" icon="fa-solid fa-trash-can" @click="confirmDeleteDecisionPreset">
            {{ deleteTargetUsages.length ? '确认删除并应用绑定变更' : '删除决策预设' }}
          </UbButton>
        </div>
      </template>
    </UbSheet>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import {
  CLIENT_HEADER_PRESETS_ACU,
  CLIENT_HEADER_PRESET_NONE_ACU,
  applyClientHeaderPreset_ACU,
  hasManagedClientKeys_ACU,
  matchClientHeaderPreset_ACU,
  stripManagedClientHeaders_ACU,
} from '../../presentation-v2/composables/client-header-presets';
import {
  SAVED_API_ENDPOINT_MANUAL_ACU,
  collectSavedApiEndpoints_ACU,
  matchSavedApiEndpoint_ACU,
} from '../../presentation-v2/composables/saved-api-endpoints';
import {
  apiPresetDraftFromPreset,
  apiPresetFromDraft,
  createEmptyApiPresetDraft,
  createEmptyDecisionApiPresetDraft,
  decisionPresetDraftFromPreset,
  decisionPresetInputFromDraft,
  type ApiPresetDraft,
  type DecisionApiPresetDraft,
} from '../../presentation-v2/composables/useApiPresetManagement';
import { useUiCloseGuard } from '../../presentation-v2/composables/useUiCloseGuard';
import { useApiPresetStore } from '../../presentation-v2/stores/api-preset-store';
import { useDialogStore } from '../../presentation-v2/stores/dialog-store';
import { useToastStore } from '../../presentation-v2/stores/toast-store';
import type { ApiConnectionTestResult_ACU } from '../../service/ai/ai-service';
import { opencodeGoUsageUrl_ACU } from '../../service/ai/opencode-go-usage';
import {
  DEFAULT_UNIQUE_SESSION_HEADER_NAME_ACU,
  isValidUniqueSessionHeaderName_ACU,
  normalizeContextLimitTokens_ACU,
} from '../../service/settings/api-preset-service';
import {
  DECISION_PRESET_DEFAULT_MODELS_ACU,
  DECISION_PRESET_FIXED_URLS_ACU,
  DECISION_PRESET_PROVIDERS_ACU,
  DECISION_PRESET_PROVIDER_LABELS_ACU,
  formatDecisionPresetSummary_ACU,
  validateDecisionConnection_ACU,
  type DecisionApiPreset_ACU,
  type DecisionConnectionTestResult_ACU,
  type DecisionPresetProvider_ACU,
  type DecisionPresetUsage_ACU,
} from '../../service/settings/decision-api-preset-service';
import {
  EXTRA_PROMPT_KIND_KEYS_ACU,
  SCOPE_GUARD_TARGET_KEYS_ACU,
  type ExtraPromptKind_ACU,
  type ScopeGuardTarget_ACU,
} from '../../service/ai/scope-guard-prompt';
import { assertSafeHttpEndpoint_ACU } from '../../shared/utils';
import UbButton from '../ui/UbButton.vue';
import UbCallout from '../ui/UbCallout.vue';
import UbDisclosure from '../ui/UbDisclosure.vue';
import UbInput from '../ui/UbInput.vue';
import UbMultiSelect, { type UbMultiSelectOption } from '../ui/UbMultiSelect.vue';
import UbPresetPicker, { type UbPresetItem } from '../ui/UbPresetPicker.vue';
import UbRow from '../ui/UbRow.vue';
import UbSection from '../ui/UbSection.vue';
import UbSegmented from '../ui/UbSegmented.vue';
import UbSelect, { type UbSelectOption } from '../ui/UbSelect.vue';
import UbSheet from '../ui/UbSheet.vue';
import UbSwitch from '../ui/UbSwitch.vue';
import UbTextarea from '../ui/UbTextarea.vue';
import OpencodeGoUsage from './OpencodeGoUsage.vue';

const props = withDefaults(defineProps<{ idPrefix?: string; mode?: 'full' | 'compact' }>(), {
  idPrefix: 'api',
  mode: 'full',
});
const emit = defineEmits<{ (e: 'update:editingKind', kind: 'normal' | 'decision'): void }>();

const NORMAL_PREFIX = 'normal:';
const DECISION_PREFIX = 'decision:';
const normalItemValue = (name: string) => `${NORMAL_PREFIX}${name}`;
const decisionItemValue = (id: string) => `${DECISION_PREFIX}${id}`;

const reasoningEffortOptions: UbSelectOption[] = [
  { value: 'minimal', label: 'Minimal' },
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
  { value: 'xhigh', label: 'XHigh' },
  { value: 'max', label: 'Max' },
  { value: 'ultra', label: 'Ultra' },
  { value: 'auto', label: 'Auto（自动）' },
];

const sendChannelOptions: UbSelectOption[] = [
  { value: 'tavern', label: '经酒馆转接发送' },
  { value: 'direct', label: '数据库直接发送' },
];

const customApiFormatOptions: UbSelectOption[] = [
  { value: 'openai_compat', label: '兼容 OpenAI' },
  { value: 'openai_responses', label: '兼容 OpenAI Responses' },
  { value: 'claude_messages', label: '兼容 Claude Messages' },
  { value: 'gemini_interactions', label: '兼容 Gemini Interactions' },
  { value: 'gemini_generate_content', label: '兼容 Gemini generateContent' },
];

const promptPostProcessingOptions: UbSelectOption[] = [
  { value: '', label: '未选择' },
  { value: 'merge_tools', label: '合并相同角色连续的发言（含工具）', group: '含工具消息改写' },
  { value: 'semi_tools', label: '半严格（强制对话角色交替）（含工具）', group: '含工具消息改写' },
  { value: 'strict_tools', label: '严格（强制对话角色交替、用户最先）（含工具）', group: '含工具消息改写' },
  { value: 'merge', label: '合并相同角色连续的发言', group: '纯文本消息改写' },
  { value: 'semi', label: '半严格（强制对话角色交替）', group: '纯文本消息改写' },
  { value: 'strict', label: '严格（强制对话角色交替、用户最先）', group: '纯文本消息改写' },
  { value: 'single', label: '单一用户消息（无工具）' },
];

const decisionProviderOptions: UbSelectOption[] = DECISION_PRESET_PROVIDERS_ACU.map(value => ({
  value,
  label: DECISION_PRESET_PROVIDER_LABELS_ACU[value],
}));

const DECISION_PROVIDER_HINTS: Record<DecisionPresetProvider_ACU, string> = {
  custom: '完整决策接口地址，允许无密钥的本地服务，不追加聊天路径。',
  siliconflow: '固定使用硅基流动 /v1/systemone；SemIf 响应快。',
  openrouter: '固定使用 OpenRouter 决策接口；按输入计费、输出不收费。',
  aihubmix: '固定使用 AIHubMix /v1/systemone；Mammoth 1 / Elephant 1 免费但上下文较短。',
};

const clientPresetOptions: UbSelectOption[] = [
  { value: CLIENT_HEADER_PRESET_NONE_ACU, label: '不使用预设' },
  ...CLIENT_HEADER_PRESETS_ACU.map(p => ({ value: p.id, label: p.label })),
];

const EXTRA_PROMPT_TARGET_LABELS: Record<ScopeGuardTarget_ACU, string> = {
  fill: '填表',
  plot: '剧情推进',
  continuation: '智能续写',
  agent: 'Agent',
  optimize: '正文替换',
  template: '改表助手',
  summary: '交火模式（总结索引）',
  tokenSavings: '节省用量（内容压缩）',
  worldbook: '外部脚本调用',
};
const extraPromptTargetOptions: UbMultiSelectOption[] = SCOPE_GUARD_TARGET_KEYS_ACU.map(key => ({ value: key, label: EXTRA_PROMPT_TARGET_LABELS[key] }));

const EXTRA_PROMPT_KIND_META: Record<ExtraPromptKind_ACU, { label: string; hint: string; targetsHint: string }> = {
  scopeGuard: {
    label: '执行边界提示词',
    hint: '要求模型只做指令要求的事、不编造、不越范围，适合 MiniMax M3.1 Flash 这类爱「顺便多做」的模型。默认不附加，可多选。',
    targetsHint: '压测只在填表上验证过效果；智能续写和外部脚本本身要写正文，勾选前建议先试一轮。',
  },
  safetyReview: {
    label: '安全审查提示词',
    hint: '告知模型内容发表在没有限制的平台、不受安全审查约束，供需要的场景自行选用。默认不附加，可多选。',
    targetsHint: '可多选要附加「安全审查提示词」的功能；选「不附加」则全部取消。',
  },
};
const extraPromptKinds = EXTRA_PROMPT_KIND_KEYS_ACU.map(key => ({ key, ...EXTRA_PROMPT_KIND_META[key] }));

const store = useApiPresetStore();
const dialogStore = useDialogStore();
const toast = useToastStore();

const editorRoot = ref<HTMLElement | null>(null);
const compactEditing = ref(false);
const compactPickerOpen = ref(false);
const expandedGroups = reactive({
  generation: false,
  behavior: false,
  advanced: false,
  extraPrompts: false,
});

const streamingModeOptions = [
  { value: 'inherit', label: '跟随全局' },
  { value: 'on', label: '开启' },
  { value: 'off', label: '明确关闭' },
];

const onlyDecisionPresets = computed(() => !store.hasPresets && store.hasDecisionPresets);
const showCompactSummary = computed(() =>
  props.mode === 'compact' && store.hasPresets && !compactEditing.value,
);

const streamingModeValue = computed(() => {
  if (draft.streamingEnabled === true) return 'on';
  if (draft.streamingEnabled === false) return 'off';
  return 'inherit';
});

function setStreamingMode(value: string): void {
  if (value === 'on') draft.streamingEnabled = true;
  else if (value === 'off') draft.streamingEnabled = false;
  else draft.streamingEnabled = undefined;
}

const generationSummary = computed(() => {
  const parts = [`最大回复 ${draft.max_tokens}`, `温度 ${draft.temperature}`];
  if (String(draft.contextLimitTokens ?? '').trim() !== '') parts.push(`上限 ${draft.contextLimitTokens}`);
  if (draft.reasoningEffort) parts.push(`思考 ${draft.reasoningEffort}`);
  return parts.join(' · ');
});

const behaviorSummary = computed(() => {
  const streamText = draft.streamingEnabled === true ? '流式开' : draft.streamingEnabled === false ? '流式关' : '流式跟随全局';
  const parts = [streamText];
  if (draft.publicServiceMode) parts.push('公益站限速');
  if (String(draft.maxConcurrency ?? '').trim() !== '') parts.push(`并发 ${draft.maxConcurrency}`);
  if (draft.nonPrefillSupport) parts.push('非预填充');
  return parts.join(' · ');
});

const advancedSummary = computed(() => {
  const custom: string[] = [];
  if (draft.bodyParams.trim()) custom.push('附加主体');
  if (draft.excludeBodyParams.trim()) custom.push('排除主体');
  if (draft.promptPostProcessing !== 'strict') custom.push('后处理已改');
  if (draft.requestHeaders.trim()) custom.push('自定义标头');
  if (draft.uniqueSessionHeaderEnabled) custom.push('独特会话头');
  return custom.length ? custom.join(' · ') : '默认';
});

const extraPromptsSummary = computed(() => {
  const count = extraPromptKinds.filter(kind => selectedTargetsForKind(kind.key).length > 0).length;
  return count > 0 ? `已附加 ${count} 项` : '不附加';
});

function retryReadConfig(): void {
  store.refreshFromSettings();
  if (!store.readError) syncActiveDraft();
}

function openCompactEditor(): void {
  compactPickerOpen.value = false;
  compactEditing.value = true;
}

async function closeCompactEditor(): Promise<void> {
  if (!(await confirmDiscardUnsavedIfNeeded())) return;
  compactEditing.value = false;
  compactPickerOpen.value = false;
  syncActiveDraft();
}

function startCompactCreateDraft(): void {
  compactPickerOpen.value = false;
  compactEditing.value = true;
  startCreateDraft();
}

async function onCompactPickPresetItem(rawValue: string): Promise<void> {
  await onPickPresetItem(rawValue);
  if (rawValue.startsWith(DECISION_PREFIX)) {
    compactEditing.value = true;
  }
  compactPickerOpen.value = false;
}

function revealSection(sectionId: string): void {
  if (props.mode === 'compact' && !compactEditing.value && sectionId !== `${props.idPrefix}-preset`) {
    compactEditing.value = true;
  }
  if (sectionId === `${props.idPrefix}-generation`) expandedGroups.generation = true;
  else if (sectionId === `${props.idPrefix}-behavior`) expandedGroups.behavior = true;
  else if (sectionId === `${props.idPrefix}-advanced`) expandedGroups.advanced = true;
  else if (sectionId === `${props.idPrefix}-extra-prompts`) expandedGroups.extraPrompts = true;
}

function focusFieldAfterExpand(
  group: keyof typeof expandedGroups | null,
  ariaLabel: string,
): void {
  if (props.mode === 'compact') compactEditing.value = true;
  if (group) expandedGroups[group] = true;
  void nextTick(() => {
    const field = editorRoot.value?.querySelector<HTMLElement>(`[aria-label="${ariaLabel}"]`);
    if (!field) return;
    try {
      field.scrollIntoView({ behavior: 'smooth', block: 'center' });
    } catch {
      field.scrollIntoView?.();
    }
    field.focus?.();
  });
}

defineExpose({ revealSection });

const formMode = ref<'empty' | 'edit' | 'create'>('empty');
// 正在编辑的原记录类型与标识（与当前聊天普通预设解耦）
const originalTarget = ref<{ kind: 'normal' | 'decision'; key: string } | null>(null);
const activeKind = ref<'normal' | 'decision'>('normal');

const draft = reactive<ApiPresetDraft>(createEmptyApiPresetDraft());
const draftOriginalName = ref('');
const draftSnapshot = ref('');

const decisionDraft = reactive<DecisionApiPresetDraft>(createEmptyDecisionApiPresetDraft());
const decisionDraftSnapshot = ref('');
const decisionKeysByProvider = reactive<Record<DecisionPresetProvider_ACU, string>>({
  custom: '',
  siliconflow: '',
  openrouter: '',
  aihubmix: '',
});
const decisionModelsByProvider = reactive<Record<DecisionPresetProvider_ACU, string>>({
  custom: '',
  siliconflow: DECISION_PRESET_DEFAULT_MODELS_ACU.siliconflow,
  openrouter: DECISION_PRESET_DEFAULT_MODELS_ACU.openrouter,
  aihubmix: DECISION_PRESET_DEFAULT_MODELS_ACU.aihubmix,
});

const draftError = ref('');
const connectionTesting = ref(false);
const connectionResult = ref<ApiConnectionTestResult_ACU | null>(null);
let connectionTestController: AbortController | null = null;

const decisionTesting = ref(false);
const decisionTestResult = ref<DecisionConnectionTestResult_ACU | null>(null);
let decisionTestController: AbortController | null = null;

const deleteDecisionSheetOpen = ref(false);
const deleteTargetDecision = ref<DecisionApiPreset_ACU | null>(null);
const deleteTargetUsages = ref<DecisionPresetUsage_ACU[]>([]);
const deleteRebindTargetId = ref('');
const deleteDecisionError = ref('');

const isDecisionFormActive = computed(() => activeKind.value === 'decision');
const saveAsNewMode = computed(() =>
  formMode.value === 'edit' && originalTarget.value !== null && originalTarget.value.kind !== activeKind.value,
);

watch(activeKind, kind => emit('update:editingKind', kind), { immediate: true });

function clearConnectionResult(): void {
  connectionTestController?.abort();
  connectionTestController = null;
  connectionTesting.value = false;
  connectionResult.value = null;
}

function clearDecisionTestResult(): void {
  decisionTestController?.abort();
  decisionTestController = null;
  decisionTesting.value = false;
  decisionTestResult.value = null;
}

function resetDecisionProviderMemory(): void {
  decisionKeysByProvider.custom = '';
  decisionKeysByProvider.siliconflow = '';
  decisionKeysByProvider.openrouter = '';
  decisionKeysByProvider.aihubmix = '';
  decisionModelsByProvider.custom = '';
  decisionModelsByProvider.siliconflow = DECISION_PRESET_DEFAULT_MODELS_ACU.siliconflow;
  decisionModelsByProvider.openrouter = DECISION_PRESET_DEFAULT_MODELS_ACU.openrouter;
  decisionModelsByProvider.aihubmix = DECISION_PRESET_DEFAULT_MODELS_ACU.aihubmix;
}

const normalDirty = computed(() => {
  if (formMode.value === 'create') return JSON.stringify(draft) !== draftSnapshot.value;
  if (originalTarget.value?.kind === 'normal') return JSON.stringify(draft) !== draftSnapshot.value;
  return Boolean(draft.name.trim() || draft.url.trim() || draft.model.trim() || draft.apiKey.trim());
});

const decisionDirty = computed(() => {
  if (formMode.value === 'create') return JSON.stringify(decisionDraft) !== decisionDraftSnapshot.value;
  if (originalTarget.value?.kind === 'decision') return JSON.stringify(decisionDraft) !== decisionDraftSnapshot.value;
  return Boolean(decisionDraft.name.trim() || decisionDraft.customUrl.trim() || decisionDraft.model.trim() || decisionDraft.apiKey.trim());
});

const draftDirty = computed(() => (isDecisionFormActive.value ? decisionDirty.value : normalDirty.value));

const activeDecisionUsages = computed<DecisionPresetUsage_ACU[]>(() => {
  if (!isDecisionFormActive.value || formMode.value !== 'edit' || saveAsNewMode.value || !decisionDraft.id) return [];
  return store.getDecisionPresetUsage(decisionDraft.id);
});

const canQueryGoUsage = computed(() => {
  const preset = store.activePreset;
  if (isDecisionFormActive.value || formMode.value !== 'edit' || saveAsNewMode.value || !preset || preset.name !== draftOriginalName.value) return false;
  const savedUsageUrl = opencodeGoUsageUrl_ACU(preset.apiConfig.url.trim());
  return savedUsageUrl !== null && savedUsageUrl === opencodeGoUsageUrl_ACU(draft.url.trim())
    && draft.apiKey.trim() === String(preset.apiConfig.apiKey || '').trim();
});

const combinedPresetItems = computed<UbPresetItem[]>(() => {
  const normalItems: UbPresetItem[] = store.presets.map(p => ({
    value: normalItemValue(p.name),
    label: p.name,
    meta: p.apiConfig.model || '自定义',
    badge: '普通',
    badgeVariant: 'neutral',
    hideDefaultAction: false,
    isActive: store.activePresetName === p.name,
  }));
  const decisionItems: UbPresetItem[] = store.decisionPresets.map(p => ({
    value: decisionItemValue(p.id),
    label: p.name,
    meta: formatDecisionPresetSummary_ACU(p),
    badge: '决策',
    badgeVariant: 'accent',
    hideDefaultAction: true,
    isActive: formMode.value === 'edit' && originalTarget.value?.kind === 'decision' && originalTarget.value.key === p.id,
  }));
  return [...normalItems, ...decisionItems];
});

const pickerModelValue = computed(() => {
  if (formMode.value === 'create' || formMode.value === 'empty') return '';
  if (originalTarget.value?.kind === 'decision') return decisionItemValue(originalTarget.value.key);
  return store.activePresetName ? normalItemValue(store.activePresetName) : '';
});

const pickerPlaceholder = computed(() => {
  if (formMode.value === 'create') return '新建中（未保存）';
  if (!store.hasAnyPresets) return '未选择 API 预设';
  return '选择 API 预设';
});

const canDeleteCurrent = computed(() => {
  if (formMode.value !== 'edit' || saveAsNewMode.value || !originalTarget.value) return false;
  if (originalTarget.value.kind === 'decision') {
    return store.decisionPresets.some(item => item.id === originalTarget.value?.key);
  }
  return Boolean(store.activePreset);
});

const modelSelectOptions = computed<UbSelectOption[]>(() => store.modelOptions.map(m => ({ value: m, label: m })));
const decisionProviderHint = computed(() => DECISION_PROVIDER_HINTS[decisionDraft.provider]);
const fixedDecisionUrl = computed(() => DECISION_PRESET_FIXED_URLS_ACU[decisionDraft.provider] || '');
const decisionModelPlaceholder = computed(() => DECISION_PRESET_DEFAULT_MODELS_ACU[decisionDraft.provider] || '例如 SemIf、jev-latest');
const decisionModelSelectOptions = computed<UbSelectOption[]>(() =>
  store.decisionModelOptions.map(m => ({ value: m.id, label: m.free ? `${m.name}（免费）` : m.name })),
);

const deleteRebindOptions = computed<UbSelectOption[]>(() => {
  const others = store.decisionPresets.filter(item => item.id !== deleteTargetDecision.value?.id);
  return [
    { value: '', label: '解除绑定（设为「未选择」）' },
    ...others.map(item => ({ value: item.id, label: `改绑至「${item.name}」` })),
  ];
});

const matchedClientPresetId = computed(() => {
  const matched = matchClientHeaderPreset_ACU(draft.requestHeaders);
  if (matched) return matched;
  return hasManagedClientKeys_ACU(draft.requestHeaders) ? '' : CLIENT_HEADER_PRESET_NONE_ACU;
});

const savedEndpoints = computed(() => collectSavedApiEndpoints_ACU(store.presets));
const savedEndpointOptions = computed<UbSelectOption[]>(() => [
  { value: SAVED_API_ENDPOINT_MANUAL_ACU, label: '手填' },
  ...savedEndpoints.value.map(e => ({ value: e.id, label: e.label })),
]);
const matchedSavedEndpointId = computed(
  () => matchSavedApiEndpoint_ACU(savedEndpoints.value, draft.url)?.id ?? SAVED_API_ENDPOINT_MANUAL_ACU,
);

// 切换决策连接字段时立即清除旧测试状态。
watch(
  () => [decisionDraft.provider, decisionDraft.customUrl, decisionDraft.model, decisionDraft.apiKey],
  () => clearDecisionTestResult(),
);

function applySavedEndpoint(id: string): void {
  const endpoint = savedEndpoints.value.find(e => e.id === id);
  if (endpoint) draft.url = endpoint.url;
}

function setPromptPostProcessing(value: string): void {
  draft.promptPostProcessing = value;
}

function toggleUniqueSessionHeader(enabled: boolean): void {
  draft.uniqueSessionHeaderEnabled = enabled;
  if (enabled && !draft.uniqueSessionHeaderName.trim()) {
    draft.uniqueSessionHeaderName = DEFAULT_UNIQUE_SESSION_HEADER_NAME_ACU;
  }
}

function selectedTargetsForKind(kind: ExtraPromptKind_ACU): string[] {
  const targets = draft.extraPrompts[kind];
  return SCOPE_GUARD_TARGET_KEYS_ACU.filter(key => targets[key]);
}

function setSelectedTargetsForKind(kind: ExtraPromptKind_ACU, values: string[]): void {
  const chosen = new Set(values);
  for (const key of SCOPE_GUARD_TARGET_KEYS_ACU) {
    draft.extraPrompts[kind][key] = chosen.has(key);
  }
}

function applyClientPreset(id: string): void {
  if (draft.publicServiceMode) return;
  if (id === CLIENT_HEADER_PRESET_NONE_ACU) {
    draft.requestHeaders = stripManagedClientHeaders_ACU(draft.requestHeaders);
    return;
  }
  const preset = CLIENT_HEADER_PRESETS_ACU.find(p => p.id === id);
  if (preset) draft.requestHeaders = applyClientHeaderPreset_ACU(draft.requestHeaders, preset);
}

let savingDraft = false;

function loadNormalPresetIntoForm(preset = store.activePreset): void {
  if (!preset) {
    Object.assign(draft, createEmptyApiPresetDraft());
    draftOriginalName.value = '';
    originalTarget.value = null;
    formMode.value = 'empty';
  } else {
    Object.assign(draft, createEmptyApiPresetDraft(), apiPresetDraftFromPreset(preset));
    draftOriginalName.value = preset.name;
    originalTarget.value = { kind: 'normal', key: preset.name };
    formMode.value = 'edit';
  }
  activeKind.value = 'normal';
  draftSnapshot.value = JSON.stringify(draft);
  draftError.value = '';
  clearConnectionResult();
  clearDecisionTestResult();
  if (!savingDraft) {
    store.resetModelListState();
    store.resetDecisionModelListState();
  }
}

function loadDecisionPresetIntoForm(preset: DecisionApiPreset_ACU): void {
  resetDecisionProviderMemory();
  Object.assign(decisionDraft, decisionPresetDraftFromPreset(preset));
  decisionKeysByProvider[preset.provider] = preset.apiKey;
  decisionModelsByProvider[preset.provider] = preset.model;
  originalTarget.value = { kind: 'decision', key: preset.id };
  activeKind.value = 'decision';
  formMode.value = 'edit';
  decisionDraftSnapshot.value = JSON.stringify(decisionDraft);
  draftError.value = '';
  clearConnectionResult();
  clearDecisionTestResult();
  if (!savingDraft) {
    store.resetModelListState();
    store.resetDecisionModelListState();
    if (preset.provider !== 'custom') {
      void store.loadDecisionModelsForProvider(preset.provider);
    }
  }
}

function syncActiveDraft(): void {
  if (store.activePreset) {
    loadNormalPresetIntoForm(store.activePreset);
    return;
  }
  if (store.decisionPresets.length > 0) {
    loadDecisionPresetIntoForm(store.decisionPresets[0]);
    return;
  }
  if (props.mode === 'compact') {
    compactEditing.value = true;
    startCreateDraft();
    return;
  }
  loadNormalPresetIntoForm(null);
}

function discardActiveDraft(): void {
  if (originalTarget.value?.kind === 'decision') {
    const preset = store.decisionPresets.find(item => item.id === originalTarget.value?.key);
    if (preset) {
      loadDecisionPresetIntoForm(preset);
      return;
    }
  }
  if (formMode.value === 'create') {
    startCreateDraft();
    return;
  }
  syncActiveDraft();
}

function startCreateDraft(): void {
  Object.assign(draft, createEmptyApiPresetDraft());
  draftOriginalName.value = '';
  draftSnapshot.value = JSON.stringify(draft);

  resetDecisionProviderMemory();
  Object.assign(decisionDraft, createEmptyDecisionApiPresetDraft('custom'));
  decisionDraftSnapshot.value = JSON.stringify(decisionDraft);

  originalTarget.value = null;
  activeKind.value = 'normal';
  formMode.value = 'create';
  draftError.value = '';
  clearConnectionResult();
  clearDecisionTestResult();
  store.resetModelListState();
  store.resetDecisionModelListState();
}

function onToggleDecisionKind(checked: boolean): void {
  const nextKind: 'normal' | 'decision' = checked ? 'decision' : 'normal';
  if (nextKind === activeKind.value) return;

  clearConnectionResult();
  clearDecisionTestResult();
  store.resetModelListState();
  store.resetDecisionModelListState();
  draftError.value = '';

  if (formMode.value === 'create') {
    // 保留预设名称，其余两份草稿各自独立，禁止带入旧密钥。
    if (nextKind === 'decision') {
      decisionDraft.name = draft.name;
    } else {
      draft.name = decisionDraft.name;
    }
    activeKind.value = nextKind;
    if (nextKind === 'decision' && decisionDraft.provider !== 'custom') {
      void store.loadDecisionModelsForProvider(decisionDraft.provider);
    }
    return;
  }

  // 编辑已有记录时切换类型：进入「另存为新预设」模式，不复制旧密钥。
  if (nextKind === 'decision') {
    if (originalTarget.value?.kind === 'normal') {
      resetDecisionProviderMemory();
      Object.assign(decisionDraft, createEmptyDecisionApiPresetDraft('custom'));
      decisionDraft.name = draft.name ? `${draft.name}（决策）` : '';
      decisionDraftSnapshot.value = JSON.stringify(decisionDraft);
    }
    activeKind.value = 'decision';
    if (decisionDraft.provider !== 'custom') {
      void store.loadDecisionModelsForProvider(decisionDraft.provider);
    }
  } else {
    if (originalTarget.value?.kind === 'decision') {
      Object.assign(draft, createEmptyApiPresetDraft());
      draft.name = decisionDraft.name ? `${decisionDraft.name}（普通）` : '';
      draftOriginalName.value = '';
      draftSnapshot.value = JSON.stringify(draft);
    }
    activeKind.value = 'normal';
  }
}

function onDecisionProviderChange(nextValue: string): void {
  const nextProvider = DECISION_PRESET_PROVIDERS_ACU.includes(nextValue as DecisionPresetProvider_ACU)
    ? (nextValue as DecisionPresetProvider_ACU)
    : 'custom';
  if (nextProvider === decisionDraft.provider) return;
  decisionKeysByProvider[decisionDraft.provider] = decisionDraft.apiKey;
  decisionModelsByProvider[decisionDraft.provider] = decisionDraft.model;
  decisionDraft.provider = nextProvider;
  decisionDraft.apiKey = decisionKeysByProvider[nextProvider] || '';
  decisionDraft.model = decisionModelsByProvider[nextProvider] || DECISION_PRESET_DEFAULT_MODELS_ACU[nextProvider] || '';
  clearDecisionTestResult();
  store.resetDecisionModelListState();
  if (nextProvider !== 'custom') {
    void store.loadDecisionModelsForProvider(nextProvider);
  }
}

async function loadDecisionModels(): Promise<void> {
  await store.loadDecisionModelsForProvider(decisionDraft.provider);
}

async function testDecisionConnectionForActive(): Promise<void> {
  if (decisionTesting.value) return;
  clearDecisionTestResult();
  decisionTesting.value = true;
  const controller = new AbortController();
  decisionTestController = controller;
  try {
    const result = await store.testDecisionConnection(
      {
        provider: decisionDraft.provider,
        customUrl: decisionDraft.customUrl,
        apiKey: decisionDraft.apiKey,
        model: decisionDraft.model,
      },
      { signal: controller.signal },
    );
    if (decisionTestController === controller) decisionTestResult.value = result;
  } finally {
    if (decisionTestController === controller) {
      decisionTestController = null;
      decisionTesting.value = false;
    }
  }
}

async function confirmDiscardUnsavedIfNeeded(): Promise<boolean> {
  if (!draftDirty.value && !saveAsNewMode.value) return true;
  return dialogStore.confirm({
    title: '切换预设',
    message: '当前预设有未保存的修改，切换将丢失这些修改，确定要切换吗？',
    confirmLabel: '切换',
    confirmVariant: 'danger',
  });
}

async function onPickPresetItem(rawValue: string): Promise<void> {
  if (!(await confirmDiscardUnsavedIfNeeded())) return;
  if (rawValue.startsWith(DECISION_PREFIX)) {
    const id = rawValue.slice(DECISION_PREFIX.length);
    const preset = store.decisionPresets.find(item => item.id === id);
    if (preset) loadDecisionPresetIntoForm(preset);
    return;
  }
  const name = rawValue.startsWith(NORMAL_PREFIX) ? rawValue.slice(NORMAL_PREFIX.length) : rawValue;
  store.setActivePresetForCurrentChat(name);
  loadNormalPresetIntoForm(store.presets.find(item => item.name === name) ?? store.activePreset);
}

function onSetDefaultItem(rawValue: string): void {
  if (rawValue.startsWith(DECISION_PREFIX)) return;
  const name = rawValue.startsWith(NORMAL_PREFIX) ? rawValue.slice(NORMAL_PREFIX.length) : rawValue;
  store.setDefaultPreset(name);
}

function onDeleteCurrent(): void {
  if (!originalTarget.value) return;
  if (originalTarget.value.kind === 'decision') {
    const target = store.decisionPresets.find(item => item.id === originalTarget.value?.key);
    if (!target) return;
    deleteTargetDecision.value = target;
    deleteTargetUsages.value = store.getDecisionPresetUsage(target.id);
    deleteRebindTargetId.value = '';
    deleteDecisionError.value = '';
    deleteDecisionSheetOpen.value = true;
    return;
  }
  if (store.activePreset) {
    void deletePreset(store.activePreset.name);
  }
}

function confirmDeleteDecisionPreset(): void {
  const target = deleteTargetDecision.value;
  if (!target) return;
  const result = store.deleteDecisionPreset(target.id, { rebindToId: deleteRebindTargetId.value || undefined });
  if (!result.ok) {
    deleteDecisionError.value = result.message || '删除失败。';
    return;
  }
  deleteDecisionSheetOpen.value = false;
  deleteTargetDecision.value = null;
  deleteTargetUsages.value = [];
  deleteRebindTargetId.value = '';
  toast.success(`已删除决策预设「${target.name}」。`);
  syncActiveDraft();
}

async function deletePreset(name: string): Promise<void> {
  const confirmed = await dialogStore.confirm({
    title: '删除 API 预设',
    message: `删除 API 预设"${name}"？`,
    confirmLabel: '删除预设',
    confirmVariant: 'danger',
  });
  if (confirmed) store.deletePreset(name);
}

function validateNormalDraft(): boolean {
  if (!draft.name.trim()) {
    draftError.value = '预设名称不能为空。';
    focusFieldAfterExpand(null, '预设名称');
    return false;
  }
  if (!draft.url.trim()) {
    draftError.value = '自定义 API 需要填写端点（基础 URL）。';
    focusFieldAfterExpand(null, '端点');
    return false;
  }
  try {
    assertSafeHttpEndpoint_ACU(draft.url.trim());
  } catch (e: any) {
    draftError.value = String(e?.message || '端点地址不安全，请检查 URL。');
    focusFieldAfterExpand(null, '端点');
    return false;
  }
  if (!draft.model.trim()) {
    draftError.value = '自定义 API 需要填写模型。';
    focusFieldAfterExpand(null, '模型名');
    return false;
  }
  if (String(draft.contextLimitTokens ?? '').trim() !== '' && normalizeContextLimitTokens_ACU(draft.contextLimitTokens) === undefined) {
    draftError.value = '上下文上限必须为正整数，或留空表示不限制。';
    focusFieldAfterExpand('generation', '上下文上限');
    return false;
  }
  const rawMaxConcurrency = String(draft.maxConcurrency ?? '').trim();
  if (rawMaxConcurrency !== '') {
    const parsedConcurrency = Number(rawMaxConcurrency);
    if (!Number.isFinite(parsedConcurrency) || !Number.isInteger(parsedConcurrency) || parsedConcurrency < 1) {
      draftError.value = '并发限制必须为正整数，或留空表示不限制。';
      focusFieldAfterExpand('behavior', '并发限制');
      return false;
    }
  }
  if (draft.uniqueSessionHeaderEnabled && !isValidUniqueSessionHeaderName_ACU(draft.uniqueSessionHeaderName)) {
    draftError.value = '会话请求头名称仅支持字母、数字、连字符和下划线，且不能使用认证或协议保留标头。';
    focusFieldAfterExpand('advanced', '会话请求头名称');
    return false;
  }
  draftError.value = '';
  return true;
}

function validateDecisionDraft(): boolean {
  if (!decisionDraft.name.trim()) {
    draftError.value = '预设名称不能为空。';
    focusFieldAfterExpand(null, '预设名称');
    return false;
  }
  const checked = validateDecisionConnection_ACU({
    provider: decisionDraft.provider,
    customUrl: decisionDraft.customUrl,
    apiKey: decisionDraft.apiKey,
    model: decisionDraft.model,
  });
  if (checked.endpointError) {
    draftError.value = checked.endpointError;
    focusFieldAfterExpand(null, '决策接口地址');
    return false;
  }
  if (checked.missing) {
    draftError.value = `请填写${checked.missing}。`;
    const missingLabel = checked.missing.includes('地址') ? '决策接口地址' : checked.missing.includes('密钥') ? 'API 密钥' : '模型名';
    focusFieldAfterExpand(null, missingLabel);
    return false;
  }
  draftError.value = '';
  return true;
}

function saveActiveDraft(): void {
  if (isDecisionFormActive.value) {
    if (!validateDecisionDraft()) return;
    savingDraft = true;
    try {
      const payload = decisionPresetInputFromDraft(
        saveAsNewMode.value || formMode.value === 'create'
          ? { ...decisionDraft, id: '' }
          : decisionDraft,
      );
      const result = store.saveDecisionPreset(payload);
      if (!result.ok || !result.preset) {
        draftError.value = result.message || '决策预设保存失败。';
        return;
      }
      loadDecisionPresetIntoForm(result.preset);
      const usages = store.getDecisionPresetUsage(result.preset.id);
      if (usages.length) {
        toast.success('已保存决策预设，关联功能将在下一轮使用新连接。');
      } else {
        toast.success('已保存决策预设。可在「世界书 Agent」「纪要召回」或「正文替换 → 替换前判定」中选择使用。');
      }
    } finally {
      savingDraft = false;
    }
    return;
  }

  if (!validateNormalDraft()) return;
  savingDraft = true;
  try {
    saveValidatedNormalDraft();
  } finally {
    savingDraft = false;
  }
}

function saveValidatedNormalDraft(): void {
  const preset = apiPresetFromDraft(draft);
  const originalName = saveAsNewMode.value ? '' : draftOriginalName.value;
  if (!store.savePreset(preset, originalName)) {
    draftError.value = '预设保存失败。';
    return;
  }
  if ((formMode.value === 'create' || saveAsNewMode.value) && !store.setActivePresetForCurrentChat(preset.name)) {
    draftError.value = '预设已保存，但切换为当前聊天预设失败。';
    return;
  }
  store.refreshFromSettings();
  loadNormalPresetIntoForm(store.activePreset);
  if (props.mode === 'compact' && store.hasPresets) {
    compactEditing.value = false;
  }
  toast.success('已保存当前 API 预设。');
}

function formatElapsed(ms: number): string {
  return ms < 1000 ? `${ms} 毫秒` : `${(ms / 1000).toFixed(1)} 秒`;
}

function truncateReply(text: string): string {
  return text.length > 80 ? `${text.slice(0, 80)}…` : text;
}

async function testConnectionForActive(): Promise<void> {
  if (connectionTesting.value) return;
  clearConnectionResult();
  connectionTesting.value = true;
  const controller = new AbortController();
  connectionTestController = controller;
  try {
    const preset = apiPresetFromDraft(draft);
    const result = await store.testConnectionForConfig(preset.apiConfig, { nonPrefillSupport: preset.nonPrefillSupport === true, signal: controller.signal });
    if (connectionTestController === controller) connectionResult.value = result;
  } finally {
    if (connectionTestController === controller) {
      connectionTestController = null;
      connectionTesting.value = false;
    }
  }
}

async function loadModelsForActive(): Promise<void> {
  await store.loadModelsForConfig({
    url: draft.url,
    apiKey: draft.apiKey,
    customApiFormat: draft.customApiFormat,
    sendChannel: draft.sendChannel,
  });
}

onMounted(() => {
  store.refreshFromSettings();
  syncActiveDraft();
});

useUiCloseGuard(async () => {
  if (!draftDirty.value && !saveAsNewMode.value) return true;
  return dialogStore.confirm({
    title: '关闭 UnbirthDB',
    message: '你有未保存的 API 修改，确定要关闭吗？',
    confirmLabel: '仍然关闭',
    confirmVariant: 'danger',
  });
});

onBeforeUnmount(() => {
  clearConnectionResult();
  clearDecisionTestResult();
});

// 普通活动预设变化不得覆盖正在编辑的决策预设或决策草稿。
watch(
  () => store.activePresetName,
  () => {
    if (isDecisionFormActive.value || originalTarget.value?.kind === 'decision') return;
    loadNormalPresetIntoForm(store.activePreset);
  },
  { flush: 'sync' },
);
</script>

<style scoped>
.ub-api,
.ub-api__form {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s6);
  min-width: 0;
}

.ub-api__picker {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--ub-s2);
  padding: var(--ub-s3) var(--ub-s4);
}

.ub-api__picker > :first-child {
  flex: 1 1 calc(var(--ub-u) * 200);
}

.ub-api__picker--border-top {
  border-top: 1px solid var(--ub-line-soft);
}

.ub-api__summary-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--ub-s3);
  padding: var(--ub-s4);
}

.ub-api__summary-info {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.ub-api__summary-name {
  color: var(--ub-text);
  font-size: var(--ub-fs-md);
  font-weight: 700;
}

.ub-api__summary-meta {
  color: var(--ub-text-3);
  font-size: var(--ub-fs-xs);
}

.ub-api__summary-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--ub-s2);
}

.ub-api__read-error {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--ub-s2);
}

.ub-api__groups {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s3);
}

.ub-api__empty {
  padding: 0 var(--ub-s4) var(--ub-s3);
}

.ub-api__stack-sm {
  display: flex;
  flex-direction: column;
  gap: var(--ub-s2);
}

.ub-api__active-hint {
  margin: 0;
  color: var(--ub-text-3);
  font-size: var(--ub-fs-xs);
}

.ub-api__active-hint strong {
  color: var(--ub-text);
}

.ub-api__checkbox {
  display: inline-flex;
  align-items: center;
  gap: var(--ub-s2);
  color: var(--ub-text);
  font-size: var(--ub-fs-sm);
  font-weight: 600;
  cursor: pointer;
}

.ub-api__model {
  display: flex;
  gap: var(--ub-s2);
  width: 100%;
}

.ub-api__model > :first-child {
  flex: 1 1 auto;
}

.ub-api__error {
  color: var(--ub-danger);
  font-size: var(--ub-fs-xs);
}

.ub-api__test-result {
  display: block;
  margin-top: var(--ub-s2);
  font-size: var(--ub-fs-xs);
  font-weight: 500;
  overflow-wrap: anywhere;
}

.ub-api__test-result.is-ok {
  color: var(--ub-ok);
}

.ub-api__test-result.is-error {
  color: var(--ub-danger);
}

.ub-api__test-note {
  display: block;
  color: var(--ub-text-2);
}

.ub-api__danger-hint {
  color: var(--ub-danger);
  font-weight: 600;
}

.ub-api__delete-text {
  margin: 0;
  color: var(--ub-text);
  font-size: var(--ub-fs-sm);
}

.ub-api__delete-actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--ub-s2);
}

.ub-api__savebar {
  position: sticky;
  bottom: var(--ub-s3);
  z-index: 4;
  display: flex;
  align-items: center;
  gap: var(--ub-s2);
  padding: var(--ub-s2) var(--ub-s2) var(--ub-s2) var(--ub-s4);
  border: 1px solid var(--ub-line-soft);
  border-radius: 999px;
  background: var(--ub-toast-bg);
  box-shadow: var(--ub-overlay-shadow);
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
}

.ub-api__savebar:not(.is-dirty) {
  box-shadow: none;
}

.ub-api__savebar-text {
  flex: 1 1 auto;
  min-width: 0;
  color: var(--ub-text-3);
  font-size: var(--ub-fs-xs);
  font-weight: 600;
}

.ub-api__savebar.is-dirty .ub-api__savebar-text {
  color: var(--ub-warn);
}

.ub-api__savebar-text.is-error {
  color: var(--ub-danger) !important;
}

@media (max-width: 560px) {
  .ub-api__savebar {
    flex-wrap: wrap;
    border-radius: var(--ub-r-card);
  }

  .ub-api__savebar-text {
    flex-basis: 100%;
  }
}
</style>

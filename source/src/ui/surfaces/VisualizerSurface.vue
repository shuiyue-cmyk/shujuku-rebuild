<template>
  <div class="viz-root" data-ub-viz-root>
    <header class="viz-header" data-ub-viz-toolbar>
      <div class="viz-header__lead">
        <button
          type="button"
          class="viz-icon-btn"
          :title="copy.close"
          :aria-label="copy.close"
          @click="emit('close')"
        >
          <i class="fa-solid fa-arrow-left" aria-hidden="true"></i>
        </button>
        <h2 class="viz-title">
          <i class="fa-solid fa-table-cells" aria-hidden="true"></i>
          <span>{{ copy.title }}</span>
        </h2>
        <UbBadge
          v-if="summary?.hasChanges"
          tone="warn"
          size="sm"
          :title="changeTooltip"
          data-ub-viz-pending
        >{{ changeLabel }}</UbBadge>
      </div>

      <div class="viz-toolbar">
        <UbButton
          size="sm"
          variant="ghost"
          :disabled="!canUndo"
          :title="canUndo ? `撤销（${undoDepth} 步可撤销）` : '没有可撤销的操作'"
          @click="undo"
        >撤销{{ undoDepth > 0 ? ` (${undoDepth})` : '' }}</UbButton>
        <UbButton
          size="sm"
          variant="ghost"
          :disabled="!canRedo"
          :title="canRedo ? `重做（${redoDepth} 步可重做）` : '没有可重做的操作'"
          @click="redo"
        >重做{{ redoDepth > 0 ? ` (${redoDepth})` : '' }}</UbButton>

        <div class="viz-search">
          <i class="fa-solid fa-magnifying-glass viz-search__icon" aria-hidden="true"></i>
          <input
            v-model="searchQuery"
            class="viz-search__input"
            type="text"
            :placeholder="copy.data.searchPlaceholder"
            :aria-label="copy.data.searchPlaceholder"
            :disabled="!activeView"
          >
          <button
            v-if="searchQuery"
            type="button"
            class="viz-search__clear"
            title="清空搜索"
            aria-label="清空搜索"
            @click="searchQuery = ''"
          >
            <i class="fa-solid fa-xmark" aria-hidden="true"></i>
          </button>
        </div>

        <div class="viz-export">
          <UbButton
            size="sm"
            variant="secondary"
            :disabled="!loaded"
            @click="exportMenuOpen = !exportMenuOpen"
          >导出 ▾</UbButton>
          <div v-if="exportMenuOpen" class="viz-menu-backdrop" @click="closeExportMenu"></div>
          <div v-if="exportMenuOpen" class="viz-export__menu" role="menu">
            <button type="button" class="viz-export__item" role="menuitem" @click="exportJson">
              <i class="fa-solid fa-file-code" aria-hidden="true"></i>
              <span>导出 JSON（{{ activeView ? '当前表' : '全部' }}）</span>
            </button>
            <button
              type="button"
              class="viz-export__item"
              role="menuitem"
              :disabled="!activeView"
              @click="exportCsv"
            >
              <i class="fa-solid fa-file-csv" aria-hidden="true"></i>
              <span>导出 CSV（当前表）</span>
            </button>
            <button
              type="button"
              class="viz-export__item"
              role="menuitem"
              :disabled="!activeView"
              @click="exportMarkdown"
            >
              <i class="fa-solid fa-file-lines" aria-hidden="true"></i>
              <span>导出 Markdown（当前表）</span>
            </button>
          </div>
        </div>

        <UbButton size="sm" variant="secondary" :disabled="!loaded" @click="triggerImport">
          导入 JSON
        </UbButton>
        <input
          ref="fileInput"
          class="viz-file-input"
          type="file"
          accept=".json,application/json"
          aria-hidden="true"
          tabindex="-1"
          @change="onImportFileChange"
        >

        <span class="viz-toolbar__spacer" aria-hidden="true"></span>

        <UbButton
          size="sm"
          variant="outline"
          :disabled="!hasChanges || saving"
          data-ub-viz-discard
          @click="requestDiscard"
        >{{ copy.saveBar.discard }}</UbButton>
        <UbButton
          size="sm"
          variant="primary"
          :loading="saving"
          :disabled="!hasChanges"
          data-ub-viz-save
          @click="saveAndCommit"
        >{{ saving ? copy.saveBar.saving : '保存并提交' }}</UbButton>
      </div>
    </header>

    <div v-if="loading && !loaded" class="viz-state">
      <UbEmptyState
        icon="fa-solid fa-spinner fa-spin"
        title="正在加载表格数据…"
      />
    </div>

    <div v-else-if="!loaded" class="viz-state">
      <UbEmptyState
        icon="fa-solid fa-triangle-exclamation"
        :title="copy.saveBar.loadFailed"
        :description="loadError || copy.saveBar.noData"
      >
        <template #action>
          <UbButton variant="primary" size="sm" :loading="loading" @click="loadFromRuntime">
            {{ copy.saveBar.reload }}
          </UbButton>
        </template>
      </UbEmptyState>
    </div>

    <div v-else class="viz-body">
      <aside class="viz-sidebar" data-ub-viz-sidebar>
        <div class="viz-sidebar__head">
          <span class="viz-sidebar__heading">
            表格
            <span class="viz-sidebar__count">{{ views.length }}</span>
          </span>
          <UbButton size="sm" variant="secondary" @click="promptAddSheet">
            <i class="fa-solid fa-plus" aria-hidden="true"></i>
            <span>新增表</span>
          </UbButton>
        </div>

        <ul v-if="views.length > 0" class="viz-sheet-list" role="listbox" aria-label="表格列表">
          <li v-for="(view, index) in views" :key="view.sheetKey">
            <div class="viz-sheet-item" :class="{ 'is-active': view.sheetKey === activeKey }">
              <button
                type="button"
                class="viz-sheet-main"
                role="option"
                :aria-selected="view.sheetKey === activeKey ? 'true' : 'false'"
                :title="`${view.sheetName}（${view.sheetKey}）`"
                @click="selectSheet(view.sheetKey)"
              >
                <span class="viz-sheet-name">
                  <span class="viz-sheet-name__text">{{ view.sheetName }}</span>
                  <span v-if="view.dirty" class="viz-dirty-dot" title="有未保存修改"></span>
                </span>
                <span class="viz-sheet-meta">{{ view.rowCount }} 行 · {{ view.columnCount }} 列</span>
              </button>
              <div class="viz-sheet-actions">
                <button
                  type="button"
                  class="viz-mini-btn"
                  :disabled="index === 0"
                  title="上移"
                  :aria-label="`上移 ${view.sheetName}`"
                  @click="moveSheet(view.sheetKey, -1)"
                >
                  <i class="fa-solid fa-arrow-up" aria-hidden="true"></i>
                </button>
                <button
                  type="button"
                  class="viz-mini-btn"
                  :disabled="index === views.length - 1"
                  title="下移"
                  :aria-label="`下移 ${view.sheetName}`"
                  @click="moveSheet(view.sheetKey, 1)"
                >
                  <i class="fa-solid fa-arrow-down" aria-hidden="true"></i>
                </button>
                <button
                  type="button"
                  class="viz-mini-btn"
                  title="重命名表"
                  :aria-label="`重命名 ${view.sheetName}`"
                  @click="promptRenameSheet(view.sheetKey, view.sheetName)"
                >
                  <i class="fa-solid fa-pen" aria-hidden="true"></i>
                </button>
                <button
                  type="button"
                  class="viz-mini-btn viz-mini-btn--danger"
                  title="删除表"
                  :aria-label="`删除 ${view.sheetName}`"
                  @click="requestDeleteSheet(view)"
                >
                  <i class="fa-solid fa-trash" aria-hidden="true"></i>
                </button>
              </div>
            </div>
          </li>
        </ul>
        <p v-else class="viz-sidebar__empty">暂无表格</p>

        <p class="viz-sidebar__hint">新增、删除、重命名与排序均为草稿操作，保存后生效。</p>
      </aside>

      <div class="viz-work">
        <main class="viz-main">
          <template v-if="activeView">
            <div class="viz-grid-bar">
              <div class="viz-grid-bar__info">
                <span class="viz-grid-title" :title="activeView.sheetKey">{{ activeView.sheetName }}</span>
                <UbBadge v-if="activeView.readonly" tone="warn" size="sm">只读</UbBadge>
                <UbBadge v-if="activeView.isTemplate" tone="accent" size="sm">模板</UbBadge>
                <span class="viz-grid-meta">{{ activeView.rowCount }} 行 · {{ activeView.columnCount }} 列</span>
                <UbBadge
                  v-if="searchState.active && !searchState.error"
                  :tone="searchState.total > 0 ? 'accent' : 'neutral'"
                  size="sm"
                >匹配 {{ searchState.total }} 行</UbBadge>
                <span v-if="searchState.error" class="viz-search-error">{{ searchState.error }}</span>
              </div>
              <div class="viz-grid-bar__actions">
                <UbButton
                  size="sm"
                  variant="secondary"
                  :disabled="activeView.readonly"
                  @click="addRow"
                >
                  <i class="fa-solid fa-plus" aria-hidden="true"></i>
                  <span>{{ copy.data.addRow }}</span>
                </UbButton>
                <UbButton
                  size="sm"
                  variant="secondary"
                  :disabled="activeView.readonly"
                  @click="promptAddColumn"
                >
                  <i class="fa-solid fa-table-columns" aria-hidden="true"></i>
                  <span>{{ copy.config.addColumn }}</span>
                </UbButton>
                <UbButton
                  size="sm"
                  :variant="configOpen ? 'primary' : 'secondary'"
                  @click="configOpen = !configOpen"
                >
                  <i class="fa-solid fa-sliders" aria-hidden="true"></i>
                  <span>表配置</span>
                </UbButton>
              </div>
            </div>

            <div class="viz-grid-wrap" data-ub-viz-grid>
              <table class="viz-table">
                <thead>
                  <tr>
                    <th class="viz-th-index" scope="col" :title="copy.data.rowNumber">#</th>
                    <th
                      v-for="column in activeView.columns"
                      :key="`${column.index}:${column.key}`"
                      class="viz-th"
                      :class="{ 'is-locked': column.locked }"
                      scope="col"
                    >
                      <div class="viz-th__inner">
                        <i
                          v-if="column.locked"
                          class="fa-solid fa-lock viz-th__lock"
                          :title="copy.data.lockedHint"
                          aria-hidden="true"
                        ></i>
                        <span class="viz-th__label" :title="column.label">{{ column.label }}</span>
                        <span v-if="!activeView.readonly" class="viz-th__actions">
                          <button
                            type="button"
                            class="viz-mini-btn"
                            :title="copy.config.renameColumn"
                            :aria-label="`${copy.config.renameColumn} ${column.label}`"
                            @click="promptRenameColumn(column)"
                          >
                            <i class="fa-solid fa-pen" aria-hidden="true"></i>
                          </button>
                          <button
                            type="button"
                            class="viz-mini-btn viz-mini-btn--danger"
                            :title="copy.config.deleteColumn"
                            :aria-label="`${copy.config.deleteColumn} ${column.label}`"
                            @click="requestDeleteColumn(column)"
                          >
                            <i class="fa-solid fa-trash" aria-hidden="true"></i>
                          </button>
                        </span>
                      </div>
                    </th>
                    <th class="viz-th-actions" scope="col">操作</th>
                  </tr>
                </thead>
                <tbody>
                  <tr
                    v-for="entry in displayedRows"
                    :key="entry.row.rowId || `row-${entry.index}`"
                    class="viz-row"
                    :class="{ 'is-temp': entry.row.isTemporary, 'is-locked': entry.row.locked }"
                  >
                    <td class="viz-td-index">
                      {{ entry.index + 1 }}
                      <span v-if="entry.row.isTemporary" class="viz-temp-tag" title="新增行">新</span>
                    </td>
                    <td v-for="cell in entry.row.cells" :key="cell.columnIndex" class="viz-td">
                      <input
                        class="viz-cell-input"
                        type="text"
                        :value="cell.value"
                        :disabled="cell.locked || activeView.readonly"
                        :title="cell.locked ? copy.data.lockedHint : (activeView.readonly ? '只读表格' : undefined)"
                        :aria-label="`${cell.columnKey} · 行 ${entry.index + 1}`"
                        :data-column="cell.columnKey"
                        @change="onCellChange(entry.row, cell, $event)"
                        @keydown="onCellKeydown($event, cell)"
                      >
                    </td>
                    <td class="viz-td-actions">
                      <button
                        type="button"
                        class="viz-mini-btn viz-mini-btn--danger"
                        :disabled="activeView.readonly || !entry.row.rowId"
                        :title="copy.data.deleteRow"
                        :aria-label="`${copy.data.deleteRow} ${entry.index + 1}`"
                        @click="requestDeleteRow(entry.row, entry.index + 1)"
                      >
                        <i class="fa-solid fa-trash" aria-hidden="true"></i>
                      </button>
                    </td>
                  </tr>

                  <tr v-if="displayedRows.length === 0" class="viz-empty-row">
                    <td :colspan="colSpan">
                      <span v-if="searchState.active">没有匹配的行。</span>
                      <span v-else>{{ copy.data.emptyTable }}</span>
                    </td>
                  </tr>

                  <tr v-if="!activeView.readonly" class="viz-add-row">
                    <td :colspan="colSpan">
                      <button type="button" class="viz-add-row__btn" @click="addRow">
                        <i class="fa-solid fa-plus" aria-hidden="true"></i>
                        <span>{{ copy.data.addRow }}</span>
                      </button>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </template>

          <div v-else class="viz-state">
            <UbEmptyState
              icon="fa-solid fa-table"
              title="还没有表格"
              description="在左侧新增一张表格，或导入 JSON 数据开始编辑。"
            >
              <template #action>
                <UbButton variant="primary" size="sm" @click="promptAddSheet">新增表</UbButton>
              </template>
            </UbEmptyState>
          </div>
        </main>

        <aside v-if="configOpen" class="viz-config" data-ub-viz-config>
          <template v-if="activeKey && activeSheet">
            <div class="viz-config__head">
              <h3 class="viz-config__title">
                <i class="fa-solid fa-sliders" aria-hidden="true"></i>
                <span>表配置</span>
              </h3>
              <button
                type="button"
                class="viz-icon-btn"
                title="关闭表配置"
                aria-label="关闭表配置"
                @click="configOpen = false"
              >
                <i class="fa-solid fa-xmark" aria-hidden="true"></i>
              </button>
            </div>
            <p class="viz-config__hint">{{ copy.config.unsavedFieldHint }}</p>

            <section class="viz-section">
              <h4 class="viz-section__title">基本信息</h4>
              <div class="viz-field">
                <label class="viz-field__label" :for="`${uid}-sheet-name`">{{ copy.config.tableName }}</label>
                <input
                  :id="`${uid}-sheet-name`"
                  class="viz-input"
                  type="text"
                  :value="activeSheet.name"
                  @change="onSheetNameChange"
                >
              </div>
              <div class="viz-field">
                <label class="viz-field__label" :for="`${uid}-note`">{{ copy.config.sourceDataNodes.note }}</label>
                <textarea
                  :id="`${uid}-note`"
                  class="viz-textarea"
                  rows="5"
                  :value="activeSheet.sourceData?.note ?? ''"
                  :placeholder="copy.config.sourceDataNodes.note"
                  @change="onNoteChange"
                ></textarea>
              </div>
            </section>

            <section class="viz-section">
              <h4 class="viz-section__title">{{ copy.config.updateConfig }}</h4>
              <div class="viz-field-row">
                <div class="viz-field">
                  <label class="viz-field__label" :for="`${uid}-context-depth`">{{ copy.config.contextDepth }}</label>
                  <input
                    :id="`${uid}-context-depth`"
                    class="viz-input"
                    type="number"
                    :value="activeSheet.updateConfig?.contextDepth ?? -1"
                    @change="onNumberFieldChange('contextDepth', $event)"
                  >
                </div>
                <div class="viz-field">
                  <label class="viz-field__label" :for="`${uid}-update-frequency`">{{ copy.config.updateFrequency }}</label>
                  <input
                    :id="`${uid}-update-frequency`"
                    class="viz-input"
                    type="number"
                    :value="activeSheet.updateConfig?.updateFrequency ?? -1"
                    @change="onNumberFieldChange('updateFrequency', $event)"
                  >
                </div>
                <div class="viz-field">
                  <label class="viz-field__label" :for="`${uid}-batch-size`">{{ copy.config.batchSize }}</label>
                  <input
                    :id="`${uid}-batch-size`"
                    class="viz-input"
                    type="number"
                    :value="activeSheet.updateConfig?.batchSize ?? -1"
                    @change="onNumberFieldChange('batchSize', $event)"
                  >
                </div>
                <div class="viz-field">
                  <label class="viz-field__label" :for="`${uid}-skip-floors`">{{ copy.config.skipFloors }}</label>
                  <input
                    :id="`${uid}-skip-floors`"
                    class="viz-input"
                    type="number"
                    :value="activeSheet.updateConfig?.skipFloors ?? -1"
                    @change="onNumberFieldChange('skipFloors', $event)"
                  >
                </div>
                <div class="viz-field">
                  <label class="viz-field__label" :for="`${uid}-send-latest`">{{ copy.config.sendLatestRows }}</label>
                  <input
                    :id="`${uid}-send-latest`"
                    class="viz-input"
                    type="number"
                    :value="activeSheet.updateConfig?.sendLatestRows ?? -1"
                    @change="onNumberFieldChange('sendLatestRows', $event)"
                  >
                </div>
              </div>
              <p class="viz-section__hint">-1 表示跟随全局/默认设置。</p>
              <div class="viz-field">
                <label class="viz-field__label" :for="`${uid}-sql-template`">{{ copy.config.sendRowsSqlTemplate }}</label>
                <textarea
                  :id="`${uid}-sql-template`"
                  class="viz-textarea viz-textarea--mono"
                  rows="4"
                  spellcheck="false"
                  :value="activeSheet.updateConfig?.sendRowsSqlTemplate ?? ''"
                  @change="onUpdateTemplateChange"
                ></textarea>
              </div>
            </section>

            <section class="viz-section">
              <h4 class="viz-section__title">{{ copy.config.exportConfig }}</h4>
              <UbSwitch
                :model-value="Boolean(activeSheet.exportConfig?.enabled)"
                label="启用导出"
                @update:model-value="onExportFlagChange('enabled', $event)"
              />
              <UbSwitch
                :model-value="Boolean(activeSheet.exportConfig?.splitByRow)"
                label="按行拆分"
                @update:model-value="onExportFlagChange('splitByRow', $event)"
              />
              <div class="viz-field">
                <label class="viz-field__label" :for="`${uid}-entry-name`">{{ copy.config.entryName }}</label>
                <input
                  :id="`${uid}-entry-name`"
                  class="viz-input"
                  type="text"
                  :value="activeSheet.exportConfig?.entryName ?? ''"
                  @change="onExportTextChange('entryName', $event)"
                >
              </div>
              <div class="viz-field-row">
                <div class="viz-field">
                  <label class="viz-field__label" :for="`${uid}-entry-type`">{{ copy.config.entryType }}</label>
                  <input
                    :id="`${uid}-entry-type`"
                    class="viz-input"
                    type="text"
                    :value="activeSheet.exportConfig?.entryType ?? ''"
                    @change="onExportTextChange('entryType', $event)"
                  >
                </div>
                <div class="viz-field">
                  <label class="viz-field__label" :for="`${uid}-keywords`">{{ copy.config.keywords }}</label>
                  <input
                    :id="`${uid}-keywords`"
                    class="viz-input"
                    type="text"
                    :value="activeSheet.exportConfig?.keywords ?? ''"
                    @change="onExportTextChange('keywords', $event)"
                  >
                </div>
              </div>
              <UbSwitch
                :model-value="activeSheet.exportConfig?.preventRecursion !== false"
                label="防递归"
                @update:model-value="onExportFlagChange('preventRecursion', $event)"
              />
              <UbSwitch
                :model-value="Boolean(activeSheet.exportConfig?.extraIndexEnabled)"
                label="附加索引条目"
                @update:model-value="onExportFlagChange('extraIndexEnabled', $event)"
              />
              <div class="viz-field">
                <label class="viz-field__label" :for="`${uid}-extra-index-name`">索引条目名称</label>
                <input
                  :id="`${uid}-extra-index-name`"
                  class="viz-input"
                  type="text"
                  :value="activeSheet.exportConfig?.extraIndexEntryName ?? ''"
                  @change="onExportTextChange('extraIndexEntryName', $event)"
                >
              </div>
              <div class="viz-field">
                <label class="viz-field__label" :for="`${uid}-injection`">{{ copy.config.injectionTemplate }}</label>
                <textarea
                  :id="`${uid}-injection`"
                  class="viz-textarea viz-textarea--mono"
                  rows="4"
                  spellcheck="false"
                  :value="activeSheet.exportConfig?.injectionTemplate ?? ''"
                  @change="onExportTextChange('injectionTemplate', $event)"
                ></textarea>
              </div>
              <div class="viz-field">
                <label class="viz-field__label" :for="`${uid}-extra-index-template`">索引条目注入模板</label>
                <textarea
                  :id="`${uid}-extra-index-template`"
                  class="viz-textarea viz-textarea--mono"
                  rows="3"
                  spellcheck="false"
                  :value="activeSheet.exportConfig?.extraIndexInjectionTemplate ?? ''"
                  @change="onExportTextChange('extraIndexInjectionTemplate', $event)"
                ></textarea>
              </div>
              <div class="viz-field">
                <label class="viz-field__label" :for="`${uid}-sql-injection`">SQL 注入模板</label>
                <textarea
                  :id="`${uid}-sql-injection`"
                  class="viz-textarea viz-textarea--mono"
                  rows="3"
                  spellcheck="false"
                  :value="activeSheet.exportConfig?.sqlInjectionTemplate ?? ''"
                  @change="onExportTextChange('sqlInjectionTemplate', $event)"
                ></textarea>
              </div>
            </section>

            <section class="viz-section">
              <h4 class="viz-section__title">{{ copy.config.sourceDataNodes.ddl }}</h4>
              <div class="viz-field">
                <label class="viz-field__label" :for="`${uid}-ddl`">{{ copy.config.sourceDataNodes.ddl }}</label>
                <textarea
                  :id="`${uid}-ddl`"
                  class="viz-textarea viz-textarea--mono"
                  rows="8"
                  spellcheck="false"
                  :value="ddlDraft"
                  @input="onDdlInput"
                ></textarea>
              </div>
              <div v-if="ddlValidation" class="viz-ddl-status">
                <span v-if="ddlValidation.valid" class="viz-ok">
                  <i class="fa-solid fa-circle-check" aria-hidden="true"></i>
                  DDL 校验通过<template v-if="ddlValidation.tableName">（{{ ddlValidation.tableName }} · {{ ddlValidation.columnNames.length }} 列）</template>
                </span>
                <template v-else>
                  <span class="viz-err-label">DDL 校验未通过</span>
                  <ul class="viz-issues">
                    <li v-for="(issue, index) in ddlValidation.issues" :key="index">{{ issue }}</li>
                  </ul>
                </template>
              </div>
              <div class="viz-ddl-actions">
                <UbButton size="sm" variant="ghost" :disabled="!ddlDirty" @click="resetDdlDraft">还原</UbButton>
                <UbButton
                  size="sm"
                  variant="primary"
                  :disabled="!ddlDirty || !ddlValidation || !ddlValidation.valid"
                  @click="applyDdl"
                >应用 DDL</UbButton>
              </div>
            </section>
          </template>
          <div v-else class="viz-config__empty">
            <p>当前没有可配置的表格。</p>
          </div>
        </aside>
      </div>
    </div>

    <UbModal
      :open="dialog !== null"
      :title="dialog?.title"
      size="sm"
      @close="closeDialog"
    >
      <div v-if="dialog" class="viz-dialog" @keydown.enter.prevent="submitDialog">
        <p v-if="dialog.kind === 'confirm'" class="viz-dialog__message">{{ dialog.message }}</p>
        <UbInput
          v-else
          :model-value="promptValue"
          :label="dialog.label"
          :placeholder="dialog.placeholder"
          @update:model-value="onPromptUpdate"
        />
      </div>
      <template #footer>
        <UbButton variant="ghost" @click="closeDialog">取消</UbButton>
        <UbButton
          v-if="dialog"
          :variant="dialog.kind === 'confirm' && dialog.danger ? 'danger' : 'primary'"
          @click="submitDialog"
        >{{ dialog.confirmLabel }}</UbButton>
      </template>
    </UbModal>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, useId, watch } from 'vue';
import type {
  VisualizerTableCell,
  VisualizerTableColumn,
  VisualizerTableRow,
} from '../../core/types/assistant';
import { isTableSheet, type SheetExportConfig, type SheetUpdateConfig, type TableSheet } from '../../core/types/table';
import type { ToastKind } from '../../core/types/ui';
import { VisualizerService, type VisualizerTableView } from '../../services/visualizer';
import { downloadTextFile } from '../bootstrap/host-download';
import { showUiToast } from '../bootstrap/toast-bus';
import { VISUALIZER_COPY } from '../copy';
import { UbBadge, UbButton, UbEmptyState, UbInput, UbModal, UbSwitch } from '../primitives';
import { getUiRuntimeBridge } from '../stores/runtime-bridge';
import { useTableStore } from '../stores/table-store';

interface ConfirmDialogState {
  kind: 'confirm';
  title: string;
  message: string;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => void;
}

interface PromptDialogState {
  kind: 'prompt';
  title: string;
  label: string;
  placeholder?: string;
  confirmLabel: string;
  onConfirm: (value: string) => void;
}

type SurfaceDialog = ConfirmDialogState | PromptDialogState;
type UpdateNumberField = 'contextDepth' | 'updateFrequency' | 'batchSize' | 'skipFloors' | 'sendLatestRows';
type ExportFlagField = 'enabled' | 'splitByRow' | 'preventRecursion' | 'extraIndexEnabled';
type ExportTextField = 'entryName' | 'entryType' | 'keywords' | 'injectionTemplate' | 'extraIndexEntryName' | 'extraIndexInjectionTemplate' | 'sqlInjectionTemplate';

const emit = defineEmits<{ (e: 'close'): void }>();

const copy = VISUALIZER_COPY;
const uid = useId();
const tableStore = useTableStore();
const service = new VisualizerService();

const version = ref(0);
const loaded = ref(false);
const loading = ref(false);
const loadError = ref<string | null>(null);
const saving = ref(false);
const activeKey = ref<string | null>(null);
const searchQuery = ref('');
const configOpen = ref(false);
const exportMenuOpen = ref(false);
const fileInput = ref<HTMLInputElement | null>(null);

const dialog = shallowRef<SurfaceDialog | null>(null);
const promptValue = ref('');

const ddlDraft = ref('');
const ddlDirty = ref(false);

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? '未知错误');
}

function notify(kind: ToastKind, text: string): void {
  showUiToast({ kind, text });
}

function bump(): void {
  version.value += 1;
}

function syncActive(): void {
  const selected = service.getSelectedSheetKey();
  if (selected && service.getTableViewModel(selected)) {
    activeKey.value = selected;
    return;
  }
  const fallback = service.getTableViews()[0]?.sheetKey ?? null;
  if (fallback) service.selectSheet(fallback);
  activeKey.value = fallback;
}

function refreshState(): void {
  bump();
  syncActive();
}

const views = computed<VisualizerTableView[]>(() => {
  version.value;
  return loaded.value ? service.getTableViews() : [];
});

const summary = computed(() => {
  version.value;
  return loaded.value ? service.getPendingChangesSummary() : null;
});

const hasChanges = computed(() => summary.value?.hasChanges === true);

const activeView = computed<VisualizerTableView | null>(() => (
  views.value.find((view) => view.sheetKey === activeKey.value) ?? null
));

const activeSheet = computed<TableSheet | null>(() => {
  version.value;
  if (!loaded.value || !activeKey.value) return null;
  const sheet = service.getDatabase()[activeKey.value];
  return isTableSheet(sheet) ? sheet : null;
});

const canUndo = computed(() => {
  version.value;
  return loaded.value && service.canUndo;
});

const canRedo = computed(() => {
  version.value;
  return loaded.value && service.canRedo;
});

const undoDepth = computed(() => {
  version.value;
  return loaded.value ? service.undoDepth : 0;
});

const redoDepth = computed(() => {
  version.value;
  return loaded.value ? service.redoDepth : 0;
});

const changeLabel = computed(() => {
  const current = summary.value;
  if (!current?.hasChanges) return '';
  const totals = current.totals;
  const parts: string[] = [];
  if (totals.sheetsAdded > 0) parts.push(`+${totals.sheetsAdded} 表`);
  if (totals.sheetsRemoved > 0) parts.push(`-${totals.sheetsRemoved} 表`);
  if (totals.sheetsModified > 0) parts.push(`改 ${totals.sheetsModified} 表`);
  if (current.reorderedSheets) parts.push('调序');
  return `未保存：${parts.join(' · ')}`;
});

const changeTooltip = computed(() => {
  const current = summary.value;
  if (!current?.hasChanges) return '';
  const totals = current.totals;
  return `新增行 ${totals.rowsAdded} · 删除行 ${totals.rowsRemoved} · 更新行 ${totals.rowsUpdated}`;
});

const searchState = computed(() => {
  version.value;
  const key = activeKey.value;
  const query = searchQuery.value.trim();
  if (!key || !query || !loaded.value) {
    return { active: false, error: null as string | null, indices: null as Set<number> | null, total: 0 };
  }
  const result = service.searchRows(query, { sheetKey: key });
  if (result.error) {
    return { active: true, error: result.error, indices: new Set<number>(), total: 0 };
  }
  return {
    active: true,
    error: null as string | null,
    indices: new Set(result.matches.map((match) => match.rowIndex)),
    total: result.totalMatches,
  };
});

const displayedRows = computed(() => {
  const view = activeView.value;
  if (!view) return [] as Array<{ row: VisualizerTableRow; index: number }>;
  const entries = view.rows.map((row, index) => ({ row, index }));
  const indices = searchState.value.indices;
  if (!indices) return entries;
  return entries.filter((entry) => indices.has(entry.index));
});

const colSpan = computed(() => Math.max(2, (activeView.value?.columns.length ?? 0) + 2));

const ddlValidation = computed(() => {
  version.value;
  const key = activeKey.value;
  if (!key || !activeSheet.value) return null;
  return service.validateDdl(ddlDraft.value, key);
});

function resetDdlDraft(): void {
  ddlDraft.value = activeSheet.value?.sourceData?.ddl ?? '';
  ddlDirty.value = false;
}

watch(activeKey, () => {
  resetDdlDraft();
}, { immediate: true });

watch(() => activeSheet.value?.sourceData?.ddl ?? '', (ddl) => {
  if (!ddlDirty.value) ddlDraft.value = ddl;
});

async function loadFromRuntime(): Promise<void> {
  if (loading.value) return;
  loading.value = true;
  loadError.value = null;
  try {
    if (!tableStore.database) await tableStore.refresh();
    const database = tableStore.database;
    if (!database) {
      loaded.value = false;
      loadError.value = tableStore.lastError || copy.saveBar.noData;
      return;
    }
    service.load(database);
    loaded.value = true;
    refreshState();
    resetDdlDraft();
  } catch (error) {
    loaded.value = false;
    loadError.value = errorText(error);
  } finally {
    loading.value = false;
  }
}

onMounted(() => {
  void loadFromRuntime();
});

onBeforeUnmount(() => {
  exportMenuOpen.value = false;
  dialog.value = null;
});

function openConfirm(options: {
  title: string;
  message: string;
  confirmLabel?: string;
  danger?: boolean;
  onConfirm: () => void;
}): void {
  dialog.value = {
    kind: 'confirm',
    title: options.title,
    message: options.message,
    confirmLabel: options.confirmLabel ?? '确定',
    danger: options.danger,
    onConfirm: options.onConfirm,
  };
}

function openPrompt(options: {
  title: string;
  label: string;
  initial?: string;
  placeholder?: string;
  confirmLabel?: string;
  onConfirm: (value: string) => void;
}): void {
  promptValue.value = options.initial ?? '';
  dialog.value = {
    kind: 'prompt',
    title: options.title,
    label: options.label,
    placeholder: options.placeholder,
    confirmLabel: options.confirmLabel ?? '确定',
    onConfirm: options.onConfirm,
  };
}

function closeDialog(): void {
  dialog.value = null;
}

function onPromptUpdate(value: string | number): void {
  promptValue.value = String(value ?? '');
}

function submitDialog(): void {
  const current = dialog.value;
  if (!current) return;
  if (current.kind === 'confirm') {
    dialog.value = null;
    current.onConfirm();
    return;
  }
  const value = promptValue.value.trim();
  if (!value) {
    notify('warning', `请填写${current.label}。`);
    return;
  }
  dialog.value = null;
  current.onConfirm(value);
}

function mutate<T>(fn: () => T): T | undefined {
  try {
    const result = fn();
    refreshState();
    return result;
  } catch (error) {
    notify('error', errorText(error));
    return undefined;
  }
}

function commitField(
  input: HTMLInputElement | HTMLTextAreaElement,
  previous: unknown,
  apply: () => void,
): void {
  try {
    apply();
    bump();
  } catch (error) {
    input.value = previous === null || previous === undefined ? '' : String(previous);
    notify('error', errorText(error));
  }
}

function selectSheet(sheetKey: string): void {
  if (activeKey.value === sheetKey) return;
  if (service.selectSheet(sheetKey)) activeKey.value = sheetKey;
}

function undo(): void {
  if (!loaded.value || !service.canUndo) return;
  if (service.undo()) {
    refreshState();
    resetDdlDraft();
  }
}

function redo(): void {
  if (!loaded.value || !service.canRedo) return;
  if (service.redo()) {
    refreshState();
    resetDdlDraft();
  }
}

// ── Sheet actions ───────────────────────────────────────────────────────────

function promptAddSheet(): void {
  if (!loaded.value) return;
  openPrompt({
    title: copy.management.addTable,
    label: '表名',
    placeholder: '例如：角色状态',
    confirmLabel: '创建',
    onConfirm: (name) => {
      const key = mutate(() => service.addSheet({ name }));
      if (typeof key === 'string') {
        resetDdlDraft();
        notify('success', `已新增表「${name}」。`);
      }
    },
  });
}

function promptRenameSheet(sheetKey: string, currentName: string): void {
  openPrompt({
    title: '重命名表',
    label: '表名',
    initial: currentName,
    confirmLabel: '重命名',
    onConfirm: (name) => {
      if (name === currentName) return;
      mutate(() => service.renameSheet(sheetKey, name));
    },
  });
}

function requestDeleteSheet(view: VisualizerTableView): void {
  openConfirm({
    title: copy.management.deleteTableConfirmTitle,
    message: `将从当前草稿中删除整张表「${view.sheetName}」（${view.rowCount} 行），保存后生效。`,
    confirmLabel: copy.management.deleteTableConfirmLabel,
    danger: true,
    onConfirm: () => {
      mutate(() => service.deleteSheet(view.sheetKey));
      resetDdlDraft();
    },
  });
}

function moveSheet(sheetKey: string, delta: number): void {
  const currentIndex = views.value.findIndex((view) => view.sheetKey === sheetKey);
  const targetIndex = currentIndex + delta;
  if (currentIndex < 0 || targetIndex < 0 || targetIndex >= views.value.length) return;
  mutate(() => service.reorderSheet(sheetKey, targetIndex));
}

// ── Row actions ─────────────────────────────────────────────────────────────

function addRow(): void {
  const key = activeKey.value;
  const view = activeView.value;
  if (!key || !view || view.readonly) return;
  mutate(() => service.insertRow(key));
}

function requestDeleteRow(row: VisualizerTableRow, rowNumber: number): void {
  const key = activeKey.value;
  const view = activeView.value;
  if (!key || !view || view.readonly || !row.rowId) return;
  openConfirm({
    title: copy.data.deleteRowConfirmTitle,
    message: `${copy.data.deleteRowConfirmMessage}（第 ${rowNumber} 行，ID：${row.rowId}）`,
    confirmLabel: copy.data.deleteRowConfirmLabel,
    danger: true,
    onConfirm: () => {
      mutate(() => service.deleteRow(key, row.rowId));
    },
  });
}

function onCellChange(row: VisualizerTableRow, cell: VisualizerTableCell, event: Event): void {
  const input = event.target as HTMLInputElement;
  const key = activeKey.value;
  const view = activeView.value;
  if (!key || !view || view.readonly || cell.locked || !row.rowId) {
    input.value = cell.value;
    return;
  }
  const next = input.value;
  if (next === cell.value) return;
  try {
    const changed = service.editCell(key, row.rowId, cell.columnIndex, next);
    if (!changed) {
      input.value = cell.value;
      return;
    }
    bump();
  } catch (error) {
    input.value = cell.value;
    notify('error', errorText(error));
  }
}

function onCellKeydown(event: KeyboardEvent, cell: VisualizerTableCell): void {
  const target = event.target as HTMLInputElement | null;
  if (!target) return;
  if (event.key === 'Enter') {
    event.preventDefault();
    target.blur();
  } else if (event.key === 'Escape') {
    target.value = cell.value;
    target.blur();
  }
}

// ── Column actions ──────────────────────────────────────────────────────────

function promptAddColumn(): void {
  const key = activeKey.value;
  const view = activeView.value;
  if (!key || !view || view.readonly) return;
  openPrompt({
    title: copy.config.addColumn,
    label: copy.config.header,
    placeholder: '例如：好感度',
    confirmLabel: '添加',
    onConfirm: (name) => {
      mutate(() => service.addColumn(key, name));
    },
  });
}

function promptRenameColumn(column: VisualizerTableColumn): void {
  const key = activeKey.value;
  const view = activeView.value;
  if (!key || !view || view.readonly) return;
  openPrompt({
    title: copy.config.renameColumn,
    label: copy.config.header,
    initial: column.label,
    confirmLabel: '重命名',
    onConfirm: (name) => {
      if (name === column.label) return;
      mutate(() => service.renameColumn(key, column.index, name));
    },
  });
}

function requestDeleteColumn(column: VisualizerTableColumn): void {
  const key = activeKey.value;
  const view = activeView.value;
  if (!key || !view || view.readonly) return;
  openConfirm({
    title: copy.config.deleteColumnConfirmTitle,
    message: `${copy.config.deleteColumnConfirmMessage}（${column.label}）`,
    confirmLabel: copy.config.deleteColumnConfirmLabel,
    danger: true,
    onConfirm: () => {
      mutate(() => service.deleteColumn(key, column.index));
    },
  });
}

// ── Config actions ──────────────────────────────────────────────────────────

function onSheetNameChange(event: Event): void {
  const input = event.target as HTMLInputElement;
  const key = activeKey.value;
  const view = activeView.value;
  if (!key || !view) return;
  const name = input.value.trim();
  if (!name || name === view.sheetName) {
    input.value = view.sheetName;
    return;
  }
  try {
    if (!service.renameSheet(key, name)) {
      input.value = view.sheetName;
      return;
    }
    bump();
  } catch (error) {
    input.value = view.sheetName;
    notify('error', errorText(error));
  }
}

function onNoteChange(event: Event): void {
  const textarea = event.target as HTMLTextAreaElement;
  const key = activeKey.value;
  if (!key) return;
  const previous = activeSheet.value?.sourceData?.note ?? '';
  if (textarea.value === previous) return;
  commitField(textarea, previous, () => {
    service.updateSourceData(key, { note: textarea.value });
  });
}

function onNumberFieldChange(field: UpdateNumberField, event: Event): void {
  const input = event.target as HTMLInputElement;
  const key = activeKey.value;
  const sheet = activeSheet.value;
  if (!key || !sheet) return;
  const rawCurrent = Number(sheet.updateConfig?.[field]);
  const previous = Number.isFinite(rawCurrent) ? rawCurrent : -1;
  const raw = input.value.trim();
  const parsed = raw === '' ? Number.NaN : Number(raw);
  if (!Number.isFinite(parsed)) {
    input.value = String(previous);
    notify('warning', '请输入有效数字。');
    return;
  }
  const next = Math.trunc(parsed);
  if (next === previous) {
    input.value = String(previous);
    return;
  }
  commitField(input, previous, () => {
    service.updateUpdateConfig(key, { [field]: next } as Partial<SheetUpdateConfig>);
  });
}

function onUpdateTemplateChange(event: Event): void {
  const textarea = event.target as HTMLTextAreaElement;
  const key = activeKey.value;
  if (!key) return;
  const previous = activeSheet.value?.updateConfig?.sendRowsSqlTemplate ?? '';
  if (textarea.value === previous) return;
  commitField(textarea, previous, () => {
    service.updateUpdateConfig(key, { sendRowsSqlTemplate: textarea.value });
  });
}

function onExportFlagChange(field: ExportFlagField, value: boolean): void {
  const key = activeKey.value;
  if (!key) return;
  try {
    service.updateExportConfig(key, { [field]: Boolean(value) } as Partial<SheetExportConfig>);
    bump();
  } catch (error) {
    notify('error', errorText(error));
  }
}

function onExportTextChange(field: ExportTextField, event: Event): void {
  const input = event.target as HTMLInputElement | HTMLTextAreaElement;
  const key = activeKey.value;
  const sheet = activeSheet.value;
  if (!key || !sheet) return;
  const previous = String(sheet.exportConfig?.[field] ?? '');
  if (input.value === previous) return;
  commitField(input, previous, () => {
    service.updateExportConfig(key, { [field]: input.value } as Partial<SheetExportConfig>);
  });
}

function onDdlInput(event: Event): void {
  ddlDraft.value = (event.target as HTMLTextAreaElement).value;
  ddlDirty.value = true;
}

function applyDdl(): void {
  const key = activeKey.value;
  if (!key) return;
  const validation = service.validateDdl(ddlDraft.value, key);
  if (!validation.valid) {
    notify('warning', validation.issues[0] || 'DDL 校验未通过。');
    return;
  }
  try {
    service.setSheetDdl(key, ddlDraft.value);
    ddlDirty.value = false;
    bump();
    notify('success', 'DDL 已更新到草稿。');
  } catch (error) {
    notify('error', errorText(error));
  }
}

// ── Export / import / discard / save ───────────────────────────────────────

function safeFileBase(name: string, fallback: string): string {
  const cleaned = String(name ?? '').trim().replace(/[\\/:*?"<>|]+/g, '_');
  return cleaned || fallback;
}

function closeExportMenu(): void {
  exportMenuOpen.value = false;
}

function exportJson(): void {
  closeExportMenu();
  if (!loaded.value) return;
  try {
    const key = activeKey.value;
    const view = activeView.value;
    if (key && view) {
      downloadTextFile(
        `${safeFileBase(view.sheetName, key)}.json`,
        service.exportJson(key),
        'application/json;charset=utf-8',
      );
    } else {
      downloadTextFile('database.json', service.exportJson(), 'application/json;charset=utf-8');
    }
    notify('success', '已导出 JSON。');
  } catch (error) {
    notify('error', errorText(error));
  }
}

function exportCsv(): void {
  closeExportMenu();
  const key = activeKey.value;
  const view = activeView.value;
  if (!key || !view) {
    notify('warning', '请先选择一张表。');
    return;
  }
  try {
    downloadTextFile(
      `${safeFileBase(view.sheetName, key)}.csv`,
      service.exportCsv(key),
      'text/csv;charset=utf-8',
    );
    notify('success', '已导出 CSV。');
  } catch (error) {
    notify('error', errorText(error));
  }
}

function exportMarkdown(): void {
  closeExportMenu();
  const key = activeKey.value;
  const view = activeView.value;
  if (!key || !view) {
    notify('warning', '请先选择一张表。');
    return;
  }
  try {
    downloadTextFile(
      `${safeFileBase(view.sheetName, key)}.md`,
      service.exportMarkdown(key),
      'text/markdown;charset=utf-8',
    );
    notify('success', '已导出 Markdown。');
  } catch (error) {
    notify('error', errorText(error));
  }
}

function triggerImport(): void {
  const input = fileInput.value;
  if (!input || !loaded.value) return;
  input.value = '';
  input.click();
}

async function onImportFileChange(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  try {
    const text = await file.text();
    const result = service.importJson(text);
    if (!result.ok) {
      notify('error', result.error || '导入 JSON 失败。');
      return;
    }
    refreshState();
    resetDdlDraft();
    const count = result.importedSheetKeys.length;
    const rowsPart = result.importedRowCount !== undefined ? `，共 ${result.importedRowCount} 行` : '';
    notify('success', `已导入 ${count} 张表${rowsPart}。`);
  } catch (error) {
    notify('error', errorText(error));
  } finally {
    input.value = '';
  }
}

function requestDiscard(): void {
  if (!hasChanges.value) return;
  openConfirm({
    title: copy.saveBar.discard,
    message: '将丢弃当前所有未保存的修改，并恢复到上次保存的数据。',
    confirmLabel: copy.saveBar.discard,
    danger: true,
    onConfirm: () => {
      const changed = service.discardChanges();
      refreshState();
      resetDdlDraft();
      if (changed) notify('info', '已放弃未保存的修改。');
    },
  });
}

async function saveAndCommit(): Promise<void> {
  if (saving.value || !loaded.value || !hasChanges.value) return;
  const bridge = getUiRuntimeBridge();
  if (!bridge) {
    notify('error', '运行环境尚未就绪。');
    return;
  }
  saving.value = true;
  try {
    const data = service.getDatabase();
    const result = await bridge.visualizer.commit({ target: 'data', data });
    if (!result.ok) {
      notify('error', result.error || copy.saveBar.saveFailed);
      return;
    }
    service.commit();
    refreshState();
    resetDdlDraft();
    await tableStore.refresh();
    notify('success', copy.saveBar.saveSuccess);
  } catch (error) {
    notify('error', errorText(error) || copy.saveBar.saveFailed);
  } finally {
    saving.value = false;
  }
}
</script>

<style scoped>
.viz-root {
  --viz-bg: var(--ub-bg, var(--acu-bg-0, #0f1218));
  --viz-surface: var(--ub-surface, var(--acu-bg-1, #161a22));
  --viz-surface-2: var(--ub-surface-2, var(--acu-bg-2, #1e232d));
  --viz-border: var(--ub-border, var(--acu-border-2, rgba(148, 163, 184, 0.2)));
  --viz-line: var(--acu-border, rgba(148, 163, 184, 0.14));
  --viz-text: var(--ub-text, var(--acu-text-1, #e8ebf2));
  --viz-muted: var(--ub-text-muted, var(--acu-text-2, #b8c0cf));
  --viz-faint: var(--ub-text-faint, var(--acu-text-3, #8d96a8));
  --viz-accent: var(--ub-accent, var(--acu-accent, #6d8cff));
  --viz-accent-soft: var(--ub-accent-soft, color-mix(in srgb, var(--viz-accent) 16%, transparent));
  --viz-danger: var(--ub-danger, var(--acu-danger, #f05a65));
  --viz-success: var(--ub-success, var(--acu-success, #35c27e));
  --viz-warn: var(--ub-warn, var(--acu-warning, #e6a23c));
  --viz-radius: var(--ub-radius, var(--acu-radius-md, 10px));
  --viz-radius-sm: var(--ub-radius-sm, var(--acu-radius-sm, 8px));
  --viz-hover: var(--ub-hover-overlay, var(--acu-hover-overlay, rgba(148, 163, 184, 0.1)));
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 480px;
  min-width: 0;
  overflow: hidden;
  background: var(--viz-bg);
  color: var(--viz-text);
  font-family: var(--ub-font-ui, var(--acu-font-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif));
  font-size: 13px;
  line-height: 1.45;
}

.viz-header {
  position: relative;
  z-index: 4;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--viz-border);
  background: var(--viz-surface);
}

.viz-header__lead {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.viz-title {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  margin: 0;
  color: var(--viz-text);
  font-size: 15px;
  font-weight: 700;
  white-space: nowrap;
}

.viz-title i {
  color: var(--viz-accent);
}

.viz-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.viz-toolbar__spacer {
  width: 4px;
  flex: 0 0 auto;
}

.viz-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 30px;
  height: 30px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: var(--viz-radius-sm);
  background: transparent;
  color: var(--viz-muted);
  font: inherit;
  cursor: pointer;
  transition: background-color 0.14s ease, color 0.14s ease, border-color 0.14s ease;
}

.viz-icon-btn:hover {
  background: var(--viz-hover);
  color: var(--viz-text);
}

.viz-icon-btn:focus-visible,
.viz-mini-btn:focus-visible,
.viz-sheet-main:focus-visible,
.viz-export__item:focus-visible,
.viz-add-row__btn:focus-visible,
.viz-search__clear:focus-visible {
  outline: 2px solid var(--viz-accent);
  outline-offset: 1px;
}

.viz-search {
  position: relative;
  display: inline-flex;
  align-items: center;
  width: 200px;
  max-width: 100%;
}

.viz-search__icon {
  position: absolute;
  left: 9px;
  color: var(--viz-faint);
  font-size: 12px;
  pointer-events: none;
}

.viz-search__input {
  width: 100%;
  height: 32px;
  padding: 0 28px 0 28px;
  border: 1px solid var(--viz-border);
  border-radius: var(--viz-radius-sm);
  background: var(--viz-bg);
  color: var(--viz-text);
  font: inherit;
  font-size: 12.5px;
  outline: none;
  transition: border-color 0.14s ease, box-shadow 0.14s ease;
}

.viz-search__input::placeholder {
  color: var(--viz-faint);
}

.viz-search__input:focus {
  border-color: var(--viz-accent);
  box-shadow: 0 0 0 3px var(--viz-accent-soft);
}

.viz-search__input:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.viz-search__clear {
  position: absolute;
  right: 4px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--viz-faint);
  cursor: pointer;
}

.viz-search__clear:hover {
  background: var(--viz-hover);
  color: var(--viz-text);
}

.viz-export {
  position: relative;
  display: inline-flex;
}

.viz-menu-backdrop {
  position: fixed;
  inset: 0;
  z-index: 9;
}

.viz-export__menu {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  z-index: 10;
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 212px;
  padding: 5px;
  border: 1px solid var(--viz-border);
  border-radius: var(--viz-radius);
  background: var(--viz-surface);
  box-shadow: var(--ub-shadow, var(--acu-shadow, 0 12px 32px rgba(0, 0, 0, 0.35)));
}

.viz-export__item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 7px 9px;
  border: 0;
  border-radius: var(--viz-radius-sm);
  background: transparent;
  color: var(--viz-text);
  font: inherit;
  font-size: 12.5px;
  text-align: left;
  cursor: pointer;
}

.viz-export__item i {
  width: 14px;
  color: var(--viz-muted);
  text-align: center;
}

.viz-export__item:hover:not(:disabled) {
  background: var(--viz-hover);
}

.viz-export__item:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.viz-file-input {
  display: none;
}

.viz-state {
  flex: 1 1 auto;
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 0;
  padding: 24px;
  background: var(--viz-bg);
}

.viz-state :deep(.ub-empty) {
  width: min(440px, 100%);
}

.viz-body {
  flex: 1 1 auto;
  display: flex;
  min-height: 0;
  min-width: 0;
}

.viz-sidebar {
  display: flex;
  flex-direction: column;
  flex: 0 0 auto;
  width: 236px;
  min-height: 0;
  border-right: 1px solid var(--viz-border);
  background: var(--viz-surface);
}

.viz-sidebar__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 10px 8px 12px;
}

.viz-sidebar__heading {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--viz-muted);
  font-size: 12px;
  font-weight: 700;
  letter-spacing: 0.02em;
}

.viz-sidebar__count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--viz-surface-2);
  color: var(--viz-faint);
  font-size: 11px;
  font-weight: 700;
}

.viz-sheet-list {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 0;
  padding: 0 8px 8px;
  overflow-y: auto;
  list-style: none;
  scrollbar-width: thin;
  scrollbar-color: var(--viz-border) transparent;
}

.viz-sheet-item {
  display: flex;
  align-items: center;
  gap: 2px;
  border: 1px solid transparent;
  border-radius: var(--viz-radius-sm);
  background: transparent;
  transition: background-color 0.14s ease, border-color 0.14s ease;
}

.viz-sheet-item:hover {
  background: var(--viz-hover);
}

.viz-sheet-item.is-active {
  border-color: color-mix(in srgb, var(--viz-accent) 45%, transparent);
  background: var(--viz-accent-soft);
}

.viz-sheet-main {
  flex: 1 1 auto;
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  padding: 7px 4px 7px 9px;
  border: 0;
  border-radius: var(--viz-radius-sm);
  background: transparent;
  color: var(--viz-text);
  font: inherit;
  text-align: left;
  cursor: pointer;
}

.viz-sheet-name {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: 13px;
  font-weight: 600;
}

.viz-sheet-name__text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.viz-dirty-dot {
  flex: 0 0 auto;
  width: 7px;
  height: 7px;
  border-radius: 999px;
  background: var(--viz-warn);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--viz-warn) 22%, transparent);
}

.viz-sheet-meta {
  color: var(--viz-faint);
  font-size: 11px;
  white-space: nowrap;
}

.viz-sheet-actions {
  display: flex;
  align-items: center;
  gap: 1px;
  flex: 0 0 auto;
  padding-right: 4px;
  opacity: 0.55;
  transition: opacity 0.14s ease;
}

.viz-sheet-item:hover .viz-sheet-actions,
.viz-sheet-item.is-active .viz-sheet-actions,
.viz-sheet-actions:focus-within {
  opacity: 1;
}

.viz-mini-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--viz-faint);
  font: inherit;
  font-size: 11px;
  cursor: pointer;
  transition: background-color 0.14s ease, color 0.14s ease;
}

.viz-mini-btn:hover:not(:disabled) {
  background: var(--viz-hover);
  color: var(--viz-text);
}

.viz-mini-btn--danger:hover:not(:disabled) {
  color: var(--viz-danger);
}

.viz-mini-btn:disabled {
  opacity: 0.3;
  cursor: not-allowed;
}

.viz-sidebar__empty {
  flex: 1 1 auto;
  margin: 0;
  padding: 20px 12px;
  color: var(--viz-faint);
  font-size: 12px;
  text-align: center;
}

.viz-sidebar__hint {
  flex: 0 0 auto;
  margin: 0;
  padding: 9px 12px 10px;
  border-top: 1px solid var(--viz-line);
  color: var(--viz-faint);
  font-size: 11px;
  line-height: 1.5;
}

.viz-work {
  flex: 1 1 auto;
  display: flex;
  min-width: 0;
  min-height: 0;
}

.viz-main {
  flex: 1 1 auto;
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  background: var(--viz-bg);
}

.viz-grid-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--viz-border);
  background: var(--viz-surface);
}

.viz-grid-bar__info {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
  min-height: 28px;
}

.viz-grid-title {
  max-width: 240px;
  overflow: hidden;
  color: var(--viz-text);
  font-size: 13px;
  font-weight: 700;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.viz-grid-meta {
  color: var(--viz-faint);
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.viz-search-error {
  color: var(--viz-danger);
  font-size: 12px;
  overflow-wrap: anywhere;
}

.viz-grid-bar__actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.viz-grid-wrap {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  scrollbar-width: thin;
  scrollbar-color: var(--viz-border) transparent;
}

.viz-table {
  width: max-content;
  min-width: 100%;
  border-collapse: separate;
  border-spacing: 0;
  font-size: 12.5px;
}

.viz-table thead th {
  position: sticky;
  top: 0;
  z-index: 2;
  height: 38px;
  padding: 0;
  border-bottom: 1px solid var(--viz-border);
  border-right: 1px solid var(--viz-line);
  background: var(--viz-surface-2);
  color: var(--viz-muted);
  font-size: 12px;
  font-weight: 700;
  text-align: left;
  white-space: nowrap;
}

.viz-th-index {
  left: 0;
  z-index: 3;
  width: 50px;
  min-width: 50px;
  text-align: center !important;
  color: var(--viz-faint) !important;
  font-variant-numeric: tabular-nums;
}

.viz-th__inner {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 150px;
  height: 38px;
  padding: 0 6px 0 10px;
}

.viz-th__lock {
  flex: 0 0 auto;
  color: var(--viz-warn);
  font-size: 10px;
}

.viz-th__label {
  flex: 1 1 auto;
  min-width: 0;
  max-width: 220px;
  overflow: hidden;
  text-overflow: ellipsis;
}

.viz-th__actions {
  display: inline-flex;
  align-items: center;
  gap: 1px;
  flex: 0 0 auto;
  opacity: 0.45;
  transition: opacity 0.14s ease;
}

.viz-th:hover .viz-th__actions,
.viz-th__actions:focus-within {
  opacity: 1;
}

.viz-th-actions {
  width: 46px;
  min-width: 46px;
  text-align: center !important;
  color: var(--viz-faint) !important;
  font-size: 11px !important;
}

.viz-row td {
  height: 34px;
  padding: 0;
  border-bottom: 1px solid var(--viz-line);
  border-right: 1px solid var(--viz-line);
  background: transparent;
  transition: background-color 0.1s ease;
}

.viz-row:hover td {
  background: color-mix(in srgb, var(--viz-text) 4%, transparent);
}

.viz-row.is-temp td:first-child {
  color: var(--viz-accent);
}

.viz-td-index {
  position: sticky;
  left: 0;
  z-index: 1;
  width: 50px;
  min-width: 50px;
  background: var(--viz-bg);
  color: var(--viz-faint);
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  text-align: center;
}

.viz-row:hover .viz-td-index {
  background: color-mix(in srgb, var(--viz-text) 4%, var(--viz-bg));
}

.viz-temp-tag {
  display: inline-block;
  margin-left: 2px;
  padding: 0 3px;
  border-radius: 4px;
  background: var(--viz-accent-soft);
  color: var(--viz-accent);
  font-size: 10px;
  font-weight: 700;
  vertical-align: 1px;
}

.viz-cell-input {
  display: block;
  width: 100%;
  min-width: 150px;
  height: 33px;
  padding: 0 9px;
  border: 0;
  border-radius: 0;
  background: transparent;
  color: var(--viz-text);
  font: inherit;
  font-size: 12.5px;
  outline: none;
  transition: background-color 0.1s ease, box-shadow 0.1s ease;
}

.viz-cell-input:focus {
  background: var(--viz-surface-2);
  box-shadow: inset 0 0 0 2px var(--viz-accent);
}

.viz-cell-input:disabled {
  color: var(--viz-faint);
  opacity: 0.72;
  cursor: not-allowed;
}

.viz-td-actions {
  width: 46px;
  min-width: 46px;
  text-align: center;
}

.viz-row .viz-td-actions .viz-mini-btn {
  opacity: 0.55;
}

.viz-row:hover .viz-td-actions .viz-mini-btn,
.viz-td-actions .viz-mini-btn:focus-visible {
  opacity: 1;
}

.viz-empty-row td {
  height: 72px;
  padding: 12px;
  border-bottom: 1px solid var(--viz-line);
  color: var(--viz-faint);
  font-size: 12.5px;
  text-align: center;
}

.viz-add-row td {
  padding: 8px;
  border-bottom: 1px solid var(--viz-line);
}

.viz-add-row__btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  width: 100%;
  height: 32px;
  border: 1px dashed var(--viz-border);
  border-radius: var(--viz-radius-sm);
  background: transparent;
  color: var(--viz-muted);
  font: inherit;
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
  transition: border-color 0.14s ease, color 0.14s ease, background-color 0.14s ease;
}

.viz-add-row__btn:hover {
  border-color: var(--viz-accent);
  background: var(--viz-accent-soft);
  color: var(--viz-text);
}

.viz-config {
  display: flex;
  flex-direction: column;
  flex: 0 0 auto;
  gap: 10px;
  width: 360px;
  min-height: 0;
  padding: 12px 12px 24px;
  border-left: 1px solid var(--viz-border);
  background: var(--viz-surface);
  overflow-y: auto;
  scrollbar-width: thin;
  scrollbar-color: var(--viz-border) transparent;
}

.viz-config__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.viz-config__title {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  margin: 0;
  color: var(--viz-text);
  font-size: 13px;
  font-weight: 700;
}

.viz-config__title i {
  color: var(--viz-accent);
}

.viz-config__hint {
  margin: -4px 0 0;
  color: var(--viz-faint);
  font-size: 11.5px;
  line-height: 1.5;
}

.viz-config__empty {
  padding: 24px 8px;
  color: var(--viz-faint);
  font-size: 12.5px;
  text-align: center;
}

.viz-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 11px 12px;
  border: 1px solid var(--viz-line);
  border-radius: var(--viz-radius);
  background: var(--viz-bg);
}

.viz-section__title {
  margin: 0 0 2px;
  color: var(--viz-muted);
  font-size: 12px;
  font-weight: 700;
  letter-spacing: 0.02em;
}

.viz-section__hint {
  margin: -2px 0 0;
  color: var(--viz-faint);
  font-size: 11px;
  line-height: 1.45;
}

.viz-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.viz-field__label {
  color: var(--viz-muted);
  font-size: 11.5px;
  font-weight: 600;
  line-height: 1.4;
  overflow-wrap: anywhere;
}

.viz-field-row {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}

.viz-input,
.viz-textarea {
  width: 100%;
  min-width: 0;
  border: 1px solid var(--viz-border);
  border-radius: var(--viz-radius-sm);
  background: var(--viz-surface);
  color: var(--viz-text);
  font: inherit;
  font-size: 12.5px;
  line-height: 1.5;
  outline: none;
  transition: border-color 0.14s ease, box-shadow 0.14s ease;
}

.viz-input {
  height: 32px;
  padding: 0 9px;
}

.viz-textarea {
  min-height: 60px;
  padding: 7px 9px;
  resize: vertical;
}

.viz-input::placeholder,
.viz-textarea::placeholder {
  color: var(--viz-faint);
}

.viz-input:focus,
.viz-textarea:focus {
  border-color: var(--viz-accent);
  box-shadow: 0 0 0 3px var(--viz-accent-soft);
}

.viz-textarea--mono {
  font-family: var(--ub-font-mono, var(--acu-font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace));
  font-size: 12px;
}

.viz-ddl-status {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 11.5px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.viz-ok {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  color: var(--viz-success);
}

.viz-err-label {
  color: var(--viz-danger);
  font-weight: 600;
}

.viz-issues {
  margin: 0;
  padding-left: 17px;
  color: var(--viz-danger);
}

.viz-issues li + li {
  margin-top: 2px;
}

.viz-ddl-actions {
  display: flex;
  justify-content: flex-end;
  gap: 6px;
}

.viz-dialog {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.viz-dialog__message {
  margin: 0;
  color: var(--ub-text-muted, var(--acu-text-2, #b8c0cf));
  font-size: 13px;
  line-height: 1.65;
  overflow-wrap: anywhere;
}

@media (max-width: 1080px) {
  .viz-config {
    width: 320px;
  }

  .viz-sidebar {
    width: 210px;
  }
}

@media (max-width: 820px) {
  .viz-root {
    min-height: 0;
  }

  .viz-body {
    flex-direction: column;
  }

  .viz-sidebar {
    width: 100%;
    max-height: 176px;
    border-right: 0;
    border-bottom: 1px solid var(--viz-border);
  }

  .viz-sheet-list {
    flex-direction: row;
    overflow-x: auto;
    overflow-y: hidden;
    padding: 0 8px 8px;
  }

  .viz-sheet-list > li {
    flex: 0 0 auto;
    min-width: 180px;
    max-width: 230px;
  }

  .viz-sidebar__hint {
    display: none;
  }

  .viz-work {
    flex-direction: column;
  }

  .viz-config {
    width: 100%;
    max-height: 48%;
    border-left: 0;
    border-top: 1px solid var(--viz-border);
  }

  .viz-field-row {
    grid-template-columns: 1fr;
  }

  .viz-search {
    width: 160px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .viz-root * {
    transition: none !important;
  }
}
</style>

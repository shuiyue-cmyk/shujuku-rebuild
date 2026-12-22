<template>
  <div class="ub-basic">
    <header class="ub-basic__head">
      <h2 class="ub-basic__title">基础配置</h2>
      <p class="ub-basic__lead">{{ BASIC_CONFIG_COPY.lead }}</p>
    </header>

    <UbCard :title="APPEARANCE_COPY.title" :subtitle="APPEARANCE_COPY.description">
      <div class="ub-basic__rows">
        <section class="ub-basic__section">
          <div class="ub-basic__section-head">
            <h4 class="ub-basic__section-title">{{ APPEARANCE_COPY.theme.title }}</h4>
            <span class="ub-basic__section-hint">{{ APPEARANCE_COPY.theme.description }}</span>
          </div>
          <div class="ub-theme-grid">
            <div
              v-for="entry in themeEntries"
              :key="entry.theme.id"
              class="ub-theme-tile"
              :class="{ 'is-active': entry.theme.id === appStore.themeId }"
            >
              <button
                type="button"
                class="ub-theme-tile__main"
                :aria-pressed="entry.theme.id === appStore.themeId"
                :title="entry.theme.name"
                @click="selectTheme(entry.theme.id)"
              >
                <span class="ub-theme-tile__preview" aria-hidden="true" :style="previewStyle(entry.theme)">
                  <span class="ub-theme-tile__bar" :style="{ background: entry.theme.tokens.text1 }"></span>
                  <span class="ub-theme-tile__accent" :style="{ background: entry.theme.tokens.accent }"></span>
                </span>
                <span class="ub-theme-tile__name">{{ entry.theme.name }}</span>
                <span class="ub-theme-tile__meta">
                  <UbBadge size="sm" :tone="entry.theme.colorScheme === 'dark' ? 'neutral' : 'accent'">
                    {{ entry.theme.colorScheme === 'dark'
                      ? APPEARANCE_COPY.theme.customColorScheme.dark
                      : APPEARANCE_COPY.theme.customColorScheme.light }}
                  </UbBadge>
                  <UbBadge v-if="entry.custom" size="sm" tone="neutral">
                    {{ APPEARANCE_COPY.theme.custom }}
                  </UbBadge>
                  <UbBadge v-if="entry.theme.id === appStore.themeId" size="sm" tone="success">
                    {{ APPEARANCE_COPY.theme.active }}
                  </UbBadge>
                </span>
              </button>
              <UbButton
                v-if="entry.custom"
                class="ub-theme-tile__delete"
                variant="ghost"
                size="sm"
                @click="deleteCustomTheme(entry.theme)"
              >
                {{ APPEARANCE_COPY.theme.deleteTheme }}
              </UbButton>
            </div>
          </div>
          <p class="ub-basic__hint">
            {{ APPEARANCE_COPY.theme.customCountHint }}（{{ customThemes.length }} / {{ MAX_CUSTOM_THEMES }}）
          </p>
        </section>

        <div class="ub-basic__grid">
          <section class="ub-basic__section">
            <h4 class="ub-basic__section-title">{{ APPEARANCE_COPY.style.label }}</h4>
            <div class="ub-basic__segmented" role="group" :aria-label="APPEARANCE_COPY.style.label">
              <UbButton
                v-for="style in STYLE_OPTIONS"
                :key="style"
                size="sm"
                :variant="appStore.uiStyle === style ? 'primary' : 'outline'"
                :aria-pressed="appStore.uiStyle === style"
                @click="selectStyle(style)"
              >
                {{ APPEARANCE_COPY.style.options[style] }}
              </UbButton>
            </div>
            <p class="ub-basic__hint">{{ APPEARANCE_COPY.style.hints[appStore.uiStyle] }}</p>
          </section>

          <section class="ub-basic__section">
            <h4 class="ub-basic__section-title">{{ APPEARANCE_COPY.scale.label }}</h4>
            <div class="ub-basic__segmented" role="group" :aria-label="APPEARANCE_COPY.scale.label">
              <UbButton
                v-for="scale in SCALE_OPTIONS"
                :key="scale"
                size="sm"
                :variant="appStore.uiScale === scale ? 'primary' : 'outline'"
                :aria-pressed="appStore.uiScale === scale"
                @click="selectScale(scale)"
              >
                {{ APPEARANCE_COPY.scale.options[scale] }}
              </UbButton>
            </div>
          </section>

          <section class="ub-basic__section">
            <h4 class="ub-basic__section-title">{{ APPEARANCE_COPY.colorMode.label }}</h4>
            <div class="ub-basic__segmented" role="group" :aria-label="APPEARANCE_COPY.colorMode.label">
              <UbButton
                v-for="mode in COLOR_MODES"
                :key="mode"
                size="sm"
                :variant="colorMode === mode ? 'primary' : 'outline'"
                :aria-pressed="colorMode === mode"
                @click="selectColorMode(mode)"
              >
                {{ APPEARANCE_COPY.colorMode.options[mode] }}
              </UbButton>
            </div>
            <p class="ub-basic__hint">{{ APPEARANCE_COPY.colorMode.hint }}</p>
          </section>
        </div>

        <section class="ub-basic__section">
          <h4 class="ub-basic__section-title">{{ APPEARANCE_COPY.theme.importTheme }}</h4>
          <UbInput
            v-model="themeDraft"
            type="textarea"
            :rows="4"
            label="主题 JSON"
            :placeholder="APPEARANCE_COPY.theme.fileHint"
          />
          <div class="ub-basic__actions">
            <UbButton variant="primary" size="sm" @click="importThemeText(themeDraft)">
              {{ APPEARANCE_COPY.theme.importTheme }}
            </UbButton>
            <UbButton variant="secondary" size="sm" @click="triggerThemeFilePick">
              选择主题文件
            </UbButton>
            <UbButton variant="outline" size="sm" @click="exportCurrentTheme">
              {{ APPEARANCE_COPY.theme.exportTheme }}
            </UbButton>
          </div>
          <input
            ref="themeFileInput"
            class="ub-basic__file-input"
            type="file"
            accept=".json,application/json"
            @change="onThemeFileChange"
          >
          <p class="ub-basic__hint">{{ APPEARANCE_COPY.theme.fileHint }}</p>
        </section>
      </div>
    </UbCard>

    <UbCard title="配置档案与隔离域" subtitle="当前生效的配置档案与数据隔离信息">
      <dl class="ub-kv">
        <div class="ub-kv__row">
          <dt>当前聊天</dt>
          <dd class="is-mono" :title="settingsStore.chatKey || ''">{{ settingsStore.chatKey || '未加载聊天' }}</dd>
        </div>
        <div class="ub-kv__row">
          <dt>隔离键</dt>
          <dd class="is-mono" :title="settingsStore.isolationKey || ''">{{ settingsStore.isolationKey || '—' }}</dd>
        </div>
        <div class="ub-kv__row">
          <dt>隔离码</dt>
          <dd class="is-mono">{{ isolationCodeLabel }}</dd>
        </div>
        <div class="ub-kv__row">
          <dt>当前配置档案</dt>
          <dd>{{ activeProfileLabel }}</dd>
        </div>
      </dl>
      <div v-if="profiles.length" class="ub-profile-list">
        <div
          v-for="profile in profiles"
          :key="profile.code || '__default__'"
          class="ub-profile"
          :class="{ 'is-active': profile.active === true }"
        >
          <span class="ub-profile__name">{{ profile.displayName || profile.code || '默认配置档案' }}</span>
          <span v-if="profile.code" class="ub-profile__code">{{ profile.code }}</span>
          <UbBadge v-if="profile.active" size="sm" tone="success">当前使用</UbBadge>
          <UbBadge v-if="profile.isDefault" size="sm" tone="neutral">默认</UbBadge>
        </div>
      </div>
      <p v-else class="ub-basic__hint">还没有可切换的配置档案。</p>
    </UbCard>

    <UbCard title="界面与诊断" subtitle="面板布局、构建水印与日志开关">
      <div class="ub-basic__rows">
        <section class="ub-basic__section">
          <h4 class="ub-basic__section-title">面板布局模式</h4>
          <div class="ub-basic__segmented" role="group" aria-label="面板布局模式">
            <UbButton
              v-for="option in LAYOUT_OPTIONS"
              :key="option.value"
              size="sm"
              :variant="appStore.layoutMode === option.value ? 'primary' : 'outline'"
              :aria-pressed="appStore.layoutMode === option.value"
              @click="selectLayoutMode(option.value)"
            >
              {{ option.label }}
            </UbButton>
          </div>
          <p class="ub-basic__hint">{{ layoutHint }}</p>
        </section>

        <UbSwitch
          :model-value="devStore.buildBadgeVisible"
          label="显示构建水印"
          description="在宿主页面右下角显示当前构建版本与时间戳。"
          @update:model-value="onBuildBadgeChange"
        />
        <UbSwitch
          :model-value="devStore.warnLogEnabled"
          label="记录 Warn 日志"
          description="开启后会将警告级别日志写入运行日志，便于排查问题。"
          @update:model-value="onWarnLogChange"
        />
      </div>
    </UbCard>

    <UbCard title="重置界面状态" subtitle="清除本机保存的界面偏好">
      <p class="ub-basic__hint">
        将重置主题、界面风格、缩放、颜色模式、面板布局、页面偏好与开发者界面选项；不会影响数据库设置与聊天数据。
      </p>
      <template #footer>
        <UbButton variant="danger" @click="resetUiState">{{ COMMON_ACTIONS.resetDefault }}</UbButton>
      </template>
    </UbCard>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import {
  COLOR_MODES,
  UI_SCALES,
  UI_STATE_STORAGE_KEY,
  type ColorMode,
  type Theme,
  type ThemeId,
  type UiScale,
  type UiStyle,
} from '../../core/types/ui';
import { UbBadge, UbButton, UbCard, UbInput, UbSwitch } from '../primitives';
import { APPEARANCE_COPY, BASIC_CONFIG_COPY, COMMON_ACTIONS, ERROR_HINTS } from '../copy';
import { requestConfirm, showUiToast } from '../bootstrap/toast-bus';
import { getHostWindow } from '../bootstrap/host-document';
import { downloadJson } from '../bootstrap/host-download';
import { readUiSection, writeUiSection } from '../bootstrap/ui-state';
import { setBuildBadgeVisible as setBuildBadgeDomVisible } from '../bootstrap/build-badge';
import {
  BUILTIN_THEMES,
  DEFAULT_THEME_ID,
  MAX_CUSTOM_THEMES,
  applyAppearance,
  applyHostStyleSkin,
  applyTheme,
  buildThemeFile,
  findBuiltinThemeByName,
  hostStyleSkinFor,
  normalizeThemeSource,
  parseThemeFileText,
  resolveEffectiveTheme,
  resolveThemeById,
  sanitizePersistedThemes,
  systemPrefersDark,
} from '../bootstrap/theme-engine';
import { useAppStore, type LayoutMode } from '../stores/app-store';
import { useSettingsStore } from '../stores/settings-store';
import { useDevStore } from '../stores/dev-store';
import type { ToastKind } from '../../core/types/ui';

const STYLE_OPTIONS: readonly UiStyle[] = ['default', 'claude', 'minimax', 'astra'];
const SCALE_OPTIONS = UI_SCALES;

const LAYOUT_OPTIONS: readonly { value: LayoutMode; label: string; hint: string }[] = [
  { value: 'drawer', label: '抽屉模式', hint: '面板从侧边滑出，适合与聊天并排使用。' },
  { value: 'modal', label: '弹窗模式', hint: '面板以居中弹窗显示，遮罩覆盖聊天区。' },
];

interface PersistedThemeLike {
  activeId?: unknown;
  customThemes?: unknown;
}

interface PersistedAppearanceLike {
  claudeColorMode?: unknown;
}

const appStore = useAppStore();
const settingsStore = useSettingsStore();
const devStore = useDevStore();

const customThemes = ref<Theme[]>([]);
const themeDraft = ref('');
const themeFileInput = ref<HTMLInputElement | null>(null);
const colorMode = ref<ColorMode>('system');

const themeEntries = computed<Array<{ theme: Theme; custom: boolean }>>(() => [
  ...BUILTIN_THEMES.map((theme) => ({ theme, custom: false })),
  ...customThemes.value.map((theme) => ({ theme, custom: true })),
]);

const activeTheme = computed<Theme>(() => {
  const resolved = resolveThemeById(appStore.themeId, customThemes.value);
  if (resolved) return resolved;
  return BUILTIN_THEMES.find((theme) => theme.id === DEFAULT_THEME_ID) ?? BUILTIN_THEMES[0];
});

const profiles = computed(() => settingsStore.profiles);
const activeProfile = computed(
  () => profiles.value.find((profile) => profile.active === true)
    ?? profiles.value.find((profile) => profile.isDefault === true)
    ?? null,
);
const activeProfileLabel = computed(() => {
  const profile = activeProfile.value;
  if (!profile) return '默认配置档案';
  return profile.displayName || profile.code || '默认配置档案';
});
const isolationCodeLabel = computed(() => {
  const code = settingsStore.settings.dataIsolationCode;
  return code ? code : '默认（空）';
});
const layoutHint = computed(
  () => LAYOUT_OPTIONS.find((option) => option.value === appStore.layoutMode)?.hint ?? '',
);

function toast(kind: ToastKind, text: string): void {
  showUiToast({ kind, text });
}

function previewStyle(theme: Theme): Record<string, string> {
  return {
    background: `linear-gradient(135deg, ${theme.tokens.bg0} 0 40%, ${theme.tokens.bg1} 40% 100%)`,
    borderColor: theme.tokens.border2,
  };
}

function loadCustomThemes(): void {
  const persisted = readUiSection<PersistedThemeLike>('theme');
  customThemes.value = sanitizePersistedThemes(persisted?.customThemes).customThemes;
}

function persistCustomThemes(list: Theme[]): void {
  const current = readUiSection<Record<string, unknown>>('theme') ?? {};
  writeUiSection('theme', { ...current, customThemes: list });
}

function loadColorMode(): void {
  const persisted = readUiSection<PersistedAppearanceLike>('appearance');
  const raw = persisted?.claudeColorMode;
  colorMode.value = raw === 'light' || raw === 'dark' || raw === 'system' ? raw : 'system';
}

function applyCurrentAppearance(): void {
  const theme = activeTheme.value;
  if (theme) {
    const effective = resolveEffectiveTheme(theme, {
      uiStyle: appStore.uiStyle,
      colorMode: colorMode.value,
      systemPrefersDark: systemPrefersDark(getHostWindow()),
    });
    applyTheme(effective);
    applyHostStyleSkin(hostStyleSkinFor(effective));
  }
  applyAppearance(appStore.uiScale);
}

function selectTheme(id: ThemeId): void {
  appStore.setTheme(id);
  applyCurrentAppearance();
}

function selectStyle(style: UiStyle): void {
  if (appStore.uiStyle === style) return;
  appStore.setUiStyle(style);
  applyCurrentAppearance();
}

function selectScale(scale: UiScale): void {
  if (appStore.uiScale === scale) return;
  appStore.setUiScale(scale);
  applyCurrentAppearance();
}

function selectColorMode(mode: ColorMode): void {
  if (colorMode.value === mode) return;
  colorMode.value = mode;
  const current = readUiSection<Record<string, unknown>>('appearance') ?? {};
  writeUiSection('appearance', { ...current, claudeColorMode: mode });
  applyCurrentAppearance();
}

function selectLayoutMode(mode: LayoutMode): void {
  if (appStore.layoutMode === mode) return;
  appStore.setLayoutMode(mode);
  toast('success', `已切换为${mode === 'drawer' ? '抽屉' : '弹窗'}模式。`);
}

function importThemeText(text: string): boolean {
  const source = String(text ?? '').trim();
  if (!source) {
    toast('error', '请先粘贴或选择主题 JSON 内容。');
    return false;
  }
  try {
    const parsed = parseThemeFileText(source);
    const normalized = normalizeThemeSource(parsed, customThemes.value);
    const builtin = findBuiltinThemeByName(normalized.name);
    if (builtin) {
      appStore.setTheme(builtin.id);
      applyCurrentAppearance();
      toast('success', `已匹配并应用内置主题「${builtin.name}」。`);
      return true;
    }
    const list = [...customThemes.value];
    const index = list.findIndex((theme) => theme.id === normalized.id);
    if (index >= 0) {
      list.splice(index, 1, normalized);
    } else {
      if (list.length >= MAX_CUSTOM_THEMES) {
        toast('error', ERROR_HINTS.themeLimitReached);
        return false;
      }
      list.push(normalized);
    }
    customThemes.value = list;
    persistCustomThemes(list);
    appStore.setTheme(normalized.id);
    applyCurrentAppearance();
    toast('success', `${APPEARANCE_COPY.theme.importSuccess}（${normalized.name}）`);
    return true;
  } catch (error) {
    const detail = error instanceof Error && error.message ? error.message : APPEARANCE_COPY.theme.importFailed;
    toast('error', detail);
    return false;
  }
}

function triggerThemeFilePick(): void {
  themeFileInput.value?.click();
}

async function onThemeFileChange(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement | null;
  const file = input?.files?.[0];
  if (!file) return;
  try {
    const text = await file.text();
    themeDraft.value = text;
    importThemeText(text);
  } catch (error) {
    toast('error', error instanceof Error ? error.message : '读取主题文件失败。');
  } finally {
    if (input) input.value = '';
  }
}

function exportCurrentTheme(): void {
  const theme = activeTheme.value;
  if (!theme) {
    toast('error', '当前没有可导出的主题。');
    return;
  }
  const baseName = theme.name.replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '') || 'theme';
  try {
    downloadJson(`unbirthdb-theme-${baseName}.json`, buildThemeFile(theme));
    toast('success', APPEARANCE_COPY.theme.exportSuccess);
  } catch (error) {
    toast('error', error instanceof Error ? error.message : ERROR_HINTS.exportFailed);
  }
}

async function deleteCustomTheme(theme: Theme): Promise<void> {
  const confirmed = await requestConfirm({
    title: APPEARANCE_COPY.theme.deleteConfirmTitle,
    message: `${APPEARANCE_COPY.theme.deleteConfirmMessage}（${theme.name}）`,
    confirmLabel: APPEARANCE_COPY.theme.deleteConfirmLabel,
    confirmVariant: 'danger',
  });
  if (!confirmed) return;
  const list = customThemes.value.filter((item) => item.id !== theme.id);
  customThemes.value = list;
  persistCustomThemes(list);
  if (appStore.themeId === theme.id) {
    appStore.setTheme(DEFAULT_THEME_ID);
  }
  applyCurrentAppearance();
  toast('success', `已删除自定义主题「${theme.name}」。`);
}

function onBuildBadgeChange(value: boolean): void {
  devStore.setBuildBadgeVisible(value);
  setBuildBadgeDomVisible(value);
  toast('success', value ? '已显示构建水印。' : '已隐藏构建水印。');
}

function onWarnLogChange(value: boolean): void {
  devStore.setWarnLogEnabled(value);
  toast('success', value ? '已开启 Warn 日志。' : '已关闭 Warn 日志。');
}

async function resetUiState(): Promise<void> {
  const confirmed = await requestConfirm({
    title: '重置界面状态',
    message: '将清除本机保存的主题、外观、界面模式、页面偏好与开发者界面选项；不会影响数据库设置与聊天数据。',
    confirmLabel: COMMON_ACTIONS.resetDefault,
    confirmVariant: 'danger',
  });
  if (!confirmed) return;
  try {
    getHostWindow().localStorage?.removeItem(UI_STATE_STORAGE_KEY);
  } catch {
    // Storage may be unavailable; in-memory stores are still reset below.
  }
  customThemes.value = [];
  themeDraft.value = '';
  colorMode.value = 'system';
  appStore.setTheme(DEFAULT_THEME_ID);
  appStore.setUiScale('100');
  appStore.setUiStyle('default');
  appStore.setLayoutMode('drawer');
  appStore.setVisualizerOpen(false);
  devStore.refresh();
  loadColorMode();
  applyCurrentAppearance();
  setBuildBadgeDomVisible(devStore.buildBadgeVisible);
  toast('success', '界面状态已重置。');
}

onMounted(() => {
  loadCustomThemes();
  loadColorMode();
  applyCurrentAppearance();
  setBuildBadgeDomVisible(devStore.buildBadgeVisible);
  void settingsStore.load();
});
</script>

<style scoped>
.ub-basic {
  display: flex;
  flex-direction: column;
  gap: var(--acu-space-4, 16px);
  min-width: 0;
  color: var(--acu-text-1, #e8ebf2);
  font-size: var(--acu-font-size-body-lg, 13px);
}

.ub-basic__head {
  min-width: 0;
}

.ub-basic__title {
  margin: 0;
  font-size: var(--acu-font-size-page-title, 22px);
  font-weight: 750;
  line-height: 1.25;
  letter-spacing: -0.02em;
}

.ub-basic__lead {
  margin: 6px 0 0;
  color: var(--acu-text-2, #bac2cb);
  font-size: var(--acu-font-size-body, 12px);
  line-height: 1.6;
}

.ub-basic__rows {
  display: flex;
  flex-direction: column;
  gap: 18px;
  min-width: 0;
}

.ub-basic__section {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}

.ub-basic__section-head {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.ub-basic__section-title {
  margin: 0;
  color: var(--acu-text-1, #e8ebf2);
  font-size: var(--acu-font-size-panel-title, 15px);
  font-weight: 700;
  line-height: 1.35;
}

.ub-basic__section-hint {
  color: var(--acu-text-3, #8a949f);
  font-size: var(--acu-font-size-caption, 12px);
  line-height: 1.55;
}

.ub-basic__grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 18px;
  min-width: 0;
}

.ub-basic__segmented {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.ub-basic__actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.ub-basic__file-input {
  display: none;
}

.ub-basic__hint {
  margin: 0;
  color: var(--acu-text-3, #8a949f);
  font-size: var(--acu-font-size-caption, 12px);
  line-height: 1.55;
  overflow-wrap: anywhere;
}

.ub-theme-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
  gap: 10px;
}

.ub-theme-tile {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  padding: 6px;
  border: 1px solid var(--acu-border-2, #2c3342);
  border-radius: var(--acu-radius-md, 10px);
  background: var(--acu-bg-2, #272c32);
  transition: border-color 0.14s ease, box-shadow 0.14s ease;
}

.ub-theme-tile.is-active {
  border-color: var(--acu-accent, #7fd6ca);
  box-shadow: 0 0 0 1px var(--acu-accent, #7fd6ca);
}

.ub-theme-tile__main {
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: 100%;
  padding: 4px;
  border: 0;
  border-radius: var(--acu-radius-sm, 8px);
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}

.ub-theme-tile__main:focus-visible {
  outline: 2px solid var(--acu-accent, #7fd6ca);
  outline-offset: 2px;
}

.ub-theme-tile__preview {
  position: relative;
  display: block;
  height: 52px;
  border: 1px solid transparent;
  border-radius: var(--acu-radius-sm, 8px);
  overflow: hidden;
}

.ub-theme-tile__bar {
  position: absolute;
  top: 12px;
  left: 10px;
  width: 46%;
  height: 6px;
  border-radius: 999px;
  opacity: 0.75;
}

.ub-theme-tile__accent {
  position: absolute;
  right: 10px;
  bottom: 10px;
  width: 24px;
  height: 10px;
  border-radius: 999px;
}

.ub-theme-tile__name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--acu-font-size-body-lg, 13px);
  font-weight: 650;
}

.ub-theme-tile__meta {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.ub-theme-tile__delete {
  align-self: flex-start;
  height: 24px;
  padding: 0 8px;
}

.ub-kv {
  display: flex;
  flex-direction: column;
  gap: 0;
  margin: 0;
}

.ub-kv__row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 16px;
  padding: 9px 2px;
  border-bottom: 1px solid var(--acu-border, rgba(205, 217, 229, 0.07));
  min-width: 0;
}

.ub-kv__row:last-child {
  border-bottom: 0;
}

.ub-kv dt {
  flex: 0 0 auto;
  color: var(--acu-text-3, #8a949f);
  font-size: var(--acu-font-size-caption, 12px);
  font-weight: 600;
}

.ub-kv dd {
  min-width: 0;
  margin: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--acu-text-1, #e8ebf2);
  font-size: var(--acu-font-size-body, 12px);
  text-align: right;
}

.ub-kv dd.is-mono {
  font-family: var(--acu-font-mono, Consolas, Menlo, monospace);
}

.ub-profile-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 12px;
}

.ub-profile {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
  padding: 8px 10px;
  border: 1px solid var(--acu-border-2, #2c3342);
  border-radius: var(--acu-radius-sm, 8px);
  background: var(--acu-bg-0, #0f1218);
}

.ub-profile.is-active {
  border-color: var(--acu-accent, #7fd6ca);
}

.ub-profile__name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--acu-font-size-body, 12px);
  font-weight: 650;
}

.ub-profile__code {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--acu-text-3, #8a949f);
  font-family: var(--acu-font-mono, Consolas, Menlo, monospace);
  font-size: var(--acu-font-size-caption, 11px);
}

@media (max-width: 640px) {
  .ub-theme-grid {
    grid-template-columns: repeat(auto-fill, minmax(132px, 1fr));
  }

  .ub-basic__grid {
    grid-template-columns: 1fr;
  }

  .ub-kv__row {
    flex-direction: column;
    gap: 3px;
  }

  .ub-kv dd {
    text-align: left;
    max-width: 100%;
  }
}

@media (prefers-reduced-motion: reduce) {
  .ub-theme-tile {
    transition: none;
  }
}
</style>

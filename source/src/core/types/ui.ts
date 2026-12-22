/**
 * Unified UI contracts: persisted shell state (`localStorage['acu_v2_ui_state']`,
 * exact section keys/shapes), themes, navigation, toasts, and dialogs.
 * No Vue or runtime imports live here.
 */

export const UI_STATE_STORAGE_KEY = 'acu_v2_ui_state';
export const THEME_FILE_KIND = 'acu-v2-theme';
export const THEME_FILE_VERSION = 1 as const;

export type UiMode = 'basic' | 'advanced';
export type UiScale = '100' | '110' | '125';
export type UiStyle = 'default' | 'claude' | 'minimax' | 'astra';
export type ColorMode = 'light' | 'system' | 'dark';
export type ColorScheme = 'light' | 'dark';

export const UI_MODES = ['basic', 'advanced'] as const;
export const UI_SCALES = ['100', '110', '125'] as const;
export const UI_STYLES = ['default', 'claude', 'minimax', 'astra'] as const;
export const COLOR_MODES = ['light', 'system', 'dark'] as const;

export const BUILTIN_THEME_IDS = [
  'default-light',
  'default-dark',
  'creamy-minimal',
  'jirai-kei',
  'claude',
  'claude-night',
  'mist-blue',
  'midnight',
] as const;

export type BuiltinThemeId = (typeof BUILTIN_THEME_IDS)[number];
export type CustomThemeId = `custom:${string}`;
export type UiThemeId = BuiltinThemeId | CustomThemeId;
export type ThemeId = UiThemeId;

export interface ThemeTokens {
  bg0: string;
  bg1: string;
  bg2: string;
  sidebarBg: string;
  hoverOverlay: string;
  border: string;
  border2: string;
  text1: string;
  text2: string;
  text3: string;
  accent: string;
  accent2: string;
  onAccent: string;
  accentGlow: string;
  success: string;
  warning: string;
  danger: string;
  fontUi: string;
  fontMono: string;
  radiusLg: string;
  radiusMd: string;
  radiusSm: string;
  shadow: string;
}

export interface Theme {
  id: UiThemeId;
  name: string;
  colorScheme: ColorScheme;
  tokens: ThemeTokens;
}

/** Theme payload accepted by import files; `id` is optional and generated on import. */
export interface CustomThemeDefinition {
  id?: CustomThemeId;
  name: string;
  colorScheme: ColorScheme;
  tokens: ThemeTokens;
}

export interface CustomTheme extends CustomThemeDefinition {
  id: CustomThemeId;
}

export interface ThemeFile {
  kind: typeof THEME_FILE_KIND;
  version: typeof THEME_FILE_VERSION;
  theme: CustomThemeDefinition;
}

export interface HostStyleSkin {
  style: 'claude' | 'minimax' | 'astra';
  colorScheme: ColorScheme;
}

// ─── Persisted `acu_v2_ui_state` shape ──────────────────────────────────────

export interface PersistedRouterSection {
  activePageId: string;
}

export interface PersistedUiModeSection {
  mode?: UiMode;
}

export interface PersistedAppearanceSection {
  uiScale: UiScale;
  uiStyle: UiStyle;
  liquidGlass: boolean;
  railCollapsed: boolean;
  /** Legacy key name kept for persisted preference compatibility. */
  claudeColorMode: ColorMode;
  claudeStyleSuggested: boolean;
}

export interface PersistedThemeSection {
  activeId: UiThemeId;
  customThemes?: Theme[];
}

export interface PersistedDevOptionsSection {
  developerOptionsEnabled: boolean;
  plotAdvanced: boolean;
  warnLogEnabled: boolean;
  apiReconfirm: boolean;
}

/**
 * Root JSON stored at `localStorage['acu_v2_ui_state']`. Unknown top-level
 * sections must be preserved on write; no schema version key is added.
 */
export interface UiStatePersisted {
  router?: PersistedRouterSection;
  uiMode?: PersistedUiModeSection;
  appearance?: PersistedAppearanceSection;
  theme?: PersistedThemeSection;
  devOptions?: PersistedDevOptionsSection;
  [section: string]: unknown;
}

// ─── Navigation ─────────────────────────────────────────────────────────────

export const UI_PAGE_IDS = [
  'basic-config',
  'dashboard',
  'form-fill',
  'table',
  'templates',
  'plot',
  'agent',
  'api',
  'continuation',
  'vector-index',
  'optimization',
  'data-mgmt',
  'ai-support',
  'developer',
] as const;
export type UiPageId = (typeof UI_PAGE_IDS)[number];
export type PageId = UiPageId;

/** Persisted / old-route IDs accepted on read and normalized to a canonical page. */
export const LEGACY_UI_PAGE_IDS = [
  'decision-recall',
  'content-replace',
  'token-savings',
  'advanced-tools',
  'sql-console',
  'log-viewer',
] as const;
export type LegacyUiPageId = (typeof LEGACY_UI_PAGE_IDS)[number];
export type LegacyPageId = LegacyUiPageId;

export const UI_PAGE_GROUPS = ['overview', 'config', 'feature', 'tool', 'developer'] as const;
export type UiPageGroup = (typeof UI_PAGE_GROUPS)[number];
export type PageGroup = UiPageGroup;

export interface UiPageFocus {
  tab?: string;
  section?: string;
}
export type PageFocus = UiPageFocus;

export type FeatureGateKey =
  | 'content-replace'
  | 'token-savings'
  | 'plot'
  | 'continuation'
  | 'vector-index'
  | 'decision-recall'
  | 'plot-paused';

// ─── Toasts ─────────────────────────────────────────────────────────────────

export const TOAST_LEVELS = ['info', 'success', 'warning', 'error'] as const;
export type ToastLevel = (typeof TOAST_LEVELS)[number];
export type ToastKind = ToastLevel;

export interface ToastAction {
  label: string;
  onClick: () => void | Promise<void>;
  dismissOnClick?: boolean;
  variant?: 'default' | 'danger';
}

export interface ToastOptions {
  durationMs?: number;
  dismissible?: boolean;
  action?: ToastAction;
  /** Set false for chain/important results that bypass muted info/success toasts. */
  muteable?: boolean;
  maxItems?: number;
}

export interface ToastItem {
  id: string;
  kind: ToastLevel;
  text: string;
  createdAt: number;
  durationMs: number;
  dismissible: boolean;
  action?: ToastAction;
}

export interface UiToastPayload {
  kind: ToastLevel;
  text: string;
  action?: { label: string; onClick: () => void | Promise<void> };
}

// ─── Dialogs / modals ───────────────────────────────────────────────────────

export type DialogVariant = 'default' | 'primary' | 'danger';
export type DialogKind = 'confirm' | 'prompt' | 'choice' | 'multiselect';

export interface DialogAction {
  value: string;
  label: string;
  variant?: DialogVariant;
}

export interface DialogCheckboxOption {
  value: string;
  label: string;
  description?: string;
  defaultChecked?: boolean;
  disabled?: boolean;
}

export interface DialogBadge {
  label: string;
  variant?: 'neutral' | 'accent' | 'warning' | 'success' | 'danger';
}

export interface ConfirmOptions {
  title: string;
  message: string;
  dangerMessage?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  confirmVariant?: DialogVariant;
  /** Hard-blocks submit until the countdown reaches zero. */
  confirmCountdownSeconds?: number;
}
export type ConfirmDialogOptions = ConfirmOptions;

export interface PromptDialogOptions {
  title: string;
  message: string;
  label: string;
  defaultValue?: string;
  placeholder?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  confirmVariant?: DialogVariant;
  requireNonEmpty?: boolean;
}

export interface ChoiceDialogOptions<T extends string = string> {
  title: string;
  message: string;
  actions: Array<DialogAction & { value: T }>;
  cancelLabel?: string;
  badge?: DialogBadge;
}

export interface MultiSelectDialogOptions<T extends string = string> {
  title: string;
  message: string;
  options: Array<DialogCheckboxOption & { value: T }>;
  confirmLabel?: string;
  cancelLabel?: string;
  confirmVariant?: DialogVariant;
  badge?: DialogBadge;
  requireNonEmpty?: boolean;
}

/** Unified dialog outcome: `confirmed` is false on cancel; `value`/`values` hold prompt/choice/selection. */
export interface ConfirmResult {
  confirmed: boolean;
  value: string | null;
  values: string[];
}

export interface DialogRequest {
  id: string;
  kind: DialogKind;
  title: string;
  message: string;
  dangerMessage?: string;
  label?: string;
  initialValue?: string;
  placeholder?: string;
  cancelLabel?: string;
  confirmLabel?: string;
  confirmVariant?: DialogVariant;
  actions?: DialogAction[];
  checkboxOptions?: DialogCheckboxOption[];
  badge?: DialogBadge;
  requireNonEmpty?: boolean;
  confirmCountdownSeconds?: number;
  chatKey?: string;
  resolve: (value: string | boolean | string[] | null) => void;
}

export interface UiModalState {
  open: boolean;
  kind: DialogKind;
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  variant?: DialogVariant;
  inputValue?: string;
  checkedValues?: string[];
  confirmCountdownRemaining?: number;
  chatKey?: string;
}

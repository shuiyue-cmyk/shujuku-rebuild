/**
 * ui-bridge/constants.ts — Shared UI surface constants, defaults, and provider labels.
 *
 * Pure constants, types, and DOM attribute helper. Zero legacy imports, zero global mutable state.
 */

export const ACU_HOST_SURFACE_CLASS = 'acu-host-surface';
export const ACU_V2_STORAGE_KEY = 'acu_v2_ui_state';
export const ACU_INSTANCE_FLAG = '__ACU_STAR_DB_III_LOADED__';
export const TT_MOBILE_SURFACE_ATTR = 'data-tt-mobile-surface';

export const TT_MOBILE_SURFACE = {
  Backdrop: 'backdrop',
  FullscreenWindow: 'fullscreen-window',
  FreeWindow: 'free-window',
  ViewportHost: 'viewport-host',
  EdgeWindow: 'edge-window',
  None: 'none',
} as const;

export type TtMobileSurfaceKind =
  (typeof TT_MOBILE_SURFACE)[keyof typeof TT_MOBILE_SURFACE];

const VALID_TT_MOBILE_SURFACES: ReadonlySet<string> = new Set<string>(
  Object.values(TT_MOBILE_SURFACE),
);

/** Current (v3) checkpoint file format written by the checkpoint facades. */
export const TABLE_CHECKPOINT_FORMAT = 'udb_v3_checkpoint';
/** Legacy (pre-rewrite) checkpoint format still accepted on restore. */
export const LEGACY_TABLE_CHECKPOINT_FORMAT = 'acu-table-checkpoint';

export const DEFAULT_AUTO_UPDATE_FREQUENCY = 1;
export const DEFAULT_AUTO_UPDATE_THRESHOLD = 3;
export const DEFAULT_AUTO_UPDATE_TOKEN_THRESHOLD = 500;
export const DEFAULT_TABLE_FILL_MIN_RESPONSE_LENGTH = 500;

export type DecisionProvider = 'openrouter' | 'siliconflow';

export const DECISION_PROVIDER_LABELS: Readonly<Record<DecisionProvider, string>> = {
  openrouter: 'OpenRouter',
  siliconflow: '硅基流动（中国）',
};

export type DecisionRecallProvider = 'custom' | 'siliconflow' | 'openrouter' | 'aihubmix';

export const DECISION_RECALL_PROVIDER_LABELS: Readonly<Record<DecisionRecallProvider, string>> = {
  custom: '自定义',
  siliconflow: '硅基流动（中国）',
  openrouter: 'OpenRouter',
  aihubmix: 'AIHubMix',
};

export type SupportCustomApiFormat =
  | 'openai_compat'
  | 'openai_responses'
  | 'claude_messages'
  | 'gemini_interactions'
  | 'gemini_generate_content';

export interface SupportCustomApiFormatOption {
  readonly value: SupportCustomApiFormat;
  readonly label: string;
}

export const SUPPORT_CUSTOM_API_FORMAT_OPTIONS: readonly SupportCustomApiFormatOption[] = [
  { value: 'openai_compat', label: '兼容 OpenAI' },
  { value: 'openai_responses', label: '兼容 OpenAI Responses' },
  { value: 'claude_messages', label: '兼容 Claude Messages' },
  { value: 'gemini_interactions', label: '兼容 Gemini Interactions' },
  { value: 'gemini_generate_content', label: '兼容 Gemini generateContent' },
];

/**
 * Marks a root element with the TauriTavern mobile surface attribute.
 * Silently returns `false` when `root` is null or `surface` is invalid.
 */
export function applyTtMobileSurface(
  root: HTMLElement | null,
  surface: TtMobileSurfaceKind = TT_MOBILE_SURFACE.FullscreenWindow,
): boolean {
  if (!root || typeof root.setAttribute !== 'function') {
    return false;
  }
  if (!VALID_TT_MOBILE_SURFACES.has(surface)) {
    return false;
  }
  root.setAttribute(TT_MOBILE_SURFACE_ATTR, surface);
  return true;
}

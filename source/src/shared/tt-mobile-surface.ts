
export const TT_MOBILE_SURFACE_ATTR_ACU = 'data-tt-mobile-surface';

export const TT_MOBILE_SURFACE_ACU = {
  Backdrop: 'backdrop',
  FullscreenWindow: 'fullscreen-window',
  FreeWindow: 'free-window',
  ViewportHost: 'viewport-host',
  EdgeWindow: 'edge-window',
  None: 'none',
} as const;

export type TtMobileSurfaceKind_ACU =
  (typeof TT_MOBILE_SURFACE_ACU)[keyof typeof TT_MOBILE_SURFACE_ACU];

const VALID_SURFACES_ACU: ReadonlySet<string> = new Set(
  Object.values(TT_MOBILE_SURFACE_ACU),
);

export function applyTtMobileSurface_ACU(
  element: Element | null | undefined,
  surface: TtMobileSurfaceKind_ACU,
): boolean {
  if (!element) return false;
  if (!VALID_SURFACES_ACU.has(surface)) return false;
  element.setAttribute(TT_MOBILE_SURFACE_ATTR_ACU, surface);
  return true;
}

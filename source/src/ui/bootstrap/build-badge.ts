/**
 * Build watermark: a low-contrast stamp on the host page showing the loaded
 * build version + timestamp. Hidden until the database panel opens.
 */
import { BUILD_BADGE_ID, readBuildStamp, readBuildVersion } from '@core/constants';
import { getHostDocument } from './host-document';

export const BUILD_BADGE_ELEMENT_ID = BUILD_BADGE_ID;

export { readBuildStamp };

function formatBadgeText(): string {
  const version = readBuildVersion();
  const stamp = readBuildStamp();
  return version && version !== 'unknown' ? `UnbirthDB ${version}·${stamp}` : `UnbirthDB·${stamp}`;
}

export function installBuildBadge(): boolean {
  try {
    const doc = getHostDocument();
    if (!doc) return false;
    if (doc.getElementById(BUILD_BADGE_ELEMENT_ID)) return true;
    const badge = doc.createElement('div');
    badge.id = BUILD_BADGE_ELEMENT_ID;
    badge.textContent = formatBadgeText();
    badge.style.cssText =
      'position:fixed;bottom:calc(2px + env(safe-area-inset-bottom, 0px));right:calc(6px + env(safe-area-inset-right, 0px));z-index:2147483600;font-size:10px;line-height:1;opacity:0.55;pointer-events:none;color:#9a9a9a;mix-blend-mode:difference;user-select:none;font-family:monospace;display:none;';
    (doc.body || doc.documentElement).appendChild(badge);
    return true;
  } catch {
    return false;
  }
}

export function setBuildBadgeVisible(visible: boolean): void {
  try {
    const badge = getHostDocument()?.getElementById(BUILD_BADGE_ELEMENT_ID);
    if (badge) (badge as HTMLElement).style.display = visible ? '' : 'none';
  } catch {
    // Badge is diagnostic-only; never break UI open/close.
  }
}

/** Remove the badge node (tests / hot reload). */
export function removeBuildBadge(): void {
  try {
    getHostDocument()?.getElementById(BUILD_BADGE_ELEMENT_ID)?.remove();
  } catch {
    // ignore
  }
}

export const installGlobalBuildBadge = installBuildBadge;
export const setGlobalBuildBadgeVisible = setBuildBadgeVisible;

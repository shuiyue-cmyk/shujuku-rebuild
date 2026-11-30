
import {
  ACU_REQUIRED_TAURITAVERN_VERSION,
  isAcuTauriVersionOutdated,
  isAcuTauriRuntime,
  readAcuTauriVersion,
} from '../../shared/host-bridge';
import { readAcuBuildVersion_ACU } from '../../shared/build-info';
import { escapeHtml_ACU } from '../../shared/html-helpers';
import { logDebug_ACU } from '../../shared/utils';
import { SillyTavern_API_ACU } from '../../shared/host-api';
import { showToastr_ACU } from '../theme/toast';

let tauriVersionNotified_ACU = false;

export function buildAcuTauriVersionWarningHtml_ACU(
  currentVersion: string,
  requiredVersion: string = ACU_REQUIRED_TAURITAVERN_VERSION,
  extensionVersion: string = readAcuBuildVersion_ACU(),
): string {
  const current = escapeHtml_ACU(String(currentVersion || '未知'));
  const required = escapeHtml_ACU(String(requiredVersion || ''));
  const extension = escapeHtml_ACU(String(extensionVersion || '未知'));
  return [
    '<h3>建议升级 TauriTavern</h3>',
    `<p>宿主版本（TauriTavern）：<b>${current}</b>；扩展版本（UnbirthDB）：<b>${extension}</b>；本插件适配与验证的要求基线：<b>${required}</b>。</p>`,
    `<p>检测到宿主版本低于要求基线。TauriTavern 2.4.0 修复了两个会影响你的问题：一是扩展的确认框不弹出、被直接当作「确定」执行；二是 Android 上的证书安全漏洞（RUSTSEC-2026-0381，可能让连接 API 时的加密被冒充）。更早的版本还可能出现楼层识别偏差、填表或追平异常。</p>`,
    `<p>请把宿主升级到 <b>${required}</b> 或更高版本后重新加载页面（扩展不用动）。可在 TauriTavern 内检查更新，或从官方 Releases 下载：<br>github.com/Darkatse/TauriTavern/releases</p>`,
  ].join('');
}

function resolveAcuPopupApi_ACU(): { show: (html: string) => Promise<unknown> } | null {
  try {
    const w = (typeof window !== 'undefined' ? window : globalThis) as any;
    const ctx = w.SillyTavern?.getContext?.() ?? SillyTavern_API_ACU;
    const callGenericPopup = (ctx as any)?.callGenericPopup;
    const textType = (ctx as any)?.POPUP_TYPE?.TEXT;
    if (typeof callGenericPopup !== 'function' || textType === undefined) return null;
    return { show: (html: string) => callGenericPopup(html, textType, '') };
  } catch {
    return null;
  }
}

export async function notifyAcuTauriVersionIfOutdated_ACU(): Promise<boolean> {
  if (tauriVersionNotified_ACU) return false;
  if (!isAcuTauriRuntime()) return false;

  let version: string | null = null;
  try {
    version = await readAcuTauriVersion();
  } catch {
    version = null;
  }
  if (!isAcuTauriVersionOutdated(version)) {
    logDebug_ACU(`[版本闸门] TauriTavern 版本满足要求或读取不到（version=${version ?? 'unavailable'}），不提醒。`);
    return false;
  }

  tauriVersionNotified_ACU = true;
  const html = buildAcuTauriVersionWarningHtml_ACU(version as string);
  const popup = resolveAcuPopupApi_ACU();
  if (!popup) {
    showToastr_ACU('warning', `宿主 TauriTavern ${escapeHtml_ACU(String(version))} 低于要求 ${ACU_REQUIRED_TAURITAVERN_VERSION}（扩展 ${readAcuBuildVersion_ACU()} 不变，请升级宿主后重新加载）。`, '版本提醒');
    return true;
  }
  void popup.show(html);
  return true;
}

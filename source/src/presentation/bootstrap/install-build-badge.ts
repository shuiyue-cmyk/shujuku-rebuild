/**
 * 构建水印显示打包时注入的时间戳，用于确认设备加载的版本。
 * 仅在数据库面板打开时显示，避免遮挡聊天发送键。
 */
export const BUILD_BADGE_ELEMENT_ID_ACU = 'acu-build-stamp-badge';

export function readBuildStamp_ACU(): string {
    try {
        const stamp = (globalThis as any).__ACU_BUILD_STAMP__;
        return typeof stamp === 'string' && stamp ? stamp : 'dev';
    } catch {
        return 'dev';
    }
}

export function installGlobalBuildBadge_ACU(): boolean {
    try {
        const doc = (globalThis as any).document;
        if (!doc) return false;
        if (doc.getElementById(BUILD_BADGE_ELEMENT_ID_ACU)) return true;
        const badge = doc.createElement('div');
        badge.id = BUILD_BADGE_ELEMENT_ID_ACU;
        badge.textContent = `UnbirthDB·${readBuildStamp_ACU()}`;
        badge.style.cssText = 'position:fixed;bottom:calc(2px + env(safe-area-inset-bottom, 0px));right:calc(6px + env(safe-area-inset-right, 0px));z-index:2147483600;font-size:10px;line-height:1;opacity:0.55;pointer-events:none;color:#9a9a9a;mix-blend-mode:difference;user-select:none;font-family:monospace;display:none;';
        (doc.body || doc.documentElement).appendChild(badge);
        return true;
    } catch {
        return false;
    }
}

/** 数据库界面打开时显示水印，关闭时隐藏；水印未安装时什么都不做。 */
export function setGlobalBuildBadgeVisible_ACU(visible: boolean): void {
    try {
        const badge = (globalThis as any).document?.getElementById(BUILD_BADGE_ELEMENT_ID_ACU);
        if (badge) badge.style.display = visible ? '' : 'none';
    } catch {
        // 水印只是诊断辅助，失败不影响界面开关
    }
}

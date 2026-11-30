
export const ACU_INSTANCE_FLAG = '__ACU_STAR_DB_III_LOADED__';

export function getHostWindow(): Window {
    if (typeof window === 'undefined') {
        return globalThis as any as Window;
    }
    return window;
}

export function checkAndMarkInstance(): boolean {
    const hostWin = getHostWindow() as any;
    if (hostWin[ACU_INSTANCE_FLAG]) {
        if (!isPreviousInstanceDomRootAlive()) {
            console.warn('[UnbirthDB] 检测到历史实例标记，但其 UI 根节点(#acu-app-v2)已不在文档中，判定旧实例已卸载，允许本实例接管。');
            hostWin[ACU_INSTANCE_FLAG] = true;
            return false;
        }
        console.warn('[UnbirthDB] 检测到另一个实例已在运行，跳过初始化。请勿重复安装本插件。');
        return true;
    }
    hostWin[ACU_INSTANCE_FLAG] = true;
    return false;
}

function isPreviousInstanceDomRootAlive(): boolean {
    try {
        const doc = (getHostWindow() as any)?.document;
        if (!doc) return true;
        return !!doc.getElementById('acu-app-v2');
    } catch (e) {
        return true;
    }
}

export function releaseInstanceMark(): void {
    const hostWin = getHostWindow() as any;
    try {
        delete hostWin[ACU_INSTANCE_FLAG];
    } catch (e) {
        hostWin[ACU_INSTANCE_FLAG] = false;
    }
}

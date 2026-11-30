import { topLevelWindow_ACU } from './env';

export interface UiToastAction_ACU {
    label: string;
    onClick: () => void | Promise<void>;
}

export interface UiToastPayload_ACU {
    kind: 'info' | 'success' | 'warning' | 'error';
    text: string;
    action?: UiToastAction_ACU;
}

export interface UiSurfaceHandlers_ACU {
    openSettings: () => Promise<boolean>;
    openVisualizer: () => Promise<boolean>;
    refreshVisualizer: () => Promise<void>;
    isVisualizerActive?: () => boolean;
    showToast?: (payload: UiToastPayload_ACU) => void;
}

let registeredUiSurface_ACU: UiSurfaceHandlers_ACU | null = null;
let hostToastRenderer_ACU: ((payload: UiToastPayload_ACU) => void) | null = null;

export function registerHostToastRenderer_ACU(renderer: (payload: UiToastPayload_ACU) => void): void {
    hostToastRenderer_ACU = renderer;
}

export function showHostToast_ACU(payload: UiToastPayload_ACU): boolean {
    try {
        if (hostToastRenderer_ACU) {
            hostToastRenderer_ACU(payload);
            return true;
        }
    } catch (_) {
    }
    try {
        const toastr = (topLevelWindow_ACU as any)?.toastr;
        if (toastr && typeof toastr[payload.kind] === 'function') {
            toastr[payload.kind](payload.text, undefined, payload.action
                ? { onclick: () => { void payload.action!.onClick(); } }
                : undefined);
            return true;
        }
    } catch (_) {
    }
    return false;
}

export function registerUiSurface_ACU(handlers: UiSurfaceHandlers_ACU): void {
    registeredUiSurface_ACU = handlers;
}

export function getUiSurface_ACU(): UiSurfaceHandlers_ACU | null {
    return registeredUiSurface_ACU;
}

export function showUiSurfaceToast_ACU(payload: UiToastPayload_ACU): void {
    try {
        const handler = registeredUiSurface_ACU?.showToast;
        if (handler) {
            handler(payload);
            return;
        }
    } catch (_) {
    }
    showHostToast_ACU(payload);
}

export function resetUiSurfaceRegistryForTests_ACU(): void {
    registeredUiSurface_ACU = null;
    hostToastRenderer_ACU = null;
}

import { jQuery_API_ACU, SillyTavern_API_ACU } from './host-api';

export function getSendTextareaValue_ACU(): string {
    try {
        return String(jQuery_API_ACU?.('#send_textarea').val() || '');
    } catch {
        return '';
    }
}

export function setSendTextareaValue_ACU(text: string): boolean {
    try {
        const $textarea = jQuery_API_ACU?.('#send_textarea');
        if (!$textarea || $textarea.length === 0 || typeof $textarea.val !== 'function' || typeof $textarea.trigger !== 'function') return false;
        $textarea?.val(text);
        notifySendTextareaInput_ACU($textarea);
        return true;
    } catch {
        return false;
    }
}

function notifySendTextareaInput_ACU($textarea: JQuery<HTMLElement>): void {
    const el = $textarea[0];
    if (el && typeof el.dispatchEvent === 'function') {
        const EventCtor = el.ownerDocument?.defaultView?.Event ?? Event;
        el.dispatchEvent(new EventCtor('input', { bubbles: true }));
        return;
    }
    $textarea.trigger('input');
}

export function clickSendButton_ACU(): boolean {
    try {
        const $button = jQuery_API_ACU?.('#send_but');
        if (!$button || $button.length === 0 || typeof $button.click !== 'function') return false;
        $button.click();
        return true;
    } catch {
        return false;
    }
}

export function clickRegenerateButton_ACU(): boolean {
    try {
        const $button = jQuery_API_ACU?.('#option_regenerate');
        if ($button && typeof $button.length === 'number' && $button.length > 0 && typeof $button.trigger === 'function') {
            $button.trigger('click');
            return true;
        }
    } catch {  }
    return triggerHostGenerate_ACU('regenerate');
}

export function triggerHostGenerate_ACU(type: 'regenerate' | 'normal'): boolean {
    try {
        const fromApi = (SillyTavern_API_ACU as { generate?: unknown } | undefined)?.generate;
        const fromWindow = (globalThis as { Generate?: unknown }).Generate;
        const generate = typeof fromApi === 'function' ? fromApi : typeof fromWindow === 'function' ? fromWindow : null;
        if (!generate) return false;
        void generate.call(typeof fromApi === 'function' ? SillyTavern_API_ACU : globalThis, type);
        return true;
    } catch {
        return false;
    }
}

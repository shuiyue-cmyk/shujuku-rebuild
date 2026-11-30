import { ACU_HOST_SURFACE_CLASS_ACU, SCRIPT_ID_PREFIX_ACU } from '../../shared/constants';
import { topLevelWindow_ACU } from '../../shared/env';
import { escapeHtml_ACU } from '../../shared/html-helpers';
import {
  ensureHostDialogStylesInjected_ACU,
  renderHostDialogButton_ACU,
  renderHostDialogHead_ACU,
} from './host-dialog';

export interface CustomConfirmOptions {
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: 'default' | 'danger';
}

function getTargetDoc(): Document {
  return (topLevelWindow_ACU || window).document;
}

let pendingConfirmResolve_ACU: ((result: boolean) => void) | null = null;

export function showCustomConfirm_ACU(
  title: string,
  message: string,
  options: CustomConfirmOptions = {},
): Promise<boolean> {
  const {
    confirmLabel = '确定',
    cancelLabel = '取消',
    tone = 'default',
  } = options;
  const danger = tone === 'danger';

  const targetDoc = getTargetDoc();

  const supersededResolve = pendingConfirmResolve_ACU;
  pendingConfirmResolve_ACU = null;
  supersededResolve?.(false);
  removeExistingConfirm();
  ensureHostDialogStylesInjected_ACU();

  const confirmId = `${SCRIPT_ID_PREFIX_ACU}-custom-confirm`;

  const safeMessage = escapeHtml_ACU(message).replace(/\n/g, '<br>');

  const html = `
    <div class="acu-hd-layer ${ACU_HOST_SURFACE_CLASS_ACU}" id="${confirmId}-overlay" data-tt-mobile-surface="backdrop">
      <div class="acu-hd-dialog" id="${confirmId}" data-tt-mobile-surface="free-window" role="alertdialog" aria-modal="true">
        ${renderHostDialogHead_ACU(title, { danger })}
        <div class="acu-hd-message">${safeMessage}</div>
        <div class="acu-hd-actions">
          ${renderHostDialogButton_ACU({ id: `${confirmId}-cancel`, label: cancelLabel, variant: 'ghost' })}
          ${renderHostDialogButton_ACU({ id: `${confirmId}-ok`, label: confirmLabel, variant: danger ? 'danger' : 'primary' })}
        </div>
      </div>
    </div>
  `;

  targetDoc.body.insertAdjacentHTML('beforeend', html);

  const $ok = targetDoc.getElementById(`${confirmId}-ok`);
  const $cancel = targetDoc.getElementById(`${confirmId}-cancel`);
  const $overlay = targetDoc.getElementById(`${confirmId}-overlay`);

  return new Promise<boolean>((resolve) => {
    let settled = false;
    const settle = (result: boolean) => {
      if (settled) return;
      settled = true;
      if (pendingConfirmResolve_ACU === settle) pendingConfirmResolve_ACU = null;
      resolve(result);
    };
    pendingConfirmResolve_ACU = settle;
    const cleanup = (result: boolean) => {
      removeExistingConfirm();
      settle(result);
    };

    $ok?.addEventListener('click', () => cleanup(true));
    $cancel?.addEventListener('click', () => cleanup(false));
    $overlay?.addEventListener('click', (e) => {
      if (e.target === $overlay) cleanup(false);
    });
  });
}

function removeExistingConfirm(): void {
  const confirmId = `${SCRIPT_ID_PREFIX_ACU}-custom-confirm`;
  const targetDoc = getTargetDoc();
  const existing = targetDoc.getElementById(`${confirmId}-overlay`);
  if (existing) existing.remove();
}

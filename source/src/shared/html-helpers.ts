
export function escapeHtml_ACU(unsafe: string): string {
  if (typeof unsafe !== 'string' || !unsafe) return '';
  return unsafe
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}


export function renderOption_ACU(value: string, text: string, selected = false): string {
  return `<option value="${escapeHtml_ACU(value)}"${selected ? ' selected' : ''}>${escapeHtml_ACU(text)}</option>`;
}

export function renderToastActionButton_ACU(id: string, label: string): string {
  return `<button id="${escapeHtml_ACU(id)}" class="acu-toast-action" type="button">${escapeHtml_ACU(label)}</button>`;
}

export function renderStopButton_ACU(id: string, label: string): string {
  return renderToastActionButton_ACU(id, label);
}

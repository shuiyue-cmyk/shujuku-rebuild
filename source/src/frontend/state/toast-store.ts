import { defineStore } from 'pinia';

export type FrontendToastKind = 'info' | 'success' | 'warning' | 'error';

export interface FrontendToastAction {
  label: string;
  variant?: 'default' | 'danger';
  dismissOnClick?: boolean;
  onClick: () => void | Promise<void>;
}

export interface FrontendToastItem {
  id: string;
  kind: FrontendToastKind;
  text: string;
  durationMs: number;
  dismissible: boolean;
  action?: FrontendToastAction;
}

let seq = 0;
const timers = new Map<string, ReturnType<typeof setTimeout>>();

function clearTimer(id: string): void {
  const timer = timers.get(id);
  if (timer) {
    clearTimeout(timer);
    timers.delete(id);
  }
}

export const useFrontendToastStore = defineStore('acu-frontend-toast', {
  state: () => ({
    items: [] as FrontendToastItem[],
  }),
  actions: {
    notify(
      kind: FrontendToastKind,
      text: string,
      opts: { durationMs?: number; dismissible?: boolean; action?: FrontendToastAction } = {},
    ): string {
      const id = `ft-${++seq}`;
      const durationMs = opts.durationMs ?? (kind === 'error' ? 7000 : 4200);
      const item: FrontendToastItem = {
        id,
        kind,
        text,
        durationMs,
        dismissible: opts.dismissible ?? true,
        action: opts.action,
      };
      this.items.push(item);
      if (this.items.length > 5) {
        const dropped = this.items.shift();
        if (dropped) clearTimer(dropped.id);
      }
      if (durationMs > 0) {
        timers.set(id, setTimeout(() => this.dismiss(id), durationMs));
      }
      return id;
    },
    update(
      id: string,
      kind: FrontendToastKind,
      text: string,
      opts: { durationMs?: number; dismissible?: boolean; action?: FrontendToastAction } = {},
    ): boolean {
      const item = this.items.find(i => i.id === id);
      if (!item) return false;
      clearTimer(id);
      item.kind = kind;
      item.text = text;
      item.durationMs = opts.durationMs ?? (kind === 'error' ? 7000 : 4200);
      item.dismissible = opts.dismissible ?? true;
      item.action = opts.action;
      if (item.durationMs > 0) {
        timers.set(id, setTimeout(() => this.dismiss(id), item.durationMs));
      }
      return true;
    },
    dismiss(id: string): void {
      clearTimer(id);
      const idx = this.items.findIndex(i => i.id === id);
      if (idx >= 0) this.items.splice(idx, 1);
    },
    clearAll(): void {
      for (const id of timers.keys()) clearTimer(id);
      this.items = [];
    },
  },
});

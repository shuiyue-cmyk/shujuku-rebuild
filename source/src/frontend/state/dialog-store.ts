import { defineStore } from 'pinia';

export interface FrontendConfirmOptions {
  title: string;
  message: string;
  dangerNote?: string;
  scopeSummary?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  confirmVariant?: 'primary' | 'danger';
}

interface PendingConfirm extends FrontendConfirmOptions {
  resolve: (accepted: boolean) => void;
}

export const useFrontendDialogStore = defineStore('acu-frontend-dialog', {
  state: () => ({
    current: null as PendingConfirm | null,
  }),
  actions: {
    confirm(options: FrontendConfirmOptions): Promise<boolean> {
      if (this.current) {
        this.current.resolve(false);
        this.current = null;
      }
      return new Promise<boolean>((resolve) => {
        this.current = {
          confirmLabel: '确认',
          cancelLabel: '取消',
          confirmVariant: 'primary',
          ...options,
          resolve,
        };
      });
    },
    accept(): void {
      const pending = this.current;
      this.current = null;
      pending?.resolve(true);
    },
    cancel(): void {
      const pending = this.current;
      this.current = null;
      pending?.resolve(false);
    },
  },
});

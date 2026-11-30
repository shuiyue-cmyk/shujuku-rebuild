import { defineStore } from 'pinia';

export const useRootShellStore = defineStore('acu-v2-root-shell', {
  state: () => ({
    isOpen: false,
    openRefreshTick: 0,
    scrollResetTick: 0,
  }),
  actions: {
    setOpen(open: boolean) {
      this.isOpen = open;
    },
    requestOpenRefresh() {
      this.openRefreshTick += 1;
    },
    requestScrollReset() {
      this.scrollResetTick += 1;
    },
  },
});

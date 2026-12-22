import { defineStore } from "pinia";
import { acuClearInterval, acuSetInterval, type AcuTimerHandle } from "../bootstrap/host-env";
import { currentChatFileIdentifier_ACU } from "../../services/ui-bridge/runtime-settings-bridge";

export type AcuDialogVariant = "default" | "primary" | "danger";
export type AcuDialogKind = "confirm" | "prompt" | "choice" | "multiselect";

export interface AcuDialogAction {
  value: string;
  label: string;
  variant?: AcuDialogVariant;
}

export interface AcuDialogCheckboxOption {
  value: string;
  label: string;
  description?: string;
  defaultChecked?: boolean;
  disabled?: boolean;
}

export interface AcuDialogRequest {
  id: string;
  kind: AcuDialogKind;
  title: string;
  message: string;
  dangerMessage?: string;
  label?: string;
  initialValue?: string;
  placeholder?: string;
  cancelLabel?: string;
  confirmLabel?: string;
  confirmVariant?: AcuDialogVariant;
  actions?: AcuDialogAction[];
  checkboxOptions?: AcuDialogCheckboxOption[];
  badge?: {
    label: string;
    variant?: "neutral" | "accent" | "warning" | "success" | "danger";
  };
  requireNonEmpty?: boolean;
  /** 确认按钮倒计时秒数：激活后倒数归零前 submitActive 被硬性拒绝，取消不受影响。 */
  confirmCountdownSeconds?: number;
  /** 弹出时的聊天（enqueue 自动填写）：切到别的聊天后该弹窗按取消处理。 */
  chatKey?: string;
  resolve: (value: string | boolean | string[] | null) => void;
}

export interface ConfirmDialogOptions {
    title: string;
    message: string;
    dangerMessage?: string;
    confirmLabel?: string;
    cancelLabel?: string;
    confirmVariant?: AcuDialogVariant;
    confirmCountdownSeconds?: number;
}

export interface PromptDialogOptions {
  title: string;
  message: string;
  label: string;
  defaultValue?: string;
  placeholder?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  confirmVariant?: AcuDialogVariant;
  requireNonEmpty?: boolean;
}

export interface ChoiceDialogOptions<T extends string> {
  title: string;
  message: string;
  actions: Array<AcuDialogAction & { value: T }>;
  cancelLabel?: string;
  badge?: AcuDialogRequest["badge"];
}

export interface MultiSelectDialogOptions<T extends string> {
  title: string;
  message: string;
  options: Array<AcuDialogCheckboxOption & { value: T }>;
  confirmLabel?: string;
  cancelLabel?: string;
  confirmVariant?: AcuDialogVariant;
  badge?: AcuDialogRequest["badge"];
  requireNonEmpty?: boolean;
}

let nextDialogId = 1;

function makeDialogId(): string {
  return `dialog-${nextDialogId++}`;
}

// 倒计时定时器放模块级：store state 只存剩余秒数（可序列化），句柄不进 state。
let confirmCountdownTimer: AcuTimerHandle | null = null;

function clearConfirmCountdownTimer(): void {
  if (confirmCountdownTimer !== null) {
    acuClearInterval(confirmCountdownTimer);
    confirmCountdownTimer = null;
  }
}

export const useDialogStore = defineStore("acu-v2-dialog", {
  state: () => ({
    active: null as AcuDialogRequest | null,
    queue: [] as AcuDialogRequest[],
    inputValue: "",
    checkedValues: {} as Record<string, boolean>,
    confirmCountdownRemaining: 0,
  }),
  getters: {
    confirmDisabled(state): boolean {
      if (state.confirmCountdownRemaining > 0) return true;
      if (state.active?.kind === "prompt") {
        if (state.active.requireNonEmpty === false) return false;
        return !String(state.inputValue || "").trim();
      }
      if (state.active?.kind === "multiselect") {
        if (state.active.requireNonEmpty === false) return false;
        return !Object.values(state.checkedValues).some(Boolean);
      }
      return false;
    },
  },
  actions: {
    confirm(options: ConfirmDialogOptions): Promise<boolean> {
      return this.enqueue({
        id: makeDialogId(),
        kind: "confirm",
        title: options.title,
        message: options.message,
        dangerMessage: options.dangerMessage,
        confirmLabel: options.confirmLabel || "确认",
        cancelLabel: options.cancelLabel || "取消",
        confirmVariant: options.confirmVariant || "primary",
        requireNonEmpty: false,
        confirmCountdownSeconds: options.confirmCountdownSeconds,
        resolve: () => {},
      }).then((value) => value === true);
    },
    prompt(options: PromptDialogOptions): Promise<string | null> {
      return this.enqueue({
        id: makeDialogId(),
        kind: "prompt",
        title: options.title,
        message: options.message,
        label: options.label,
        initialValue: String(options.defaultValue || ""),
        placeholder: options.placeholder,
        confirmLabel: options.confirmLabel || "确认",
        cancelLabel: options.cancelLabel || "取消",
        confirmVariant: options.confirmVariant || "primary",
        requireNonEmpty: options.requireNonEmpty !== false,
        resolve: () => {},
      }).then((value) => (typeof value === "string" ? value : null));
    },
    choose<T extends string>(options: ChoiceDialogOptions<T>): Promise<T | null> {
      return this.enqueue({
        id: makeDialogId(),
        kind: "choice",
        title: options.title,
        message: options.message,
        actions: options.actions,
        cancelLabel: options.cancelLabel || "取消",
        badge: options.badge,
        requireNonEmpty: false,
        resolve: () => {},
      }).then((value) => (typeof value === "string" ? (value as T) : null));
    },
    selectMany<T extends string>(options: MultiSelectDialogOptions<T>): Promise<T[] | null> {
      return this.enqueue({
        id: makeDialogId(),
        kind: "multiselect",
        title: options.title,
        message: options.message,
        checkboxOptions: options.options,
        confirmLabel: options.confirmLabel || "确认",
        cancelLabel: options.cancelLabel || "取消",
        confirmVariant: options.confirmVariant || "primary",
        badge: options.badge,
        requireNonEmpty: options.requireNonEmpty !== false,
        resolve: () => {},
      }).then((value) => (Array.isArray(value) ? (value as T[]) : null));
    },
    setCheckedValue(value: string, checked: boolean): void {
      this.checkedValues = {
        ...this.checkedValues,
        [value]: checked,
      };
    },
    /**
     * 切到其他聊天时，把属于旧聊天的当前与排队弹窗全部按取消处理。
     * 弹窗内容（删除范围、恢复目标、模板覆盖……）都是针对弹出时的聊天写的，
     * 在新聊天上点确认会把危险操作落到用户从未确认过的聊天。
     */
    cancelForChatChange(nextChatKey: string): void {
      const stale = (dialog: AcuDialogRequest) => String(dialog.chatKey ?? "") !== String(nextChatKey ?? "");
      const cancelValue = (dialog: AcuDialogRequest) => (dialog.kind === "confirm" ? false : null);
      const staleQueued = this.queue.filter(stale);
      this.queue = this.queue.filter(dialog => !stale(dialog));
      for (const dialog of staleQueued) dialog.resolve(cancelValue(dialog));
      if (this.active && stale(this.active)) this.cancelActive();
    },
    cancelActive(): void {
      const dialog = this.active;
      this.active = null;
      this.inputValue = "";
      this.checkedValues = {};
      dialog?.resolve(dialog.kind === "confirm" ? false : null);
      this.activateNext();
    },
    submitActive(value?: string): void {
      const dialog = this.active;
      if (!dialog) return;
      // 倒计时未归零时硬性拒绝提交（UI 禁用只是表现层，这里是真正的 guard）。
      if (this.confirmCountdownRemaining > 0) return;
      if (dialog.kind === "prompt") {
        const next = String(this.inputValue || "").trim();
        if (dialog.requireNonEmpty !== false && !next) return;
        this.active = null;
        this.inputValue = "";
        this.checkedValues = {};
        dialog.resolve(next);
        this.activateNext();
        return;
      }
      if (dialog.kind === "confirm") {
        this.active = null;
        this.inputValue = "";
        this.checkedValues = {};
        dialog.resolve(true);
        this.activateNext();
        return;
      }
      if (dialog.kind === "multiselect") {
        const selected = (dialog.checkboxOptions || [])
          .filter(option => this.checkedValues[option.value] === true)
          .map(option => option.value);
        if (dialog.requireNonEmpty !== false && selected.length === 0) return;
        this.active = null;
        this.inputValue = "";
        this.checkedValues = {};
        dialog.resolve(selected);
        this.activateNext();
        return;
      }
      this.active = null;
      this.inputValue = "";
      this.checkedValues = {};
      dialog.resolve(value ?? null);
      this.activateNext();
    },
    __resetForTests(): void {
      if (this.active) this.active.resolve(null);
      for (const dialog of this.queue) dialog.resolve(null);
      this.active = null;
      this.queue = [];
      this.inputValue = "";
      this.checkedValues = {};
      clearConfirmCountdownTimer();
      this.confirmCountdownRemaining = 0;
    },
    enqueue(request: AcuDialogRequest): Promise<string | boolean | string[] | null> {
      return new Promise((resolve) => {
        const next = { ...request, chatKey: String(currentChatFileIdentifier_ACU || ""), resolve };
        if (this.active) this.queue.push(next);
        else this.activateRequest(next);
      });
    },
    activateNext(): void {
      this.activateRequest(this.queue.shift() || null);
    },
    activateRequest(request: AcuDialogRequest | null): void {
      this.active = request;
      this.inputValue = request?.kind === "prompt" ? String(request.initialValue || "") : "";
      if (request?.kind === "multiselect") {
        this.checkedValues = Object.fromEntries(
          (request.checkboxOptions || []).map(option => [option.value, option.defaultChecked === true]),
        );
      } else {
        this.checkedValues = {};
      }
      clearConfirmCountdownTimer();
      const countdown = Math.max(0, Math.floor(request?.confirmCountdownSeconds || 0));
      this.confirmCountdownRemaining = countdown;
      if (countdown > 0) {
        confirmCountdownTimer = acuSetInterval(() => {
          if (this.confirmCountdownRemaining > 1) {
            this.confirmCountdownRemaining -= 1;
            return;
          }
          this.confirmCountdownRemaining = 0;
          clearConfirmCountdownTimer();
        }, 1000);
      }
    },
  },
});

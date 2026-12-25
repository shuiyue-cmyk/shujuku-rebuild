/**
 * dev-options-store — 仪表盘"启用开发者选项"总开关 + 各开发者 gated 字段的共享 store
 *
 * 新 UI 自有持久化（acu_v2_ui_state.devOptions），并在 ui-bridge 绑定时同步至
 * settings 的 `devOptions` 分节，物理隔离于旧 settings_ACU。
 */
import { defineStore } from 'pinia';
import {
  getUiBridge,
  getUiLogBuffer,
  readSectionFromSettings,
  writeSectionToSettings,
} from '../../ui-bridge';
import { readSection, writeSection } from './persistence';

const SECTION_KEY = 'devOptions';

export interface DevOptionsState {
  /** 总开关：仅控制 sidebar 是否显示"开发者"一级页（plan §D24）。 */
  developerOptionsEnabled: boolean;
  /** 编辑剧情推进预设抽屉中的"匹配替换"字段是否显示。与 developerOptionsEnabled 相互独立。 */
  plotAdvanced: boolean;
  /** WARN 日志是否输出并写入运行日志。默认关闭。 */
  warnLogEnabled: boolean;
  /** API 二次确认：预设变更后他处是否标黄。默认打开；缺省视为打开。 */
  apiReconfirm: boolean;
}

interface PersistedShape {
  developerOptionsEnabled?: unknown;
  plotAdvanced?: unknown;
  warnLogEnabled?: unknown;
  apiReconfirm?: unknown;
}

function applyWarnLogEnabled(enabled: boolean): void {
  // vnext UiLogBuffer always captures warn/error; toggling this mirrors debug/verbose interest
  // only when explicitly turned on without shutting down an already-active debug session.
  const buffer = getUiLogBuffer();
  if (enabled && !buffer.isDebugEnabled()) {
    // Keep buffer warn capture enabled (already unconditional in UiLogBuffer).
    return;
  }
}

function loadFromStorage(): DevOptionsState {
  const fromLocal = readSection<PersistedShape>(SECTION_KEY);
  const fromSettings = getUiBridge()
    ? readSectionFromSettings<PersistedShape | undefined>(SECTION_KEY, undefined)
    : undefined;
  const raw = fromLocal ?? fromSettings ?? {};
  return {
    developerOptionsEnabled: raw.developerOptionsEnabled === true,
    plotAdvanced: raw.plotAdvanced === true,
    warnLogEnabled: raw.warnLogEnabled === true,
    apiReconfirm: raw.apiReconfirm !== false,
  };
}

function persist(state: DevOptionsState): void {
  const snapshot: DevOptionsState = {
    developerOptionsEnabled: state.developerOptionsEnabled,
    plotAdvanced: state.plotAdvanced,
    warnLogEnabled: state.warnLogEnabled,
    apiReconfirm: state.apiReconfirm,
  };
  writeSection(SECTION_KEY, snapshot);
  if (getUiBridge()) {
    void writeSectionToSettings<DevOptionsState>(SECTION_KEY, () => snapshot, snapshot);
  }
}

export const useDevOptionsStore = defineStore('acu-v2-dev-options', {
  state: (): DevOptionsState => {
    const state = loadFromStorage();
    applyWarnLogEnabled(state.warnLogEnabled);
    return state;
  },
  actions: {
    setDeveloperOptionsEnabled(enabled: boolean): void {
      this.developerOptionsEnabled = !!enabled;
      persist(this.$state);
    },
    setPlotAdvanced(enabled: boolean): void {
      this.plotAdvanced = !!enabled;
      persist(this.$state);
    },
    setWarnLogEnabled(enabled: boolean): void {
      this.warnLogEnabled = !!enabled;
      applyWarnLogEnabled(this.warnLogEnabled);
      persist(this.$state);
    },
    setApiReconfirm(enabled: boolean): void {
      this.apiReconfirm = !!enabled;
      persist(this.$state);
    },
    refresh(): void {
      const next = loadFromStorage();
      this.developerOptionsEnabled = next.developerOptionsEnabled;
      this.plotAdvanced = next.plotAdvanced;
      this.warnLogEnabled = next.warnLogEnabled;
      this.apiReconfirm = next.apiReconfirm;
      applyWarnLogEnabled(this.warnLogEnabled);
    },
  },
});

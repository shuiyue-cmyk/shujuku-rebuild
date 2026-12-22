/**
 * useFormFillWorldbookConfig — 填表"附加世界书条目"来源（Component B，§4.2）
 *
 * 操作 worldbookConfig.source / worldbookConfig.manualSelection。
 * 决定填表 AI 提示词附带的条目从哪本书来。
 *   - source='character'：跟随角色卡的所有世界书（primary + additional）
 *   - source='manual'：手动指定多本世界书（manualSelection）
 *
 * 与 useFormFillInjectionTarget（写入侧）相互独立。
 * 决策召回页的「附加世界书条目」复用这一套，只是换成它自己那份配置（getConfig）。
 */
import { computed, ref } from 'vue';
import { getCurrentWorldbookConfig_ACU } from '../../services/ui-bridge/runtime-settings-bridge';
import { saveSettings_ACU } from '../../services/ui-bridge/runtime-settings-bridge';
import { getCharLorebooks_ACU, getActiveWorldbookNamesForFill_ACU } from '../../services/ui-bridge/worldbook-bridge';

export type FormFillWorldbookSource = 'character' | 'manual' | 'active';

function normalizeSelection(names: unknown): string[] {
  if (!Array.isArray(names)) return [];
  const result: string[] = [];
  for (const name of names) {
    const trimmed = String(name || '').trim();
    if (trimmed && !result.includes(trimmed)) result.push(trimmed);
  }
  return result;
}

/** 来源与手动选择所在的配置对象（原地读写后保存设置）。 */
export type WorldbookSourceConfigReader = () => Record<string, any>;

export function useFormFillWorldbookConfig(getConfig: WorldbookSourceConfigReader = getCurrentWorldbookConfig_ACU) {
  const source = ref<FormFillWorldbookSource>('character');
  const manualSelection = ref<string[]>([]);
  const manualBook = computed<string>(() => manualSelection.value[0] || '');

  function refreshFromSettings(): void {
    const cfg = getConfig();
    source.value = cfg.source === 'manual' ? 'manual' : (cfg.source === 'active' ? 'active' : 'character');
    cfg.manualSelection = normalizeSelection(cfg.manualSelection);
    manualSelection.value = [...cfg.manualSelection];
  }

  function setSource(next: FormFillWorldbookSource): void {
    const cfg = getConfig();
    cfg.source = next;
    source.value = next;
    saveSettings_ACU();
  }

  function setManualSelection(names: string[]): void {
    const cfg = getConfig();
    const next = normalizeSelection(names);
    cfg.source = 'manual';
    cfg.manualSelection = next;
    source.value = 'manual';
    manualSelection.value = [...next];
    saveSettings_ACU();
  }

  function toggleManualBook(name: string, checked: boolean): void {
    const trimmed = String(name || '').trim();
    if (!trimmed) return;
    const current = normalizeSelection(manualSelection.value);
    const next = checked
      ? (current.includes(trimmed) ? current : [...current, trimmed])
      : current.filter(item => item !== trimmed);
    setManualSelection(next);
  }

  async function resolveBookNames(): Promise<string[]> {
    const cfg = getConfig();
    if (cfg.source === 'manual') {
      return normalizeSelection(cfg.manualSelection);
    }
    if (cfg.source === 'active') {
      // 正文接收：激活全局书 + 角色卡绑定书（agent 绿灯书由运行时按 options.agentGreenlights 并入）
      try {
        return await getActiveWorldbookNamesForFill_ACU();
      } catch { /* empty */ }
      return [];
    }
    const names: string[] = [];
    try {
      const charLorebooks = await getCharLorebooks_ACU({ type: 'all' });
      if (charLorebooks.primary) names.push(charLorebooks.primary);
      if (charLorebooks.additional?.length) names.push(...charLorebooks.additional);
    } catch { /* empty */ }
    return [...new Set(names.filter(Boolean))];
  }

  return {
    source,
    manualSelection,
    manualBook,
    refreshFromSettings,
    setSource,
    setManualSelection,
    toggleManualBook,
    resolveBookNames,
  };
}

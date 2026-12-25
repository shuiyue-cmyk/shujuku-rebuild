/**
 * useWorldbookSelector — D8 业务组件配套数据层（阶段 2 / D21.3）
 *
 * 列出宿主全部世界书 + 当前角色卡主世界书。`.vue` 不直接 import service。
 * Backed by `src/` (`services.host`). Zero legacy imports.
 */
import { ref, shallowRef } from 'vue';
import { getUiBridge, getUiLogger } from '../../ui-bridge/runtime-context';

export type WorldbookLoadStatus = 'idle' | 'loading' | 'success' | 'error';

export interface UseWorldbookSelector {
  names: ReturnType<typeof shallowRef<string[]>>;
  charPrimary: ReturnType<typeof ref<string | null>>;
  status: ReturnType<typeof ref<WorldbookLoadStatus>>;
  error: ReturnType<typeof ref<string>>;
  refresh(): Promise<void>;
}

export function useWorldbookSelector(): UseWorldbookSelector {
  const names = shallowRef<string[]>([]);
  const charPrimary = ref<string | null>(null);
  const status = ref<WorldbookLoadStatus>('idle');
  const error = ref<string>('');

  // 加载代次：挂载与切换聊天会叠加刷新，只有最新一次能发布结果。
  let loadSeq = 0;

  async function refresh(): Promise<void> {
    const seq = ++loadSeq;
    const bridge = getUiBridge();
    if (!bridge) {
      if (seq !== loadSeq) return;
      names.value = [];
      charPrimary.value = null;
      status.value = 'success';
      error.value = '';
      return;
    }

    const host = bridge.runtime.services.host;
    if (!host.isWorldbookAvailable()) {
      if (seq !== loadSeq) return;
      names.value = [];
      charPrimary.value = null;
      status.value = 'success';
      error.value = '';
      return;
    }

    status.value = 'loading';
    error.value = '';
    try {
      // 列表读取失败要进 error 状态，不能伪装成「没有世界书」；主世界书读不到只降级为 null
      const [list, binding] = await Promise.all([
        host.listWorldbooks(),
        host.getCharacterWorldbookBinding().catch((): null => null),
      ]);
      if (seq !== loadSeq) return;
      names.value = Array.isArray(list) ? list.slice() : [];
      const primary = binding?.primary ?? null;
      charPrimary.value = typeof primary === 'string' && primary ? primary : null;
      status.value = 'success';
    } catch (e: unknown) {
      if (seq !== loadSeq) return;
      getUiLogger().error('[ACU-V2] useWorldbookSelector refresh failed', e);
      error.value = e instanceof Error ? e.message : '世界书列表加载失败';
      status.value = 'error';
    }
  }

  return { names, charPrimary, status, error, refresh };
}

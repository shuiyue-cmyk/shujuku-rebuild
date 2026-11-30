import { ref, shallowRef } from 'vue';
import { getWorldbookNames_ACU } from '../../service/worldbook/pipeline';
import { getCurrentCharPrimaryLorebook_ACU } from '../../service/worldbook/worldbook-service';
import { logError_ACU } from '../../shared/utils';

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

  let loadSeq = 0;

  async function refresh(): Promise<void> {
    const seq = ++loadSeq;
    status.value = 'loading';
    error.value = '';
    try {
      const [list, primary] = await Promise.all([
        getWorldbookNames_ACU(),
        getCurrentCharPrimaryLorebook_ACU().catch((): string | null => null),
      ]);
      if (seq !== loadSeq) return;
      names.value = Array.isArray(list) ? list.slice() : [];
      charPrimary.value = typeof primary === 'string' && primary ? primary : null;
      status.value = 'success';
    } catch (e: any) {
      if (seq !== loadSeq) return;
      logError_ACU('[ACU-V2] useWorldbookSelector refresh failed', e);
      error.value = e?.message ?? '世界书列表加载失败';
      status.value = 'error';
    }
  }

  return { names, charPrimary, status, error, refresh };
}

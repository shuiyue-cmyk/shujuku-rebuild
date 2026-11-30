
import { computed, ref, onMounted, onBeforeUnmount, type Ref } from 'vue';
import { storeToRefs } from 'pinia';
import {
  isApiPresetStale_ACU,
  confirmApiPresetStaleness_ACU,
  onApiPresetRevisionChanged_ACU,
} from '../../service/settings/api-preset-staleness';
import { useDevOptionsStore } from '../stores/dev-options-store';

export function useApiPresetStaleness(key: string) {
  let apiReconfirm: Ref<boolean>;
  try {
    apiReconfirm = storeToRefs(useDevOptionsStore()).apiReconfirm;
  } catch {
    apiReconfirm = ref(true);
  }
  const rawStale = ref(isApiPresetStale_ACU(key));
  const isStale = computed(() => apiReconfirm.value !== false && rawStale.value);
  let unsubscribe: (() => void) | null = null;
  const recompute = () => { rawStale.value = isApiPresetStale_ACU(key); };
  onMounted(() => {
    recompute();
    unsubscribe = onApiPresetRevisionChanged_ACU(recompute);
  });
  onBeforeUnmount(() => { unsubscribe?.(); unsubscribe = null; });
  const markConfirmed = () => {
    confirmApiPresetStaleness_ACU(key);
    recompute();
  };
  return { isStale, markConfirmed };
}

export {
  bumpApiPresetRevision_ACU,
  isApiPresetStale_ACU,
  confirmApiPresetStaleness_ACU,
} from '../../service/settings/api-preset-staleness';

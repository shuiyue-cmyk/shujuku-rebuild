import { onBeforeUnmount, ref, type Ref } from 'vue';
import {
  subscribeTemplateRuntimeChanges_ACU,
} from '../../shared/template-runtime-change';
import { requestVisualizerExternalRefresh_ACU } from '../surfaces/visualizer/open-visualizer-surface';

const templateRuntimeChangeTick = ref(0);

export function useTemplateRuntimeChangeTick(): Ref<number> {
  return templateRuntimeChangeTick;
}

export function useTemplateRuntimeChangeListener(): void {
  let disposed = false;
  let refreshQueued = false;
  const unsubscribe = subscribeTemplateRuntimeChanges_ACU(() => {
    if (disposed || refreshQueued) return;
    refreshQueued = true;
    queueMicrotask(() => {
      refreshQueued = false;
      if (disposed) return;
      templateRuntimeChangeTick.value += 1;
      void requestVisualizerExternalRefresh_ACU();
    });
  });

  onBeforeUnmount(() => {
    disposed = true;
    unsubscribe();
  });
}

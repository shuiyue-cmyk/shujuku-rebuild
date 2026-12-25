/**
 * Converts vnext table/settings commit notifications into a reactive Vue refresh tick.
 */
import { onBeforeUnmount, ref, type Ref } from 'vue';
import { getUiBridge } from '../../ui-bridge/runtime-context';
import { requestVisualizerExternalRefresh_ACU } from '../surfaces/visualizer/open-visualizer-surface';

const templateRuntimeChangeTick = ref(0);

export function useTemplateRuntimeChangeTick(): Ref<number> {
  return templateRuntimeChangeTick;
}

export function useTemplateRuntimeChangeListener(): void {
  let disposed = false;
  let refreshQueued = false;

  const scheduleTick = (): void => {
    if (disposed || refreshQueued) return;
    refreshQueued = true;
    queueMicrotask(() => {
      refreshQueued = false;
      if (disposed) return;
      templateRuntimeChangeTick.value += 1;
      void requestVisualizerExternalRefresh_ACU();
    });
  };

  const bridge = getUiBridge();
  const unsubTable = bridge ? bridge.runtime.services.table.onTableUpdated(scheduleTick) : null;
  const unsubSettings = bridge ? bridge.runtime.services.settings.subscribe(scheduleTick) : null;

  onBeforeUnmount(() => {
    disposed = true;
    unsubTable?.();
    unsubSettings?.();
  });
}

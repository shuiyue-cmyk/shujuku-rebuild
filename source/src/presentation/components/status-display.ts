import { getCurrentWorldbookConfig_ACU } from '../../service/settings/settings-readers';
import { jQuery_API_ACU } from '../dom-utils';


  export function shouldShowVectorMemoryManualUpdateWarning_ACU() {
    try {
        return getCurrentWorldbookConfig_ACU().summaryVectorIndexModeEnabled === true;
    } catch (e) {
        return false;
    }
  }

  export function bindTableFillStopButton_ACU(buttonId: string, onStop: any) {
    const $stopButton = jQuery_API_ACU(`#${buttonId}`);
    if ($stopButton.length) {
        $stopButton.off('click.acu_stop').on('click.acu_stop', function(e) {
            e.stopPropagation();
            e.preventDefault();
            jQuery_API_ACU(this).closest('.toast').remove();
            if (typeof onStop === 'function') onStop();
        });
    }
  }

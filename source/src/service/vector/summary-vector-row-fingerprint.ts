
import { hashUserInput_ACU } from '../../shared/utils';

export const SUMMARY_VECTOR_SOURCE_TEXT_VERSION_ACU = 2;

export function hashSummaryVectorSourceText_ACU(vectorSourceText: string): string {
    return hashUserInput_ACU(String(vectorSourceText ?? ''));
}

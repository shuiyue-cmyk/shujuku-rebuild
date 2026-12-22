/**
 * UI copy barrel: shared labels, page copy, and the navigation metadata registry.
 */

import { PAGE_LIST, type CopyPageMeta } from './shared';

export * from './shared';
export * from './pages';

/** All 14 pages in navigation order with title, subtitle, icon and group metadata. */
export const PAGE_REGISTRY: readonly CopyPageMeta[] = PAGE_LIST;

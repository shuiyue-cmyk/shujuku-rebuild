/**
 * page-catalog — 新版界面的页面组件映射
 *
 * 页面 id、标题、分组、图标、一句话说明与可见性全部来自唯一的 page-registry；
 * 这里只做 id → Vue 页面组件的映射，避免两份目录各自维护。
 */
import { markRaw, type Component } from 'vue';
import { findAcuV2Page } from '../../presentation-v2/router/page-registry';
import AdvancedToolsPage from '../pages/AdvancedToolsPage.vue';
import AgentPage from '../pages/AgentPage.vue';
import ApiPage from '../pages/ApiPage.vue';
import BasicConfigPage from '../pages/BasicConfigPage.vue';
import ContentReplacePage from '../pages/ContentReplacePage.vue';
import ContinuationPage from '../pages/ContinuationPage.vue';
import DashboardPage from '../pages/DashboardPage.vue';
import DataMgmtPage from '../pages/DataMgmtPage.vue';
import DecisionRecallPage from '../pages/DecisionRecallPage.vue';
import DeveloperPage from '../pages/DeveloperPage.vue';
import FormFillPage from '../pages/FormFillPage.vue';
import PlotPage from '../pages/PlotPage.vue';
import SupportAssistantPage from '../pages/SupportAssistantPage.vue';
import TablePage from '../pages/TablePage.vue';
import TokenSavingsPage from '../pages/TokenSavingsPage.vue';
import VectorIndexPage from '../pages/VectorIndexPage.vue';

export interface UbPageEntry {
  component: Component;
  icon: string;
  blurb: string;
}

const UB_PAGE_COMPONENTS: Readonly<Record<string, Component>> = Object.freeze({
  'basic-config': markRaw(BasicConfigPage),
  dashboard: markRaw(DashboardPage),
  'form-fill': markRaw(FormFillPage),
  table: markRaw(TablePage),
  plot: markRaw(PlotPage),
  'decision-recall': markRaw(DecisionRecallPage),
  agent: markRaw(AgentPage),
  api: markRaw(ApiPage),
  continuation: markRaw(ContinuationPage),
  'vector-index': markRaw(VectorIndexPage),
  'content-replace': markRaw(ContentReplacePage),
  'token-savings': markRaw(TokenSavingsPage),
  'data-mgmt': markRaw(DataMgmtPage),
  'advanced-tools': markRaw(AdvancedToolsPage),
  'ai-support': markRaw(SupportAssistantPage),
  developer: markRaw(DeveloperPage),
});

export function ubPageEntry(id: string | null | undefined): UbPageEntry | null {
  if (!id) return null;
  const component = UB_PAGE_COMPONENTS[id];
  if (!component) return null;
  const page = findAcuV2Page(id);
  return {
    component,
    icon: page?.icon ?? 'fa-solid fa-circle',
    blurb: page?.blurb ?? '',
  };
}

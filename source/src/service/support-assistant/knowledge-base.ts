/**
 * AI 客服产品知识库索引与按需调阅。
 * 默认仅向模型提供「产品概览」与「专题目录」，由模型像 Agent 一样自主判断并调阅所需专题详文。
 */
import { SUPPORT_KB_CORE_TOPICS_ACU } from './kb-part1-core';
import { SUPPORT_KB_FEATURE_TOPICS_ACU } from './kb-part2-features';
import { SUPPORT_KB_TOOLS_TOPICS_ACU } from './kb-part3-tools';

export interface SupportKbTopic_ACU {
  id: string;
  title: string;
  summary: string;
  alwaysInclude?: boolean;
  keywords: readonly string[];
  content: string;
}

export const SUPPORT_KB_TOPICS_ACU: readonly SupportKbTopic_ACU[] = [
  ...SUPPORT_KB_CORE_TOPICS_ACU,
  ...SUPPORT_KB_FEATURE_TOPICS_ACU,
  ...SUPPORT_KB_TOOLS_TOPICS_ACU,
];

const TOPIC_BY_ID = new Map<string, SupportKbTopic_ACU>(
  SUPPORT_KB_TOPICS_ACU.map(topic => [topic.id, topic]),
);

export function getSupportOverviewTopic_ACU(): SupportKbTopic_ACU {
  return TOPIC_BY_ID.get('overview') ?? SUPPORT_KB_TOPICS_ACU[0];
}

export function getSupportDetailTopics_ACU(): SupportKbTopic_ACU[] {
  return SUPPORT_KB_TOPICS_ACU.filter(topic => !topic.alwaysInclude);
}

export function getSupportDetailTopicIds_ACU(): string[] {
  return getSupportDetailTopics_ACU().map(topic => topic.id);
}

export function getSupportKbTopicById_ACU(id: string): SupportKbTopic_ACU | null {
  const key = String(id || '').trim().toLowerCase();
  return TOPIC_BY_ID.get(key) ?? null;
}

export function formatSupportKbCatalog_ACU(): string {
  return getSupportDetailTopics_ACU()
    .map(topic => `- \`${topic.id}\` | ${topic.title}：${topic.summary}`)
    .join('\n');
}

export function formatSupportKbTopicDoc_ACU(topic: SupportKbTopic_ACU): string {
  return `=== 专题：${topic.title}（${topic.id}）===\n${topic.content}`;
}

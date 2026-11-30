export const DESTRUCTIVE_TEMPLATE_CHANGED_MESSAGE_ACU = '确认期间待应用的模板或聊天表格已变化，请重新操作并确认。';

export function isDestructiveTemplateBlocker_ACU(value: unknown): value is string {
  return typeof value === 'string' && /删除(?:表|列).+需要显式确认/.test(value);
}

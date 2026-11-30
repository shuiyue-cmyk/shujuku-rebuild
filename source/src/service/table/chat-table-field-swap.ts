export const CHAT_TABLE_MESSAGE_FIELDS_ACU = [
  'TavernDB_ACU_IsolatedData',
  'TavernDB_ACU_Identity',
  'TavernDB_ACU_IndependentData',
  'TavernDB_ACU_Data',
  'TavernDB_ACU_SummaryData',
  'TavernDB_ACU_ModifiedKeys',
  'TavernDB_ACU_UpdateGroupKeys',
] as const;

export function cloneChatWithTableFields_ACU(chat: any[]): any[] {
  return chat.map(message => {
    if (!message || typeof message !== 'object') return message;
    const copy: Record<string, any> = { ...message };
    for (const field of CHAT_TABLE_MESSAGE_FIELDS_ACU) {
      if (Object.prototype.hasOwnProperty.call(copy, field) && copy[field] !== undefined) {
        copy[field] = JSON.parse(JSON.stringify(copy[field]));
      }
    }
    return copy;
  });
}

type FieldRestore_ACU ={ message: Record<string, any>; field: string; hadValue: boolean; value: unknown };

function sameJson_ACU(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

export function applyCandidateTableFieldsToLiveChat_ACU(chat: any[], candidateChat: any[]): () => void {
  if (!Array.isArray(chat) || !Array.isArray(candidateChat) || chat.length !== candidateChat.length) {
    throw new Error('候选聊天与当前聊天长度不一致，拒绝写回表格字段。');
  }
  const restores: FieldRestore_ACU[] = [];
  const rollback = () => {
    for (let index = restores.length - 1; index >= 0; index -= 1) {
      const { message, field, hadValue, value } = restores[index];
      if (hadValue) message[field] = value;
      else delete message[field];
    }
  };
  try {
    chat.forEach((message, index) => {
      const candidate = candidateChat[index];
      if (!message || typeof message !== 'object' || !candidate || typeof candidate !== 'object') return;
      for (const field of CHAT_TABLE_MESSAGE_FIELDS_ACU) {
        const hadValue = Object.prototype.hasOwnProperty.call(message, field);
        const candidateHasValue = Object.prototype.hasOwnProperty.call(candidate, field);
        if (hadValue === candidateHasValue && (!hadValue || sameJson_ACU(message[field], candidate[field]))) continue;
        restores.push({ message, field, hadValue, value: message[field] });
        if (candidateHasValue) message[field] = candidate[field];
        else delete message[field];
      }
    });
  } catch (error) {
    rollback();
    throw error;
  }
  return rollback;
}

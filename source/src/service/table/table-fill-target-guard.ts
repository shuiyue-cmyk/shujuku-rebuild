import { getChatArray_ACU } from '../../data/gateways/chat-gateway';
import { isAiFloor_ACU } from '../../shared/ai-floor';

export interface TableFillTargetGuard_ACU {
  isCurrent(targetIndex: number | null | undefined, chat?: any[]): boolean;
}

interface FloorSnapshot_ACU {
  message: any;
  swipeId: number;
  fingerprint: string;
}

function normalizeTime_ACU(value: unknown): number | string | null {
  if (value === undefined || value === null || value === '') return null;
  const time = value instanceof Date ? value.getTime() : new Date(value as any).getTime();
  return Number.isFinite(time) ? time : String(value);
}

function swipeId_ACU(message: any): number {
  return typeof message?.swipe_id === 'number' ? message.swipe_id : 0;
}

function fingerprint_ACU(message: any): string {
  if (!message || typeof message !== 'object') return 'missing';
  return JSON.stringify([
    message.is_user === true,
    swipeId_ACU(message),
    normalizeTime_ACU(message.gen_started ?? message.extra?.gen_started),
    String(message.send_date ?? ''),
  ]);
}

function isSameReply_ACU(captured: FloorSnapshot_ACU, live: any): boolean {
  // 正文替换和续写会原地改写同一条回复，续写还会更新生成时间。消息对象相同时以滑动页码判定。
  if (!live || typeof live !== 'object') return false;
  if (live === captured.message) return swipeId_ACU(live) === captured.swipeId;
  return fingerprint_ACU(live) === captured.fingerprint;
}

function findLastAiIndex_ACU(chat: any[]): number {
  for (let index = chat.length - 1; index >= 0; index--) {
    if (isAiFloor_ACU(chat[index])) return index;
  }
  return -1;
}

export function captureTableFillTargetGuard_ACU(
  chat: any[],
  readLiveChat: () => any[] = () => getChatArray_ACU() || [],
): TableFillTargetGuard_ACU {
  const source = Array.isArray(chat) ? chat : [];
  const snapshots: FloorSnapshot_ACU[] = source.map(message => ({
    message,
    swipeId: swipeId_ACU(message),
    fingerprint: fingerprint_ACU(message),
  }));
  const capturedLastAiIndex = findLastAiIndex_ACU(source);
  return {
    isCurrent(targetIndex, liveChat = readLiveChat()) {
      const live = Array.isArray(liveChat) ? liveChat : [];
      let index = typeof targetIndex === 'number' ? targetIndex : -1;
      if (!Number.isInteger(index) || index < 0) {
        // 自动选末楼时须使用捕获时的楼层，避免把迟到结果写进新回复。
        if (findLastAiIndex_ACU(live) !== capturedLastAiIndex) return false;
        index = capturedLastAiIndex;
      }
      if (index < 0 || index >= snapshots.length) return true;
      return isSameReply_ACU(snapshots[index], live[index]);
    },
  };
}

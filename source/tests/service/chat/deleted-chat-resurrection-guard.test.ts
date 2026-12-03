import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  api: {} as any,
  fetchNames: vi.fn(async (_avatar: string): Promise<Set<string> | null> => new Set()),
}));

vi.mock('../../../src/shared/host-api', () => ({ SillyTavern_API_ACU: m.api }));
vi.mock('../../../src/data/gateways/chat-gateway', async importOriginal => ({
  ...await importOriginal<typeof import('../../../src/data/gateways/chat-gateway')>(),
  fetchCharacterChatNames_ACU: (avatar: string) => m.fetchNames(avatar),
}));

import { saveChatToHost_ACU } from '../../../src/data/gateways/chat-gateway';
import {
  checkDeletedChatResurrection_ACU,
  initializeChatDeletionGuard_ACU,
  noteChatSwitchForDeletionGuard_ACU,
  takeDeletedOpenChatCandidate_ACU,
} from '../../../src/service/chat/deleted-chat-resurrection-guard';

function openChat(name: string, avatar = 'aria.png'): void {
  m.api.characters = [{ avatar: 'other.png' }, { avatar }];
  m.api.characterId = '1';
  m.api.groupId = null;
  m.api.chatId = name;
  noteChatSwitchForDeletionGuard_ACU();
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(Date.now() + 60_000);
  for (const key of Object.keys(m.api)) delete m.api[key];
  m.api.saveChat = vi.fn(async () => undefined);
  initializeChatDeletionGuard_ACU();
});

afterEach(() => vi.useRealTimers());

describe('删除后同名聊天核对', () => {
  it('切到另一张角色卡后不认领另一角色的同名删除事件', async () => {
    openChat('同名', 'aria.png');
    await saveChatToHost_ACU();
    openChat('接替聊天', 'bea.png');
    expect(takeDeletedOpenChatCandidate_ACU('同名')).toBeNull();
  });

  it('切进群聊后不认领删除事件', async () => {
    openChat('同名');
    await saveChatToHost_ACU();
    m.api.groupId = 'g1';
    noteChatSwitchForDeletionGuard_ACU();
    expect(takeDeletedOpenChatCandidate_ACU('同名')).toBeNull();
  });

  it.each([null, '', ' ', undefined, NaN, -1])('忽略无效角色编号 %s', async id => {
    openChat('旧聊天');
    m.api.characterId = id;
    initializeChatDeletionGuard_ACU();
    await saveChatToHost_ACU();
    m.api.characterId = 0;
    noteChatSwitchForDeletionGuard_ACU();
    expect(takeDeletedOpenChatCandidate_ACU('旧聊天')).toBeNull();
  });

  it('保存和删除紧邻同角色切换时，识别不同扩展名形式并只核对列表', async () => {
    openChat('旧聊天.jsonl');
    await saveChatToHost_ACU();
    openChat('接替聊天');
    const candidate = takeDeletedOpenChatCandidate_ACU('旧聊天');
    expect(candidate).toEqual({ avatar: 'aria.png', name: '旧聊天' });
    expect(takeDeletedOpenChatCandidate_ACU('旧聊天')).toBeNull();

    m.fetchNames.mockResolvedValueOnce(new Set(['旧聊天', '接替聊天']));
    m.fetchNames.mockResolvedValueOnce(new Set(['接替聊天']));
    m.fetchNames.mockResolvedValueOnce(null);
    expect(await checkDeletedChatResurrection_ACU(candidate!)).toBe('present');
    expect(await checkDeletedChatResurrection_ACU(candidate!)).toBe('absent');
    expect(await checkDeletedChatResurrection_ACU(candidate!)).toBe('unknown');
    expect(m.fetchNames).toHaveBeenCalledWith('aria.png');
  });

  it('无近期保存或删除事件迟到时不认领', async () => {
    openChat('未保存');
    openChat('保存过');
    expect(takeDeletedOpenChatCandidate_ACU('未保存')).toBeNull();
    await saveChatToHost_ACU();
    openChat('接替聊天');
    vi.advanceTimersByTime(5001);
    expect(takeDeletedOpenChatCandidate_ACU('保存过')).toBeNull();
  });
});

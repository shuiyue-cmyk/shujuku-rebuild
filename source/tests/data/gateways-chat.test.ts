// @vitest-environment jsdom
/**
 * Unit tests for the chat, character, and host-state gateways.
 *
 * Covers normal SillyTavern/TauriTavern context shapes plus graceful
 * degradation for absent, throwing, and partial host contexts.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { CHAT_IDENTITY_FALLBACK } from '../../src/core/constants';
import type { ChatMessage, HostContext } from '../../src/core/types/host';
import {
  createChatGateway,
  deleteMessage,
  getChatId,
  getChatLength,
  getChatMessages,
  isGenerating,
  saveChat,
  sendUserMessage,
  stopGeneration,
  updateMessage,
} from '../../src/data/gateways/chat-gateway';
import {
  createCharacterGateway,
  getCharacterAvatar,
  getCharacterExtraWorldbooks,
  getCharacterPrimaryWorldbook,
  getCurrentCharacter,
  getCurrentCharacterId,
  getCurrentCharacterName,
  getUserName,
} from '../../src/data/gateways/character-gateway';
import {
  createHostStateGateway,
  getExtensionSettings,
  getHostContextSnapshot,
  getHostPromptManagerState,
  getMainApiType,
  getPresetName,
  saveExtensionSettingsDebounced,
} from '../../src/data/gateways/host-state-gateway';

function installGlobalContext(context: HostContext | (() => unknown)): void {
  (globalThis as { SillyTavern?: unknown }).SillyTavern = {
    getContext: typeof context === 'function' ? context : () => context,
  };
}

interface ChatContextFixture {
  context: HostContext;
  chat: ChatMessage[];
  saveChat: ReturnType<typeof vi.fn>;
  stopGeneration: ReturnType<typeof vi.fn>;
  deleteMessage: ReturnType<typeof vi.fn>;
  updateMessageBlock: ReturnType<typeof vi.fn>;
  addOneMessage: ReturnType<typeof vi.fn>;
  generate: ReturnType<typeof vi.fn>;
  emit: ReturnType<typeof vi.fn>;
  eventSource: { on: () => void; emit: ReturnType<typeof vi.fn> };
}

function createChatContext(overrides: Record<string, unknown> = {}): ChatContextFixture {
  const chat: ChatMessage[] = [
    { name: '主角', is_user: false, mes: '你好', message_id: 'm0' },
    { name: '旅人', is_user: true, mes: '在吗', message_id: 'm1' },
  ];
  const emit = vi.fn(async (_event: string, ..._args: unknown[]) => {});
  const eventSource = { on: () => {}, emit };
  const saveChatMock = vi.fn(async () => {});
  const stopGenerationMock = vi.fn(() => true);
  const deleteMessageMock = vi.fn(async (_id: number) => {});
  const updateMessageBlock = vi.fn();
  const addOneMessage = vi.fn();
  const generate = vi.fn(async () => {});
  const context = {
    chat,
    characters: [{ name: '主角', avatar: 'hero.png' }],
    characterId: 0,
    chatId: 'chat-a',
    getCurrentChatId: () => 'chat-a',
    chatMetadata: {},
    eventSource,
    eventTypes: {
      MESSAGE_UPDATED: 'message_updated',
      MESSAGE_DELETED: 'message_deleted',
      MESSAGE_SENT: 'message_sent',
      USER_MESSAGE_RENDERED: 'user_message_rendered',
    },
    saveChat: saveChatMock,
    stopGeneration: stopGenerationMock,
    name1: '旅人',
    deleteMessage: deleteMessageMock,
    updateMessageBlock,
    addOneMessage,
    generate,
    ...overrides,
  } as unknown as HostContext;
  return {
    context,
    chat,
    saveChat: saveChatMock,
    stopGeneration: stopGenerationMock,
    deleteMessage: deleteMessageMock,
    updateMessageBlock,
    addOneMessage,
    generate,
    emit,
    eventSource,
  };
}

afterEach(() => {
  delete (globalThis as { SillyTavern?: unknown }).SillyTavern;
  delete document.body.dataset.generating;
  vi.restoreAllMocks();
});

describe('chat-gateway — normal host context', () => {
  it('reads live chat array, chat id, and length through the global context getter', () => {
    const fixture = createChatContext();
    installGlobalContext(fixture.context);

    expect(getChatMessages()).toBe(fixture.chat);
    expect(getChatId()).toBe('chat-a');
    expect(getChatLength()).toBe(2);
  });

  it('resolves chat id from getCurrentChatId with chatId fallback', () => {
    const getter = vi.fn(() => '  chat-x  ');
    expect(createChatGateway(() => ({ chat: [], chatId: 'chat-y', getCurrentChatId: getter } as HostContext)).getChatId())
      .toBe('chat-x');
    expect(getter).toHaveBeenCalledTimes(1);

    expect(createChatGateway(() => ({ chat: [], chatId: ' chat-y ' } as HostContext)).getChatId()).toBe('chat-y');
    expect(createChatGateway(() => ({
      chat: [],
      chatId: 'chat-y',
      getCurrentChatId: () => 'null',
    } as HostContext)).getChatId()).toBe('chat-y');
    expect(createChatGateway(() => ({
      chat: [],
      chatId: 'chat-y',
      getCurrentChatId: () => {
        throw new Error('transition');
      },
    } as HostContext)).getChatId()).toBe('chat-y');
  });

  it('falls back to the identity sentinel only when no chat id API is exposed', () => {
    expect(CHAT_IDENTITY_FALLBACK).toBe('__host_without_chat_id__');
    expect(createChatGateway(() => ({ chat: [] } as HostContext)).getChatId()).toBe(CHAT_IDENTITY_FALLBACK);
    expect(createChatGateway(() => ({
      chat: [],
      chatId: '',
      getCurrentChatId: () => undefined as unknown as string,
    } as HostContext)).getChatId()).toBe('');
    expect(createChatGateway(() => ({ chat: [], chatId: '   ' } as HostContext)).getChatId()).toBe('');
    expect(createChatGateway(() => undefined).getChatId()).toBe('');
  });

  it('delegates saveChat and reports host failures as false', async () => {
    const save = vi.fn(async () => {});
    const gateway = createChatGateway(() => ({ chat: [], saveChat: save } as HostContext));
    await expect(gateway.saveChat()).resolves.toBe(true);
    expect(save).toHaveBeenCalledTimes(1);

    const returnsFalse = createChatGateway(() => ({
      chat: [],
      saveChat: async () => false as unknown as void,
    } as HostContext));
    await expect(returnsFalse.saveChat()).resolves.toBe(false);

    const rejects = createChatGateway(() => ({
      chat: [],
      saveChat: async () => {
        throw new Error('disk');
      },
    } as HostContext));
    await expect(rejects.saveChat()).resolves.toBe(false);

    await expect(createChatGateway(() => ({ chat: [] } as HostContext)).saveChat()).resolves.toBe(false);
    await expect(createChatGateway(() => undefined).saveChat()).resolves.toBe(false);
  });

  it('updates a message in place, refreshes its block, emits MESSAGE_UPDATED, and saves', async () => {
    const fixture = createChatContext();
    const gateway = createChatGateway(() => fixture.context);
    const extra = { mood: 'happy' };

    await expect(gateway.updateMessage(1, { mes: '更新', extra })).resolves.toBe(true);

    expect(fixture.chat[1].mes).toBe('更新');
    expect(fixture.chat[1].extra).toBe(extra);
    expect(fixture.updateMessageBlock).toHaveBeenCalledWith(1, fixture.chat[1], { rerenderMessage: true });
    expect(fixture.emit).toHaveBeenCalledWith('message_updated', 1);
    expect(fixture.saveChat).toHaveBeenCalledTimes(1);
    const saveOrder = fixture.saveChat.mock.invocationCallOrder[0];
    const emitOrder = fixture.emit.mock.invocationCallOrder[0];
    expect(emitOrder).toBeLessThan(saveOrder);
  });

  it('uses the literal message_updated event when eventTypes is missing', async () => {
    const chat = [{ mes: 'a' }] as ChatMessage[];
    const emit = vi.fn();
    const gateway = createChatGateway(() => ({ chat, eventSource: { on: () => {}, emit } } as HostContext));

    await expect(gateway.updateMessage(0, { mes: 'b' })).resolves.toBe(true);

    expect(emit).toHaveBeenCalledWith('message_updated', 0);
    expect(chat[0].mes).toBe('b');
  });

  it('rejects invalid message indexes and patches without touching the host', async () => {
    const fixture = createChatContext();
    const gateway = createChatGateway(() => fixture.context);

    await expect(gateway.updateMessage(-1, { mes: 'x' })).resolves.toBe(false);
    await expect(gateway.updateMessage(5, { mes: 'x' })).resolves.toBe(false);
    await expect(gateway.updateMessage(0.5, { mes: 'x' })).resolves.toBe(false);
    await expect(gateway.updateMessage(0, null as unknown as Partial<ChatMessage>)).resolves.toBe(false);
    await expect(gateway.updateMessage(0, [] as unknown as Partial<ChatMessage>)).resolves.toBe(false);
    await expect(gateway.deleteMessage(-1)).resolves.toBe(false);
    await expect(gateway.deleteMessage(99)).resolves.toBe(false);

    expect(fixture.updateMessageBlock).not.toHaveBeenCalled();
    expect(fixture.deleteMessage).not.toHaveBeenCalled();
    expect(fixture.saveChat).not.toHaveBeenCalled();
    expect(fixture.chat).toHaveLength(2);
  });

  it('returns false from updateMessage when the host save fails', async () => {
    const fixture = createChatContext();
    fixture.saveChat.mockRejectedValueOnce(new Error('disk'));
    const gateway = createChatGateway(() => fixture.context);

    await expect(gateway.updateMessage(1, { mes: '未保存' })).resolves.toBe(false);
    expect(fixture.chat[1].mes).toBe('未保存');

    fixture.saveChat.mockResolvedValueOnce(false);
    await expect(gateway.updateMessage(1, { mes: '仍未保存' })).resolves.toBe(false);
  });

  it('delegates deleteMessage to the host when available', async () => {
    const fixture = createChatContext();
    const gateway = createChatGateway(() => fixture.context);

    await expect(gateway.deleteMessage(0)).resolves.toBe(true);
    expect(fixture.deleteMessage).toHaveBeenCalledWith(0);
    expect(fixture.chat).toHaveLength(2);
  });

  it('maps host deleteMessage rejection to false', async () => {
    const fixture = createChatContext();
    fixture.deleteMessage.mockRejectedValueOnce(new RangeError('bad id'));
    const gateway = createChatGateway(() => fixture.context);

    await expect(gateway.deleteMessage(0)).resolves.toBe(false);
  });

  it('falls back to splice + save + MESSAGE_DELETED when host deleteMessage is absent', async () => {
    const chat: ChatMessage[] = [{ mes: 'a' }, { mes: 'b' }, { mes: 'c' }];
    const emit = vi.fn();
    const save = vi.fn(async () => {});
    const gateway = createChatGateway(() => ({
      chat,
      eventSource: { on: () => {}, emit },
      saveChat: save,
    } as HostContext));

    await expect(gateway.deleteMessage(1)).resolves.toBe(true);

    expect(chat.map(message => message.mes)).toEqual(['a', 'c']);
    expect(save).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith('message_deleted', 2);
  });

  it('restores the message when the fallback delete save fails', async () => {
    const chat: ChatMessage[] = [{ mes: 'a' }, { mes: 'b' }];
    const emit = vi.fn();
    const save = vi.fn(async () => {}).mockRejectedValueOnce(new Error('disk'));
    const gateway = createChatGateway(() => ({
      chat,
      eventSource: { on: () => {}, emit },
      saveChat: save,
    } as HostContext));

    await expect(gateway.deleteMessage(0)).resolves.toBe(false);

    expect(chat.map(message => message.mes)).toEqual(['a', 'b']);
    expect(emit).not.toHaveBeenCalled();
  });

  it('detects generation from context flag, function, or body dataset fallback', () => {
    expect(createChatGateway(() => ({ chat: [], isGenerating: true } as unknown as HostContext)).isGenerating())
      .toBe(true);
    expect(createChatGateway(() => ({ chat: [], isGenerating: () => true } as unknown as HostContext)).isGenerating())
      .toBe(true);
    expect(createChatGateway(() => ({
      chat: [],
      isGenerating: () => {
        throw new Error('broken');
      },
    } as unknown as HostContext)).isGenerating()).toBe(false);

    const fixture = createChatContext();
    delete (fixture.context as Record<string, unknown>).isGenerating;
    installGlobalContext(fixture.context);
    expect(isGenerating()).toBe(false);

    document.body.dataset.generating = 'true';
    expect(isGenerating()).toBe(true);
    document.body.dataset.generating = 'false';
    expect(isGenerating()).toBe(false);
  });

  it('calls host stopGeneration and reports unavailability or failure as false', () => {
    const stop = vi.fn(() => undefined);
    expect(createChatGateway(() => ({ chat: [], stopGeneration: stop } as HostContext)).stopGeneration()).toBe(true);
    expect(stop).toHaveBeenCalledTimes(1);

    expect(createChatGateway(() => ({ chat: [], stopGeneration: () => false } as HostContext)).stopGeneration())
      .toBe(false);
    expect(createChatGateway(() => ({
      chat: [],
      stopGeneration: () => {
        throw new Error('broken');
      },
    } as HostContext)).stopGeneration()).toBe(false);
    expect(createChatGateway(() => ({ chat: [] } as HostContext)).stopGeneration()).toBe(false);
  });

  it('sends a user message: append, save, emit, render, and trigger host generation', async () => {
    const fixture = createChatContext();
    const gateway = createChatGateway(() => fixture.context);

    await expect(gateway.sendUserMessage('继续前进')).resolves.toBe(true);

    expect(fixture.chat).toHaveLength(3);
    const message = fixture.chat[2];
    expect(message).toMatchObject({
      name: '旅人',
      is_user: true,
      is_system: false,
      mes: '继续前进',
      extra: {},
    });
    expect(typeof message.send_date).toBe('string');
    expect(fixture.context.chatMetadata?.tainted).toBe(true);

    expect(fixture.saveChat).toHaveBeenCalledTimes(1);
    expect(fixture.emit).toHaveBeenNthCalledWith(1, 'message_sent', 2);
    expect(fixture.addOneMessage).toHaveBeenCalledWith(message);
    expect(fixture.emit).toHaveBeenNthCalledWith(2, 'user_message_rendered', 2);
    expect(fixture.generate).toHaveBeenCalledWith('normal');

    expect(fixture.saveChat.mock.invocationCallOrder[0])
      .toBeLessThan(fixture.emit.mock.invocationCallOrder[0]);
    expect(fixture.addOneMessage.mock.invocationCallOrder[0])
      .toBeLessThan(fixture.emit.mock.invocationCallOrder[1]);
    expect(fixture.emit.mock.invocationCallOrder[1])
      .toBeLessThan(fixture.generate.mock.invocationCallOrder[0]);
  });

  it('rejects blank user messages and rolls back on save failure', async () => {
    const fixture = createChatContext();
    const gateway = createChatGateway(() => fixture.context);

    await expect(gateway.sendUserMessage('')).resolves.toBe(false);
    await expect(gateway.sendUserMessage('   \n ')).resolves.toBe(false);
    expect(fixture.chat).toHaveLength(2);
    expect(fixture.saveChat).not.toHaveBeenCalled();
    expect(fixture.generate).not.toHaveBeenCalled();

    fixture.saveChat.mockRejectedValueOnce(new Error('disk'));
    await expect(gateway.sendUserMessage('不会留下')).resolves.toBe(false);
    expect(fixture.chat).toHaveLength(2);
    expect(fixture.emit).not.toHaveBeenCalled();
    expect(fixture.addOneMessage).not.toHaveBeenCalled();
    expect(fixture.generate).not.toHaveBeenCalled();
  });

  it('handles partial send context without saveChat and falls back to /trigger slash', async () => {
    const chat: ChatMessage[] = [];
    const executeSlashCommandsWithOptions = vi.fn(async () => ({ pipe: '' }));
    const gateway = createChatGateway(() => ({
      chat,
      executeSlashCommandsWithOptions,
    } as HostContext));

    await expect(gateway.sendUserMessage('你好')).resolves.toBe(true);

    expect(chat).toHaveLength(1);
    expect(chat[0]).toMatchObject({ name: '用户', is_user: true, mes: '你好' });
    expect(executeSlashCommandsWithOptions).toHaveBeenCalledWith('/trigger');
  });

  it('exposes top-level functions bound to the global context getter', async () => {
    const fixture = createChatContext();
    installGlobalContext(fixture.context);

    await expect(saveChat()).resolves.toBe(true);
    await expect(updateMessage(0, { mes: '顶层更新' })).resolves.toBe(true);
    await expect(sendUserMessage('顶层发送')).resolves.toBe(true);
    expect(getChatMessages()).toHaveLength(3);
    expect(stopGeneration()).toBe(true);
    expect(createChatGateway().getChatLength()).toBe(3);
  });
});

describe('chat-gateway — missing or partial host context', () => {
  it('returns safe defaults when SillyTavern is absent', async () => {
    expect(getChatMessages()).toEqual([]);
    expect(getChatLength()).toBe(0);
    expect(getChatId()).toBe('');
    expect(isGenerating()).toBe(false);
    await expect(saveChat()).resolves.toBe(false);
    await expect(updateMessage(0, { mes: 'x' })).resolves.toBe(false);
    await expect(deleteMessage(0)).resolves.toBe(false);
    expect(stopGeneration()).toBe(false);
    await expect(sendUserMessage('hi')).resolves.toBe(false);
  });

  it('degrades when getContext throws or returns a non-object', async () => {
    installGlobalContext(() => {
      throw new Error('host not ready');
    });
    expect(getChatMessages()).toEqual([]);
    expect(getChatId()).toBe('');
    await expect(saveChat()).resolves.toBe(false);

    installGlobalContext(() => null);
    expect(getChatMessages()).toEqual([]);
    expect(getChatLength()).toBe(0);

    const throwingGateway = createChatGateway(() => {
      throw new Error('boom');
    });
    expect(throwingGateway.getChatMessages()).toEqual([]);
    expect(throwingGateway.getChatId()).toBe('');
    expect(throwingGateway.isGenerating()).toBe(false);
    expect(throwingGateway.stopGeneration()).toBe(false);
    await expect(throwingGateway.saveChat()).resolves.toBe(false);
    await expect(throwingGateway.updateMessage(0, { mes: 'x' })).resolves.toBe(false);
    await expect(throwingGateway.deleteMessage(0)).resolves.toBe(false);
    await expect(throwingGateway.sendUserMessage('x')).resolves.toBe(false);
  });

  it('tolerates missing collaborators and malformed chat fields', async () => {
    const missingChat = createChatGateway(() => ({ chat: null } as unknown as HostContext));
    expect(missingChat.getChatMessages()).toEqual([]);
    expect(missingChat.getChatLength()).toBe(0);
    await expect(missingChat.updateMessage(0, { mes: 'x' })).resolves.toBe(false);
    await expect(missingChat.deleteMessage(0)).resolves.toBe(false);
    await expect(missingChat.sendUserMessage('hello')).resolves.toBe(false);

    const chat: ChatMessage[] = [{ mes: 'a' }];
    const partial = createChatGateway(() => ({ chat } as HostContext));
    await expect(partial.updateMessage(0, { mes: 'b' })).resolves.toBe(true);
    expect(chat[0].mes).toBe('b');

    await expect(partial.deleteMessage(0)).resolves.toBe(true);
    expect(chat).toEqual([]);

    const badEntry = createChatGateway(() => ({ chat: [null as unknown as ChatMessage] } as HostContext));
    await expect(badEntry.updateMessage(0, { mes: 'x' })).resolves.toBe(false);

    const badEvents = createChatGateway(() => ({
      chat: [{ mes: 'a' }] as ChatMessage[],
      eventSource: {
        on: () => {},
        emit: () => {
          throw new Error('listener failed');
        },
      },
    } as HostContext));
    await expect(badEvents.updateMessage(0, { mes: 'b' })).resolves.toBe(true);
  });
});

function createCharacterContext(overrides: Record<string, unknown> = {}): HostContext {
  const characters = [
    {
      name: '甲',
      avatar: 'a.png',
      data: { name: '甲卡', description: 'descA', extensions: { world: 'BookA' } },
    },
    {
      name: '乙',
      avatar: 'Alice.png',
      data: { name: '乙卡', description: 'descB', extensions: { world: 'BookB' } },
    },
  ];
  const charLore = [
    { name: 'Alice', extraBooks: ['Extra1', 'Extra2', 'Extra1', '', '  '] },
    { name: 'other', extraBooks: ['NotMine'] },
  ];
  return {
    chat: [],
    characters,
    characterId: 1,
    this_chid: 0,
    name1: '旅人',
    name2: '乙',
    powerUserSettings: { persona_description: '我是旅人', world_info: { charLore } },
    ...overrides,
  } as unknown as HostContext;
}

describe('character-gateway — normal host context', () => {
  it('reads current character, identity, avatar, names, and worldbooks', () => {
    const context = createCharacterContext();
    installGlobalContext(context);

    expect(getCurrentCharacter()).toBe((context.characters as unknown[])[1]);
    expect(getCurrentCharacterId()).toBe('1');
    expect(getCurrentCharacterName()).toBe('乙');
    expect(getUserName()).toBe('旅人');
    expect(getCharacterAvatar()).toBe('Alice.png');
    expect(getCharacterPrimaryWorldbook()).toBe('BookB');
    expect(getCharacterExtraWorldbooks()).toEqual(['Extra1', 'Extra2']);
  });

  it('treats character id 0 as valid and falls back to this_chid', () => {
    const zeroContext = createCharacterContext({ characterId: 0 });
    const zeroGateway = createCharacterGateway(() => zeroContext);
    expect(zeroGateway.getCurrentCharacterId()).toBe('0');
    expect(zeroGateway.getCurrentCharacter()?.name).toBe('甲');
    expect(zeroGateway.getCurrentCharacterName()).toBe('甲');
    expect(zeroGateway.getCharacterAvatar()).toBe('a.png');
    expect(zeroGateway.getCharacterPrimaryWorldbook()).toBe('BookA');
    expect(zeroGateway.getCharacterExtraWorldbooks()).toEqual([]);

    const fallbackContext = createCharacterContext({ characterId: undefined, this_chid: 1 });
    const fallbackGateway = createCharacterGateway(() => fallbackContext);
    expect(fallbackGateway.getCurrentCharacterId()).toBe('1');
    expect(fallbackGateway.getCurrentCharacterName()).toBe('乙');

    const stringIdContext = createCharacterContext({ characterId: ' 1 ' });
    expect(createCharacterGateway(() => stringIdContext).getCurrentCharacterId()).toBe('1');
  });

  it('rejects null-ish character ids and out-of-range indexes', () => {
    expect(createCharacterGateway(() => createCharacterContext({ characterId: null, this_chid: undefined })).getCurrentCharacterId())
      .toBeNull();
    expect(createCharacterGateway(() => createCharacterContext({ characterId: undefined, this_chid: undefined })).getCurrentCharacterId())
      .toBeNull();
    expect(createCharacterGateway(() => createCharacterContext({ characterId: 'null', this_chid: 'undefined' })).getCurrentCharacterId())
      .toBeNull();
    expect(createCharacterGateway(() => createCharacterContext({ characterId: '', this_chid: undefined })).getCurrentCharacterId())
      .toBeNull();
    expect(createCharacterGateway(() => createCharacterContext({ characterId: 0, this_chid: 0 })).getCurrentCharacterId())
      .toBe('0');

    const outOfRange = createCharacterGateway(() => createCharacterContext({ characterId: 99 }));
    expect(outOfRange.getCurrentCharacterId()).toBe('99');
    expect(outOfRange.getCurrentCharacter()).toBeNull();
    expect(outOfRange.getCurrentCharacterName()).toBe('乙');
    expect(outOfRange.getCharacterAvatar()).toBeNull();

    const nonNumeric = createCharacterGateway(() => createCharacterContext({ characterId: 'abc' }));
    expect(nonNumeric.getCurrentCharacterId()).toBe('abc');
    expect(nonNumeric.getCurrentCharacter()).toBeNull();
  });

  it('falls back through card fields for names, avatar, and primary worldbook', () => {
    const unnamedCard = createCharacterGateway(() => createCharacterContext({
      characterId: 0,
      characters: [{
        name: '  ',
        avatar: 'x.png',
        data: { name: '卡面名', extensions: {} },
        extensions: { world: 'FallbackBook' },
      }],
    }));
    expect(unnamedCard.getCurrentCharacterName()).toBe('卡面名');
    expect(unnamedCard.getCharacterPrimaryWorldbook()).toBe('FallbackBook');

    const noCharacterName = createCharacterGateway(() => createCharacterContext({
      characterId: undefined,
      this_chid: undefined,
      name2: '对话角色名',
    }));
    expect(noCharacterName.getCurrentCharacter()).toBeNull();
    expect(noCharacterName.getCurrentCharacterId()).toBeNull();
    expect(noCharacterName.getCurrentCharacterName()).toBe('对话角色名');
    expect(noCharacterName.getCharacterPrimaryWorldbook()).toBeNull();
    expect(noCharacterName.getCharacterExtraWorldbooks()).toEqual([]);

    const blankUser = createCharacterGateway(() => createCharacterContext({ name1: '   ', characters: [], characterId: 0 }));
    expect(blankUser.getUserName()).toBe('用户');
    expect(blankUser.getCurrentCharacterName()).toBe('乙');

    const noWorld = createCharacterGateway(() => createCharacterContext({
      characters: [{ name: '无书', avatar: 'noworld.png', data: { extensions: { world: '  ' } }, extensions: {} }],
    }));
    expect(noWorld.getCharacterPrimaryWorldbook()).toBeNull();
    expect(noWorld.getCharacterAvatar()).toBeNull();
  });

  it('reads extra worldbooks from alternate host charLore locations', () => {
    const charLore = [{ name: 'Alice', extraBooks: ['AltBook'] }];
    const worldInfoSettingsContext = createCharacterContext({
      powerUserSettings: {},
      worldInfoSettings: { world_info: { charLore } },
    });
    expect(createCharacterGateway(() => worldInfoSettingsContext).getCharacterExtraWorldbooks())
      .toEqual(['AltBook']);

    const legacySettingsContext = createCharacterContext({
      powerUserSettings: {},
      world_info_settings: { world_info: { charLore } },
    });
    expect(createCharacterGateway(() => legacySettingsContext).getCharacterExtraWorldbooks())
      .toEqual(['AltBook']);

    const directContext = createCharacterContext({
      powerUserSettings: {},
      world_info: { charLore },
    });
    expect(createCharacterGateway(() => directContext).getCharacterExtraWorldbooks())
      .toEqual(['AltBook']);

    const dottedAvatarContext = createCharacterContext({
      characters: [{ name: '点', avatar: 'name.part.png', data: { extensions: {} } }],
      characterId: 0,
      powerUserSettings: { world_info: { charLore: [{ name: 'name.part', extraBooks: ['Dotted'] }] } },
    });
    expect(createCharacterGateway(() => dottedAvatarContext).getCharacterExtraWorldbooks())
      .toEqual(['Dotted']);
  });
});

describe('character-gateway — missing or partial host context', () => {
  it('returns safe defaults when context is absent, throwing, or partial', () => {
    expect(getCurrentCharacter()).toBeNull();
    expect(getCurrentCharacterId()).toBeNull();
    expect(getCurrentCharacterName()).toBe('');
    expect(getUserName()).toBe('用户');
    expect(getCharacterAvatar()).toBeNull();
    expect(getCharacterPrimaryWorldbook()).toBeNull();
    expect(getCharacterExtraWorldbooks()).toEqual([]);

    installGlobalContext(() => {
      throw new Error('not ready');
    });
    expect(getCurrentCharacter()).toBeNull();
    expect(getCurrentCharacterId()).toBeNull();
    expect(getCurrentCharacterName()).toBe('');
    expect(getUserName()).toBe('用户');

    installGlobalContext(() => null);
    expect(getCurrentCharacter()).toBeNull();

    const emptyGateway = createCharacterGateway(() => ({} as HostContext));
    expect(emptyGateway.getCurrentCharacter()).toBeNull();
    expect(emptyGateway.getCurrentCharacterId()).toBeNull();
    expect(emptyGateway.getCurrentCharacterName()).toBe('');
    expect(emptyGateway.getUserName()).toBe('用户');
    expect(emptyGateway.getCharacterAvatar()).toBeNull();
    expect(emptyGateway.getCharacterPrimaryWorldbook()).toBeNull();
    expect(emptyGateway.getCharacterExtraWorldbooks()).toEqual([]);

    const malformed = createCharacterGateway(() => ({
      characters: 'not-an-array',
      characterId: 0,
      name1: 123,
    } as unknown as HostContext));
    expect(malformed.getCurrentCharacter()).toBeNull();
    expect(malformed.getCurrentCharacterName()).toBe('');
    expect(malformed.getUserName()).toBe('用户');

    const characterWithoutAvatar = createCharacterGateway(() => createCharacterContext({
      characters: [{ name: '无头像', data: { extensions: { world: 'Book' } } }],
      characterId: 0,
    }));
    expect(characterWithoutAvatar.getCharacterAvatar()).toBeNull();
    expect(characterWithoutAvatar.getCharacterExtraWorldbooks()).toEqual([]);
    expect(characterWithoutAvatar.getCharacterPrimaryWorldbook()).toBe('Book');
  });
});

interface HostStateFixture {
  context: HostContext;
  extensionSettings: Record<string, unknown>;
  saveSettingsDebounced: ReturnType<typeof vi.fn>;
  getPresetManager: ReturnType<typeof vi.fn>;
  manager: Record<string, unknown>;
}

function createHostStateContext(overrides: Record<string, unknown> = {}): HostStateFixture {
  const extensionSettings: Record<string, unknown> = {
    __userscripts: { shujuku_v120__userscript_settings_v1: { apiConfig: { model: 'x' } } },
  };
  const saveSettingsDebounced = vi.fn(() => undefined);
  const manager = {
    apiId: 'openai',
    getSelectedPresetName: vi.fn(() => '预设A'),
    getSelectedPreset: vi.fn(() => '0'),
    getAllPresets: vi.fn(() => ['预设A', '预设B', '预设A']),
    getPresetList: vi.fn(() => ({ preset_names: ['预设A', '预设B'] })),
  };
  const getPresetManager = vi.fn(() => manager);
  const context = {
    chat: [{ mes: 'a' }, { mes: 'b' }],
    chatId: 'chat-a',
    getCurrentChatId: () => 'chat-a',
    mainApi: ' openai ',
    extensionSettings,
    saveSettingsDebounced,
    getPresetManager,
    characters: [{ name: '角色' }],
    characterId: 0,
    name1: '旅人',
    powerUserSettings: { persona_description: '人设' },
    chatMetadata: { key: 'value' },
    eventSource: { on: () => {}, emit: () => {} },
    ...overrides,
  } as unknown as HostContext;
  return { context, extensionSettings, saveSettingsDebounced, getPresetManager, manager };
}

describe('host-state-gateway — normal host context', () => {
  it('exposes the live extension settings reference, main API, and save callback', () => {
    const fixture = createHostStateContext();
    installGlobalContext(fixture.context);

    expect(getExtensionSettings()).toBe(fixture.extensionSettings);
    expect(getMainApiType()).toBe('openai');
    expect(saveExtensionSettingsDebounced()).toBe(true);
    expect(fixture.saveSettingsDebounced).toHaveBeenCalledTimes(1);
  });

  it('treats undefined as saved and false/throw as failure for saveSettingsDebounced', () => {
    const undefinedSave = createHostStateGateway(() => ({
      saveSettingsDebounced: () => undefined,
    } as HostContext));
    expect(undefinedSave.saveExtensionSettingsDebounced()).toBe(true);

    const falseSave = createHostStateGateway(() => ({
      saveSettingsDebounced: () => false,
    } as HostContext));
    expect(falseSave.saveExtensionSettingsDebounced()).toBe(false);

    const throwingSave = createHostStateGateway(() => ({
      saveSettingsDebounced: () => {
        throw new Error('disk');
      },
    } as HostContext));
    expect(throwingSave.saveExtensionSettingsDebounced()).toBe(false);

    expect(createHostStateGateway(() => ({ chat: [] } as HostContext)).saveExtensionSettingsDebounced()).toBe(false);
  });

  it('reads prompt manager state and preset name', () => {
    const fixture = createHostStateContext();
    const gateway = createHostStateGateway(() => fixture.context);

    expect(gateway.getHostPromptManagerState()).toEqual({
      available: true,
      apiId: 'openai',
      presetName: '预设A',
      presetNames: ['预设A', '预设B'],
    });
    expect(gateway.getPresetName()).toBe('预设A');
    expect(fixture.getPresetManager).toHaveBeenCalled();
  });

  it('falls back to getSelectedPreset, getPresetList, and main API when manager fields are missing', () => {
    const manager = {
      getSelectedPresetName: vi.fn(() => {
        throw new Error('no dom');
      }),
      getSelectedPreset: vi.fn(() => '预设回退'),
      getPresetList: vi.fn(() => ({ preset_names: { 预设回退: 0, 预设二: 1 } })),
    };
    const gateway = createHostStateGateway(() => ({
      chat: [],
      mainApi: 'textgenerationwebui',
      getPresetManager: () => manager,
    } as HostContext));

    expect(gateway.getHostPromptManagerState()).toEqual({
      available: true,
      apiId: 'textgenerationwebui',
      presetName: '预设回退',
      presetNames: ['预设回退', '预设二'],
    });
    expect(gateway.getPresetName()).toBe('预设回退');
  });

  it('falls back from getAllPresets failure to getPresetList array names', () => {
    const manager = {
      apiId: ' custom-api ',
      getSelectedPresetName: () => ' 名 ',
      getAllPresets: () => {
        throw new Error('broken');
      },
      getPresetList: () => ({ preset_names: ['A', 'B', 'A', 42] }),
    };
    const gateway = createHostStateGateway(() => ({
      chat: [],
      mainApi: 'openai',
      getPresetManager: () => manager,
    } as HostContext));

    expect(gateway.getHostPromptManagerState()).toEqual({
      available: true,
      apiId: 'custom-api',
      presetName: ' 名 ',
      presetNames: ['A', 'B'],
    });
  });

  it('degrades to unavailable prompt manager state when manager is absent or null', () => {
    const noApi = createHostStateGateway(() => ({ chat: [], mainApi: 'openai' } as HostContext));
    expect(noApi.getHostPromptManagerState()).toEqual({
      available: false,
      apiId: 'openai',
      presetName: '',
      presetNames: [],
    });
    expect(noApi.getPresetName()).toBe('');

    const nullManager = createHostStateGateway(() => ({
      chat: [],
      mainApi: 'openai',
      getPresetManager: () => null,
    } as HostContext));
    expect(nullManager.getHostPromptManagerState().available).toBe(false);
    expect(nullManager.getPresetName()).toBe('');

    const throwing = createHostStateGateway(() => ({
      chat: [],
      mainApi: 'openai',
      getPresetManager: () => {
        throw new Error('broken');
      },
    } as HostContext));
    expect(throwing.getHostPromptManagerState().available).toBe(false);
  });

  it('builds a host context snapshot from live fields', () => {
    const fixture = createHostStateContext();
    installGlobalContext(fixture.context);

    expect(getHostContextSnapshot()).toEqual({
      available: true,
      chatId: 'chat-a',
      chatLength: 2,
      mainApi: 'openai',
      presetName: '预设A',
      promptManagerAvailable: true,
      characterId: '0',
      characterName: '角色',
      userName: '旅人',
      personaDescription: '人设',
      isGenerating: false,
      extensionSettingsAvailable: true,
      chatMetadataAvailable: true,
      eventSourceAvailable: true,
    });
  });

  it('reflects generation state and missing optional fields in the snapshot', () => {
    const generatingContext = createHostStateContext({
      chat: [],
      isGenerating: true,
      getCurrentChatId: () => '',
      chatId: '',
      characters: [],
      characterId: undefined,
      name1: '',
      powerUserSettings: {},
      chatMetadata: undefined,
      extensionSettings: null,
      eventSource: undefined,
      getPresetManager: undefined,
    }).context;
    const generatingFlag = createHostStateGateway(() => generatingContext);
    expect(generatingFlag.getHostContextSnapshot()).toEqual({
      available: true,
      chatId: '',
      chatLength: 0,
      mainApi: 'openai',
      presetName: '',
      promptManagerAvailable: false,
      characterId: null,
      characterName: '',
      userName: '用户',
      personaDescription: '',
      isGenerating: true,
      extensionSettingsAvailable: false,
      chatMetadataAvailable: false,
      eventSourceAvailable: false,
    });

    document.body.dataset.generating = 'true';
    const generatingViaDom = createHostStateGateway(() => ({ chat: [] } as HostContext));
    expect(generatingViaDom.getHostContextSnapshot().isGenerating).toBe(true);
    expect(generatingViaDom.getHostContextSnapshot().chatId).toBe(CHAT_IDENTITY_FALLBACK);
  });

  it('ignores non-record extension settings', () => {
    const gateway = createHostStateGateway(() => ({ extensionSettings: [] } as unknown as HostContext));
    expect(gateway.getExtensionSettings()).toBeUndefined();
    const arrayGateway = createHostStateGateway(() => ({ extensionSettings: ['x'] } as unknown as HostContext));
    expect(arrayGateway.getExtensionSettings()).toBeUndefined();
  });
});

describe('host-state-gateway — missing or partial host context', () => {
  it('returns safe defaults when context is absent, throwing, or non-object', () => {
    expect(getExtensionSettings()).toBeUndefined();
    expect(saveExtensionSettingsDebounced()).toBe(false);
    expect(getMainApiType()).toBe('');
    expect(getHostPromptManagerState()).toEqual({
      available: false,
      apiId: '',
      presetName: '',
      presetNames: [],
    });
    expect(getPresetName()).toBe('');
    expect(getHostContextSnapshot()).toEqual({
      available: false,
      chatId: '',
      chatLength: 0,
      mainApi: '',
      presetName: '',
      promptManagerAvailable: false,
      characterId: null,
      characterName: '',
      userName: '',
      personaDescription: '',
      isGenerating: false,
      extensionSettingsAvailable: false,
      chatMetadataAvailable: false,
      eventSourceAvailable: false,
    });

    installGlobalContext(() => {
      throw new Error('not ready');
    });
    expect(getExtensionSettings()).toBeUndefined();
    expect(saveExtensionSettingsDebounced()).toBe(false);
    expect(getMainApiType()).toBe('');
    expect(getHostContextSnapshot().available).toBe(false);

    installGlobalContext(() => null);
    expect(getExtensionSettings()).toBeUndefined();
    expect(getMainApiType()).toBe('');

    const emptyGateway = createHostStateGateway(() => ({} as HostContext));
    expect(emptyGateway.getExtensionSettings()).toBeUndefined();
    expect(emptyGateway.saveExtensionSettingsDebounced()).toBe(false);
    expect(emptyGateway.getMainApiType()).toBe('');
    expect(emptyGateway.getHostPromptManagerState().available).toBe(false);
    expect(emptyGateway.getPresetName()).toBe('');
    expect(emptyGateway.getHostContextSnapshot()).toMatchObject({
      available: true,
      chatLength: 0,
      mainApi: '',
      userName: '用户',
      characterId: null,
      extensionSettingsAvailable: false,
    });

    const throwingGetter = createHostStateGateway(() => {
      throw new Error('boom');
    });
    expect(throwingGetter.getExtensionSettings()).toBeUndefined();
    expect(throwingGetter.saveExtensionSettingsDebounced()).toBe(false);
    expect(throwingGetter.getHostContextSnapshot().available).toBe(false);
  });
});

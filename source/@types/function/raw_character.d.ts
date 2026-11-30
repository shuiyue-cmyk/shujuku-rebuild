declare class RawCharacter {
  constructor(characterData: SillyTavern.v1CharData);

  static find({
    name,
    allowAvatar,
  }?: {
    name: LiteralUnion<'current', string>;
    allowAvatar?: boolean;
  }): SillyTavern.v1CharData;

  static findCharacterIndex(name: string): any;

  static getChatsFromFiles(data: any[], isGroupChat: boolean): Promise<Record<string, any>>;

  getCardData(): SillyTavern.v1CharData;

  getAvatarId(): string;

  getRegexScripts(): Array<{
    id: string;
    scriptName: string;
    findRegex: string;
    replaceString: string;
    trimStrings: string[];
    placement: number[];
    disabled: boolean;
    markdownOnly: boolean;
    promptOnly: boolean;
    runOnEdit: boolean;
    substituteRegex: number | boolean;
    minDepth: number;
    maxDepth: number;
  }>;

  getCharacterBook(): {
    name: string;
    entries: Array<{
      keys: string[];
      secondary_keys?: string[];
      comment: string;
      content: string;
      constant: boolean;
      selective: boolean;
      insertion_order: number;
      enabled: boolean;
      position: string;
      extensions: any;
      id: number;
    }>;
  } | null;

  getWorldName(): string;
}

declare function getCharData(name: LiteralUnion<'current', string>): SillyTavern.v1CharData | null;

declare function getCharAvatarPath(name: LiteralUnion<'current', string>): string | null;

declare function getChatHistoryBrief(
  name: LiteralUnion<'current', string>,
  allowAvatar?: boolean,
): Promise<any[] | null>;

declare function getChatHistoryDetail(data: any[], isGroupChat?: boolean): Promise<Record<string, any> | null>;

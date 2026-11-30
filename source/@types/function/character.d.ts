type Character = {
  avatar: `${string}.png` | Blob;
  version: string;
  creator: string;
  creator_notes: string;

  worldbook: string | null;
  description: string;
  first_messages: string[];

  extensions: {
    regex_scripts: TavernRegex[];
    tavern_helper: {
      scripts: ScriptTree[];
      variables: Record<string, any>;
    };
    [other: string]: any;
  };
};

declare function getCharacterNames(): string[];

declare function getCurrentCharacterName(): string | null;

declare function createCharacter(
  character_name: Exclude<string, 'current'>,
  character?: PartialDeep<Character>,
): Promise<boolean>;

declare function createOrReplaceCharacter(
  character_name: Exclude<string, 'current'>,
  character?: PartialDeep<Character>,
  options?: ReplaceCharacterOptions,
): Promise<boolean>;

declare function deleteCharacter(
  character_name: LiteralUnion<'current', string>,
  options?: { delete_chats?: boolean },
): Promise<boolean>;

declare function getCharacter(character_name: LiteralUnion<'current', string>): Promise<Character>;

type ReplaceCharacterOptions = {
  render?: 'debounced' | 'immediate' | 'none';
};

declare function replaceCharacter(
  character_name: Exclude<string, 'current'>,
  character: PartialDeep<Character>,
  options?: ReplaceCharacterOptions,
): Promise<void>;

type CharacterUpdater = ((character: Character) => Character) | ((character: Character) => Promise<Character>);

declare function updateCharacterWith(
  character_name: LiteralUnion<'current', string>,
  updater: CharacterUpdater,
): Promise<Character>;

type FormatAsTavernRegexedStringOption = {
  depth?: number;
  character_name?: string;
};

declare function formatAsTavernRegexedString(
  text: string,
  source: 'user_input' | 'ai_output' | 'slash_command' | 'world_info' | 'reasoning',
  destination: 'display' | 'prompt',
  { depth, character_name }?: FormatAsTavernRegexedStringOption,
);

type TavernRegex = {
  id: string;
  script_name: string;
  enabled: boolean;
  scope?: 'global' | 'character';

  find_regex: string;
  replace_string: string;
  trim_strings: string[];

  source: {
    user_input: boolean;
    ai_output: boolean;
    slash_command: boolean;
    world_info: boolean;
  };

  destination: {
    display: boolean;
    prompt: boolean;
  };
  run_on_edit: boolean;

  min_depth: number | null;
  max_depth: number | null;
};

declare function isCharacterTavernRegexesEnabled(): boolean;

type TavernRegexOptionGlobal = {
  type: 'global';
};
type TavernRegexOptionCharacter = {
  type: 'character';
  name?: string | 'current';
};
type TavernRegexOptionPreset = {
  type: 'preset';
  name?: string | 'in_use';
};
type TavernRegexOption = TavernRegexOptionGlobal | TavernRegexOptionCharacter | TavernRegexOptionPreset;

declare function getTavernRegexes(option: TavernRegexOption): TavernRegex[];

type ReplaceTavernRegexesOption = {
  scope?: 'all' | 'global' | 'character';
};

declare function replaceTavernRegexes(regexes: TavernRegex[], option: TavernRegexOption): Promise<void>;

type TavernRegexUpdater =
  | ((regexes: TavernRegex[]) => TavernRegex[])
  | ((regexes: TavernRegex[]) => Promise<TavernRegex[]>);

declare function updateTavernRegexesWith(
  updater: TavernRegexUpdater,
  option: TavernRegexOption,
): Promise<TavernRegex[]>;

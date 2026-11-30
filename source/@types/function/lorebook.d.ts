type LorebookSettings = {
  selected_global_lorebooks: string[];
  scan_depth: number;
  context_percentage: number;
  budget_cap: number;
  min_activations: number;
  max_depth: number;
  max_recursion_steps: number;
  insertion_strategy: 'evenly' | 'character_first' | 'global_first';
  include_names: boolean;
  recursive: boolean;
  case_sensitive: boolean;
  match_whole_words: boolean;
  use_group_scoring: boolean;
  overflow_alert: boolean;
}

declare function getLorebookSettings(): LorebookSettings;
declare function setLorebookSettings(settings: Partial<LorebookSettings>): void;

declare function getLorebooks(): string[];

declare function deleteLorebook(lorebook: string): Promise<boolean>;

declare function createLorebook(lorebook: string): Promise<boolean>;

type CharLorebooks = {
  primary: string | null;
  additional: string[];
}

type GetCharLorebooksOption = {
  name?: string;
  type?: 'all' | 'primary' | 'additional';
}

declare function getCharLorebooks({ name, type }?: GetCharLorebooksOption): CharLorebooks;

declare function getCurrentCharPrimaryLorebook(): string | null;

declare function setCurrentCharLorebooks(lorebooks: Partial<CharLorebooks>): Promise<void>;

declare function getChatLorebook(): string | null;

declare function setChatLorebook(lorebook: string | null): Promise<void>;

declare function getOrCreateChatLorebook(lorebook?: string): Promise<string>;

declare function generate(config: GenerateConfig): Promise<string>;

declare function generateRaw(config: GenerateRawConfig): Promise<string>;

declare function getModelList(custom_api: { apiurl: string; key?: string }): Promise<string[]>;

declare function stopGenerationById(generation_id: string): boolean;

declare function stopAllGeneration(): boolean;

type GenerateConfig = {
  generation_id?: string;

  user_input?: string;

  image?: File | string | (File | string)[];

  should_stream?: boolean;

  should_silence?: boolean;

  overrides?: Overrides;

  injects?: Omit<InjectionPrompt, 'id'>[];

  max_chat_history?: 'all' | number;

  custom_api?: CustomApiConfig;
};

type GenerateRawConfig = GenerateConfig & {
  ordered_prompts?: (BuiltinPrompt | RolePrompt)[];
};

declare const builtin_prompt_default_order: BuiltinPrompt[];

type BuiltinPrompt =
  | 'world_info_before'
  | 'persona_description'
  | 'char_description'
  | 'char_personality'
  | 'scenario'
  | 'world_info_after'
  | 'dialogue_examples'
  | 'chat_history'
  | 'user_input';

type RolePrompt = {
  role: 'system' | 'assistant' | 'user';
  content: string;
  image?: File | string | (File | string)[];
};

type Overrides = {
  world_info_before?: string;
  persona_description?: string;
  char_description?: string;
  char_personality?: string;
  scenario?: string;
  world_info_after?: string;
  dialogue_examples?: string;

  chat_history?: {
    with_depth_entries?: boolean;
    author_note?: string;
    prompts?: RolePrompt[];
  };
};

type CustomApiConfig = {
  proxy_preset?: string;
  apiurl?: string;
  key?: string;
  model?: string;
  source?: string;

  max_tokens?: 'same_as_preset' | 'unset' | number;
  temperature?: 'same_as_preset' | 'unset' | number;
  frequency_penalty?: 'same_as_preset' | 'unset' | number;
  presence_penalty?: 'same_as_preset' | 'unset' | number;
  top_p?: 'same_as_preset' | 'unset' | number;
  top_k?: 'same_as_preset' | 'unset' | number;
};

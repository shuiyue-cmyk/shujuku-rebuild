type InjectionPrompt = {
  id: string;
  position: 'in_chat' | 'none';
  depth: number;

  role: 'system' | 'assistant' | 'user';
  content: string;

  filter?: (() => boolean) | (() => Promise<boolean>);
  should_scan?: boolean;
};

type injectPromptsOptions = {
  once?: boolean;
};

declare function injectPrompts(prompts: InjectionPrompt[], options?: injectPromptsOptions): { uninject: () => void };

declare function uninjectPrompts(ids: string[]): void;

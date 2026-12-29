import type { InjectionKey, Ref } from 'vue';

export const showHelpKey: InjectionKey<Readonly<Ref<boolean>>> = Symbol('showHelp');

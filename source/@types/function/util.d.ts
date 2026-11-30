declare function substitudeMacros(text: string): string;

declare function getLastMessageId(): number;

declare function errorCatched<T extends any[], U>(fn: (...args: T) => U): (...args: T) => U;

declare function getMessageId(iframe_name: string): number;

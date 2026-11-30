declare function importRawCharacter(filename: string, content: Blob): Promise<Response>;

declare function importRawChat(filename: string, content: string): Promise<Response>;

declare function importRawPreset(filename: string, content: string): Promise<boolean>;

declare function importRawWorldbook(filename: string, content: string): Promise<Response>;

declare function importRawTavernRegex(filename: string, content: string): boolean;

declare function getButtonEvent(button_name: string): string;

declare function getScriptButtons(): ScriptButton[];

declare function replaceScriptButtons(buttons: ScriptButton[]): void;

declare function updateScriptButtonsWith(updater: (buttons: ScriptButton[]) => ScriptButton[]): ScriptButton[];

declare function updateScriptButtonsWith(
  updater: (buttons: ScriptButton[]) => Promise<ScriptButton[]>,
): Promise<ScriptButton[]>;

declare function appendInexistentScriptButtons(buttons: ScriptButton[]): void;

declare function getScriptName(): string;

declare function getScriptInfo(): string;

declare function replaceScriptInfo(info: string): void;

type VariableOptionNormal = {
  type: 'chat' | 'preset' | 'global';
};
type VariableOptionCharacter = {
  type: 'character';
};
type VariableOptionMessage = {
  type: 'message';
  message_id?: number | 'latest';
};
type VariableOptionScript = {
  type: 'script';
  script_id?: string;
};
type VariableOptionExtension = {
  type: 'extension';
  extension_id: string;
};
type VariableOption = VariableOptionNormal | VariableOptionCharacter | VariableOptionMessage | VariableOptionScript | VariableOptionExtension;

declare function getVariables(option: VariableOption): Record<string, any>;

declare function replaceVariables(variables: Record<string, any>, option: VariableOption): void;

declare function updateVariablesWith(
  updater: (variables: Record<string, any>) => Record<string, any>,
  option: VariableOption,
): Record<string, any>;

declare function updateVariablesWith(
  updater: (variables: Record<string, any>) => Promise<Record<string, any>>,
  option: VariableOption,
): Promise<Record<string, any>>;

declare function insertOrAssignVariables(variables: Record<string, any>, option: VariableOption): Record<string, any>;

declare function insertVariables(variables: Record<string, any>, option: VariableOption): Record<string, any>;

declare function deleteVariable(
  variable_path: string,
  option: VariableOption,
): { variables: Record<string, any>; delete_occurred: boolean };

declare function registerVariableSchema(
  schema: z.ZodType<any>,
  option: { type: 'global' | 'preset' | 'character' | 'chat' | 'message' },
): void;

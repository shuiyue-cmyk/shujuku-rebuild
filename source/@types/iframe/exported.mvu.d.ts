declare namespace Mvu {
  type MvuData = {
    initialized_lorebooks: Record<string, any[]>;

    stat_data: Record<string, any>;

    [key: string]: any;
  };

  type CommandInfo = SetCommandInfo | InsertCommandInfo | DeleteCommandInfo | AddCommandInfo | MoveCommandInfo;
  type SetCommandInfo = {
    type: 'set';
    full_match: string;
    args:
      | [path: string, new_value_literal: string]
      | [path: string, expected_old_value_literal: string, new_value_literal: string];
    reason: string;
  };
  type InsertCommandInfo = {
    type: 'insert';
    full_match: string;
    args:
      | [path: string, value_literal: string]
      | [path: string, index_or_key_literal: string, value_literal: string];
    reason: string;
  };
  type DeleteCommandInfo = {
    type: 'delete';
    full_match: string;
    args: [path: string] | [path: string, index_or_key_or_value_literal: string];
    reason: string;
  };
  type AddCommandInfo = {
    type: 'add';
    full_match: string;
    args: [path: string, delta_or_toggle_literal: string];
    reason: string;
  };
  type MoveCommandInfo = {
    type: 'move';
    full_match: string;
    args: [from: string, to: string];
    reason: string;
  };
}

declare const Mvu: {
  events: {
    VARIABLE_INITIALIZED: 'mag_variable_initiailized';

    VARIABLE_UPDATE_STARTED: 'mag_variable_update_started';

    COMMAND_PARSED: 'mag_command_parsed';

    VARIABLE_UPDATE_ENDED: 'mag_variable_update_ended';

    BEFORE_MESSAGE_UPDATE: 'mag_before_message_update';
  };

  getMvuData: (options: VariableOption) => Mvu.MvuData;

  replaceMvuData: (mvu_data: Mvu.MvuData, options: VariableOption) => Promise<void>;

  parseMessage: (message: string, old_data: Mvu.MvuData) => Promise<Mvu.MvuData>;

  isDuringExtraAnalysis: () => boolean;
};

interface ListenerType {
  [Mvu.events.VARIABLE_INITIALIZED]: (variables: Mvu.MvuData, swipe_id: number) => void;

  [Mvu.events.VARIABLE_UPDATE_STARTED]: (variables: Mvu.MvuData) => void;

  [Mvu.events.COMMAND_PARSED]: (variables: Mvu.MvuData, commands: Mvu.CommandInfo[], message_content: string) => void;

  [Mvu.events.VARIABLE_UPDATE_ENDED]: (variables: Mvu.MvuData, variables_before_update: Mvu.MvuData) => void;

  [Mvu.events.BEFORE_MESSAGE_UPDATE]: (context: { variables: Mvu.MvuData; message_content: string }) => void;
}

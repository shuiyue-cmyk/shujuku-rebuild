declare function retrieveDisplayedMessage(message_id: number): JQuery<HTMLDivElement>;

type FormatAsDisplayedMessageOption = {
  message_id?: 'last' | 'last_user' | 'last_char' | number;
};

declare function formatAsDisplayedMessage(text: string, { message_id }?: FormatAsDisplayedMessageOption): string;

declare function refreshOneMessage(message_id: number, $mes?: JQuery): Promise<void>;

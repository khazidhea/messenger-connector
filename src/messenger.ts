export type MessengerName = 'telegram' | 'whatsapp';

export interface Chat {
  id: string;
  title: string;
  kind: 'person' | 'group' | 'channel';
  /** Opens the chat in the messenger, when it can be linked. */
  link?: string;
  unread: number;
  /** Unix time, seconds. */
  lastMessageAt?: number;
}

export interface Message {
  id: string;
  chatId: string;
  chatTitle: string;
  /** Unix time, seconds. */
  ts: number;
  from: string;
  outgoing: boolean;
  text: string;
  link?: string;
}

export type LinkState =
  | { status: 'off'; error?: string; retry?: boolean }
  | { status: 'linking'; qr?: string }
  | { status: 'password'; error?: string }
  | { status: 'connecting'; error?: string }
  | { status: 'on'; account: string; note?: string };

export interface Messenger {
  readonly name: MessengerName;
  readonly state: LinkState;
  chats(): Promise<Chat[]>;
  /** Chats by name, past the recent ones that `chats` returns. Absent when `chats` returns them all. */
  find?(query: string): Promise<Chat[]>;
  /** From new to old. `before` is a message id from an earlier page. */
  history(chatId: string, options: { limit: number; before?: string; since?: number }): Promise<Message[]>;
  search(query: string, options: { limit: number; chatId?: string; since?: number }): Promise<Message[]>;
  send(chatId: string, text: string): Promise<void>;
  /** Restores a saved session, if there is one. */
  start(): Promise<void>;
  /** Closes the connection and keeps the session. */
  stop(): Promise<void>;
  /** Logs out and erases everything saved for this messenger. */
  unlink(): Promise<void>;
}

/** A refusal Claude and the owner may read; other errors are logged and shown as a general failure. */
export class UserError extends Error {}

export function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

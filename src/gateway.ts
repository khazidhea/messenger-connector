import { UserError, type Chat, type Message, type Messenger, type MessengerName } from './messenger.ts';
import type { Store } from './store.ts';

const SENDS_PER_DAY = 50;
const CHAT_LIMIT = 500;

export interface Access {
  /** `except`: every chat but the hidden ones. `only`: just the shown ones. */
  mode: 'except' | 'only';
  /** Two lists, so that switching the mode never turns the private chats into the only open ones. */
  hidden: string[];
  shown: string[];
  sending: boolean;
}

/** The chat where Telegram sends login codes: the only one closed from the start. */
export const LOGIN_CODES = 'telegram:777000';
const DEFAULT: Access = { mode: 'except', hidden: [LOGIN_CODES], shown: [], sending: false };

export type FoundChat = Chat & { messenger: MessengerName };
export type FoundMessage = Message & { messenger: MessengerName };

/** The only way to messages for Claude: applies the owner's access settings to every call. */
export class Gateway {
  readonly messengers: Record<MessengerName, Messenger>;
  readonly #store: Store;

  constructor(messengers: Record<MessengerName, Messenger>, store: Store) {
    this.messengers = messengers;
    this.#store = store;
  }

  get access(): Access {
    const saved = this.#store.get<Partial<Access> & { marked?: string[] }>('settings', 'access');
    if (!saved?.marked) return { ...DEFAULT, ...saved };
    // Version 0.1 kept one list for both modes.
    const { marked, ...rest } = saved;
    return { ...DEFAULT, ...rest, ...(saved.mode === 'only' ? { shown: marked } : { hidden: [...DEFAULT.hidden, ...marked] }) };
  }

  setAccess(access: Access): void {
    this.#store.set('settings', 'access', access);
  }

  allowed(messenger: MessengerName, chatId: string, access = this.access): boolean {
    const key = chatKey(messenger, chatId);
    return access.mode === 'only' ? access.shown.includes(key) : !access.hidden.includes(key);
  }

  async chats(options: { messenger?: MessengerName; since?: number; unread?: boolean; query?: string; limit: number }): Promise<FoundChat[]> {
    const access = this.access;
    const query = options.query?.toLocaleLowerCase();
    const found = await this.#each(options.messenger, async (messenger) =>
      (await messenger.chats())
        .filter((chat) => this.allowed(messenger.name, chat.id, access))
        .map((chat) => ({ ...chat, messenger: messenger.name })),
    );
    return found
      .filter((chat) => options.since === undefined || (chat.lastMessageAt ?? 0) >= options.since)
      .filter((chat) => !options.unread || chat.unread > 0)
      .filter((chat) => query === undefined || chat.title.toLocaleLowerCase().includes(query))
      .sort((a, b) => (b.lastMessageAt ?? 0) - (a.lastMessageAt ?? 0))
      .slice(0, Math.min(options.limit, CHAT_LIMIT));
  }

  async history(messenger: MessengerName, chatId: string, options: { limit: number; before?: string; since?: number }): Promise<FoundMessage[]> {
    const found = await this.#open(messenger, chatId).history(chatId, options);
    return found.map((message) => ({ ...message, messenger }));
  }

  async search(query: string, options: { messenger?: MessengerName; chatId?: string; since?: number; limit: number }): Promise<FoundMessage[]> {
    if (options.chatId !== undefined) {
      if (!options.messenger) throw new UserError('Pass messenger together with chat_id.');
      const found = await this.#open(options.messenger, options.chatId).search(query, options);
      return found.map((message) => ({ ...message, messenger: options.messenger! }));
    }
    const access = this.access;
    const found = await this.#each(options.messenger, async (messenger) =>
      (await messenger.search(query, { since: options.since, limit: 100 }))
        .filter((message) => this.allowed(messenger.name, message.chatId, access))
        .map((message) => ({ ...message, messenger: messenger.name })),
    );
    return found.sort((a, b) => b.ts - a.ts).slice(0, options.limit);
  }

  async send(messenger: MessengerName, chatId: string, text: string): Promise<void> {
    if (!this.access.sending) throw new UserError('Sending is turned off. The owner can turn it on at /admin.');
    const target = this.#open(messenger, chatId);
    const known = (await target.chats()).find((chat) => chat.id === chatId);
    if (!known) throw new UserError('No such chat. Messages go only to chats that already exist.');
    const day = new Date().toDateString();
    const sent = this.#store.get<number>('sent', day) ?? 0;
    if (sent >= SENDS_PER_DAY) throw new UserError(`Daily limit reached: ${SENDS_PER_DAY} messages. It protects the account from being blocked.`);
    this.#store.set('sent', day, sent + 1, 2 * 86_400);
    await target.send(chatId, text);
  }

  /** A linked messenger and a chat the owner opened; a closed chat looks the same as a missing one. */
  #open(name: MessengerName, chatId: string): Messenger {
    const messenger = this.messengers[name];
    if (messenger.state.status !== 'on') throw new UserError(`${name} is not connected. The owner can connect it at /admin.`);
    if (!this.allowed(name, chatId)) throw new UserError('No such chat, or the owner has not opened it to Claude at /admin.');
    return messenger;
  }

  async #each<T>(only: MessengerName | undefined, read: (messenger: Messenger) => Promise<T[]>): Promise<T[]> {
    const ready = Object.values(this.messengers).filter(
      (messenger) => messenger.state.status === 'on' && (only === undefined || messenger.name === only),
    );
    if (!ready.length) throw new UserError('No connected messenger. The owner can connect one at /admin.');
    return (await Promise.all(ready.map(read))).flat();
  }
}

export function chatKey(messenger: MessengerName, chatId: string): string {
  return `${messenger}:${chatId}`;
}

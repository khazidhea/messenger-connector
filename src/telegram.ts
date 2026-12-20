import { MemoryStorage, PeersIndex, TelegramClient, parsePeer, type Message as TgMessage, type Peer } from '@mtcute/node';
import { UserError, describe, type Chat, type LinkState, type Message, type Messenger } from './messenger.ts';
import type { Store } from './store.ts';

interface Session {
  apiId: number;
  apiHash: string;
  session: string;
}

const DIALOGS = 500;
const CHATS_FRESH_MS = 30_000;
const LINK_TIMEOUT_MS = 15 * 60_000;
const REVOKED = /AUTH_KEY_UNREGISTERED|SESSION_REVOKED|SESSION_EXPIRED|USER_DEACTIVATED|AUTH_KEY_DUPLICATED/;

export class Telegram implements Messenger {
  readonly name = 'telegram';
  state: LinkState = { status: 'off' };
  readonly #store: Store;
  #client: TelegramClient | undefined;
  #chats: { at: number; list: Chat[] } | undefined;
  /** Keys of a login nobody scanned in time, so that the owner need not type them again. */
  #keys: { apiId: number; apiHash: string } | undefined;
  #linking: { abort: AbortController; password?: (value: string) => void } | undefined;

  constructor(store: Store) {
    this.#store = store;
  }

  async start(): Promise<void> {
    const saved = this.#store.get<Session>('telegram', 'session');
    if (!saved) return;
    this.state = { status: 'connecting' };
    const client = this.#create(saved.apiId, saved.apiHash, true);
    try {
      await client.importSession(saved.session);
      await client.connect();
      const me = await client.getMe();
      this.#client = client;
      this.state = { status: 'on', account: me.displayName };
    } catch (error) {
      await client.destroy().catch(() => {});
      if (REVOKED.test(describe(error))) return this.#revoked();
      this.state = { status: 'connecting', error: 'Не удалось связаться с Telegram, пробую ещё раз через минуту.' };
      setTimeout(() => void this.start(), 60_000).unref();
    }
  }

  /** Shows a new QR code after the time ran out, with the same keys. */
  relink(): void {
    if (!this.#keys) throw new UserError('Введите api_id и api_hash.');
    this.link(this.#keys.apiId, this.#keys.apiHash);
  }

  /** Starts a QR login; the code and the password request appear in `state`. */
  link(apiId: number, apiHash: string): void {
    if (this.state.status !== 'off') throw new UserError('Telegram уже подключается или подключён.');
    const client = this.#create(apiId, apiHash, false);
    const abort = new AbortController();
    const timeout = setTimeout(() => abort.abort(new Error('timeout')), LINK_TIMEOUT_MS);
    this.#linking = { abort };
    this.#keys = undefined;
    this.state = { status: 'linking' };
    let wrongPassword = false;

    client
      .signInQr({
        abortSignal: abort.signal,
        onUrlUpdated: (url) => {
          this.state = { status: 'linking', qr: url };
        },
        password: () =>
          new Promise<string>((resolve, reject) => {
            this.state = { status: 'password', error: wrongPassword ? 'Пароль не подошёл.' : undefined };
            if (this.#linking) this.#linking.password = resolve;
            abort.signal.addEventListener('abort', () => reject(abort.signal.reason), { once: true });
          }),
        invalidPasswordCallback: () => {
          wrongPassword = true;
        },
      })
      .then(async (me) => {
        const session: Session = { apiId, apiHash, session: await client.exportSession() };
        this.#store.set('telegram', 'session', session);
        this.#client = client;
        this.state = { status: 'on', account: me.displayName };
      })
      .catch(async (error) => {
        await client.destroy().catch(() => {});
        const retry = describe(error) === 'timeout';
        if (retry) this.#keys = { apiId, apiHash };
        this.state = { status: 'off', error: linkError(error), retry };
      })
      .finally(() => {
        clearTimeout(timeout);
        this.#linking = undefined;
      });
  }

  password(value: string): void {
    if (this.state.status !== 'password') return;
    this.state = { status: 'linking' };
    this.#linking?.password?.(value);
  }

  async chats(): Promise<Chat[]> {
    if (this.#chats && Date.now() - this.#chats.at < CHATS_FRESH_MS) return this.#chats.list;
    const list = await this.#call((client) => readChats(client));
    this.#chats = { at: Date.now(), list };
    return list;
  }

  async find(query: string): Promise<Chat[]> {
    const found = await this.#call((client) => client.call({ _: 'contacts.search', q: query, limit: 50 }));
    const peers = PeersIndex.from(found);
    return found.myResults.map((peer) => ({ ...toChat(parsePeer(peer, peers)), unread: 0 }));
  }

  async history(chatId: string, options: { limit: number; before?: string; since?: number }): Promise<Message[]> {
    const found = await this.#withPeers((client) =>
      client.getHistory(Number(chatId), {
        limit: options.limit,
        offset: options.before === undefined ? undefined : { id: Number(options.before), date: 0 },
      }),
    );
    return found.filter((message) => options.since === undefined || seconds(message.date) >= options.since).map(toMessage);
  }

  async search(query: string, options: { limit: number; chatId?: string; since?: number }): Promise<Message[]> {
    const minDate = options.since === undefined ? undefined : new Date(options.since * 1000);
    const found = await this.#withPeers<TgMessage[]>((client) =>
      options.chatId === undefined
        ? client.searchGlobal({ query, limit: options.limit, minDate })
        : client.searchMessages({ query, chatId: Number(options.chatId), limit: options.limit, minDate }),
    );
    return found.map(toMessage);
  }

  async send(chatId: string, text: string): Promise<void> {
    await this.#withPeers((client) => client.sendText(Number(chatId), text, { disableWebPreview: true }));
    this.#chats = undefined;
  }

  async stop(): Promise<void> {
    this.#linking?.abort.abort(new Error('stopped'));
    await this.#client?.destroy();
    this.#client = undefined;
  }

  async unlink(): Promise<void> {
    await this.#client?.logOut().catch((error) => console.error('telegram: log out failed:', describe(error)));
    await this.stop();
    this.#store.clear('telegram');
    this.#chats = undefined;
    this.#keys = undefined;
    this.state = { status: 'off' };
  }

  #create(apiId: number, apiHash: string, quiet: boolean): TelegramClient {
    return new TelegramClient({
      apiId,
      apiHash,
      storage: new MemoryStorage(),
      disableUpdates: quiet,
      logLevel: 1,
      initConnectionOptions: { deviceModel: 'Claude connector', appVersion: '0.1' },
    });
  }

  /** Telegram needs an access hash for each chat; after a restart they come with the chat list. */
  async #withPeers<T>(work: (client: TelegramClient) => Promise<T>): Promise<T> {
    if (!this.#chats) await this.chats();
    return this.#call(work);
  }

  async #call<T>(work: (client: TelegramClient) => Promise<T>): Promise<T> {
    if (!this.#client || this.state.status !== 'on') throw new UserError('Telegram is not connected. The owner can connect it at /admin.');
    try {
      return await work(this.#client);
    } catch (error) {
      if (REVOKED.test(describe(error))) await this.#revoked();
      throw error;
    }
  }

  async #revoked(): Promise<void> {
    await this.stop().catch(() => {});
    this.#store.clear('telegram');
    this.#chats = undefined;
    this.state = { status: 'off', error: 'Telegram завершил сеанс. Подключите его заново.' };
  }
}

async function readChats(client: TelegramClient): Promise<Chat[]> {
  const list: Chat[] = [];
  // shortcut: the 500 newest dialogs. Telegram answers a longer scan with FLOOD_WAIT; `find` reaches the rest.
  for await (const { peer, unreadCount, lastMessage } of client.iterDialogs({ limit: DIALOGS, archived: 'keep' })) {
    list.push({
      ...toChat(peer),
      unread: unreadCount,
      lastMessageAt: lastMessage ? seconds(lastMessage.date) : undefined,
    });
  }
  return list;
}

function linkError(error: unknown): string {
  const text = describe(error);
  if (/API_ID_INVALID|API_ID_PUBLISHED_FLOOD/.test(text)) return 'Telegram не принял api_id или api_hash. Скопируйте их ещё раз с my.telegram.org.';
  if (text === 'timeout') return 'Код не отсканировали за 15 минут.';
  if (text === 'stopped') return 'Подключение отменено.';
  if (/FLOOD_WAIT/.test(text)) return 'Слишком много попыток. Telegram просит подождать, попробуйте позже.';
  console.error('telegram: link failed:', text);
  return 'Не получилось подключиться. Попробуйте ещё раз.';
}

function seconds(date: Date): number {
  return Math.floor(date.getTime() / 1000);
}

function toChat(peer: Peer): Omit<Chat, 'unread'> {
  return { id: String(peer.id), title: peer.displayName, kind: kind(peer), link: chatLink(peer) };
}

function kind(peer: Peer): Chat['kind'] {
  if (peer.type === 'user') return 'person';
  return peer.chatType === 'channel' ? 'channel' : 'group';
}

function chatLink(peer: Peer): string | undefined {
  if (peer.username) return `https://t.me/${peer.username}`;
  if (peer.type === 'user') return peer.phoneNumber ? `https://t.me/+${peer.phoneNumber}` : undefined;
  return undefined;
}

export function toMessage(message: TgMessage): Message {
  const chat = message.chat;
  return {
    id: String(message.id),
    chatId: String(chat.id),
    chatTitle: chat.displayName,
    ts: seconds(message.date),
    from: message.isOutgoing ? 'me' : message.sender.displayName,
    outgoing: message.isOutgoing,
    text: [attachment(message), message.text].filter(Boolean).join(' ') || '[служебное сообщение]',
    link: chat.type === 'chat' && (chat.chatType === 'channel' || chat.chatType === 'supergroup') ? message.link : chatLink(chat),
  };
}

function attachment(message: TgMessage): string {
  const media = message.media;
  switch (media?.type) {
    case undefined:
    case 'webpage':
      return '';
    case 'photo':
      return '[фото]';
    case 'voice':
      return `[голосовое, ${media.duration} с]`;
    case 'video':
      return media.isRound ? '[видеосообщение]' : '[видео]';
    case 'audio':
      return `[аудио: ${media.title ?? media.fileName ?? 'без названия'}]`;
    case 'document':
      return `[файл: ${media.fileName ?? 'без названия'}]`;
    case 'sticker':
      return `[стикер ${media.emoji}]`;
    case 'contact':
      return `[контакт: ${media.firstName} ${media.phoneNumber}]`;
    case 'poll':
      return `[опрос: ${media.question}]`;
    default:
      return `[${media?.type}]`;
  }
}

import {
  Browsers,
  BufferJSON,
  DisconnectReason,
  extractMessageContent,
  initAuthCreds,
  isJidBroadcast,
  isJidGroup,
  isJidNewsletter,
  isLidUser,
  jidNormalizedUser,
  makeWASocket,
  proto,
  toNumber,
  type AuthenticationState,
  type BaileysEventMap,
  type SignalDataTypeMap,
  type WAMessage,
  type WAMessageKey,
  type WASocket,
} from 'baileys';
import { UserError, describe, type Chat, type LinkState, type Message, type Messenger } from './messenger.ts';
import type { Store, StoredMessage } from './store.ts';

interface ChatRow {
  id: string;
  subject?: string;
  unread: number;
  lastMessageAt?: number;
}

interface NameRow {
  id: string;
  /** Name in the owner's address book. */
  saved?: string;
  /** Name the person chose, or a verified business name. */
  shown?: string;
}

const AUTH = 'wa_auth';
const CHATS = 'wa_chats';
const NAMES = 'wa_names';

/**
 * WhatsApp as a linked device. WhatsApp has no history on its servers, so the phone sends recent
 * history once after linking and every later message is saved here as it arrives.
 */
export class WhatsApp implements Messenger {
  readonly name = 'whatsapp';
  state: LinkState = { status: 'off' };
  readonly #store: Store;
  #socket: WASocket | undefined;
  #auth: AuthenticationState | undefined;
  #chats = new Map<string, ChatRow>();
  #names = new Map<string, NameRow>();
  #retry: NodeJS.Timeout | undefined;
  #attempts = 0;
  // Events are handled one by one: a later edit must not overtake the message it edits.
  #queue: Promise<void> = Promise.resolve();

  readonly #open: typeof makeWASocket;

  constructor(store: Store, open = makeWASocket) {
    this.#store = store;
    this.#open = open;
  }

  async start(): Promise<void> {
    if (this.#store.get(AUTH, 'creds') === undefined) return;
    for (const row of this.#store.list<ChatRow>(CHATS)) this.#chats.set(row.id, row);
    for (const row of this.#store.list<NameRow>(NAMES)) this.#names.set(row.id, row);
    this.state = { status: 'connecting' };
    this.#connect();
  }

  /** Starts linking; the QR code appears in `state`. */
  link(): void {
    if (this.state.status !== 'off') throw new UserError('WhatsApp уже подключается или подключён.');
    this.#erase();
    this.state = { status: 'linking' };
    this.#connect();
  }

  async chats(): Promise<Chat[]> {
    return [...this.#chats.values()].map((row) => ({
      id: row.id,
      title: this.#title(row.id),
      kind: isJidGroup(row.id) ? 'group' : 'person',
      link: link(row.id),
      unread: row.unread,
      lastMessageAt: row.lastMessageAt,
    }));
  }

  async history(chatId: string, options: { limit: number; before?: string; since?: number }): Promise<Message[]> {
    let skipping = options.before !== undefined;
    // From the second of that message, not before it: several messages can share one second.
    const edge = options.before === undefined ? undefined : this.#store.message(chatId, options.before);
    if (skipping && !edge) throw new UserError('No message with this before_id in the chat.');
    const found: Message[] = [];
    for (const message of this.#store.messages({ chatId, since: options.since, before: edge && edge.ts + 1 })) {
      if (skipping) {
        skipping = message.id !== options.before;
        continue;
      }
      found.push(this.#toMessage(message));
      if (found.length === options.limit) break;
    }
    return found;
  }

  async search(query: string, options: { limit: number; chatId?: string; since?: number }): Promise<Message[]> {
    const wanted = query.toLocaleLowerCase();
    const found: Message[] = [];
    for (const message of this.#store.messages({ chatId: options.chatId, since: options.since })) {
      if (!message.text.toLocaleLowerCase().includes(wanted)) continue;
      found.push(this.#toMessage(message));
      if (found.length === options.limit) break;
    }
    return found;
  }

  async send(chatId: string, text: string): Promise<void> {
    if (!this.#socket || this.state.status !== 'on') throw new UserError('WhatsApp is not connected right now. Try again in a minute.');
    // No link preview: building one would make this server open a link Claude wrote.
    await this.#socket.sendMessage(chatId, { text, linkPreview: null });
  }

  async stop(): Promise<void> {
    clearTimeout(this.#retry);
    const socket = this.#socket;
    this.#socket = undefined;
    await socket?.end(undefined);
    await this.#queue;
  }

  async unlink(): Promise<void> {
    await this.#socket?.logout().catch((error) => console.error('whatsapp: log out failed:', describe(error)));
    await this.stop();
    this.#erase();
    this.state = { status: 'off' };
  }

  #erase(): void {
    for (const ns of [AUTH, CHATS, NAMES]) this.#store.clear(ns);
    this.#store.clearMessages();
    this.#chats.clear();
    this.#names.clear();
    this.#auth = undefined;
    this.#attempts = 0;
  }

  #connect(): void {
    const auth = (this.#auth ??= authState(this.#store));
    const socket = this.#open({
      auth,
      logger: silent,
      browser: Browsers.macOS('Chrome'),
      markOnlineOnConnect: false,
      syncFullHistory: true,
      shouldSyncHistoryMessage: () => true,
      shouldIgnoreJid: (jid) => Boolean(isJidBroadcast(jid) || isJidNewsletter(jid)),
    });
    this.#socket = socket;

    const on = <E extends keyof BaileysEventMap>(event: E, handle: (data: BaileysEventMap[E]) => void | Promise<void>) =>
      socket.ev.on(event, (data) => {
        if (this.#socket !== socket) return;
        this.#queue = this.#queue
          .then(() => handle(data))
          .catch((error) => console.error(`whatsapp: ${event} failed:`, describe(error)));
      });

    socket.ev.on('creds.update', () => {
      if (this.#auth === auth) this.#store.set(AUTH, 'creds', pack(auth.creds));
    });
    socket.ev.on('connection.update', (update) => {
      if (this.#socket !== socket) return;
      if (update.qr) this.state = { status: 'linking', qr: update.qr };
      if (update.connection === 'open') this.#opened(socket);
      if (update.connection === 'close') this.#closed(update.lastDisconnect?.error);
    });
    on('messaging-history.set', (history) => this.#saveHistory(history));
    on('messaging-history.status', () => this.#note(undefined));
    on('messages.upsert', ({ messages }) => this.#saveMessages(messages, true));
    on('messages.update', (updates) => this.#applyUpdates(updates));
    on('messages.delete', async (deleted) => {
      if (!('keys' in deleted)) return;
      for (const key of deleted.keys) if (key.remoteJid && key.id) this.#store.deleteMessage(await this.#jid(key.remoteJid), key.id);
    });
    on('chats.upsert', (chats) => this.#saveChats(chats));
    on('chats.update', (chats) => this.#saveChats(chats));
    on('contacts.upsert', (contacts) => this.#saveNames(contacts));
    on('contacts.update', (contacts) => this.#saveNames(contacts));
    on('groups.upsert', (groups) => this.#saveSubjects(groups));
    on('groups.update', (groups) => this.#saveSubjects(groups));
  }

  #opened(socket: WASocket): void {
    this.#attempts = 0;
    const me = socket.user;
    this.state = { status: 'on', account: me?.name ?? me?.verifiedName ?? phone(me?.id ?? ''), note: this.#chats.size ? undefined : 'Телефон передаёт историю. Не закрывайте на нём WhatsApp.' };
    socket
      .groupFetchAllParticipating()
      .then((groups) => this.#saveSubjects(Object.values(groups)))
      .catch((error) => console.error('whatsapp: groups failed:', describe(error)));
  }

  #closed(error: Error | undefined): void {
    this.#socket = undefined;
    const code = (error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
    const linked = Boolean(this.#auth?.creds.me);
    if (code === DisconnectReason.loggedOut || code === DisconnectReason.forbidden) {
      this.#erase();
      this.state = {
        status: 'off',
        error:
          code === DisconnectReason.forbidden
            ? 'WhatsApp ограничил этот аккаунт. Откройте WhatsApp на телефоне: там написано, что делать.'
            : 'WhatsApp отключил это устройство. Сохранённая переписка стёрта, подключите его заново.',
      };
      return;
    }
    if (!linked) {
      this.#erase();
      this.state = { status: 'off', error: 'QR-код не отсканировали вовремя. Начните ещё раз.' };
      return;
    }
    // Right after a scan WhatsApp closes the connection once and expects a new one.
    const restart = code === DisconnectReason.restartRequired;
    const seconds = restart ? 0 : code === DisconnectReason.connectionReplaced ? 300 : Math.min(2 ** this.#attempts++, 60);
    this.state = { status: 'connecting', error: restart ? undefined : 'Связь прервалась, подключаюсь снова.' };
    this.#retry = setTimeout(() => this.#connect(), seconds * 1000);
  }

  #note(note: string | undefined): void {
    if (this.state.status === 'on') this.state = { ...this.state, note };
  }

  async #saveHistory({ chats, contacts, messages, progress }: BaileysEventMap['messaging-history.set']): Promise<void> {
    await this.#saveNames(contacts);
    await this.#saveChats(chats);
    await this.#saveMessages(messages, false);
    if (typeof progress === 'number') this.#note(progress < 100 ? `Телефон передаёт историю: ${progress} %. Не закрывайте на нём WhatsApp.` : undefined);
  }

  async #saveMessages(messages: WAMessage[], live: boolean): Promise<void> {
    const rows: StoredMessage[] = [];
    for (const message of messages) {
      const { key } = message;
      const text = messageText(message.message);
      if (!key.remoteJid || !key.id || !text || isJidBroadcast(key.remoteJid) || isJidNewsletter(key.remoteJid) || message.isGroupStatus) continue;
      const chatId = await this.#jid(key.remoteJid, key.remoteJidAlt);
      const author = await this.#author(key, chatId);
      if (message.pushName && !key.fromMe) this.#saveName(author, { shown: message.pushName });
      rows.push({ id: key.id, chatId, ts: toNumber(message.messageTimestamp), author, outgoing: Boolean(key.fromMe), text });
    }
    this.#store.transaction(() => {
      for (const row of rows) {
        this.#store.saveMessage(row);
        const chat = this.#chats.get(row.chatId) ?? { id: row.chatId, unread: 0 };
        const unread = !live ? chat.unread : row.outgoing ? 0 : chat.unread + 1;
        this.#saveChat({ ...chat, unread, lastMessageAt: Math.max(chat.lastMessageAt ?? 0, row.ts) });
      }
    });
  }

  async #applyUpdates(updates: BaileysEventMap['messages.update']): Promise<void> {
    for (const { key, update } of updates) {
      if (!key.remoteJid || !key.id || !('message' in update)) continue;
      const chatId = await this.#jid(key.remoteJid, key.remoteJidAlt);
      if (!update.message) {
        this.#store.deleteMessage(chatId, key.id);
        continue;
      }
      const known = this.#store.message(chatId, key.id);
      const text = messageText(update.message.editedMessage?.message ?? update.message);
      // Only the author edits a message: anyone in a group can send an edit that points at someone else's.
      if (known && text && known.author === (await this.#author(key, chatId))) this.#store.saveMessage({ ...known, text });
    }
  }

  async #saveChats(chats: BaileysEventMap['chats.update']): Promise<void> {
    for (const update of chats) {
      if (!update.id || isJidBroadcast(update.id) || isJidNewsletter(update.id)) continue;
      const id = await this.#jid(update.id, update.pnJid ?? undefined);
      const chat = this.#chats.get(id) ?? { id, unread: 0 };
      const at = toNumber(update.conversationTimestamp);
      if (update.name && !isJidGroup(id)) this.#saveName(id, { saved: update.name });
      this.#saveChat({
        ...chat,
        subject: (isJidGroup(id) && update.name) || chat.subject,
        // -1 is the mark "unread" the owner put by hand.
        unread: typeof update.unreadCount === 'number' ? Math.abs(update.unreadCount) : chat.unread,
        lastMessageAt: Math.max(chat.lastMessageAt ?? 0, at) || undefined,
      });
    }
  }

  async #saveNames(contacts: BaileysEventMap['contacts.update']): Promise<void> {
    for (const contact of contacts) {
      if (!contact.id) continue;
      const id = await this.#jid(contact.id, contact.phoneNumber);
      this.#saveName(id, { saved: contact.name, shown: contact.verifiedName ?? contact.notify });
    }
  }

  #saveSubjects(groups: { id?: string; subject?: string }[]): void {
    for (const { id, subject } of groups) if (id && subject) this.#saveChat({ ...(this.#chats.get(id) ?? { id, unread: 0 }), subject });
  }

  #saveChat(row: ChatRow): void {
    this.#chats.set(row.id, row);
    this.#store.set(CHATS, row.id, row);
  }

  #saveName(id: string, name: { saved?: string; shown?: string }): void {
    const old = this.#names.get(id);
    const row = { id, saved: name.saved || old?.saved, shown: name.shown || old?.shown };
    if ((!row.saved && !row.shown) || (old && old.saved === row.saved && old.shown === row.shown)) return;
    this.#names.set(id, row);
    this.#store.set(NAMES, id, row);
  }

  #title(id: string): string {
    const me = this.#auth?.creds.me;
    if (me && (id === jidNormalizedUser(me.id) || id === jidNormalizedUser(me.lid))) return 'Заметки себе';
    const name = this.#names.get(id);
    return this.#chats.get(id)?.subject ?? name?.saved ?? name?.shown ?? (isJidGroup(id) ? 'Группа без названия' : phone(id));
  }

  #toMessage(row: StoredMessage): Message {
    return {
      id: row.id,
      chatId: row.chatId,
      chatTitle: this.#title(row.chatId),
      ts: row.ts,
      from: row.outgoing ? 'me' : this.#title(row.author),
      outgoing: row.outgoing,
      text: row.text,
      link: link(row.chatId),
    };
  }

  async #author(key: WAMessageKey, chatId: string): Promise<string> {
    if (key.fromMe) return 'me';
    return key.participant ? this.#jid(key.participant, key.participantAlt) : chatId;
  }

  /**
   * WhatsApp names one person by phone or by a hidden id (LID). The id a chat was first saved under stays:
   * otherwise the chat would split in two and a chat the owner has hidden would reappear under a new id.
   */
  async #jid(jid: string, alternative?: string | null): Promise<string> {
    const id = jidNormalizedUser(jid);
    if (isJidGroup(id) || this.#chats.has(id)) return id;
    const mapping = this.#socket?.signalRepository.lidMapping;
    const other =
      alternative || (isLidUser(id) ? await mapping?.getPNForLID(id) : await mapping?.getLIDForPN(id, { useUSync: false }));
    const otherId = other ? jidNormalizedUser(other) : undefined;
    if (otherId && (this.#chats.has(otherId) || isLidUser(id))) return otherId;
    return id;
  }
}

function phone(jid: string): string {
  const user = jidNormalizedUser(jid).split('@')[0] ?? '';
  return isLidUser(jid) ? 'Скрытый номер' : `+${user}`;
}

function link(jid: string): string | undefined {
  return jid.endsWith('@s.whatsapp.net') ? `https://wa.me/${jid.split('@')[0]}` : undefined;
}

export function messageText(message: proto.IMessage | null | undefined): string {
  const content = extractMessageContent(message);
  if (!content) return '';
  const parts = [
    content.conversation ?? content.extendedTextMessage?.text,
    content.imageMessage && `[фото] ${content.imageMessage.caption ?? ''}`,
    content.videoMessage && `[видео] ${content.videoMessage.caption ?? ''}`,
    content.ptvMessage && '[видеосообщение]',
    content.audioMessage && `[${content.audioMessage.ptt ? 'голосовое' : 'аудио'}, ${content.audioMessage.seconds ?? '?'} с]`,
    content.documentMessage && `[файл: ${content.documentMessage.fileName ?? 'без названия'}] ${content.documentMessage.caption ?? ''}`,
    content.stickerMessage && '[стикер]',
    content.contactMessage && `[контакт: ${content.contactMessage.displayName ?? ''}]`,
    content.contactsArrayMessage && '[контакты]',
    content.locationMessage && `[место] ${content.locationMessage.name ?? ''} ${content.locationMessage.address ?? ''}`,
    content.pollCreationMessage && `[опрос: ${content.pollCreationMessage.name ?? ''}]`,
    content.pollCreationMessageV3 && `[опрос: ${content.pollCreationMessageV3.name ?? ''}]`,
    content.orderMessage && `[заказ: ${content.orderMessage.orderTitle ?? ''}]`,
  ];
  return parts.filter(Boolean).join(' ').trim();
}

function pack(value: unknown): string {
  return JSON.stringify(value, BufferJSON.replacer);
}

function unpack<T>(value: string): T {
  return JSON.parse(value, BufferJSON.reviver) as T;
}

/** Keys of the linked device, in the encrypted store. */
function authState(store: Store): AuthenticationState {
  const creds = store.get<string>(AUTH, 'creds');
  return {
    creds: creds === undefined ? initAuthCreds() : unpack(creds),
    keys: {
      get: (type, ids) => {
        const found: { [id: string]: SignalDataTypeMap[typeof type] } = {};
        for (const id of ids) {
          const saved = store.get<string>(AUTH, `${type}:${id}`);
          if (saved === undefined) continue;
          const value = unpack<SignalDataTypeMap[typeof type]>(saved);
          found[id] =
            type === 'app-state-sync-key'
              ? (proto.Message.AppStateSyncKeyData.fromObject(value as object) as unknown as SignalDataTypeMap[typeof type])
              : value;
        }
        return found;
      },
      set: (data) => {
        store.transaction(() => {
          for (const [type, entries] of Object.entries(data)) {
            for (const [id, value] of Object.entries(entries ?? {})) {
              if (value) store.set(AUTH, `${type}:${id}`, pack(value));
              else store.delete(AUTH, `${type}:${id}`);
            }
          }
        });
      },
    },
  };
}

// Library logs can hold message contents, so they go nowhere.
const silent = {
  level: 'silent',
  child: () => silent,
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
};

import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

export interface StoredMessage {
  id: string;
  chatId: string;
  /** Unix time, seconds. */
  ts: number;
  /** Id of the sender, or "me". */
  author: string;
  outgoing: boolean;
  text: string;
}

/**
 * One SQLite file. Values are encrypted with AES-256-GCM and row ids are keyed hashes, so the file
 * alone shows neither texts nor names nor phone numbers: only row counts and message times.
 */
export class Store {
  readonly #db: DatabaseSync;
  readonly #encKey: Buffer;
  readonly #macKey: Buffer;

  constructor(path: string, secret: string) {
    this.#encKey = Buffer.from(hkdfSync('sha256', secret, '', 'messenger-connector/encrypt', 32));
    this.#macKey = Buffer.from(hkdfSync('sha256', secret, '', 'messenger-connector/index', 32));
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.#db = new DatabaseSync(path);
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS kv (
        ns TEXT NOT NULL, id TEXT NOT NULL, value BLOB NOT NULL, expires INTEGER,
        PRIMARY KEY (ns, id)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS messages (
        chat TEXT NOT NULL, id TEXT NOT NULL, ts INTEGER NOT NULL, value BLOB NOT NULL,
        PRIMARY KEY (chat, id)
      );
      CREATE INDEX IF NOT EXISTS messages_ts ON messages (ts);
    `);
    // Row ids depend on the key, so with another key the mark is simply not found.
    const used = this.#db.prepare('SELECT 1 FROM kv LIMIT 1').get() !== undefined;
    if (used && this.get('meta', 'key') !== 'ok')
      throw new Error('ENCRYPTION_KEY не подходит к сохранённым данным. Верните прежний ключ или удалите том с данными.');
    this.set('meta', 'key', 'ok');
  }

  #hash(ns: string, id: string): string {
    return createHmac('sha256', this.#macKey).update(`${ns}\0${id}`).digest('hex');
  }

  #seal(value: unknown, row: string): Buffer {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#encKey, iv).setAAD(Buffer.from(row));
    const body = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), body]);
  }

  #open<T>(sealed: Uint8Array, row: string): T {
    const data = Buffer.from(sealed);
    const decipher = createDecipheriv('aes-256-gcm', this.#encKey, data.subarray(0, 12), { authTagLength: 16 });
    decipher.setAAD(Buffer.from(row)).setAuthTag(data.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8')) as T;
  }

  transaction(work: () => void): void {
    this.#db.exec('BEGIN');
    try {
      work();
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  get<T>(ns: string, id: string): T | undefined {
    const row = this.#hash(ns, id);
    const found = this.#db
      .prepare('SELECT value FROM kv WHERE ns = ? AND id = ? AND (expires IS NULL OR expires > ?)')
      .get(ns, row, now()) as { value: Uint8Array } | undefined;
    return found && this.#open<T>(found.value, row);
  }

  /** `ttl` is in seconds; without it the value stays until deleted. */
  set(ns: string, id: string, value: unknown, ttl?: number): void {
    const row = this.#hash(ns, id);
    this.#db
      .prepare('INSERT OR REPLACE INTO kv (ns, id, value, expires) VALUES (?, ?, ?, ?)')
      .run(ns, row, this.#seal(value, row), ttl === undefined ? null : now() + ttl);
  }

  delete(ns: string, id: string): void {
    this.#db.prepare('DELETE FROM kv WHERE ns = ? AND id = ?').run(ns, this.#hash(ns, id));
  }

  list<T>(ns: string): T[] {
    const rows = this.#db
      .prepare('SELECT id, value FROM kv WHERE ns = ? AND (expires IS NULL OR expires > ?)')
      .all(ns, now()) as { id: string; value: Uint8Array }[];
    return rows.map((row) => this.#open<T>(row.value, row.id));
  }

  clear(ns: string): void {
    this.#db.prepare('DELETE FROM kv WHERE ns = ?').run(ns);
  }

  saveMessage(message: StoredMessage): void {
    const chat = this.#hash('chat', message.chatId);
    const id = this.#hash('message', message.id);
    this.#db
      .prepare('INSERT OR REPLACE INTO messages (chat, id, ts, value) VALUES (?, ?, ?, ?)')
      .run(chat, id, message.ts, this.#seal(message, chat + id));
  }

  message(chatId: string, messageId: string): StoredMessage | undefined {
    const chat = this.#hash('chat', chatId);
    const id = this.#hash('message', messageId);
    const row = this.#db.prepare('SELECT value FROM messages WHERE chat = ? AND id = ?').get(chat, id) as
      | { value: Uint8Array }
      | undefined;
    return row && this.#open<StoredMessage>(row.value, chat + id);
  }

  deleteMessage(chatId: string, messageId: string): void {
    this.#db
      .prepare('DELETE FROM messages WHERE chat = ? AND id = ?')
      .run(this.#hash('chat', chatId), this.#hash('message', messageId));
  }

  /** Messages from new to old. shortcut: search decrypts row by row, add an index if an account passes ~500k messages. */
  *messages(filter: { chatId?: string; before?: number; since?: number } = {}): Generator<StoredMessage> {
    const where = ['1'];
    const values: SQLInputValue[] = [];
    if (filter.chatId !== undefined) {
      where.push('chat = ?');
      values.push(this.#hash('chat', filter.chatId));
    }
    if (filter.before !== undefined) {
      where.push('ts < ?');
      values.push(filter.before);
    }
    if (filter.since !== undefined) {
      where.push('ts >= ?');
      values.push(filter.since);
    }
    const rows = this.#db
      .prepare(`SELECT chat, id, value FROM messages WHERE ${where.join(' AND ')} ORDER BY ts DESC, rowid DESC`)
      .iterate(...values) as Iterable<{ chat: string; id: string; value: Uint8Array }>;
    for (const row of rows) yield this.#open<StoredMessage>(row.value, row.chat + row.id);
  }

  messageCount(): number {
    return (this.#db.prepare('SELECT count(*) AS n FROM messages').get() as { n: number }).n;
  }

  clearMessages(): void {
    this.#db.exec('DELETE FROM messages');
  }

  /** Drops expired keys and messages older than `days`. */
  prune(days: number): void {
    this.#db.prepare('DELETE FROM kv WHERE expires <= ?').run(now());
    this.#db.prepare('DELETE FROM messages WHERE ts < ?').run(now() - days * 86_400);
  }

  wipe(): void {
    this.#db.exec('DELETE FROM kv; DELETE FROM messages; VACUUM; PRAGMA wal_checkpoint(TRUNCATE);');
    this.set('meta', 'key', 'ok');
  }

  close(): void {
    this.#db.close();
  }
}

export function now(): number {
  return Math.floor(Date.now() / 1000);
}

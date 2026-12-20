import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Store, now } from '../src/store.ts';

const KEY = 'k'.repeat(32);

test('the files on disk show no text, name or phone number', () => {
  const dir = mkdtempSync(join(tmpdir(), 'connector-'));
  const store = new Store(join(dir, 'a.db'), KEY);
  store.set('wa_names', '77011234567@s.whatsapp.net', { saved: 'Айгуль Клиент' });
  store.saveMessage({ id: 'M1', chatId: '77011234567@s.whatsapp.net', ts: now(), author: 'me', outgoing: true, text: 'секретная смета' });
  const disk = Buffer.concat(readdirSync(dir).map((file) => readFileSync(join(dir, file)))).toString('utf8');
  for (const secret of ['77011234567', 'Айгуль', 'смета']) assert.ok(!disk.includes(secret), secret);
  assert.equal(store.message('77011234567@s.whatsapp.net', 'M1')?.text, 'секретная смета');
  store.close();
  assert.throws(() => new Store(join(dir, 'a.db'), 'x'.repeat(32)), /ENCRYPTION_KEY/);
});

test('expired values are gone, prune drops old messages, wipe drops everything', () => {
  const store = new Store(':memory:', KEY);
  store.set('token', 'old', 1, -1);
  assert.equal(store.get('token', 'old'), undefined);
  store.saveMessage({ id: 'old', chatId: 'c', ts: now() - 400 * 86_400, author: 'a', outgoing: false, text: 'x' });
  store.saveMessage({ id: 'new', chatId: 'c', ts: now(), author: 'a', outgoing: false, text: 'y' });
  store.prune(365);
  assert.deepEqual([...store.messages()].map((m) => m.id), ['new']);
  store.wipe();
  assert.equal(store.messageCount(), 0);
});

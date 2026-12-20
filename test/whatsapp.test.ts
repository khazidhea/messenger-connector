import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import type { makeWASocket } from 'baileys';
import { Store } from '../src/store.ts';
import { WhatsApp, messageText } from '../src/whatsapp.ts';

const ANNA = '77010000001@s.whatsapp.net';
const ANNA_LID = '111@lid';
const GROUP = '1203@g.us';
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

function setup() {
  const store = new Store(':memory:', 'k'.repeat(32));
  const ev = new EventEmitter();
  const mapping = new Map<string, string>();
  const sent: unknown[] = [];
  const open = ({ auth }: { auth: { creds: { me?: object } } }) => {
    auth.creds.me = { id: '77019999999:5@s.whatsapp.net', name: 'Азамат' };
    return {
      ev,
      user: auth.creds.me,
      groupFetchAllParticipating: async () => ({ [GROUP]: { id: GROUP, subject: 'Соседи' } }),
      signalRepository: { lidMapping: { getPNForLID: async (lid: string) => mapping.get(lid) ?? null, getLIDForPN: async (pn: string) => [...mapping].find(([, p]) => p === pn)?.[0] ?? null } },
      sendMessage: async (...args: unknown[]) => void sent.push(args),
      logout: async () => {},
      end: async () => {},
    };
  };
  const whatsapp = new WhatsApp(store, open as unknown as typeof makeWASocket);
  whatsapp.link();
  ev.emit('connection.update', { connection: 'open' });
  return { store, ev, whatsapp, mapping, sent };
}

const incoming = (id: string, remoteJid: string, text: string, extra: object = {}) => ({
  key: { id, remoteJid, fromMe: false, ...extra },
  message: { conversation: text },
  messageTimestamp: 1_766_000_000 + Number(id.slice(1)),
  pushName: 'Anna',
});

test('history and live messages become readable chats', async () => {
  const { ev, whatsapp } = setup();
  ev.emit('messaging-history.set', {
    contacts: [{ id: ANNA, name: 'Анна, заказчик' }],
    chats: [{ id: ANNA, unreadCount: 1, conversationTimestamp: 1_766_000_001 }],
    messages: [incoming('m1', ANNA, 'Пришлите смету')],
    progress: 100,
  });
  ev.emit('messages.upsert', { type: 'notify', messages: [incoming('m2', ANNA, 'Жду до пятницы'), incoming('m3', 'status@broadcast', 'статус')] });
  await settle();
  const chats = await whatsapp.chats();
  const anna = chats.find((chat) => chat.id === ANNA);
  assert.deepEqual({ title: anna?.title, unread: anna?.unread, link: anna?.link }, { title: 'Анна, заказчик', unread: 2, link: 'https://wa.me/77010000001' });
  assert.equal(chats.find((chat) => chat.id === GROUP)?.title, 'Соседи');
  assert.ok(!chats.some((chat) => chat.id.includes('broadcast')));
  const all = await whatsapp.history(ANNA, { limit: 10 });
  assert.deepEqual(all.map((m) => [m.from, m.text]), [['Анна, заказчик', 'Жду до пятницы'], ['Анна, заказчик', 'Пришлите смету']]);
  assert.deepEqual((await whatsapp.history(ANNA, { limit: 10, before: 'm2' })).map((m) => m.id), ['m1']);
  assert.deepEqual((await whatsapp.search('СМЕТУ', { limit: 10 })).map((m) => m.id), ['m1']);
});

test('a chat keeps its first id when WhatsApp later reveals the phone number', async () => {
  const { ev, whatsapp, mapping } = setup();
  ev.emit('messages.upsert', { type: 'notify', messages: [incoming('m1', ANNA_LID, 'раз')] });
  await settle();
  mapping.set(ANNA_LID, ANNA);
  ev.emit('messages.upsert', { type: 'notify', messages: [incoming('m2', ANNA, 'два')] });
  await settle();
  assert.deepEqual((await whatsapp.chats()).filter((chat) => chat.kind === 'person').map((chat) => chat.id), [ANNA_LID]);
  assert.equal((await whatsapp.history(ANNA_LID, { limit: 10 })).length, 2);
});

test('only the author can edit a message; a deleted one disappears', async () => {
  const { ev, whatsapp } = setup();
  ev.emit('messages.upsert', { type: 'notify', messages: [incoming('m1', GROUP, 'Цена 100', { participant: ANNA })] });
  const edit = (participant: string, text: string) =>
    ev.emit('messages.update', [{ key: { id: 'm1', remoteJid: GROUP, participant }, update: { message: { editedMessage: { message: { conversation: text } } } } }]);
  edit('77010000002@s.whatsapp.net', 'Цена 1');
  await settle();
  assert.equal((await whatsapp.history(GROUP, { limit: 1 }))[0]?.text, 'Цена 100');
  edit(ANNA, 'Цена 200');
  await settle();
  assert.equal((await whatsapp.history(GROUP, { limit: 1 }))[0]?.text, 'Цена 200');
  ev.emit('messages.update', [{ key: { id: 'm1', remoteJid: GROUP, participant: ANNA }, update: { message: null } }]);
  await settle();
  assert.equal((await whatsapp.history(GROUP, { limit: 1 })).length, 0);
});

test('log out from the phone erases the saved chats', async () => {
  const { ev, store, whatsapp } = setup();
  ev.emit('messages.upsert', { type: 'notify', messages: [incoming('m1', ANNA, 'раз')] });
  await settle();
  ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: Object.assign(new Error('x'), { output: { statusCode: 401 } }) } });
  assert.equal(whatsapp.state.status, 'off');
  assert.equal(store.messageCount(), 0);
  assert.equal((await whatsapp.chats()).length, 0);
});

test('attachments are described', () => {
  assert.equal(messageText({ documentMessage: { fileName: 'КП.pdf', caption: 'Смотрите' } }), '[файл: КП.pdf] Смотрите');
  assert.equal(messageText({ audioMessage: { ptt: true, seconds: 32 } }), '[голосовое, 32 с]');
  assert.equal(messageText({ reactionMessage: { text: '👍' } }), '');
});

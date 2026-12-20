import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { createApp } from '../src/app.ts';
import { Gateway } from '../src/gateway.ts';
import type { Chat, LinkState, Message, Messenger, MessengerName } from '../src/messenger.ts';
import { Store } from '../src/store.ts';

const PASSWORD = 'correct horse battery';
const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
const VERIFIER = 'v'.repeat(50);

class Fake implements Messenger {
  state: LinkState = { status: 'on', account: 'Я' };
  sent: string[] = [];
  readonly name: MessengerName;
  constructor(name: MessengerName) {
    this.name = name;
  }
  async chats(): Promise<Chat[]> {
    return ['client', 'family'].map((id, i) => ({ id, title: `<b>${id}</b>`, kind: 'person', unread: 0, lastMessageAt: 1_766_000_000 + i }));
  }
  async find(query: string): Promise<Chat[]> {
    return [{ id: `old-${query}`, title: query, kind: 'person', unread: 0 }];
  }
  async history(chatId: string): Promise<Message[]> {
    return [{ id: '1', chatId, chatTitle: chatId, ts: 1_766_000_000, from: chatId, outgoing: false, text: `hello from ${chatId}` }];
  }
  async search(): Promise<Message[]> {
    return [...(await this.history('client')), ...(await this.history('family'))];
  }
  async send(chatId: string, text: string) {
    this.sent.push(`${chatId}: ${text}`);
  }
  async start() {}
  async stop() {}
  async unlink() {
    this.state = { status: 'off' };
  }
  link() {}
  relink() {
    this.state = { status: 'linking' };
  }
  password() {}
}

const store = new Store(':memory:', 'k'.repeat(32));
const telegram = new Fake('telegram');
const whatsapp = new Fake('whatsapp');
const gateway = new Gateway({ telegram, whatsapp }, store);
let origin = '';
let close = () => {};

before(async () => {
  // The app needs its own address up front, so take a free port first.
  const { createServer } = await import('node:http');
  const probe = createServer().listen(0);
  const { port } = probe.address() as AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  origin = `http://localhost:${port}`;
  const config = { adminPassword: PASSWORD, encryptionKey: 'k'.repeat(32), publicUrl: new URL(origin), dataDir: '', port, timezone: 'Asia/Almaty' };
  const server = createApp({ config, store, gateway, telegram, whatsapp }).listen(port);
  close = () => server.close();
});
after(() => close());

const post = (path: string, body: Record<string, string>, headers: Record<string, string> = {}) =>
  fetch(origin + path, { method: 'POST', redirect: 'manual', headers: { origin, ...headers }, body: new URLSearchParams(body) });

async function register(redirect = CALLBACK) {
  return fetch(`${origin}/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ redirect_uris: [redirect], client_name: 'Claude', token_endpoint_auth_method: 'none' }),
  });
}

async function connect() {
  const { client_id } = (await (await register()).json()) as { client_id: string };
  const challenge = createHash('sha256').update(VERIFIER).digest('base64url');
  const query = new URLSearchParams({ client_id, redirect_uri: CALLBACK, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', state: 's1', resource: `${origin}/mcp` });
  const start = await fetch(`${origin}/authorize?${query}`, { redirect: 'manual' });
  const request = new URL(start.headers.get('location')!, origin).searchParams.get('request')!;
  return { client_id, request };
}

async function tokens(form: Record<string, string>) {
  const response = await fetch(`${origin}/token`, { method: 'POST', body: new URLSearchParams({ resource: `${origin}/mcp`, ...form }) });
  return { status: response.status, body: (await response.json()) as { access_token: string; refresh_token: string } };
}

let access = '';
async function rpc(method: string, params: object = {}, bearer = access) {
  const response = await fetch(`${origin}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${bearer}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return { status: response.status, body: response.status === 200 ? ((await response.json()) as { result: any }).result : undefined };
}
const call = async (name: string, args: object = {}) => {
  const { body } = await rpc('tools/call', { name, arguments: args });
  return { error: body.isError === true, text: body.content[0].text as string };
};

test('only Claude gets in, and only with the owner password', async () => {
  assert.equal((await register('https://evil.example/cb')).status, 400);
  assert.equal((await rpc('tools/list', {}, 'nope')).status, 401);

  const { client_id, request } = await connect();
  assert.equal((await post('/connect', { request, answer: 'yes', password: 'wrong' })).status, 401);
  assert.equal((await post('/connect', { request, answer: 'yes', password: PASSWORD }, { origin: 'https://evil.example' })).status, 403);
  const approved = await post('/connect', { request, answer: 'yes', password: PASSWORD });
  const back = new URL(approved.headers.get('location')!);
  assert.equal(back.origin + back.pathname, CALLBACK);
  assert.equal(back.searchParams.get('state'), 's1');

  const grant = { grant_type: 'authorization_code', client_id, code: back.searchParams.get('code')!, redirect_uri: CALLBACK };
  assert.equal((await tokens({ ...grant, code_verifier: 'x'.repeat(50) })).status, 400);
  const first = await tokens({ ...grant, code_verifier: VERIFIER });
  assert.equal(first.status, 200);
  assert.equal((await tokens({ ...grant, code_verifier: VERIFIER })).status, 400, 'a code works once');

  const second = await tokens({ grant_type: 'refresh_token', client_id, refresh_token: first.body.refresh_token });
  assert.equal(second.status, 200);
  assert.equal((await rpc('tools/list', {}, first.body.refresh_token)).status, 401, 'a refresh token opens nothing');
  access = second.body.access_token;
  assert.equal((await rpc('tools/list')).status, 200);
});

test('Claude sees every chat but the hidden ones, or only the chosen ones', async () => {
  assert.equal(JSON.parse((await call('list_chats')).text).chats.length, 4, 'open by default');
  assert.ok((await call('read_chat', { messenger: 'telegram', chat_id: '777000' })).error, 'login codes stay closed');
  store.set('settings', 'access', { mode: 'only', marked: ['telegram:client'], sending: false });
  assert.deepEqual(gateway.access.shown, ['telegram:client'], 'the choice made in version 0.1 still holds');

  gateway.setAccess({ mode: 'only', hidden: [], shown: ['telegram:client'], sending: false });
  assert.deepEqual(JSON.parse((await call('list_chats')).text).chats.map((c: any) => `${c.messenger}:${c.chat_id}`), ['telegram:client']);
  assert.match((await call('read_chat', { messenger: 'telegram', chat_id: 'client' })).text, /hello from client/);
  assert.ok((await call('read_chat', { messenger: 'whatsapp', chat_id: 'client' })).error);
  assert.ok((await call('search_messages', { query: 'hello', messenger: 'telegram', chat_id: 'family' })).error);

  gateway.setAccess({ mode: 'except', hidden: ['telegram:family', 'whatsapp:family'], shown: [], sending: false });
  const found = await call('search_messages', { query: 'hello' });
  assert.ok(!found.text.includes('family'));
  assert.equal(JSON.parse(found.text).messages.length, 2);
});

test('sending is off until the owner turns it on, and has a daily limit', async () => {
  const names = async () => (await rpc('tools/list')).body.tools.map((tool: any) => tool.name);
  assert.ok(!(await names()).includes('send_message'));
  await assert.rejects(gateway.send('telegram', 'client', 'x'), /turned off/);

  gateway.setAccess({ ...gateway.access, sending: true });
  assert.ok((await names()).includes('send_message'));
  assert.ok((await call('send_message', { messenger: 'telegram', chat_id: 'family', text: 'нет' })).error);
  assert.ok((await call('send_message', { messenger: 'telegram', chat_id: 'stranger', text: 'нет' })).error);
  assert.ok(!(await call('send_message', { messenger: 'telegram', chat_id: 'client', text: 'да' })).error);
  assert.deepEqual(telegram.sent, ['client: да']);
  for (let i = 1; i < 50; i++) await gateway.send('telegram', 'client', 'ещё');
  await assert.rejects(gateway.send('telegram', 'client', 'лишнее'), /Daily limit/);
});

test('the admin page needs a session and saves the choice', async () => {
  assert.ok(!(await (await fetch(`${origin}/admin/access`)).text()).includes('client'));
  assert.equal((await fetch(`${origin}/assets/admin.js`)).status, 200);
  assert.equal((await post('/admin/sending', { sending: 'on' })).status, 401);

  const login = await post('/admin/login', { password: PASSWORD });
  const set = login.headers.get('set-cookie')!;
  assert.match(set, /HttpOnly/);
  assert.match(set, /SameSite=Strict/);
  const cookie = set.split(';')[0]!;

  const choice = async () => (await (await fetch(`${origin}/admin/access`, { headers: { cookie } })).json()) as any;
  assert.deepEqual((await choice()).chats.map((chat: any) => chat.key), ['telegram:family', 'whatsapp:family', 'telegram:client', 'whatsapp:client']);
  assert.equal((await post('/admin/access/mode', { mode: 'only' }, { cookie })).status, 204);
  assert.equal((await choice()).shown.length, 0, 'the hidden chats do not become the open ones');
  assert.equal((await post('/admin/access/chat', { list: 'shown', chat: 'telegram:client', listed: 'on' }, { cookie })).status, 204);
  assert.deepEqual(gateway.access, { mode: 'only', hidden: ['telegram:family', 'whatsapp:family'], shown: ['telegram:client'], sending: true });
  await post('/admin/access/chat', { list: 'shown', chat: 'telegram:client', listed: 'off' }, { cookie });
  assert.deepEqual(gateway.access.shown, []);
  const [old] = (await (await fetch(`${origin}/admin/access/find?q=Анна`, { headers: { cookie } })).json()) as any;
  await post('/admin/access/chat', { list: 'shown', chat: old.key, title: old.title, kind: old.kind, listed: 'on' }, { cookie });
  assert.ok((await choice()).chats.some((chat: any) => chat.key === 'telegram:old-Анна' && chat.title === 'Анна'), 'an old chat in the list keeps its name');
  await post('/admin/access/chat', { list: 'shown', chat: old.key, listed: 'off' }, { cookie });
  assert.equal((await post('/admin/access/chat', { list: 'mode', chat: 'telegram:client', listed: 'on' }, { cookie })).status, 400);

  telegram.state = { status: 'off', error: 'timeout', retry: true };
  const expired = await (await fetch(`${origin}/admin`, { headers: { cookie } })).text();
  assert.ok(expired.includes('name="retry"') && !expired.includes('name="api_hash"'), 'the keys are not asked for twice');
  await post('/admin/telegram/link', { retry: '1' }, { cookie });
  assert.match(await (await fetch(`${origin}/admin`, { headers: { cookie } })).text(), /url=\/admin"[\s\S]*Готовлю QR-код/);

  assert.equal((await post('/admin/wipe', { password: 'wrong' }, { cookie })).status, 401);
  assert.equal((await post('/admin/wipe', { password: PASSWORD }, { cookie })).status, 200);
  assert.equal((await rpc('tools/list')).status, 401, 'Claude is cut off');
  assert.deepEqual(gateway.access.shown, []);
  assert.equal(gateway.access.sending, false);
  assert.equal(telegram.state.status, 'off');
});

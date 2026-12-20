import { fileURLToPath } from 'node:url';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import { ClaudeAuth, samePassword, token } from './auth.ts';
import type { Config } from './config.ts';
import { LOGIN_CODES, chatKey, type Gateway } from './gateway.ts';
import { createMcp } from './mcp.ts';
import { UserError, describe, type Chat, type MessengerName } from './messenger.ts';
import { connectPage, dashboardPage, loginPage, messagePage } from './pages.ts';
import type { Store } from './store.ts';
import type { Telegram } from './telegram.ts';
import type { WhatsApp } from './whatsapp.ts';

const SESSION_TTL = 12 * 3600;
const WRONG = 'Пароль не подошёл.';

interface Parts {
  config: Config;
  store: Store;
  gateway: Gateway;
  telegram: Pick<Telegram, 'state' | 'link' | 'password' | 'relink'>;
  whatsapp: Pick<WhatsApp, 'state' | 'link'>;
}

export function createApp({ config, store, gateway, telegram, whatsapp }: Parts): Express {
  const mcpUrl = new URL('/mcp', config.publicUrl);
  const auth = new ClaudeAuth(store, mcpUrl);
  const secure = config.publicUrl.protocol === 'https:';
  const cookie = secure ? '__Host-admin' : 'admin';

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1); // Railway and Caddy put one proxy in front.
  app.use((_req, res, next) => {
    res.set({
      'Content-Security-Policy':
        "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; form-action 'self' https://claude.ai https://claude.com; frame-ancestors 'none'; base-uri 'none'",
      'Referrer-Policy': 'same-origin',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
      ...(secure && { 'Strict-Transport-Security': 'max-age=31536000' }),
    });
    next();
  });

  app.get('/health', (_req, res) => void res.json({ ok: true }));
  app.get('/', (_req, res) => res.redirect('/admin'));
  const assets = fileURLToPath(new URL('../assets', import.meta.url));
  app.use('/assets', express.static(assets, { index: false, setHeaders: (res, path) => void res.setHeader('Cache-Control', path.endsWith('.woff2') ? 'public, max-age=31536000' : 'no-cache') }));
  app.get('/favicon.ico', (_req, res) => res.type('png').sendFile('icon.png', { root: assets }));

  app.use(
    mcpAuthRouter({
      provider: auth,
      issuerUrl: config.publicUrl,
      resourceServerUrl: mcpUrl,
      resourceName: 'Telegram и WhatsApp',
      clientRegistrationOptions: { clientSecretExpirySeconds: 0 }, // 0: never, otherwise Claude drops off in a month
    }),
  );

  const bearer = requireBearerAuth({ verifier: auth, expectedResource: mcpUrl, resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl) });
  app.post('/mcp', bearer, express.json({ limit: '200kb' }), async (req, res) => {
    const server = createMcp(gateway, config.timezone);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => void server.close());
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  app.all('/mcp', bearer, (_req, res) => void res.status(405).set('Allow', 'POST').end());

  // Pages for the owner.
  const form = express.urlencoded({ extended: false, limit: '10kb' });
  const guesses = rateLimit({
    windowMs: 15 * 60_000,
    limit: 10,
    skipSuccessfulRequests: true,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (_req, res) => void res.status(429).send(messagePage('Слишком много попыток', 'Подождите 15 минут и попробуйте снова.')),
  });
  const sameOrigin = (req: Request, res: Response, next: NextFunction) => {
    if (req.method !== 'POST' || req.get('origin') === config.publicUrl.origin) return next();
    res.status(403).send(messagePage('Запрос отклонён', 'Он пришёл с другого сайта. Откройте админку по адресу вашего сервера.'));
  };
  app.use(['/admin', '/connect'], sameOrigin, form);

  app.get('/connect', (req, res) => {
    const request = String(req.query.request ?? '');
    if (!auth.hasRequest(request)) return void res.status(400).send(messagePage('Ссылка устарела', 'Вернитесь в Claude и нажмите «Connect» ещё раз.'));
    res.send(connectPage(request, gateway.access));
  });
  app.post('/connect', guesses, (req, res) => {
    const request = String(req.body.request ?? '');
    const approved = req.body.answer === 'yes';
    if (approved && !samePassword(req.body.password, config.adminPassword)) return void res.status(401).send(connectPage(request, gateway.access, WRONG));
    const target = auth.decide(request, approved);
    if (!target) return void res.status(400).send(messagePage('Ссылка устарела', 'Вернитесь в Claude и нажмите «Connect» ещё раз.'));
    res.redirect(303, target);
  });

  app.post('/admin/login', guesses, (req, res) => {
    if (!samePassword(req.body.password, config.adminPassword)) return void res.status(401).send(loginPage(WRONG));
    const session = token();
    store.set('session', session, true, SESSION_TTL);
    res.cookie(cookie, session, { httpOnly: true, secure, sameSite: 'strict', path: '/', maxAge: SESSION_TTL * 1000 });
    res.redirect(303, '/admin');
  });

  const sessionOf = (req: Request) => new RegExp(`(?:^|; )${cookie}=([\\w-]+)`).exec(req.get('cookie') ?? '')?.[1];
  app.use('/admin', (req, res, next) => {
    const session = sessionOf(req);
    if (session && store.get('session', session)) return next();
    res.status(req.method === 'GET' ? 200 : 401).send(loginPage());
  });

  const dashboard = (error?: string) =>
    dashboardPage({
      mcpUrl: mcpUrl.href,
      claude: auth.connected,
      telegram: telegram.state,
      whatsapp: whatsapp.state,
      access: gateway.access,
      savedMessages: store.messageCount(),
      error,
    });
  app.get('/admin', async (_req, res) => void res.send(await dashboard()));

  app.post('/admin/telegram/link', (req, res) => {
    if (req.body.retry) {
      telegram.relink();
      return res.redirect(303, '/admin#telegram');
    }
    const id = String(req.body.api_id ?? '').trim();
    const hash = String(req.body.api_hash ?? '').trim();
    if (!/^\d{3,12}$/.test(id) || !/^[0-9a-f]{32}$/i.test(hash)) throw new UserError('Проверьте ключи: api_id — это число, api_hash — 32 символа.');
    telegram.link(Number(id), hash);
    res.redirect(303, '/admin#telegram');
  });
  app.post('/admin/telegram/password', (req, res) => {
    telegram.password(String(req.body.password ?? ''));
    res.redirect(303, '/admin#telegram');
  });
  app.post('/admin/whatsapp/link', (_req, res) => {
    whatsapp.link();
    res.redirect(303, '/admin#whatsapp');
  });
  for (const name of ['telegram', 'whatsapp'] as const) {
    app.post(`/admin/${name}/unlink`, async (_req, res) => {
      await gateway.messengers[name].unlink();
      res.redirect(303, `/admin#${name}`);
    });
  }

  // The chat picker on the page (assets/admin.js) talks to these four.
  type Listed = Pick<Chat, 'title' | 'kind'> & { key: string; messenger: MessengerName };
  const toListed = (messenger: MessengerName, { id, title, kind }: Chat): Listed => ({ key: chatKey(messenger, id), title, kind, messenger });
  app.get('/admin/access', async (_req, res) => {
    const ready = Object.values(gateway.messengers).filter((messenger) => messenger.state.status === 'on');
    const recent = (await Promise.all(ready.map(async (messenger) => (await messenger.chats()).map((chat) => ({ name: messenger.name, chat }))))).flat();
    const chats = recent.sort((a, b) => (b.chat.lastMessageAt ?? 0) - (a.chat.lastMessageAt ?? 0)).map(({ name, chat }) => toListed(name, chat));
    const { mode, hidden, shown } = gateway.access;
    // Chats in the lists that are too old to be among the recent ones.
    const known = new Set(chats.map(({ key }) => key));
    for (const key of new Set([...hidden, ...shown])) {
      const label = known.has(key) ? undefined : (store.get<Listed>('labels', key) ?? (key === LOGIN_CODES && { key, title: 'Telegram', kind: 'person' as const, messenger: 'telegram' as const }));
      if (label) chats.push(label);
    }
    res.json({ mode, hidden, shown, chats });
  });
  app.get('/admin/access/find', async (req, res) => {
    const query = String(req.query.q ?? '').trim().slice(0, 100);
    const ready = Object.values(gateway.messengers).filter((messenger) => messenger.state.status === 'on');
    res.json((await Promise.all(ready.map(async (messenger) => ((await messenger.find?.(query)) ?? []).map((chat) => toListed(messenger.name, chat))))).flat());
  });
  app.post('/admin/access/mode', (req, res) => {
    const { mode } = req.body;
    if (mode !== 'except' && mode !== 'only') return void res.status(400).end();
    gateway.setAccess({ ...gateway.access, mode });
    res.status(204).end();
  });
  app.post('/admin/access/chat', (req, res) => {
    const { list, chat, listed } = req.body;
    if ((list !== 'hidden' && list !== 'shown') || typeof chat !== 'string' || !/^(telegram|whatsapp):./.test(chat)) return void res.status(400).end();
    if (listed === 'on') {
      const kind = req.body.kind === 'group' || req.body.kind === 'channel' ? req.body.kind : 'person';
      store.set('labels', chat, { key: chat, title: String(req.body.title ?? ''), kind, messenger: chat.startsWith('telegram:') ? 'telegram' : 'whatsapp' } satisfies Listed);
    }
    const access = gateway.access;
    const others = access[list as 'hidden' | 'shown'].filter((key) => key !== chat);
    gateway.setAccess({ ...access, [list]: listed === 'on' ? [...others, chat] : others });
    res.status(204).end();
  });
  app.post('/admin/sending', (req, res) => {
    gateway.setAccess({ ...gateway.access, sending: req.body.sending === 'on' });
    res.redirect(303, '/admin#sending');
  });
  app.post('/admin/claude/revoke', (_req, res) => {
    auth.revokeAll();
    res.redirect(303, '/admin#claude');
  });
  app.post('/admin/wipe', guesses, async (req, res) => {
    if (!samePassword(req.body.password, config.adminPassword)) return void res.status(401).send(await dashboard(WRONG));
    await Promise.all(Object.values(gateway.messengers).map((messenger) => messenger.unlink()));
    store.wipe();
    res.clearCookie(cookie, { path: '/', secure }).send(messagePage('Всё удалено', 'Теперь можно удалить и сам сервер.'));
  });
  app.post('/admin/logout', (req, res) => {
    const session = sessionOf(req);
    if (session) store.delete('session', session);
    res.clearCookie(cookie, { path: '/', secure }).redirect(303, '/admin');
  });

  app.use(async (error: unknown, req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) return void res.end();
    if (error instanceof UserError && req.path.startsWith('/admin')) return void res.status(400).send(await dashboard(error.message));
    console.error(`${req.method} ${req.path} failed:`, describe(error));
    const status = (error as { status?: number }).status ?? 500;
    res.status(status).send(messagePage('Не получилось', 'Попробуйте ещё раз. Если повторится, посмотрите журнал сервера.'));
  });

  return app;
}

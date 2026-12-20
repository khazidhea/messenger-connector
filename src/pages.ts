import QRCode from 'qrcode';
import type { Access } from './gateway.ts';
import { chatKey } from './gateway.ts';
import type { Chat, LinkState, MessengerName } from './messenger.ts';

/** Text that is already safe HTML. Everything else put into `html` is escaped. */
class Html {
  readonly text: string;
  constructor(text: string) {
    this.text = text;
  }
}

type Part = Html | Html[] | string | number | false | undefined;

function html(strings: TemplateStringsArray, ...parts: Part[]): Html {
  return new Html(strings.reduce((all, piece, i) => all + render(parts[i - 1]) + piece));
}

function render(part: Part): string {
  if (part === false || part === undefined) return '';
  if (part instanceof Html) return part.text;
  if (Array.isArray(part)) return part.map(render).join('');
  return String(part).replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

const STYLE = `
:root{color-scheme:light dark;--bg:#f6f6f4;--card:#fff;--text:#1c1c1a;--soft:#62625c;--line:#dcdcd6;--accent:#0a6c53;--on:#fff;--bad:#b3261e}
@media(prefers-color-scheme:dark){:root{--bg:#161614;--card:#20201e;--text:#f0f0ec;--soft:#a8a8a0;--line:#3a3a36;--accent:#5fc9a8;--on:#10201b;--bad:#ff8a80}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:16px/1.5 system-ui,sans-serif}
main{max-width:680px;margin:0 auto;padding:32px 16px 64px}h1{font-size:26px;line-height:1.2;margin:0 0 20px}h2{font-size:19px;margin:0 0 8px}
section{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:20px;margin:0 0 16px}
p{margin:0 0 12px}ol{margin:0 0 12px;padding-left:22px}.soft{color:var(--soft);font-size:15px}.bad{color:var(--bad)}.good{color:var(--accent);font-weight:600}
label{display:block;margin:0 0 12px}label.row{display:flex;gap:10px;align-items:flex-start;padding:9px 0;margin:0;border-top:1px solid var(--line)}
label.row input{width:20px;height:20px;margin:2px 0 0;flex:none;accent-color:var(--accent)}label.row span{overflow-wrap:anywhere}
input:not([type=checkbox],[type=radio]){display:block;width:100%;margin-top:4px;padding:10px 12px;font:inherit;color:inherit;background:var(--bg);border:1px solid var(--line);border-radius:8px}
button,.button{display:inline-block;padding:11px 18px;font:inherit;font-weight:600;color:var(--on);background:var(--accent);border:0;border-radius:8px;cursor:pointer;text-decoration:none}
button.quiet{color:var(--text);background:transparent;border:1px solid var(--line)}button.danger{color:var(--bad);background:transparent;border:1px solid var(--bad)}
:focus-visible{outline:3px solid var(--accent);outline-offset:2px}a{color:var(--accent)}code{overflow-wrap:anywhere;background:var(--bg);padding:2px 6px;border-radius:5px}
.qr{width:264px;max-width:100%;background:#fff;border-radius:10px;margin:0 0 12px}.qr svg{display:block;width:100%;height:auto}form{margin:0}.actions{display:flex;gap:10px;flex-wrap:wrap}
`;

// The refresh names its URL: on /admin#whatsapp a browser would only jump to the anchor and never reload.
function page(title: string, body: Html, refresh?: number): string {
  return html`<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">${refresh !== undefined && html`<meta http-equiv="refresh" content="${refresh};url=/admin">`}<title>${title}</title><style>${new Html(STYLE)}</style></head>
<body><main><h1>${title}</h1>${body}</main></body></html>`.text;
}

const passwordField = html`<label>Пароль администратора<input type="password" name="password" autocomplete="current-password" required autofocus></label>`;

export function loginPage(error?: string): string {
  return page(
    'Вход',
    html`<section>${error && html`<p class="bad" role="alert">${error}</p>`}<form method="post" action="/admin/login">${passwordField}<button>Войти</button></form>
<p class="soft" style="margin:12px 0 0">Это ADMIN_PASSWORD, который вы придумали при установке.</p></section>`,
  );
}

export function connectPage(request: string, error?: string): string {
  return page(
    'Подключить Claude?',
    html`<section><p>Claude сможет читать чаты, которые вы открыли в админке. Отправлять сообщения он сможет, только если вы это включите.</p>
<p class="soft">Подтверждайте, только если сами нажали «Подключить» в настройках Claude.</p>${error && html`<p class="bad" role="alert">${error}</p>`}
<form method="post" action="/connect"><input type="hidden" name="request" value="${request}">${passwordField}
<div class="actions"><button name="answer" value="yes">Подключить</button><button class="quiet" name="answer" value="no" formnovalidate>Отмена</button></div></form></section>`,
  );
}

export function messagePage(title: string, text: string): string {
  return page(title, html`<section><p>${text}</p><a class="button" href="/admin">В админку</a></section>`);
}

export interface Dashboard {
  mcpUrl: string;
  claude: boolean;
  telegram: LinkState;
  whatsapp: LinkState;
  access: Access;
  savedMessages: number;
  error?: string;
}

export async function dashboardPage(data: Dashboard): Promise<string> {
  const states = [data.telegram.status, data.whatsapp.status];
  // A page with a form being filled in must not reload.
  const refresh =
    !states.includes('password') && (states.includes('linking') || (states.includes('connecting') && data.telegram.status !== 'off'));
  const linked = states.includes('on');
  const { access } = data;
  return page(
    'Telegram и WhatsApp для Claude',
    html`${data.error && html`<section><p class="bad" role="alert" style="margin:0">${data.error}</p></section>`}
<section id="telegram"><h2>Telegram</h2>${await telegramPart(data.telegram)}</section>
<section id="whatsapp"><h2>WhatsApp</h2>${await whatsappPart(data.whatsapp, data.savedMessages)}</section>
<section id="access"><h2>Что видит Claude</h2>
${
  linked
    ? html`<p>${access.mode === 'only' ? (access.marked.length ? `Только выбранные чаты: ${access.marked.length}.` : 'Пока ничего: вы ещё не открыли ни одного чата.') : access.marked.length ? `Все чаты, кроме скрытых: ${access.marked.length}.` : 'Все чаты.'}</p><p><a class="button" href="/admin/chats">Выбрать чаты</a></p>`
    : html`<p class="soft">Сначала подключите Telegram или WhatsApp.</p>`
}
<p>Отправка сообщений: ${access.sending ? html`<span class="good">включена</span>` : 'выключена'}.</p>
<form method="post" action="/admin/sending"><input type="hidden" name="sending" value="${access.sending ? 'off' : 'on'}"><button class="quiet">${access.sending ? 'Выключить отправку' : 'Включить отправку'}</button></form>
<p class="soft" style="margin:12px 0 0">Пока отправка выключена, Claude готовит ответы, а отправляете вы. Если включите, поставьте для «Отправить сообщение» в настройках коннектора Claude режим «Always ask».</p></section>
<section id="claude"><h2>Claude</h2>${data.claude ? html`<p class="good">Подключён</p>` : html`<p>Откройте <a href="https://claude.ai/plugins" rel="noreferrer">плагины Claude</a>, нажмите «Add» → «Add custom connector» и вставьте адрес:</p>`}
<p><code>${data.mcpUrl}</code></p>${data.claude && html`<form method="post" action="/admin/claude/revoke"><button class="quiet">Отключить Claude</button></form>`}</section>
<section id="wipe"><h2>Удалить всё</h2><p class="soft">Выйдет из Telegram и WhatsApp, отключит Claude и сотрёт данные с сервера. Вашу переписку в телефоне это не тронет.</p>
<form method="post" action="/admin/wipe"><label>Пароль администратора<input type="password" name="password" autocomplete="current-password" required></label><button class="danger">Удалить всё</button></form></section>
<form method="post" action="/admin/logout"><button class="quiet">Выйти</button></form>`,
    refresh ? 4 : undefined,
  );
}

async function telegramPart(state: LinkState): Promise<Html> {
  switch (state.status) {
    case 'on':
      return connected('telegram', state);
    case 'connecting':
      return html`<p>${state.error ?? 'Подключаюсь…'}</p>`;
    case 'password':
      return html`<p>Код отсканирован. Введите облачный пароль Telegram (двухэтапная аутентификация).</p>${state.error && html`<p class="bad" role="alert">${state.error}</p>`}
<form method="post" action="/admin/telegram/password"><label>Облачный пароль<input type="password" name="password" autocomplete="off" required autofocus></label><button>Продолжить</button></form>`;
    case 'linking':
      return state.qr
        ? html`<ol><li>Откройте Telegram на телефоне.</li><li>Настройки → Устройства → Подключить устройство.</li><li>Наведите камеру на этот код.</li></ol>${await qr(state.qr)}${cancel('telegram')}`
        : html`<p>Готовлю QR-код…</p>`;
    case 'off':
      if (state.retry) {
        return html`<p class="bad" role="alert">${state.error}</p><form method="post" action="/admin/telegram/link"><input type="hidden" name="retry" value="1"><button>Показать новый QR-код</button></form>`;
      }
      return html`${state.error && html`<p class="bad" role="alert">${state.error}</p>`}<p>Нужны ваши ключи: откройте <a href="https://my.telegram.org/apps" rel="noreferrer">my.telegram.org</a>, войдите и создайте приложение. Скопируйте оттуда api_id и api_hash.</p>
<form method="post" action="/admin/telegram/link"><label>api_id<input name="api_id" inputmode="numeric" pattern="[0-9]{3,12}" autocomplete="off" required></label>
<label>api_hash<input name="api_hash" pattern="[0-9a-fA-F]{32}" autocomplete="off" required></label><button>Подключить Telegram</button></form>`;
  }
}

async function whatsappPart(state: LinkState, savedMessages: number): Promise<Html> {
  switch (state.status) {
    case 'on':
      return html`${connected('whatsapp', state)}<p class="soft" style="margin:12px 0 0">Сообщений на сервере: ${savedMessages}. Старше года удаляются сами.</p>`;
    case 'linking':
      return state.qr
        ? html`<ol><li>Откройте WhatsApp на телефоне.</li><li>Настройки → Связанные устройства → Привязка устройства.</li><li>Наведите камеру на этот код.</li></ol>${await qr(state.qr)}${cancel('whatsapp')}`
        : html`<p>Готовлю QR-код…</p>`;
    case 'off':
      return html`${state.error && html`<p class="bad" role="alert">${state.error}</p>`}<p>Подключение неофициальное: WhatsApp может отключить его, а в редких случаях ограничить номер. Не подключайте номер, без которого встанет работа.</p>
<form method="post" action="/admin/whatsapp/link"><button>Показать QR-код</button></form>`;
    default:
      return html`<p>${state.error ?? 'Подключаюсь…'}</p>`;
  }
}

function connected(name: MessengerName, state: { account: string; note?: string }): Html {
  return html`<p><span class="good">Подключён:</span> ${state.account}</p>${state.note && html`<p>${state.note}</p>`}
<form method="post" action="/admin/${name}/unlink"><button class="quiet">Отключить</button></form>`;
}

function cancel(name: MessengerName): Html {
  return html`<form method="post" action="/admin/${name}/unlink"><button class="quiet">Отмена</button></form>`;
}

async function qr(text: string): Promise<Html> {
  const svg = await QRCode.toString(text, { type: 'svg', margin: 3 });
  return html`<div class="qr" role="img" aria-label="QR-код для подключения">${new Html(svg)}</div>`;
}

const NAMES: Record<MessengerName, string> = { telegram: 'Telegram', whatsapp: 'WhatsApp' };
const KINDS: Record<Chat['kind'], string> = { person: 'личный', group: 'группа', channel: 'канал' };

export function chatsPage(access: Access, groups: { messenger: MessengerName; chats: Chat[] }[]): string {
  const marked = new Set(access.marked);
  return page(
    'Что видит Claude',
    html`<form method="post" action="/admin/chats"><section>
<label class="row" style="border:0"><input type="radio" name="mode" value="only" ${access.mode === 'only' && new Html('checked')}><span><b>Только отмеченные чаты</b><br><span class="soft">Новые чаты Claude не увидит, пока вы их не отметите.</span></span></label>
<label class="row"><input type="radio" name="mode" value="except" ${access.mode === 'except' && new Html('checked')}><span><b>Все, кроме отмеченных</b><br><span class="soft">Подходит, если пишут новые клиенты. Отметьте семью, банки и всё личное.</span></span></label></section>
${groups.map(
  ({ messenger, chats }) => html`<section><h2>${NAMES[messenger]}</h2>${chats.map((chat) => {
    const key = chatKey(messenger, chat.id);
    return html`<input type="hidden" name="shown" value="${key}"><label class="row"><input type="checkbox" name="marked" value="${key}" ${marked.has(key) && new Html('checked')}><span>${chat.title} <span class="soft">${KINDS[chat.kind]}</span></span></label>`;
  })}</section>`,
)}
<div class="actions"><button>Сохранить</button><a href="/admin" style="padding:11px 0">Назад</a></div></form>`,
  );
}

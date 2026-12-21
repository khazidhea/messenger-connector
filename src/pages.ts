import QRCode from 'qrcode';
import type { Access } from './gateway.ts';
import type { LinkState, MessengerName } from './messenger.ts';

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

const ICONS = {
  telegram: `<path d="M21.2 3.2 2.9 10.3c-1.25.5-1.24 1.2-.23 1.51l4.7 1.47 1.8 5.5c.22.6.11.84.75.84.49 0 .7-.22.98-.49l2.35-2.28 4.88 3.6c.9.5 1.54.24 1.77-.83l3.2-15.1c.33-1.31-.5-1.9-1.9-1.32ZM9.05 13.6l9.97-6.29c.5-.3.95-.14.58.19l-8.54 7.7-.33 3.55-1.68-5.15Z"/>`,
  whatsapp: `<path d="M17.47 14.38c-.3-.15-1.76-.87-2.03-.97-.27-.1-.47-.15-.67.15-.2.3-.77.97-.94 1.16-.17.2-.35.22-.64.07-.3-.15-1.26-.46-2.39-1.47-.88-.79-1.48-1.76-1.65-2.06-.17-.3-.02-.46.13-.6.13-.14.3-.35.45-.52.15-.17.2-.3.3-.5.1-.2.05-.37-.03-.52-.07-.15-.67-1.61-.92-2.2-.24-.58-.49-.5-.67-.51h-.57c-.2 0-.52.07-.79.37-.27.3-1.04 1.02-1.04 2.48s1.07 2.88 1.21 3.07c.15.2 2.1 3.2 5.08 4.49.71.31 1.26.49 1.7.63.71.22 1.36.19 1.87.12.57-.09 1.76-.72 2-1.42.25-.69.25-1.29.18-1.41-.08-.13-.27-.2-.57-.35M12.05 21.78h-.01a9.87 9.87 0 0 1-5.03-1.38l-.36-.21-3.74.98 1-3.65-.24-.37a9.86 9.86 0 0 1-1.51-5.26c0-5.45 4.44-9.88 9.89-9.88 2.64 0 5.12 1.03 6.99 2.9a9.83 9.83 0 0 1 2.89 6.99c0 5.45-4.44 9.88-9.88 9.88m8.41-18.3A11.82 11.82 0 0 0 12.05 0C5.5 0 .16 5.34.16 11.89c0 2.1.55 4.14 1.59 5.95L.06 24l6.3-1.65a11.88 11.88 0 0 0 5.69 1.45h.01c6.55 0 11.89-5.34 11.89-11.9a11.82 11.82 0 0 0-3.48-8.41Z"/>`,
  claude: '<path d="M12 2v20M3.34 7l17.32 10M20.66 7 3.34 17" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/>',
  search: '<path d="m20 20-4.2-4.2M18 11a7 7 0 1 1-14 0 7 7 0 0 1 14 0Z" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
};

function icon(name: keyof typeof ICONS, size: number): Html {
  return new Html(`<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="currentColor" aria-hidden="true">${ICONS[name]}</svg>`);
}

// Without scripts a page that waits for a scan reloads itself. The refresh names its URL: on /admin#whatsapp
// a browser would only jump to the anchor and never reload.
function page(title: string, body: Html, waiting = false): string {
  return html`<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">${waiting && html`<noscript><meta http-equiv="refresh" content="4;url=/admin"></noscript>`}<title>${title}</title>
<link rel="icon" href="/favicon.ico"><link rel="preload" href="/assets/onest-cyr.woff2" as="font" type="font/woff2" crossorigin><link rel="stylesheet" href="/assets/admin.css"><script type="module" src="/assets/admin.js"></script></head>
<body>${body}</body></html>`.text;
}

function gate(title: string, body: Html): string {
  return page(title, html`<main class="gate"><img src="/assets/icon.png" width="48" height="48" alt=""><h1>${title}</h1>${body}<p class="by">by <a href="https://azamat.ai/ru/?utm_source=connector">azamat.ai</a></p></main>`);
}

const passwordField = html`<label>Пароль администратора<input type="password" name="password" autocomplete="current-password" required autofocus></label>`;

export function loginPage(error?: string): string {
  return gate(
    'Вход в админку',
    html`<form method="post" action="/admin/login">${passwordField}${problem(error)}<button>Войти</button></form>
<p class="muted">Забыли пароль? Это ADMIN_PASSWORD в настройках сервера.</p>`,
  );
}

export function connectPage(request: string, access: Access, error?: string): string {
  const { hidden, shown } = access;
  return gate(
    'Подключить Claude?',
    html`<p>${access.mode === 'only' ? `Claude сможет читать только открытые чаты: ${shown.length}.` : `Claude сможет читать все ваши чаты${hidden.length ? `, кроме скрытых: ${hidden.length}` : ''}.`} ${access.sending ? 'Он сможет отправлять сообщения от вашего имени.' : 'Отправлять сообщения он не сможет.'}</p>
<form method="post" action="/connect"><input type="hidden" name="request" value="${request}">${passwordField}${problem(error)}
<div class="pair"><button name="answer" value="yes">Подключить</button><button class="quiet" name="answer" value="no" formnovalidate>Отмена</button></div></form>
<p class="muted">Подтверждайте, только если сами начали подключение в Claude.</p>`,
  );
}

export function messagePage(title: string, text: string): string {
  return gate(title, html`<p>${text}</p><a class="btn" href="/admin">В админку</a>`);
}

function problem(text?: string): Html | undefined {
  return text ? html`<p class="bad" role="alert">${text}</p>` : undefined;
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
  const { access } = data;
  const states = [data.telegram, data.whatsapp];
  const waiting = states.some((state) => state.status === 'linking' || state.status === 'connecting' || (state.status === 'on' && state.note));
  const on = [data.telegram.status === 'on' && 'telegram', data.whatsapp.status === 'on' && 'whatsapp'].filter(Boolean).join(' ');
  return page(
    'Telegram и WhatsApp для Claude',
    html`<main><header><img src="/assets/icon.png" width="32" height="32" alt=""><div class="title"><h1>Telegram и WhatsApp для Claude</h1><p class="by">by <a href="https://azamat.ai/ru/?utm_source=connector">azamat.ai</a></p></div><form method="post" action="/admin/logout"><button class="ghost">Выйти</button></form></header>
${data.error && html`<p class="alert" role="alert">${data.error}</p>`}
<div class="panel" id="links" data-on="${on}" ${waiting && new Html('data-poll')}>${await telegramRow(data.telegram)}${await whatsappRow(data.whatsapp, data.savedMessages)}${claudeRow(data.claude, data.mcpUrl)}</div>
${on && chatsBlock(access)}
<section class="block panel" id="sending"><div class="head"><div><h2>Отправка сообщений</h2><p>${access.sending ? 'Claude пишет от вашего имени. Поставьте ему в разрешениях «Always ask»' : 'Claude готовит ответ, отправляете вы'}</p></div>
<form method="post" action="/admin/sending"><input type="hidden" name="sending" value="${access.sending ? 'off' : 'on'}"><button class="switch" role="switch" aria-checked="${String(access.sending)}" aria-label="Отправка сообщений"></button></form></div></section>
<section class="block panel" id="wipe"><details class="row"><summary class="head"><div><h2>Удалить всё</h2><p>Отключить мессенджеры и Claude, стереть данные с сервера</p></div><span class="btn quiet">Удалить</span></summary>
<div class="body wide"><form method="post" action="/admin/wipe"><label>Пароль администратора<input type="password" name="password" autocomplete="current-password" required></label><button class="danger">Удалить всё</button></form><p class="muted">Переписка в телефоне останется.</p></div></details></section>
<footer><a href="https://github.com/khazidhea/messenger-connector">Код на GitHub</a></footer></main>`,
    waiting,
  );
}

interface Row {
  id: keyof typeof ICONS;
  title: string;
  status: Part;
  on?: boolean;
  action?: Html;
  body?: Html;
  /** With a label the body stays folded until the owner presses it. */
  fold?: { label: string; open: boolean };
}

function row({ id, title, status, on, action, body, fold }: Row): Html {
  const head = html`${icon(id, 22)}<div><h2>${title}</h2><p class="${on ? 'on' : ''}">${status}</p></div>`;
  if (fold) {
    return html`<details class="row" id="${id}" ${fold.open && new Html('open')}><summary class="head">${head}<span class="btn">${fold.label}</span></summary><div class="body">${body}</div></details>`;
  }
  return html`<section class="row" id="${id}"><div class="head">${head}${action}</div>${body && html`<div class="body">${body}</div>`}</section>`;
}

async function telegramRow(state: LinkState): Promise<Html> {
  const base = { id: 'telegram', title: 'Telegram' } as const;
  switch (state.status) {
    case 'on':
      return row({ ...base, on: true, status: state.note ?? state.account, action: unlink('telegram', 'Отключить Telegram?') });
    case 'connecting':
      return row({ ...base, status: state.error ?? 'Подключаюсь…' });
    case 'password':
      return row({
        ...base,
        status: 'Код отсканирован, остался пароль',
        action: cancel('telegram'),
        body: html`<form method="post" action="/admin/telegram/password"><label>Облачный пароль Telegram<input type="password" name="password" autocomplete="off" required autofocus></label>${problem(state.error)}<button>Продолжить</button></form>`,
      });
    case 'linking':
      return row({ ...base, status: 'Ждёт сканирования', action: cancel('telegram'), body: await scan(state.qr, ['Откройте Telegram на телефоне', 'Настройки → Устройства → Подключить устройство', 'Наведите камеру на код']) });
    case 'off':
      if (state.retry) {
        return row({ ...base, status: state.error, action: html`<form method="post" action="/admin/telegram/link"><input type="hidden" name="retry" value="1"><button>Новый QR-код</button></form>` });
      }
      return row({
        ...base,
        status: 'Не подключён',
        fold: { label: 'Подключить', open: Boolean(state.error) },
        body: html`${problem(state.error)}<p>Создайте приложение на <a href="https://my.telegram.org/apps" target="_blank" rel="noreferrer">my.telegram.org</a> и скопируйте оттуда два ключа.</p>
<form method="post" action="/admin/telegram/link"><label>api_id<input name="api_id" inputmode="numeric" pattern="[0-9]{3,12}" autocomplete="off" required></label>
<label>api_hash<input name="api_hash" pattern="[0-9a-fA-F]{32}" autocomplete="off" required></label><button>Показать QR-код</button></form>`,
      });
  }
}

async function whatsappRow(state: LinkState, savedMessages: number): Promise<Html> {
  const base = { id: 'whatsapp', title: 'WhatsApp' } as const;
  switch (state.status) {
    case 'on':
      return row({
        ...base,
        on: true,
        status: state.note ?? `${state.account} · сообщений: ${savedMessages.toLocaleString('ru')}`,
        action: unlink('whatsapp', 'Отключить WhatsApp? Сохранённые на сервере сообщения сотрутся.'),
      });
    case 'linking':
      return row({ ...base, status: 'Ждёт сканирования', action: cancel('whatsapp'), body: await scan(state.qr, ['Откройте WhatsApp на телефоне', 'Настройки → Связанные устройства → Привязка устройства', 'Наведите камеру на код']) });
    case 'off':
      return row({
        ...base,
        status: 'Не подключён',
        fold: { label: 'Подключить', open: Boolean(state.error) },
        body: html`${problem(state.error)}<p>Подключение неофициальное: WhatsApp может отключить его, а в редких случаях ограничить номер. Не подключайте номер, без которого встанет работа.</p>
<form method="post" action="/admin/whatsapp/link"><button>Показать QR-код</button></form>`,
      });
    default:
      return row({ ...base, status: state.error ?? 'Подключаюсь…' });
  }
}

function claudeRow(on: boolean, mcpUrl: string): Html {
  const address = html`<div class="copy"><code>${mcpUrl}</code><button type="button" class="ghost" data-copy="${mcpUrl}">Копировать</button></div>`;
  const base = { id: 'claude', title: 'Claude' } as const;
  if (on) {
    return row({ ...base, on, status: 'Подключён', action: html`<form method="post" action="/admin/claude/revoke" data-confirm="Отключить Claude?"><button class="quiet">Отключить</button></form>`, body: address });
  }
  return row({
    ...base,
    status: 'Не подключён',
    fold: { label: 'Подключить', open: false },
    body: html`<ol><li>Откройте <a href="https://claude.ai/plugins" target="_blank" rel="noreferrer">плагины Claude</a></li><li>Add → Add custom connector</li><li>Вставьте адрес</li></ol>${address}`,
  });
}

function unlink(name: MessengerName, question: string): Html {
  return html`<form method="post" action="/admin/${name}/unlink" data-confirm="${question}"><button class="quiet">Отключить</button></form>`;
}

function cancel(name: MessengerName): Html {
  return html`<form method="post" action="/admin/${name}/unlink"><button class="quiet">Отмена</button></form>`;
}

async function scan(code: string | undefined, steps: string[]): Promise<Html> {
  if (!code) return html`<p>Готовлю QR-код…</p>`;
  const svg = await QRCode.toString(code, { type: 'svg', margin: 3 });
  return html`<div class="link"><div class="qr" role="img" aria-label="QR-код для подключения">${new Html(svg)}</div><div><ol>${steps.map((step) => html`<li>${step}</li>`)}</ol></div></div>`;
}

function chatsBlock({ mode }: Access): Html {
  const option = (value: Access['mode'], label: string) =>
    html`<label><input type="radio" name="mode" value="${value}" ${mode === value && new Html('checked')} disabled>${label}</label>`;
  return html`<section class="block" id="chats"><h2>Какие чаты видит Claude</h2><div class="panel chats">
<fieldset class="seg"><legend class="sr">Какие чаты видит Claude</legend>${option('except', 'Все, кроме скрытых')}${option('only', 'Только выбранные')}</fieldset>
<p class="hint">Загружаю чаты…</p>
<div class="find">${icon('search', 18)}<input id="find" type="search" role="combobox" aria-expanded="false" aria-controls="found" aria-autocomplete="list" autocomplete="off" spellcheck="false" disabled data-1p-ignore data-lpignore="true" data-bwignore><div class="pop" id="found" role="listbox" aria-multiselectable="true" aria-label="Чаты" hidden></div></div>
<p class="failure bad" role="alert" hidden>Не сохранилось. Проверьте связь и повторите.</p>
<ul class="list"></ul><p class="sr" role="status"></p><noscript><p class="bad">Чтобы выбирать чаты, включите JavaScript.</p></noscript></div>
<template id="i-telegram">${icon('telegram', 18)}</template><template id="i-whatsapp">${icon('whatsapp', 18)}</template></section>`;
}

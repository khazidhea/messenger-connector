// The chat picker, copying the address, and live updates while a messenger is being linked.
const $ = (selector, root = document) => root.querySelector(selector);

async function post(path, data) {
  const answer = await fetch(path, { method: 'POST', body: new URLSearchParams(data) });
  if (answer.status === 401) location.assign('/admin');
  if (!answer.ok) throw new Error(String(answer.status));
}

document.addEventListener('submit', (event) => {
  const question = event.target.dataset.confirm;
  if (question && !confirm(question)) event.preventDefault();
});

document.addEventListener('click', async (event) => {
  const button = event.target.closest?.('[data-copy]');
  if (!button) return;
  await navigator.clipboard.writeText(button.dataset.copy);
  button.textContent = 'Скопировано';
  setTimeout(() => (button.textContent = 'Копировать'), 1600);
});

// Only the rows that changed on the server are replaced: a form being filled in next to a QR code stays.
const links = $('#links');
if (links) {
  const seen = new Map([...links.children].map((row) => [row.id, row.outerHTML]));
  const refresh = async () => {
    try {
      const text = await (await fetch('/admin')).text();
      const next = $('#links', new DOMParser().parseFromString(text, 'text/html'));
      if (!next || next.dataset.on !== links.dataset.on) return location.assign('/admin');
      links.toggleAttribute('data-poll', next.hasAttribute('data-poll'));
      for (const row of [...next.children]) {
        if (seen.get(row.id) === row.outerHTML) continue;
        seen.set(row.id, row.outerHTML);
        document.getElementById(row.id).replaceWith(document.adoptNode(row));
      }
    } catch {
      // The server is restarting; the next look will find it.
    }
  };
  const look = async () => {
    if (!links.hasAttribute('data-poll')) return;
    await refresh();
    setTimeout(look, 3000);
  };
  setTimeout(look, 3000);
  // Claude is connected in another tab or window: the owner sees it on coming back, or within half a minute.
  const quiet = async () => {
    if (document.hidden || links.hasAttribute('data-poll')) return;
    await refresh();
    if (links.hasAttribute('data-poll')) setTimeout(look, 3000);
  };
  document.addEventListener('visibilitychange', quiet);
  setInterval(quiet, 30000);
}

const WORDS = {
  except: {
    list: 'hidden',
    hint: 'Claude видит все чаты, в том числе новые. Скрытые не видит.',
    find: 'Найти чат и скрыть',
    add: 'Скрыть',
    added: 'Скрыт',
    remove: 'Вернуть',
    empty: 'Ничего не скрыто. Обычно скрывают семью, банки и личное.',
  },
  only: {
    list: 'shown',
    hint: 'Claude видит только чаты из списка. Новые чаты сюда сами не попадут.',
    find: 'Найти чат и открыть',
    add: 'Открыть',
    added: 'Открыт',
    remove: 'Убрать',
    empty: 'Claude пока не видит ни одного чата. Найдите нужный и откройте его.',
  },
};
const KINDS = { group: 'группа', channel: 'канал' };
const SHOWN = 60;

const root = $('#chats');
if (root) void picker(root);

async function picker(root) {
  const input = $('#find', root);
  const pop = $('.pop', root);
  const list = $('.list', root);
  const status = $('[role=status]', root);
  const failure = $('.failure', root);
  let state;
  let found = [];
  let at = 0;
  let timer;
  let asking = false;

  const plain = (text) => text.toLocaleLowerCase('ru').replaceAll('ё', 'е');
  const digits = (text) => text.replace(/\D/g, '');
  const words = () => WORDS[state.mode];
  const listed = () => state[words().list];

  const make = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const item = (tag, chat) => {
    const node = make(tag, 'item');
    node.append($(`#i-${chat.messenger}`).content.cloneNode(true), make('b', '', chat.title));
    const note = chat.key === 'telegram:777000' ? 'коды входа' : KINDS[chat.kind];
    if (note) node.append(make('small', '', note));
    return node;
  };

  function drawList() {
    const w = words();
    $('.hint', root).textContent = w.hint;
    input.placeholder = w.find;
    input.setAttribute('aria-label', w.find);
    const known = new Map(state.chats.map((chat) => [chat.key, chat]));
    const rows = listed().toReversed().flatMap((key) => known.get(key) ?? []);
    list.replaceChildren(
      ...rows.map((chat) => {
        const row = item('li', chat);
        const button = make('button', 'ghost', w.remove);
        button.type = 'button';
        button.setAttribute('aria-label', `${w.remove}: ${chat.title}`);
        button.onclick = () => toggle(chat);
        row.append(button);
        return row;
      }),
    );
    if (!rows.length) list.append(make('li', 'empty', w.empty));
  }

  function search() {
    const query = plain(input.value.trim());
    const parts = query.split(/\s+/);
    const number = /^[+\d\s()-]{3,}$/.test(query) && digits(query);
    const matches = state.chats.filter((chat) => parts.every((part) => chat.plain.includes(part)) || (number && digits(chat.title).includes(number)));
    // Newest first, and names that start with the query above the rest.
    found = query ? matches.toSorted((a, b) => b.plain.startsWith(query) - a.plain.startsWith(query)) : matches;
    at = 0;
    drawFound();
    pop.scrollTop = 0;
  }

  // The page knows the recent chats; older ones are asked from the server while the owner types.
  function searchOlder() {
    clearTimeout(timer);
    const query = input.value.trim();
    asking = query.length > 1;
    if (!asking) return;
    timer = setTimeout(async () => {
      const answer = await fetch(`/admin/access/find?${new URLSearchParams({ q: query })}`).catch(() => undefined);
      const known = new Set(state.chats.map((chat) => chat.key));
      const older = answer?.ok ? (await answer.json()).filter((chat) => !known.has(chat.key)) : [];
      state.chats.push(...older.map((chat) => ({ ...chat, plain: plain(chat.title) })));
      if (input.value.trim() !== query) return;
      asking = false;
      if (pop.hidden) return;
      const keep = at;
      search();
      move(keep);
    }, 300);
  }

  function drawFound() {
    const w = words();
    const marked = new Set(listed());
    const options = found.slice(0, SHOWN).map((chat, i) => {
      const option = item('div', chat);
      option.id = `o-${i}`;
      option.role = 'option';
      option.ariaSelected = String(marked.has(chat.key));
      option.classList.toggle('at', i === at);
      option.append(make('span', 'do', marked.has(chat.key) ? w.added : w.add));
      option.onpointermove = () => i !== at && move(i);
      option.onclick = () => toggle(chat);
      return option;
    });
    pop.replaceChildren(...options);
    if (!found.length) pop.append(make('p', '', asking ? 'Ищу…' : state.chats.length ? 'Такого чата нет' : 'Чатов пока нет'));
    if (found.length > SHOWN) pop.append(make('p', '', `Ещё ${found.length - SHOWN}. Уточните запрос`));
    if (options.length) input.setAttribute('aria-activedescendant', `o-${at}`);
    else input.removeAttribute('aria-activedescendant');
  }

  function move(to) {
    const options = pop.querySelectorAll('[role=option]');
    if (!options.length) return;
    options[at]?.classList.remove('at');
    at = (to + options.length) % options.length;
    options[at].classList.add('at');
    input.setAttribute('aria-activedescendant', `o-${at}`);
  }

  function open(on) {
    if (on === !pop.hidden) return;
    pop.hidden = !on;
    input.setAttribute('aria-expanded', String(on));
    if (!on) return;
    search();
    if (pop.getBoundingClientRect().bottom > innerHeight) $('.find', root).scrollIntoView();
  }

  function draw() {
    drawList();
    if (!pop.hidden) drawFound();
  }

  // The page changes at once; if the server did not save it, the old state comes back with an explanation.
  async function save(change, path, data, said) {
    const before = { ...state };
    Object.assign(state, change);
    failure.hidden = true;
    draw();
    try {
      await post(path, data);
      status.textContent = said;
    } catch {
      state = before;
      $(`[name=mode][value=${state.mode}]`, root).checked = true;
      failure.hidden = false;
      draw();
    }
  }

  function toggle(chat) {
    const w = words();
    const add = !listed().includes(chat.key);
    const next = add ? [...listed(), chat.key] : listed().filter((key) => key !== chat.key);
    void save({ [w.list]: next }, '/admin/access/chat', { list: w.list, chat: chat.key, title: chat.title, kind: chat.kind, listed: add ? 'on' : 'off' }, `${add ? w.added : w.remove}: ${chat.title}`);
    if (pop.hidden) return;
    input.focus();
    input.select();
  }

  try {
    const answer = await fetch('/admin/access');
    if (!answer.ok) throw new Error(String(answer.status));
    state = await answer.json();
  } catch {
    list.replaceChildren(make('li', 'empty', 'Не получилось загрузить чаты. Обновите страницу.'));
    return;
  }
  for (const chat of state.chats) chat.plain = plain(chat.title);
  input.disabled = false;
  drawList();

  for (const radio of root.querySelectorAll('[name=mode]')) {
    radio.disabled = false;
    radio.onchange = () => save({ mode: radio.value }, '/admin/access/mode', { mode: radio.value }, WORDS[radio.value].hint);
  }
  input.onfocus = () => open(true);
  input.onclick = () => open(true);
  input.oninput = () => {
    searchOlder();
    if (pop.hidden) open(true);
    else search();
  };
  input.onkeydown = (event) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (pop.hidden) return open(true);
      move(at + (event.key === 'ArrowDown' ? 1 : -1));
      pop.children[at]?.scrollIntoView({ block: 'nearest' });
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (!pop.hidden && found[at]) toggle(found[at]);
    } else if (event.key === 'Escape') {
      if (input.value) {
        input.value = '';
        search();
      } else open(false);
    } else if (event.key === 'Tab') open(false);
  };
  document.addEventListener('pointerdown', (event) => {
    if (!event.target.closest?.('.find')) open(false);
  });
}

# Telegram и WhatsApp для Claude

by [azamat.ai](https://azamat.ai/ru/?utm_source=connector)

Коннектор, через который Claude (в том числе Claude Duet) читает вашу переписку в Telegram и WhatsApp. Вы ставите его на свой сервер и сами решаете, какие чаты от него скрыть.

Что можно попросить:

- «Найди всех клиентов, кто писал за последний месяц, и собери таблицу: о чём договорились и кому я должен ответить»
- «Каждое утро присылай, что изменилось за сутки»
- «Подготовь черновик ответа Анне по последней переписке»

*[English summary](#english) below.*

## Прежде чем ставить

- **WhatsApp подключается неофициально**, как связанное устройство, через библиотеку [Baileys](https://github.com/WhiskeySockets/Baileys). WhatsApp может отключить его, а в редких случаях ограничить номер. Не подключайте номер, без которого встанет работа.
- **Telegram** подключается через официальный API для клиентов, с вашими собственными ключами. [Условия Telegram](https://core.telegram.org/api/terms) ограничивают использование данных для ИИ. Решение за вами.
- **Сразу после подключения Claude видит все чаты**, то есть их текст может уйти в Anthropic. Собеседники об этом не знают. Скройте то, чем не вправе делиться, до подключения Claude или включите «Только выбранные».
- Нужен платный сервер: на Railway это тариф Hobby, $5 в месяц.

## Установка на Railway

[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/deploy/pYBPdN?referralCode=8Y9LOz&utm_medium=integration&utm_source=template&utm_campaign=generic)

1. Нажмите кнопку, войдите в Railway и выберите **Deploy**.
2. Откройте **Configure**. В поле `ADMIN_PASSWORD` придумайте пароль от 12 символов, сохраните его у себя и нажмите **Save Config**. Остальное уже заполнено.
3. Нажмите **Deploy** и подождите пару минут, пока у сервиса не появится **Online**.
4. Откройте сервис и скопируйте адрес на `up.railway.app`. Админка лежит по этому адресу с `/admin` на конце.

Забыли пароль: он лежит в сервисе на вкладке **Variables**. `ENCRYPTION_KEY` там же, не меняйте его: без него сохранённый вход не прочитать.

Railway обновляет коннектор сам, ночью. Кнопка содержит реферальную ссылку автора.

Сервис должен работать в одном экземпляре: две копии с одним входом WhatsApp отключат друг друга.

## Установка на свой сервер или AWS

Подойдёт любой сервер с Ubuntu или Debian и 1 ГБ памяти, например AWS Lightsail. Откройте порты 80 и 443 и выполните:

```bash
curl -fsSL https://raw.githubusercontent.com/khazidhea/messenger-connector/main/deploy/install.sh | sudo bash
```

Скрипт поставит Docker, придумает пароль, включит HTTPS и ежедневные обновления, а в конце покажет адрес и пароль. Домен не нужен. Со своим доменом: `... | sudo DOMAIN=chat.example.com bash`.

На Lightsail сначала привяжите к серверу статический IP: адрес коннектора строится из него.

## Подключение

1. **Telegram.** На [my.telegram.org/apps](https://my.telegram.org/apps) создайте приложение и скопируйте `api_id` и `api_hash`. Вставьте их в админке и отсканируйте QR-код: Telegram → Настройки → Устройства → Подключить устройство.
2. **WhatsApp.** Нажмите «Показать QR-код» и отсканируйте его: WhatsApp → Настройки → Связанные устройства. Не закрывайте WhatsApp на телефоне, пока он передаёт историю.
3. **Чаты.** Сразу открыты все, кроме чата Telegram с кодами входа. Найдите поиском семью, банки и личное и скройте их. Или включите «Только выбранные» и откройте нужные чаты. Выбор сохраняется сразу.
4. **Claude.** В Claude Duet откройте плагины (значок справа вверху) → **Your plugins** → **Add custom connector**. Или на [claude.ai/plugins](https://claude.ai/plugins): **Add** → **Add custom connector**. Вставьте `https://ваш-адрес/mcp`, нажмите **Continue**, затем **Add** и подтвердите паролем администратора.

## Что умеет Claude

| Инструмент | Что делает |
|---|---|
| Что подключено | состояние Telegram и WhatsApp |
| Список чатов | кто писал за период, где есть непрочитанное |
| Прочитать чат | сообщения чата, без отметки «прочитано» |
| Найти сообщения | поиск по тексту |
| Отправить сообщение | появляется, только если вы включили отправку в админке |

Отправка идёт только в существующие чаты, не больше 50 сообщений в день. Если включаете её, поставьте в настройках коннектора Claude режим «Always ask».

Файлы, картинки и голосовые Claude видит только как пометку, без содержимого. Из WhatsApp доступна история, которую телефон передал при подключении, и всё новое после него.

## Что хранится на сервере

- Вход в Telegram и WhatsApp и ваши настройки.
- Сообщения WhatsApp за последний год: он не отдаёт историю по запросу. Переписка Telegram не сохраняется, она читается в момент вопроса.

Содержимое зашифровано AES-256-GCM ключом `ENCRYPTION_KEY`. Это защищает копию диска, но не от того, у кого есть доступ и к серверу, и к ключу. Коннектор ничего не отправляет автору. «Удалить всё» в админке выходит из мессенджеров и стирает базу.

В чужом сообщении может быть текст, который пытается командовать Claude. Коннектор просит Claude не выполнять такие просьбы, но гарантии нет: поэтому отправка выключена сразу.

Нашли уязвимость: напишите на hello@azamat.ai, а не в открытый issue.

## Разработка

Node 22.18 или новее. `npm ci`, скопируйте `.env.example` в `.env`, затем `npm run dev`. Проверка: `npm run check`.

## English

Self-hosted MCP connector that lets Claude read your Telegram and WhatsApp chats. One container, one volume, OAuth sign-in for claude.ai. All chats except Telegram login codes are open from the start: hide chats or switch to an allowlist in `/admin` (the page is in Russian). Sending is off until you turn it on. WhatsApp works through an unofficial linked device and may be disconnected, or rarely restrict your number. Run `ghcr.io/khazidhea/messenger-connector:latest` with `ADMIN_PASSWORD` (12+ characters), `ENCRYPTION_KEY` (32+ characters, never change it), `PUBLIC_URL`, and a volume at `/data`, in a single replica.

Not affiliated with Telegram, WhatsApp or Anthropic.

## Лицензия

[MIT](LICENSE). Автор: [Азамат Галимжанов](https://azamat.ai). Проект не связан с Telegram, WhatsApp и Anthropic.

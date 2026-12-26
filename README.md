# TG ↔ Discord Bridge (Render)

Мост между Telegram (личный аккаунт, MTProto/GramJS) и Discord (discord.js v14) для размещения на Render.
Пишешь в Discord-канал — сообщение уходит в выбранный чат Telegram. Сообщения из Telegram приходят в Discord.
Работает с фото, файлами, альбомами, ответами (reply) и инлайн-кнопками Telegram-ботов.

## Возможности

- **Двусторонний мост** «Discord-канал ↔ Telegram-чат»: текст, фото, документы, видео, голосовые, стикеры, GIF, альбомы.
- **Выбор чатов**: для каждой связки отдельно включаются
  - «Приём из TG» (`incoming`) — какие чаты присылают уведомления в Discord;
  - «Отправка в TG» (`outgoing`) — в какие чаты можно писать из Discord;
  - «Анкеты/кнопки ботов» (`interactive`) — карточный режим для ботов.
- **Дайвинчик / Бибинто / анонимные чаты**: сообщения ботов приходят как embed-карточки — «о себе», имя, возраст, фото (галерея), оценка; inline-кнопки Telegram (❤️ лайк, 👎, оценки, «дальше» и т.п.) превращаются в кнопки Discord. Нажатие в Discord отправляет callback в Telegram (`GetBotCallbackAnswer`) — анкета лайкается/оценивается, бот присылает следующую карточку, отредактированные сообщения обновляются в Discord. Нижняя (reply) клавиатура ботов (кнопки «❤️», «👎», «💤», «🚀 Смотреть анкеты» и т.п.) тоже показывается кнопками Discord — нажатие отправляет текст кнопки в Telegram; последняя клавиатура чата запоминается и показывается на карточках без собственной клавиатуры. Анонимные чаты работают как обычный двусторонний диалог с ботом.
- **Команды Telegram-ботам** из Discord: сообщение, начинающееся с `/start` (или `!start`), в чате бота уходит в Telegram как команда без префикса с ником.
- **Настройка только владельцем и по специальному паролю**:
  - веб-админка `/admin` (вход по паролю, HttpOnly cookie, HMAC-подписанная сессия, лимит попыток входа);
  - слэш-команда `/bridge` в Discord (модалка с паролем, проверка `DISCORD_OWNER_ID`, сессия 15 минут, лимит попыток).
- **Плагин «анти-сон» для Render** (`src/plugins/keepalive.js`): HTTP `/healthz` + self-ping каждые 10 минут + внешний монитор (`KEEPALIVE_EXTERNAL_PING_URL`) + готовый GitHub Actions workflow + инструкция для cron-job.org/UptimeRobot.
- **Сохранность настроек на бесплатном Render**: состояние (`data/state.json`) дублируется в «Избранное» (Saved Messages) Telegram и восстанавливается после редеплоя/засыпания.
- **Логи и обработка ошибок**: реакции ✅/❌ в Discord, понятные сообщения об ошибках, авто-переподключение Telegram/Discord.

## Структура

```
src/
  index.js              точка входа: сервер, keepalive, Telegram, Discord, ретраи
  config.js             env → конфиг, валидация
  server.js             Express: /health, /healthz, /api/health, /admin, /admin/api/*
  auth.js               scrypt-пароль, сессионные токены, owner-check
  store.js              состояние: связки, кэш чатов, кнопки, связи сообщений, бэкап
  telegram.js           GramJS userbot: события, отправка, медиа, callback-кнопки, диалоги, бэкап
  bridge.js             маршрутизация Telegram ⇄ Discord, медиа, альбомы, кнопки, правки
  discord.js            Discord-клиент, /bridge, панель настройки, модалка пароля
  format.js             HTML-escape, разбиение текста, разбор клавиатур и медиа
  embeds.js             embed-карточки и вложения Discord
  keyboards.js          inline-клавиатура Telegram → кнопки Discord
  plugins/keepalive.js  плагин anti-sleep
public/admin.html       веб-админка (одна страница, без внешних зависимостей)
scripts/login.js        локальный вход в Telegram → TELEGRAM_SESSION
scripts/hash-password.js генерация ADMIN_PASSWORD_HASH
test/                   автотесты (node --test), 40+ проверок
render.yaml             Blueprint для Render
Dockerfile              альтернативный деплой (Docker)
.github/workflows/keepalive.yml  внешний пинг /healthz по расписанию
docs/ARCHITECTURE.md, docs/DEPLOY-RENDER.md  подробная архитектура и инструкция по деплою
```

## Быстрый старт локально

Нужен Node.js 20+ (проверено на Node 26).

```powershell
cd C:\Users\chapman\Documents\tg-discord-bridge
npm install
Copy-Item .env.example .env
```

1. **Telegram userbot** (нужны `api_id` и `api_hash` с https://my.telegram.org → API development tools):
   - впиши `TELEGRAM_API_ID`, `TELEGRAM_API_HASH` в `.env`;
   - выполни `npm run login`, введи телефон, код и пароль 2FA;
   - скопируй напечатанную строку в `TELEGRAM_SESSION`.
2. **Discord-бот**: https://discord.com/developers/applications → New Application → Bot:
   - включи **Message Content Intent** (Bot → Privileged Gateway Intents);
   - токен → `DISCORD_TOKEN`;
   - свой User ID (Developer Mode → Copy User ID) → `DISCORD_OWNER_ID`;
   - ID сервера → `DISCORD_GUILD_ID` (чтобы `/bridge` появилась сразу);
   - приглашение бота (права: читать/писать, вложения, embed, реакции, слэш-команды):
     `https://discord.com/api/oauth2/authorize?client_id=<APP_ID>&permissions=274878286912&scope=bot%20applications.commands`
3. **Специальный пароль настройки**:
   ```powershell
   npm run hash-password -- "твой-сложный-пароль"
   ```
   вывод → `ADMIN_PASSWORD_HASH` в `.env` (или просто `ADMIN_PASSWORD=...`, но хэш предпочтительнее).
4. Запуск и проверка:
   ```powershell
   npm start
   # http://127.0.0.1:3000/healthz  → {"ok":true,...}
   # http://127.0.0.1:3000/admin    → вход по специальному паролю
   npm test
   ```

Без части переменных сервис тоже поднимается в ограниченном режиме (доступны `/healthz` и `/admin`), а в логах пишет, чего не хватает.

## Настройка моста

### Вариант 1 — веб-админка (удобнее всего)

Открой `https://<сервис>.onrender.com/admin`, войди по специальному паролю:

1. Нажми «↻ Обновить список чатов Telegram» — подтянутся все твои диалоги (включая ботов).
2. Выбери канал Discord и чат Telegram (есть поиск по названию/`@username`).
3. Отметь нужные режимы: «Приём из TG», «Отправка в TG», «Анкеты/кнопки ботов» → «Сохранить связку».
4. В таблице связок можно менять переключатели и удалять связки.
5. В блоке «Интерактивные боты» — список username ботов (по умолчанию `leomatchbot,bibinto_bot`); для таких ботов сообщения всегда оформляются карточками с кнопками.

### Вариант 2 — слэш-команда в Discord

1. В нужном Discord-канале отправь `/bridge`.
2. Введи специальный пароль в модалке (доступно только `DISCORD_OWNER_ID`).
3. Выбери Telegram-чат из списка (первые 25 диалогов).
4. Кнопками включи/выключи «Приём из TG», «Отправка в TG», «Анкеты/кнопки», при необходимости удали связку.

> Связка привязана к каналу, где вызвана команда. Один Telegram-чат может быть привязан к нескольким Discord-каналам.

## Как пользоваться

- **Discord → Telegram**: пиши в привязанном канале. Сообщение уходит в Telegram как обычное исходящее сообщение с твоего аккаунта — **без подписи «Ник (Discord):»**, поэтому выглядит так, будто ты написал его из Telegram. Можно прикреплять файлы и отвечать на сообщения моста (reply → reply в Telegram).
- **Telegram → Discord**: сообщения из привязанных чатов приходят embed-карточками с автором и текстом, а фото/файлы — обычными вложениями Discord (attachments), поэтому фото видны и открываются в клиенте. Альбомы склеиваются в одно сообщение.
- **Дайвинчик / Бибинто / анонимные чаты**: открой чат с ботом в Telegram (или напиши `/start`, `!start` из привязанного Discord-канала) → карточки анкет с фото, «о себе» и кнопками появятся в Discord. Жми ❤️/👎/оценку прямо в Discord.
- **Лимиты файлов**: Discord без Boost — 10 МБ на сообщение (`DISCORD_MAX_UPLOAD_MB`), Telegram — 50 МБ (`TELEGRAM_MAX_UPLOAD_MB`, для Premium можно поднять). Слишком большие файлы не теряются молча — в карточке появляется пометка с размером.

## Деплой на Render

Подробно — в [`docs/DEPLOY-RENDER.md`](docs/DEPLOY-RENDER.md). Кратко:

1. Залей проект в **приватный** GitHub-репозиторий (`.env`, `data/`, `node_modules/` игнорируются).
2. Render → **New → Blueprint** → выбери репозиторий (Render прочитает `render.yaml`) или вручную Web Service:
   - Runtime: Node, Plan: Free
   - Build Command: `npm ci --omit=dev`
   - Start Command: `npm start`
   - Health Check Path: `/healthz`
3. Заполни Environment Variables (секреты с `sync: false`): `TELEGRAM_API_ID`, `TELEGRAM_API_HASH`, `TELEGRAM_SESSION`, `DISCORD_TOKEN`, `DISCORD_OWNER_ID`, `DISCORD_GUILD_ID`, `ADMIN_PASSWORD_HASH`; `SESSION_SECRET` Render сгенерирует сам.
4. Deploy → открой `https://<сервис>.onrender.com/healthz` (должно быть `"ok": true`).

### Анти-сон на Render (три уровня)

1. **Плагин keepalive** (`src/plugins/keepalive.js`, включён по умолчанию): каждые `KEEPALIVE_INTERVAL_SEC` (600 с) делает HTTP-запрос на `${KEEPALIVE_URL || RENDER_EXTERNAL_URL}/healthz`. `RENDER_EXTERNAL_URL` Render задаёт сам; при необходимости задай `KEEPALIVE_URL` вручную.
2. **GitHub Actions** (`.github/workflows/keepalive.yml`): добавь в репозиторий Variable `BRIDGE_URL = https://<сервис>.onrender.com` — workflow будет пинговать `/healthz` каждые 10 минут.
3. **Внешний монитор (самый надёжный)**: cron-job.org / UptimeRobot / healthchecks.io → GET `https://<сервис>.onrender.com/healthz` каждые 5 минут. Либо Render Cron Job с командой `curl -fsS https://<сервис>.onrender.com/healthz`.

Статистика пингов видна в `/healthz` → `keepalive: { ticks, okCount, failCount, lastOkAt, lastHttpStatus, lastError }` и в админке.

> Бесплатный Render даёт 750 часов/мес на инстанс: 24/7 ≈ 744 ч — впритык, но хватает.

## Переменные окружения

Полный список с комментариями — в [`.env.example`](.env.example). Ключевые:

| Переменная | Назначение |
|---|---|
| `TELEGRAM_API_ID`, `TELEGRAM_API_HASH` | api_id/api_hash с my.telegram.org |
| `TELEGRAM_SESSION` | StringSession из `npm run login` |
| `TELEGRAM_WSS` | `true` — WebSocket-транспорт, если TCP на Render не работает |
| `INTERACTIVE_BOTS` | username ботов через запятую (по умолчанию `leomatchbot,bibinto_bot`) |
| `DISCORD_TOKEN`, `DISCORD_OWNER_ID`, `DISCORD_GUILD_ID` | токен бота, ID владельца (настройка только ему), ID сервера |
| `ADMIN_PASSWORD` / `ADMIN_PASSWORD_HASH` | специальный пароль настройки (лучше хэш из `npm run hash-password`) |
| `SESSION_SECRET` | секрет подписи cookie админки |
| `PORT`, `PUBLIC_URL`, `DATA_DIR` | порт (Render задаёт сам), публичный URL, папка данных |
| `KEEPALIVE_*` | плагин анти-сна (вкл/выкл, интервал, URL, внешний пингер) |
| `DISCORD_MAX_UPLOAD_MB`, `TELEGRAM_MAX_UPLOAD_MB` | лимиты размеров файлов |
| `STATE_BACKUP_TO_TELEGRAM` | бэкап настроек в Saved Messages (по умолчанию `true`) |

## Тесты и проверки

```powershell
npm test                      # 40 тестов: auth, store, format, embeds, keepalive, server/admin API
node --check src/index.js     # синтаксис точки входа
```

## Безопасность

- Специальный пароль не хранится в открытом виде (scrypt-хэш), сравнение constant-time.
- Сессии админки — HMAC-подписанный токен с TTL в HttpOnly/SameSite=Lax cookie (Secure на HTTPS).
- Discord-настройки — только для `DISCORD_OWNER_ID` + пароль; 5 попыток / 10 минут.
- Вход в админку — 10 попыток / 10 минут на IP.
- API валидирует ID каналов Discord (snowflake) и чатов Telegram (число).
- `.env`, `TELEGRAM_SESSION`, `DISCORD_TOKEN`, `ADMIN_PASSWORD_HASH` — только в секретах Render, не в git.

## Частые проблемы

- **Telegram не подключается** — проверь `TELEGRAM_API_ID/HASH/SESSION`, попробуй `TELEGRAM_WSS=true`, пересоздай сессию `npm run login`.
- **Discord-бот не видит сообщения** — включи Message Content Intent в Developer Portal.
- **Нет `/bridge`** — задай `DISCORD_GUILD_ID` (глобальные команды Discord могут появляться до часа) и перезайди в Discord.
- **Бот засыпает** — проверь `KEEPALIVE_ENABLED=true`, что `/healthz` доступен публично, и настрой внешний пингер (cron-job.org).
- **После редеплоя пропали связки** — проверь `STATE_BACKUP_TO_TELEGRAM=true`; бэкап лежит в Saved Messages («Избранное») Telegram последним сообщением с `#BRIDGE_STATE`.

## Что нужно от оператора

`TELEGRAM_API_ID` и `TELEGRAM_API_HASH` уже получены от оператора и лежат в локальном `.env` (в git не попадает). Осталось:

1. `DISCORD_TOKEN` бота и `DISCORD_OWNER_ID` (свой ID) + `DISCORD_GUILD_ID` (ID сервера);
2. выполнить локально `npm run login` (телефон + код из Telegram) → `TELEGRAM_SESSION`;
3. придумать специальный пароль и сгенерировать `ADMIN_PASSWORD_HASH` (`npm run hash-password -- "пароль"`).

После этого — Render → New → Blueprint (`render.yaml`) → заполнить секреты → Deploy.

# Архитектура tg-discord-bridge

```
Discord (канал/тред)  ⇄  Node.js-сервис на Render  ⇄  Telegram (личные чаты, группы, боты)
                              │
                              ├─ src/plugins/keepalive.js — anti-sleep: self-ping /healthz + внешний монитор
                              ├─ src/telegram.js   — GramJS userbot (MTProto): события, отправка, кнопки, медиа
                              ├─ src/discord.js    — discord.js v14: /bridge, кнопки, embeds, файлы
                              ├─ src/bridge.js     — логика TG ⇄ Discord (текст, медиа, кнопки, ответы)
                              ├─ src/server.js     — Express: /health, /healthz, /admin + API
                              ├─ src/store.js      — состояние: привязки, кнопки, связи сообщений, бэкап
                              ├─ src/auth.js       — scrypt-пароль, сессионные токены админа
                              ├─ src/config.js     — env → конфиг
                              ├─ src/format.js     — форматирование текста/медиа/клавиатур
                              └─ src/embeds.js, src/keyboards.js — Discord embeds и кнопки
```

Стек: **Node.js 20+ (ESM)**, `telegram` (GramJS), `discord.js` v14, `express`, `dotenv`.
Telegram используется как **пользовательский аккаунт (MTProto)**, а не Bot API — иначе
не увидеть обычные чаты и анкеты ботов-собеседников.

---

## 1. Привязки: Discord-канал ⇄ Telegram-чат

Каждая привязка (mapping) — это запись:

| Поле | Смысл |
|---|---|
| `discordChannelId` | канал (или тред) Discord |
| `telegramChatId` | ID чата/бота/группы Telegram |
| `incoming` | показывать сообщения **из Telegram** в этом Discord-канале |
| `outgoing` | разрешать писать **из Discord** в этот Telegram-чат |
| `interactive` | рендерить сообщения бота как «карточку» с кнопками (Дайвинчик/Бибинто) |

Это закрывает требование «выбор с каких чатов приходят уведомления и в которые можно писать»:
- хочешь только читать — `incoming=true, outgoing=false`;
- хочешь только писать — `incoming=false, outgoing=true`;
- хочешь двусторонний мост — оба `true`.

Один Telegram-чат может быть привязан к нескольким Discord-каналам, один
Discord-канал — к одному Telegram-чату.

**Выбор чата для отправки из Discord:**
- либо пишешь в канал, привязанный к нужному TG-чату (обычные сообщения уходят туда);
- либо слэш-командой отправки с явным указанием чата (см. команды бота).

**Ответы (reply):** при ответе на сообщение в Discord мост находит исходное Telegram-сообщение
по `discordToTg` и отправляет ответ в тот же чат с цитированием (`replyTo`).
Обратная связь хранится в `messages` (TG → Discord).

---

## 2. Поток сообщений

### Telegram → Discord
1. GramJS `NewMessage` приходит на аккаунт.
2. Смотрим привязки для `chatId`; если есть с `incoming=true` — обрабатываем.
3. Текст/подпись → embed: автор (имя, @username), чат, время, вложения.
4. Медиа (`photo`, `document`, `video`, `voice`, `audio`, `sticker`, `gif`) скачивается
   буфером и прикрепляется к сообщению Discord (в пределах `DISCORD_MAX_UPLOAD_MB`).
   Большие файлы → текстовое описание с размером.
5. Inline-клавиатура Telegram → Discord-кнопки (до 5 в ряд, до 25 на сообщение).
   Callback-кнопки хранят токен в `store.buttons`; URL-кнопки → link-кнопки Discord.
6. Связь `tg msg id ↔ discord msg id` сохраняется в `store`.

### Discord → Telegram
1. `messageCreate` в привязанном канале с `outgoing=true` (игнорируем ботов и свои сообщения).
2. Текст → HTML-формат Telegram: `**Имя** (Discord): текст`.
3. Вложения Discord скачиваются и отправляются в Telegram (`sendFile`), с подписью-цитатой.
4. Ответ на сообщение → `replyTo` исходного TG-сообщения, если оно известно.
5. Слишком длинный текст режется на части (лимит TG 4096, подпись к медиа 1024).

### Кнопки (лайк/дизлайк анкет Дайвинчика/Бибинто и др.)
1. Бот в Telegram присылает сообщение с `replyMarkup` (callback-кнопки).
2. Мост кладёт `data` кнопок в `store.buttons[token]` и рисует Discord-кнопки
   с читаемыми подписями (❤️, 👎, «Дальше» и т.п. — как в оригинале).
3. Нажатие в Discord → `client.invoke(new Api.messages.GetBotCallbackAnswer({...}))`
   с original `data`, затем Telegram-бот присылает новое/изменённое сообщение
   (следующая анкета, «лайк отправлен», рейтинг и т.д.) — оно так же приходит в Discord.

### Анкеты Дайвинчика (@leomatchbot), Бибинто (@bibinto_bot), анонимные чаты
Для ботов из `INTERACTIVE_BOTS` включён «карточный» режим:
- **Фото** анкеты — вложениями/галереей.
- **«О себе»**, имя, возраст, город — в embed `description` (подпись Telegram
  сохраняется полностью, до лимита embed 4096 символов; длинное режется частями).
- **Кнопки** — лайк/дизлайк/дальше/оценка и т.д. как Discord-кнопки.
- **Оценка Бибинто** — приходит текстом/картинкой от бота, отображается в embed.
- **Анонимные чаты** — обычные личные сообщения бота; двусторонний мост
  (канал ↔ бот) работает как с обычным чатом: пишешь из Discord — уходит боту,
  ответы бота приходят в Discord.
- **Редактирование сообщений** (`UpdateEditMessage` / `UpdateEditChannelMessage`) —
  обновляет соответствующее сообщение Discord (например, после нажатия кнопки).
- **Callback answer** (всплывающее уведомление Telegram) — можно показывать как
  эфемерный ответ Discord.

---

## 3. Настройки и безопасность

Требование: «настройку должен только я настраивать, нужен специальный пароль».

**Как это выглядит для оператора:**
- В Discord: слэш-команда `/bridge` в нужном канале → модальное окно с паролем →
  выбор Telegram-чата из списка (боты Дайвинчик/Бибинто — в начале списка) →
  панель с переключателями «Приём из TG», «Отправка в TG», «Анкеты/кнопки»,
  «Удалить связку». Разблокировка живёт 15 минут, после истечения пароль нужен снова.
- В браузере: `https://<сервис>.onrender.com/admin` → ввод пароля → привязка
  любого чата из полного списка диалогов Telegram, переключатели, interactive-боты.
- После логина сервер выдаёт HMAC-подписанный токен (TTL `ADMIN_SESSION_TTL_SEC`,
  по умолчанию 12 ч) в HttpOnly+SameSite=Lax cookie (Secure на HTTPS).

**Защита:**
- Пароль: в env хранится только `ADMIN_PASSWORD_HASH` (scrypt, случайная соль).
  Проверка — `src/auth.js` → `checkAdminPassword`, сравнение constant-time.
  `npm run hash-password -- "пароль"` печатает хэш. `ADMIN_PASSWORD` (plaintext) —
  только как fallback для локального теста.
- Discord-команды доступны только пользователям из `DISCORD_OWNER_ID`/`DISCORD_OWNER_IDS`
  (`isOwner`) **и** после ввода пароля. Брутфорс: 5 попыток / 10 мин на пользователя.
  Если `DISCORD_OWNER_ID` не задан, `/bridge` отключена для всех (fail-closed);
  веб-админка `/admin` продолжает работать по паролю.
- Веб-админка: 10 попыток входа / 10 мин на IP, все `/admin/api/*` (кроме login/me/logout)
  закрыты `requireAuth`.
- Секреты — только env/Render secrets; `.env` и `data/` в `.gitignore`.
- Аудит — события входа/изменений пишутся в лог (`LOG_LEVEL=info`).

---

## 4. Render / keep-alive

- `src/plugins/keepalive.js` — `createKeepalivePlugin({ config, logger, getStatus })`:
  self-ping `GET ${KEEPALIVE_URL || RENDER_EXTERNAL_URL}/healthz` раз в
  `KEEPALIVE_INTERVAL_SEC` (по умолчанию 600 с = 10 мин; в `render.yaml` — 600).
  Первый пинг через 15 с после старта. Возвращает `{ start, stop, tick, getStatus }`.
- HTTP-эндпоинты (`src/server.js`): `/health`, `/healthz`, `/api/health` — JSON со
  статусом Telegram/Discord/keepalive; `/healthz` — `healthCheckPath` в `render.yaml`.
- Render считает входящие запросы, поэтому self-ping не даёт бесплатному сервису
  уснуть после 15 минут простоя.
- Резерв: `.github/workflows/keepalive.yml` (GitHub Actions, каждые 10 мин, variable
  `BRIDGE_URL`), Render Cron Job или cron-job.org/UptimeRobot на `/healthz`,
  и/или `KEEPALIVE_EXTERNAL_PING_URL`.
- `STATE_BACKUP_TO_TELEGRAM=true` — состояние дублируется в «Избранное» Telegram
  (бэкап содержит только привязки, нужные для них чаты и настройки — чтобы влезать
  в лимит 4096 символов сообщения), чтобы пережить редеплой без постоянного диска.
- Подробная инструкция — `docs/DEPLOY-RENDER.md`.

---

## 5. Медиа и файлы

- Telegram → Discord: буфер из `client.downloadMedia`; имя файла из `format.js`;
  лимит Discord (`DISCORD_MAX_UPLOAD_MB`, по умолчанию 10 МБ) — больше не грузим,
  показываем описание и размер.
- Discord → Telegram: скачивание по URL вложения, лимит `TELEGRAM_MAX_UPLOAD_MB`
  (50 МБ; Telegram Premium — до 2 ГБ).
- Голосовые, стикеры, GIF, видео, документы — определяются в `describeTelegramMedia`.

---

## 6. Ограничения и заметки

- Для обычных чатов и ботов нужен именно **userbot** (аккаунт оператора), а не Bot API.
- Telegram может ограничивать частые действия (флуд-лимиты) — при массовых
  лайках анкет стоит делать паузы.
- Discord на бесплатном тарифе ограничивает размер вложений (10 МБ, 25 МБ с Boost).
- Сессия Telegram — это полный доступ к аккаунту: хранить только в секретах.

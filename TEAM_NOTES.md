# Командные заметки (PULSE: Pididi / Bottom-G / 9mice)

## Итог: кто что сделал

| Файл | Автор | Статус |
|------|-------|--------|
| `package.json`, `package-lock.json`, `src/config.js`, `src/logger.js`, `src/auth.js`, `src/store.js`, `src/format.js`, `src/telegram.js`, `src/keyboards.js`, `src/embeds.js`, `src/bridge.js`, `src/discord.js`, `src/server.js`, `src/index.js`, `src/plugins/keepalive.js`, `public/admin.html`, `scripts/login.js`, `scripts/hash-password.js`, `README.md`, `render.yaml`, `.env.example`, `.gitignore`, `Dockerfile`, `.github/workflows/keepalive.yml`, тесты Pididi | Pididi | готово |
| `docs/ARCHITECTURE.md`, `docs/DEPLOY-RENDER.md`, `test/keepalive-plugin.test.js`, `TEAM_NOTES.md` | Bottom-G | готово |
| Патчи в `src/telegram.js`, `src/store.js`, `src/bridge.js`, `src/discord.js` (см. ниже) | Bottom-G | готово |

## Патчи Bottom-G (22:48)

1. `src/telegram.js` → `invokeCallback`:
   - `peer` теперь `await client.getInputEntity(chatId)` (надёжно для числовых ID ботов/чатов),
   - `BOT_RESPONSE_TIMEOUT` считается успешным нажатием (боты-анкеты часто только редактируют сообщение).
2. `src/telegram.js` → `loadBackupState`: запоминает id последнего бэкапа, чтобы следующий
   `saveBackupState` удалял именно его (иначе старые копии копились в Saved Messages).
3. `src/store.js` → `exportBackup`: в бэкап попадают только чаты, на которые есть привязки
   (иначе JSON быстро превышал лимит 4096 символов, и бэкап молча перестал бы сохраняться).
4. `src/bridge.js`: сообщения-команды (`/start`, `/help`, ...) в чат-бот уходят «как есть»,
   без префикса `Имя (Discord):`, иначе Telegram-бот их не распознаёт.
5. `src/discord.js`: в меню `/bridge` боты из `INTERACTIVE_BOTS` и остальные боты идут первыми
   (слотов 25 — Дайвинчик/Бибинто всегда видны).

## Проверки

- `node --test test/` → все тесты зелёные (40 шт.).
- Smoke-тест: сервер поднимается без токенов (limited mode), `/health` отвечает;
  `/admin/api/state` без входа → 401; неверный пароль → 401; вход с `ADMIN_PASSWORD_HASH` → 200;
  создание/валидация mapping через `/admin/api/mappings` работает.

## Баг-ревью Pididi (по просьбе operator, 22:05)

Исправлено (все тесты 46/46, `node --check` по всем файлам — OK, smoke без токенов — OK):

1. **`scripts/login.js`**: `onError` возвращал `true` — для GramJS это значит «остановить вход»
   (`AUTH_USER_CANCEL`), т.е. любая опечатка в коде обрывала логин. Теперь `false` (повтор ввода).
2. **`src/format.js`**: обрезка Discord→Telegram HTML резала `&amp;`/`&lt;`/`&gt;` пополам
   (`&am…`) → Telegram отвечал «can't parse entities» и сообщение не доходило. Теперь обрезка
   безопасна для сущностей; длинные имена/reply больше не вытесняют текст за лимит; `truncate`/
   `splitText` не разрезают суррогатные пары эмодзи.
3. **`src/store.js`**: `_scheduleBackup()` вызывался из `_write()`, т.е. на каждый пересланный
   месседж/кэш чата → бэкап в Saved Messages уходил каждые 4 секунды при активности.
   Теперь бэкап планируется только на `mutate()` (связки/настройки/импорт).
4. **`src/store.js` + `src/index.js`**: `flush()` выбрасывал отложенный бэкап, а shutdown
   сначала отключал Telegram и только потом делал flush → последние изменения не попадали
   в Saved Messages при рестарте/засыпании. Теперь `flush()` сохраняет отложенный бэкап сразу,
   а shutdown делает flush ДО остановки Telegram/Discord.
5. **`src/store.js` + `src/bridge.js`**: один TG-чат → несколько Discord-каналов: ссылка на
   сообщение хранилась одна, правки (анкеты ботов!) обновляли только последний канал.
   Теперь хранятся все ссылки (`getTgLinks`), `handleTelegramEdit` обновляет все копии
   и пропускает каналы с выключенным `incoming`.
6. **`src/bridge.js`**: `msg.chat`/`msg.sender` в GramJS заполняются только для сущностей из
   кэша; для нового чата/бота (первая анкета после рестарта) имя было «ID 12345», бот не
   распознавался. Добавлен `_resolveEntities()` (`getChat()`/`getSender()` c fallback на кэш store).
7. **`src/bridge.js` + `src/telegram.js`**: при отправке альбома в TG возвращался только первый
   (или последний при fallback) id — теперь возвращаются все сообщения и каждое привязывается
   к сообщению Discord (reply/правки работают для любого элемента альбома).
8. **`src/index.js`/`src/discord.js`/`src/telegram.js`**: при повторных попытках подключения
   (retryForever) не закрывались старые Discord-клиент/Telegram-клиент. Теперь закрываются.
9. **`src/auth.js`**: `isOwner` при пустом `DISCORD_OWNER_ID` разрешал всем — любой участник
   сервера мог пытаться подбирать пароль через `/bridge`. Теперь fail-closed (нужен
   `DISCORD_OWNER_ID`), в `config.js` добавлено предупреждение, тест обновлён.
10. **`src/store.js`**: пустой список `interactiveBots` нельзя было сохранить (падал обратно на
    дефолт) — теперь явно сохранённый список (в т.ч. пустой) главнее env-дефолта.
11. **`src/telegram.js`**: `getDialogs()` без подключённого Telegram падал с `TypeError`
    (`Cannot read properties of null`) — теперь понятная ошибка «Telegram ещё не подключён»
    (админка показывает её в тосте).
12. **`src/config.js`**: ложное предупреждение «SESSION_SECRET не задан» при заданном
    `ADMIN_PASSWORD` (секрет и так выводится из пароля) — убрано.
13. **`src/server.js`**: добавлены audit-логи входа/выхода/изменений связок и настроек
    (как обещано в `docs/ARCHITECTURE.md`).
14. **`.dockerignore`**: отсутствовал — `COPY . .` в Dockerfile затирал бы Linux-`node_modules`
    и тащил в образ `.env`, `data/`, `.git`. Добавлен.
15. Мелочи: `ephemeral: true` → `flags: MessageFlags.Ephemeral` (deprecated в discord.js 14.29).

Известные ограничения (не баги, но пусть будет): исходящие сообщения, набранные в самом
Telegram с аккаунта оператора (`msg.out`), в Discord не дублируются (специально, чтобы не было
эха от моста); username ботов из `INTERACTIVE_BOTS` влияют только на сортировку в `/bridge`
и цвет карточки — кнопки работают у любых ботов, а все бот-чаты и так рисуются карточками.

## Открытые вопросы к оператору

1. ✅ `TELEGRAM_API_ID` / `TELEGRAM_API_HASH` получены от оператора, лежат в локальном `.env`
   (в git не попадает) — их же надо продублировать в Render Environment Variables.
2. ⏳ `npm run login` выполняется локально оператором (нужен код из Telegram) → `TELEGRAM_SESSION`.
3. ⏳ `DISCORD_TOKEN`, `DISCORD_OWNER_ID`, `DISCORD_GUILD_ID` — из Discord Developer Portal /
   профиля Discord; плюс специальный пароль → `ADMIN_PASSWORD_HASH` (`npm run hash-password -- "…"`).

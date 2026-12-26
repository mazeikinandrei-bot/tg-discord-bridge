# Деплой tg-discord-bridge на Render

Пошаговая инструкция: от пустого компьютера до работающего моста Telegram ⇄ Discord,
который не засыпает на бесплатном Render.

> Секреты (`TELEGRAM_API_HASH`, `TELEGRAM_SESSION`, `DISCORD_TOKEN`,
> `ADMIN_PASSWORD_HASH`, `SESSION_SECRET`) хранятся **только** в `.env` локально
> и в Environment Variables на Render. В git они не попадают (см. `.gitignore`).

---

## 1. Что понадобится

1. **Node.js 20+** (на машине оператора уже стоит Node 26 — подойдёт).
2. **Telegram-аккаунт** и доступ к https://my.telegram.org → *API development tools*.
   Там создаётся приложение и выдаются `api_id` (число) и `api_hash` (строка).
3. **Discord-сервер**, где ты админ, и бот:
   https://discord.com/developers/applications → *New Application* → *Bot*.
   - Включи **Message Content Intent** (Bot → Privileged Gateway Intents).
   - Скопируй токен бота → `DISCORD_TOKEN`.
   - Ссылка-приглашение:
     `https://discord.com/api/oauth2/authorize?client_id=<APP_ID>&permissions=274878286912&scope=bot%20applications.commands`
     (права: читать/писать, вложения, embeds, использовать слэш-команды).
4. **Свой Discord User ID**: Developer Mode → правый клик по профилю → *Copy User ID*.
   Это `DISCORD_OWNER_ID` — только этот пользователь сможет менять настройки.

---

## 2. Локальная подготовка

```powershell
cd C:\Users\chapman\Documents\tg-discord-bridge
npm install
Copy-Item .env.example .env
```

Заполни `.env`:

| Переменная | Откуда взять |
|---|---|
| `TELEGRAM_API_ID`, `TELEGRAM_API_HASH` | my.telegram.org |
| `DISCORD_TOKEN` | Discord Developer Portal → Bot → Reset Token |
| `DISCORD_OWNER_ID` | Discord → Copy User ID |
| `DISCORD_GUILD_ID` | (опционально) ID сервера, чтобы команды появились сразу только там |

Сгенерируй хэш пароля настроек:

`npm run hash-password -- "твой-сложный-пароль"` печатает готовую строку вида
`scrypt$...` — это и есть значение `ADMIN_PASSWORD_HASH`:

```
ADMIN_PASSWORD_HASH=scrypt$...
```

Сам пароль никуда не записывается — только его scrypt-хэш. Без пароля настройки
менять нельзя даже с твоего Discord-аккаунта.

`SESSION_SECRET` локально можно не задавать (сессия подписывается производным от
хэша пароля); на Render он генерируется автоматически (`generateValue: true`).

### Вход в Telegram (один раз, локально)

```powershell
npm run login
```

Скрипт попросит номер телефона, код из Telegram и пароль 2FA (если есть) и
напечатает строку сессии. Её нужно вставить в `.env` как `TELEGRAM_SESSION=...`
и позже — в Render. **Никому не показывай эту строку: это полный доступ к аккаунту.**

> Если на Render Telegram не подключается по TCP, поставь `TELEGRAM_WSS=true`
> (WebSocket-транспорт GramJS).

### Проверка локально

```powershell
npm start
```

Открой `http://127.0.0.1:3000/health` — должен быть `{"ok":true,...}`.
В логах — self-ping на `/healthz`. Без токенов сервис всё равно поднимется в
ограниченном режиме (доступны `/health`, `/admin`), а в логах будут предупреждения,
каких переменных не хватает.

> Для локального `http://` admin-cookie становятся `Secure` только если запрос
> пришёл по HTTPS (`req.secure` / `X-Forwarded-Proto`), так что localhost работает из коробки.

---

## 3. Публикация на Render

1. Залей проект в **приватный** GitHub-репозиторий (`git init`, commit, push).
   `.env` и `data/` в репозиторий не попадут.
2. Render Dashboard → **New → Blueprint** → выбери репозиторий.
   Render прочитает `render.yaml` и создаст web-сервис `tg-discord-bridge`.
3. В окне создания (или потом Environment → Environment Variables) заполни
   переменные с `sync: false`:

   - `DISCORD_TOKEN`
   - `DISCORD_OWNER_ID`
   - `DISCORD_GUILD_ID` (необязательно)
   - `TELEGRAM_API_ID`
   - `TELEGRAM_API_HASH`
   - `TELEGRAM_SESSION`
   - `ADMIN_PASSWORD_HASH`
   - `SESSION_SECRET` — Render может сгенерировать сам (`generateValue: true`)

4. Deploy. Render проверит `GET /healthz` (так в `render.yaml`) и переключит трафик.
5. Открой `https://<имя-сервиса>.onrender.com/health` — увидишь `ok: true`,
   `telegram`/`discord` и статистику keep-alive.

### Если деплоишь вручную (без Blueprint)

- Type: **Web Service**, Runtime: **Node**, Plan: **Free**
- Build Command: `npm ci --omit=dev`
- Start Command: `npm start`
- Health Check Path: `/healthz`
- Те же Environment Variables, что в `render.yaml`.

---

## 4. Как работает защита от засыпания (keep-alive плагин)

Render усыпляет бесплатный web-сервис после ~15 минут **без входящих HTTP-запросов**.

`src/plugins/keepalive.js` (плагин `createKeepalivePlugin` в `src/index.js`) делает две вещи:

1. HTTP-сервер (`src/server.js`) отдаёт эндпоинты:
   - `GET /healthz` — основной health-check (его использует Render);
   - `GET /health` и `GET /api/health` — то же самое;
   - `GET /` — короткий текст «сервис жив».
2. Раз в `KEEPALIVE_INTERVAL_SEC` секунд (по умолчанию 600 = 10 мин; в `render.yaml`
   стоит 600, можно уменьшить до 240) плагин сам запрашивает
   `${KEEPALIVE_URL || RENDER_EXTERNAL_URL}/healthz`. Это **входящий** запрос для
   Render, поэтому сервис не засыпает, пока жив процесс.

Дополнительно (на всякий случай — если Render перезапустит контейнер):

- В репозитории уже есть **GitHub Actions workflow** `.github/workflows/keepalive.yml`:
  Settings → Secrets and variables → Actions → **Variables** → `BRIDGE_URL = https://<сервис>.onrender.com`.
  Он пингует `/healthz` каждые 10 минут.
- **Render Cron Job** (бесплатно можно 1 job): *New → Cron Job*,
  Schedule `*/10 * * * *`, Command `curl -fsS https://<сервис>.onrender.com/healthz`.
- или **cron-job.org / UptimeRobot**: HTTP GET на `/healthz` каждые 5–10 минут.
- URL внешнего пингера можно передать в `KEEPALIVE_EXTERNAL_PING_URL` — тогда
  плагин дополнительно будет дёргать и его.

Статистика пингов видна в `GET /health` → `keepalive: { ticks, okCount, failCount, lastOkAt, lastHttpStatus, lastError }`.

> Если хочешь выключить self-ping (например, на платном тарифе): `KEEPALIVE_ENABLED=false`.

**Важно про первый запуск:** плагин делает первый self-ping через ~15 секунд после
старта. Если деплой идёт долго (cold start), внешний пингер (workflow/cron-job) —
хорошая страховка.

---

## 5. Ограничения бесплатного Render и как мы их обходим

| Ограничение | Что делаем |
|---|---|
| Засыпание через 15 мин | self-ping `/healthz` каждые 10 мин (в `render.yaml` — 600 с, можно 240) + GitHub Actions workflow и внешний пингер как резерв |
| Нет постоянного диска на Free | сессия Telegram и секреты — в env; состояние (`data/state.json`: привязки каналов, кнопки, настройки) дублируется в «Избранное» Telegram (`STATE_BACKUP_TO_TELEGRAM=true`) и восстанавливается после рестарта |
| 750 часов/мес на Free | один сервис 24/7 укладывается (24×31 ≈ 744 ч) |
| Перезапуск/деплой | сессия в `TELEGRAM_SESSION`, состояние восстанавливается из Telegram-бэкапа |
| Лимит загрузки Discord ≈ 10 МБ (25 МБ с Boost) | `DISCORD_MAX_UPLOAD_MB`; большие файлы из Telegram подписываются ссылкой/описанием вместо вложения |
| Лимит Telegram 50 МБ на отправку (2 ГБ Premium) | `TELEGRAM_MAX_UPLOAD_MB` |

---

## 6. Проверка после деплоя

1. `GET /health` → `ok: true`, `tg`/`dc` подключены (если поля есть в ответе).
2. В Discord появились слэш-команды бота (если `DISCORD_GUILD_ID` задан — сразу,
   иначе в течение ~часа).
3. Открой настройки командой бота → введи пароль (`ADMIN_PASSWORD`) → настройки
   разблокированы на время сессии.
4. Привяжи Discord-канал к Telegram-чату, включи «входящие» и «исходящие».
5. Напиши из Discord → пришло в Telegram; напиши в Telegram → пришло в Discord.
6. Отправь фото/файл в обе стороны.
7. Открой анкету Дайвинчика/Бибинто → в Discord видно «о себе», фото и кнопки
   (лайк/дизлайк) → нажми кнопку в Discord → анкета оценивается в Telegram.

---

## 7. Частые проблемы

- **Telegram не подключается / обрыв** — проверь `TELEGRAM_API_ID/HASH`, включи
  `TELEGRAM_WSS=true`, пересоздай сессию `npm run login`.
- **Discord-бот не читает сообщения** — включи Message Content Intent в Developer Portal.
- **Нет слэш-команд** — проверь `DISCORD_GUILD_ID`, права `applications.commands`,
  перезайди в Discord (Ctrl+R).
- **Render засыпает** — проверь `KEEPALIVE_ENABLED`, что `PUBLIC_URL` или
  `RENDER_EXTERNAL_URL` задан (Render ставит `RENDER_EXTERNAL_URL` сам) и в `/health`
  поле `keepalive.lastOkAt` обновляется. В ручном режиме задай `KEEPALIVE_URL`.
- **После редеплоя пропали привязки** — проверь `STATE_BACKUP_TO_TELEGRAM=true` и
  что сессия Telegram та же (бэкап лежит в Saved Messages).
- **Файл не доходит** — упрись в лимит: Discord 10 МБ (без Boost) / Telegram 50 МБ.

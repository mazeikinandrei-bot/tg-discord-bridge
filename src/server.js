import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkAdminPassword,
  createSessionToken,
  verifySessionToken,
  parseCookies,
  deriveSessionSecret,
} from './auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ADMIN_HTML = path.resolve(__dirname, '..', 'public', 'admin.html');
const COOKIE_NAME = 'bridge_admin';

function isSnowflake(v) {
  return /^\d{5,25}$/.test(String(v ?? ''));
}

function isTgChatId(v) {
  return /^-?\d{3,20}$/.test(String(v ?? ''));
}

function toBoolOrUndefined(v) {
  if (v === undefined || v === null) return undefined;
  if (typeof v === 'boolean') return v;
  return ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase());
}

export function createServer({ config, logger, store, telegram, discord, keepalive }) {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));

  const secret = deriveSessionSecret(config.admin);
  const loginAttempts = new Map();

  const getStatus = () => ({
    ok: true,
    uptimeSec: Math.round(process.uptime()),
    telegram: Boolean(telegram?.isConnected?.()),
    discord: Boolean(discord?.isReady?.()),
    mappings: store.listMappings().length,
    ts: new Date().toISOString(),
  });

  // ---------- health / keepalive ----------
  const healthHandler = (_req, res) => {
    res.json({ ...getStatus(), keepalive: keepalive?.getStatus?.() });
  };
  app.get('/healthz', healthHandler);
  app.get('/health', healthHandler);
  app.get('/api/health', healthHandler);
  app.get('/', (_req, res) => {
    res.type('text/plain; charset=utf-8').send('TG ↔ Discord bridge is running. Admin panel: /admin, health: /healthz');
  });

  // ---------- admin static ----------
  app.get(['/admin', '/admin/'], (_req, res) => res.sendFile(ADMIN_HTML));

  // ---------- admin auth ----------
  const setAuthCookie = (req, res, token, maxAgeSec) => {
    const secure = req.secure || req.headers['x-forwarded-proto'] === 'https';
    const parts = [
      `${COOKIE_NAME}=${encodeURIComponent(token)}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Lax',
      `Max-Age=${maxAgeSec}`,
    ];
    if (secure) parts.push('Secure');
    res.setHeader('Set-Cookie', parts.join('; '));
  };

  const requireAuth = (req, res, next) => {
    const cookies = parseCookies(req.headers.cookie);
    const token = cookies[COOKIE_NAME];
    if (!token || !verifySessionToken(token, secret)) {
      res.status(401).json({ ok: false, error: 'Требуется авторизация' });
      return;
    }
    next();
  };

  app.get('/admin/api/me', (req, res) => {
    const token = parseCookies(req.headers.cookie)[COOKIE_NAME];
    res.json({ authenticated: Boolean(token && verifySessionToken(token, secret)) });
  });

  app.post('/admin/api/login', (req, res) => {
    const ip = req.ip || 'unknown';
    const now = Date.now();
    const attempts = (loginAttempts.get(ip) || []).filter((t) => now - t < 10 * 60 * 1000);
    loginAttempts.set(ip, attempts);
    if (attempts.length >= 10) {
      res.status(429).json({ ok: false, error: 'Слишком много попыток входа. Повторите через 10 минут.' });
      return;
    }
    const password = String(req.body?.password ?? '');
    if (!checkAdminPassword(password, config.admin)) {
      attempts.push(now);
      logger.warn(`Аудит: неудачный вход в админку (IP ${ip})`);
      res.status(401).json({ ok: false, error: 'Неверный пароль' });
      return;
    }
    loginAttempts.delete(ip);
    const token = createSessionToken(secret, config.admin.sessionTtlSec);
    setAuthCookie(req, res, token, config.admin.sessionTtlSec);
    logger.info(`Аудит: вход в админку выполнен (IP ${ip})`);
    res.json({ ok: true });
  });

  app.post('/admin/api/logout', (req, res) => {
    setAuthCookie(req, res, '', 0);
    logger.info(`Аудит: выход из админки (IP ${req.ip || 'unknown'})`);
    res.json({ ok: true });
  });

  // ---------- admin API ----------
  const api = express.Router();
  api.use(requireAuth);

  const listDiscordChannels = async () => {
    const client = discord?.client;
    if (!client?.isReady()) return [];
    const out = [];
    for (const guild of client.guilds.cache.values()) {
      try {
        const channels = await guild.channels.fetch();
        for (const ch of channels.values()) {
          if (!ch) continue;
          if (typeof ch.isTextBased === 'function' && ch.isTextBased() && !ch.isThread?.()) {
            out.push({ id: ch.id, name: ch.name, guildName: guild.name, type: ch.type });
          }
        }
      } catch (err) {
        logger.warn(`Не удалось получить каналы гильдии ${guild.name}: ${err.message}`);
      }
    }
    return out.sort((a, b) => `${a.guildName}/${a.name}`.localeCompare(`${b.guildName}/${b.name}`));
  };

  api.get('/state', async (_req, res) => {
    const status = getStatus();
    res.json({
      ok: true,
      status,
      mappings: store.listMappings(),
      chats: store.listChats(),
      settings: { interactiveBots: store.getInteractiveBots(config.telegram.interactiveBots) },
      discordChannels: await listDiscordChannels(),
      keepalive: keepalive?.getStatus?.() || null,
    });
  });

  api.get('/chats', async (req, res) => {
    try {
      if (req.query.refresh === '1') await telegram.getDialogs({ force: true });
      const dialogs = await telegram.getDialogs();
      store.rememberChats(dialogs);
      const enriched = dialogs.map((d) => ({
        ...d,
        mappedChannels: store.mappingsForChat(d.id).map((m) => m.discordChannelId),
      }));
      res.json({ ok: true, chats: enriched });
    } catch (err) {
      res.status(502).json({ ok: false, error: `Не удалось получить чаты Telegram: ${err.message}` });
    }
  });

  api.get('/discord/channels', async (_req, res) => {
    res.json({ ok: true, channels: await listDiscordChannels() });
  });

  // TEMP DEBUG: дамп последних сообщений Telegram-чата (для диагностики медиа/клавиатур).
  api.get('/debug/tg', async (req, res) => {
    try {
      const chat = String(req.query.chat || 'leomatchbot');
      const limit = Math.min(Number(req.query.limit || 15), 100);
      const msgs = await telegram.client.getMessages(chat, { limit });
      const rows = msgs.map((m) => ({
        id: m.id,
        out: Boolean(m.out),
        date: m.date,
        text: (m.message || '').slice(0, 100),
        media: m.media?.className || null,
        photo: m.media?.photo?.className || null,
        sizes: Array.isArray(m.media?.photo?.sizes) ? m.media.photo.sizes.map((s) => s.className).join(',') : null,
        file: m.file ? { name: m.file.name, size: m.file.size, mime: m.file.mimeType, isPhoto: m.file.isPhoto, dcId: String(m.file.dcId ?? '') } : null,
        groupedId: m.groupedId ? String(m.groupedId) : null,
        markup: m.replyMarkup?.className || null,
        rows: Array.isArray(m.replyMarkup?.rows) ? m.replyMarkup.rows.map((r) => (r.buttons || []).map((b) => `${b.className}:${String(b.text || '').slice(0, 20)}`)) : null,
        editDate: m.editDate || null,
      }));
      res.json({ ok: true, chat, count: msgs.length, msgs: rows });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // TEMP DEBUG: отправка текста в Telegram-чат от имени аккаунта (для живой проверки).
  api.post('/debug/send', async (req, res) => {
    try {
      const { chat, text } = req.body || {};
      if (!chat || !text) {
        res.status(400).json({ ok: false, error: 'need chat and text' });
        return;
      }
      const sent = await telegram.sendText(String(chat), String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'));
      res.json({ ok: true, id: sent?.id });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  api.post('/mappings', async (req, res) => {
    const { discordChannelId, telegramChatId, incoming, outgoing, interactive } = req.body || {};
    if (!isSnowflake(discordChannelId)) {
      res.status(400).json({ ok: false, error: 'Некорректный ID канала Discord' });
      return;
    }
    if (!isTgChatId(telegramChatId)) {
      res.status(400).json({ ok: false, error: 'Некорректный ID чата Telegram (ожидается число, например -1001234567890)' });
      return;
    }
    const chat = store.getChat(telegramChatId) || (await telegram.getDialogs().catch(() => [])).find((d) => String(d.id) === String(telegramChatId));
    if (chat) store.rememberChat(chat);
    let channelName = '';
    try {
      const ch = await discord?.client?.channels?.fetch(String(discordChannelId));
      if (ch) {
        channelName = ch.name || '';
        if (ch.guild?.name) channelName = `${ch.guild.name}/${ch.name}`;
      }
    } catch {
      /* канал может быть недоступен — не блокируем привязку */
    }
    const mapping = await store.upsertMapping({
      discordChannelId,
      telegramChatId,
      title: chat?.title || store.getChat(telegramChatId)?.title || String(telegramChatId),
      discordChannelName: channelName,
      incoming: toBoolOrUndefined(incoming),
      outgoing: toBoolOrUndefined(outgoing),
      interactive: toBoolOrUndefined(interactive),
    });
    logger.info(`Аудит: связка сохранена — канал ${discordChannelId} ↔ чат ${telegramChatId} (in=${mapping.incoming}, out=${mapping.outgoing}, interactive=${mapping.interactive})`);
    res.json({ ok: true, mapping });
  });

  api.patch('/mappings/:channelId', async (req, res) => {
    const channelId = String(req.params.channelId);
    if (!isSnowflake(channelId)) {
      res.status(400).json({ ok: false, error: 'Некорректный ID канала Discord' });
      return;
    }
    const existing = store.getMapping(channelId);
    if (!existing) {
      res.status(404).json({ ok: false, error: 'Связка не найдена' });
      return;
    }
    const { incoming, outgoing, interactive } = req.body || {};
    const mapping = await store.upsertMapping({
      discordChannelId: channelId,
      telegramChatId: existing.telegramChatId,
      incoming: toBoolOrUndefined(incoming),
      outgoing: toBoolOrUndefined(outgoing),
      interactive: toBoolOrUndefined(interactive),
    });
    logger.info(`Аудит: связка изменена — канал ${channelId} (in=${mapping.incoming}, out=${mapping.outgoing}, interactive=${mapping.interactive})`);
    res.json({ ok: true, mapping });
  });

  api.delete('/mappings/:channelId', async (req, res) => {
    const channelId = String(req.params.channelId);
    if (!isSnowflake(channelId)) {
      res.status(400).json({ ok: false, error: 'Некорректный ID канала Discord' });
      return;
    }
    const removed = await store.removeMapping(channelId);
    if (removed) logger.info(`Аудит: связка удалена — канал ${channelId}`);
    res.json({ ok: true, removed });
  });

  api.patch('/settings', async (req, res) => {
    const { interactiveBots } = req.body || {};
    if (interactiveBots === undefined) {
      res.status(400).json({ ok: false, error: 'Не передано поле interactiveBots' });
      return;
    }
    const list = Array.isArray(interactiveBots)
      ? interactiveBots
      : String(interactiveBots).split(/[,\s]+/).map((s) => s.replace(/^@/, '')).filter(Boolean);
    const saved = await store.setInteractiveBots(list);
    logger.info(`Аудит: список интерактивных ботов обновлён (${saved.length} шт.)`);
    res.json({ ok: true, interactiveBots: saved });
  });

  app.use('/admin/api', api);

  app.use('/admin/api', (_req, res) => res.status(404).json({ ok: false, error: 'Не найдено' }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    logger.error('Ошибка HTTP-сервера:', err?.stack || err);
    if (err?.type === 'entity.parse.failed') {
      res.status(400).json({ ok: false, error: 'Некорректный JSON' });
      return;
    }
    res.status(500).json({ ok: false, error: 'Внутренняя ошибка сервера' });
  });

  let httpServer = null;
  return {
    app,
    async start() {
      await new Promise((resolve, reject) => {
        httpServer = app.listen(config.port, '0.0.0.0', () => resolve());
        httpServer.on('error', reject);
      });
      logger.info(`HTTP-сервер слушает порт ${config.port} (health: /healthz, админка: /admin)`);
      return httpServer;
    },
    async stop() {
      if (!httpServer) return;
      await new Promise((resolve) => httpServer.close(() => resolve()));
      httpServer = null;
    },
  };
}

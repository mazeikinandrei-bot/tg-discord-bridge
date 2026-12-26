import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const MAX_LINKS = 5000;
const MAX_BUTTONS = 3000;

function emptyState() {
  return {
    version: 1,
    mappings: {},
    chats: {},
    buttons: {},
    replyButtons: {},
    replyKeyboards: {},
    messages: {},
    discordToTg: {},
    settings: { interactiveBots: null },
  };
}

function normalizeState(raw) {
  const base = emptyState();
  if (!raw || typeof raw !== 'object') return base;
  return {
    ...base,
    ...raw,
    mappings: raw.mappings && typeof raw.mappings === 'object' ? raw.mappings : {},
    chats: raw.chats && typeof raw.chats === 'object' ? raw.chats : {},
    buttons: raw.buttons && typeof raw.buttons === 'object' ? raw.buttons : {},
    replyButtons: raw.replyButtons && typeof raw.replyButtons === 'object' ? raw.replyButtons : {},
    replyKeyboards: raw.replyKeyboards && typeof raw.replyKeyboards === 'object' ? raw.replyKeyboards : {},
    messages: raw.messages && typeof raw.messages === 'object' ? raw.messages : {},
    discordToTg: raw.discordToTg && typeof raw.discordToTg === 'object' ? raw.discordToTg : {},
    settings: {
      ...base.settings,
      ...(raw.settings && typeof raw.settings === 'object' ? raw.settings : {}),
    },
  };
}

function pruneObject(obj, max) {
  const keys = Object.keys(obj);
  if (keys.length <= max) return;
  // Objects preserve insertion order: drop the oldest entries.
  for (const key of keys.slice(0, keys.length - max)) delete obj[key];
}

export function makeMessageKey(chatId, msgId) {
  return `${chatId}:${msgId}`;
}

export function makeDiscordKey(channelId, discordMsgId) {
  return `${channelId}:${discordMsgId}`;
}

export function makeButtonToken(chatId, msgId, dataBase64) {
  return crypto
    .createHash('sha1')
    .update(`${chatId}|${msgId}|${dataBase64}`)
    .digest('base64url')
    .slice(0, 18);
}

/** Токен кнопки нижней (reply) клавиатуры: нажатие отправляет её текст в чат. */
export function makeReplyButtonToken(chatId, text) {
  return crypto
    .createHash('sha1')
    .update(`reply|${chatId}|${text}`)
    .digest('base64url')
    .slice(0, 18);
}

export class StateStore {
  constructor({ file, logger }) {
    this.file = file;
    this.logger = logger;
    this.state = emptyState();
    this._queue = Promise.resolve();
    this._backupSaver = null;
    this._backupDebounce = null;
    this._backupDelayMs = 4000;
  }

  async init() {
    try {
      const text = await fs.readFile(this.file, 'utf8');
      this.state = normalizeState(JSON.parse(text));
      this.logger?.info(`Состояние загружено из ${this.file}`);
    } catch (err) {
      if (err.code !== 'ENOENT') this.logger?.warn(`Не удалось прочитать ${this.file}: ${err.message}`);
      this.state = emptyState();
    }
    return this.state;
  }

  /** Атомарно применяет мутацию и сохраняет состояние. */
  mutate(fn) {
    const run = async () => {
      const result = await fn(this.state);
      await this._write();
      // В Saved Messages (бэкап) пишем только осмысленные изменения: связки/настройки/импорт.
      // Кэш сообщений и кнопок бэкапится вместе с ними через debounce и не должен слать
      // сообщение в Telegram на каждый пересланный месседж.
      this._scheduleBackup();
      return result;
    };
    const p = this._queue.then(run, run);
    this._queue = p.catch(() => {});
    return p;
  }

  async _write() {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(this.state, null, 2), 'utf8');
    await fs.rename(tmp, this.file);
  }

  // ---------- mappings ----------

  getMapping(channelId) {
    return this.state.mappings[String(channelId)] || null;
  }

  listMappings() {
    return Object.values(this.state.mappings);
  }

  mappingsForChat(chatId) {
    const id = String(chatId);
    return Object.values(this.state.mappings).filter((m) => String(m.telegramChatId) === id);
  }

  async upsertMapping({ discordChannelId, telegramChatId, title, discordChannelName, incoming, outgoing, interactive }) {
    const cid = String(discordChannelId);
    const existing = this.state.mappings[cid];
    return this.mutate((s) => {
      const prev = s.mappings[cid];
      const mapping = {
        discordChannelId: cid,
        telegramChatId: String(telegramChatId),
        title: title || prev?.title || '',
        discordChannelName: discordChannelName || prev?.discordChannelName || '',
        incoming: incoming ?? prev?.incoming ?? true,
        outgoing: outgoing ?? prev?.outgoing ?? true,
        interactive: interactive ?? prev?.interactive ?? false,
        createdAt: prev?.createdAt || Date.now(),
        updatedAt: Date.now(),
      };
      s.mappings[cid] = mapping;
      return mapping;
    });
  }

  async removeMapping(channelId) {
    return this.mutate((s) => {
      const existed = Boolean(s.mappings[String(channelId)]);
      delete s.mappings[String(channelId)];
      return existed;
    });
  }

  // ---------- chats cache ----------

  rememberChat(chat) {
    const id = String(chat.id ?? chat.telegramChatId);
    if (!id) return;
    const prev = this.state.chats[id] || {};
    const next = {
      id,
      title: chat.title || prev.title || id,
      type: chat.type || prev.type || 'unknown',
      username: chat.username ?? prev.username ?? null,
      isBot: chat.isBot ?? prev.isBot ?? false,
      updatedAt: Date.now(),
    };
    if (JSON.stringify(prev) === JSON.stringify(next)) return;
    this.state.chats[id] = next;
    this._touch();
  }

  rememberChats(list) {
    let changed = false;
    for (const chat of list) {
      if (!chat || chat.id === undefined) continue;
      const id = String(chat.id);
      const prev = this.state.chats[id];
      const next = { id, title: chat.title || id, type: chat.type || 'unknown', username: chat.username ?? null, isBot: Boolean(chat.isBot), updatedAt: Date.now() };
      if (!prev || JSON.stringify({ ...prev, updatedAt: 0 }) !== JSON.stringify({ ...next, updatedAt: 0 })) {
        this.state.chats[id] = next;
        changed = true;
      }
    }
    if (changed) this._touch();
  }

  getChat(chatId) {
    return this.state.chats[String(chatId)] || null;
  }

  listChats() {
    return Object.values(this.state.chats).sort((a, b) => String(a.title).localeCompare(String(b.title), 'ru'));
  }

  // ---------- buttons ----------

  rememberButtons(chatId, msgId, buttons) {
    // buttons: [{token, data}] — returns nothing; caller computes tokens via makeButtonToken.
    for (const b of buttons) {
      if (!b.token || !b.data) continue;
      this.state.buttons[b.token] = { chatId: String(chatId), msgId: Number(msgId), data: b.data, createdAt: Date.now() };
    }
    pruneObject(this.state.buttons, MAX_BUTTONS);
    this._touch();
  }

  getButton(token) {
    return this.state.buttons[token] || null;
  }

  // ---------- нижние (reply) клавиатуры ботов ----------

  /** Запоминает ряды текстов нижней клавиатуры чата; пустой список — убрать клавиатуру. */
  setReplyKeyboard(chatId, rows) {
    const id = String(chatId);
    const next = Array.isArray(rows) ? rows.filter((r) => Array.isArray(r) && r.length) : [];
    const prev = this.state.replyKeyboards[id];
    if (prev && JSON.stringify(prev.rows) === JSON.stringify(next)) return;
    if (next.length) this.state.replyKeyboards[id] = { rows: next, updatedAt: Date.now() };
    else delete this.state.replyKeyboards[id];
    this._touch();
    // Клавиатура должна пережить редеплой (Render перезапускает контейнер с пустым диском).
    this._scheduleBackup();
  }

  getReplyKeyboard(chatId) {
    const entry = this.state.replyKeyboards[String(chatId)];
    return entry && Array.isArray(entry.rows) && entry.rows.length ? entry.rows : null;
  }

  rememberReplyButtons(chatId, buttons) {
    let changed = false;
    for (const b of buttons || []) {
      if (!b.token || !b.text) continue;
      if (this.state.replyButtons[b.token]) continue;
      this.state.replyButtons[b.token] = { chatId: String(chatId), text: String(b.text), createdAt: Date.now() };
      changed = true;
    }
    if (!changed) return;
    pruneObject(this.state.replyButtons, MAX_BUTTONS);
    this._touch();
  }

  getReplyButton(token) {
    return this.state.replyButtons[token] || null;
  }

  // ---------- message links ----------

  linkTgMessage(chatId, tgMsgId, channelId, discordMsgId) {
    const key = makeMessageKey(chatId, tgMsgId);
    const prev = this.state.messages[key];
    // Один Telegram-чат может быть привязан к нескольким Discord-каналам:
    // храним все ссылки, чтобы правки сообщения обновляли копию в каждом канале.
    const links = Array.isArray(prev?.links) ? [...prev.links] : prev?.channelId ? [{ channelId: prev.channelId, discordMsgId: prev.discordMsgId }] : [];
    const exists = links.some((l) => String(l.channelId) === String(channelId) && String(l.discordMsgId) === String(discordMsgId));
    if (!exists) links.push({ channelId: String(channelId), discordMsgId: String(discordMsgId) });
    const trimmed = links.slice(-10);
    this.state.messages[key] = {
      channelId: String(channelId),
      discordMsgId: String(discordMsgId),
      links: trimmed,
      ts: Date.now(),
    };
    this.state.discordToTg[makeDiscordKey(channelId, discordMsgId)] = { chatId: String(chatId), tgMsgId: Number(tgMsgId), ts: Date.now() };
    pruneObject(this.state.messages, MAX_LINKS);
    pruneObject(this.state.discordToTg, MAX_LINKS);
    this._touch();
  }

  getTgLink(chatId, tgMsgId) {
    return this.state.messages[makeMessageKey(chatId, tgMsgId)] || null;
  }

  /** Все Discord-копии Telegram-сообщения: [{channelId, discordMsgId}]. */
  getTgLinks(chatId, tgMsgId) {
    const link = this.getTgLink(chatId, tgMsgId);
    if (!link) return [];
    if (Array.isArray(link.links) && link.links.length) return link.links;
    return link.channelId ? [{ channelId: link.channelId, discordMsgId: link.discordMsgId }] : [];
  }

  getDiscordLink(channelId, discordMsgId) {
    return this.state.discordToTg[makeDiscordKey(channelId, discordMsgId)] || null;
  }

  // ---------- settings ----------

  getInteractiveBots(defaultBots = []) {
    const saved = this.state.settings.interactiveBots;
    // Явно сохранённый список (в т.ч. пустой) важнее дефолта из env:
    // так оператор может отключить карточный режим для всех ботов.
    return Array.isArray(saved) ? saved : defaultBots;
  }

  async setInteractiveBots(bots) {
    return this.mutate((s) => {
      s.settings.interactiveBots = bots.map((b) => String(b).replace(/^@/, '').trim().toLowerCase()).filter(Boolean);
      return s.settings.interactiveBots;
    });
  }

  // ---------- backup ----------

  exportBackup() {
    const s = this.state;
    // Only keep chat cache entries referenced by mappings: Telegram's Saved Messages
    // backup is a plain text message (limit 4096), and the full dialog cache would
    // blow past it after a few dozen chats. Unreferenced chats are re-fetched on demand.
    const needed = new Set(Object.values(s.mappings).map((m) => String(m.telegramChatId)));
    const chats = {};
    for (const [id, chat] of Object.entries(s.chats)) {
      if (needed.has(String(id))) chats[id] = chat;
    }
    // Нижние (reply) клавиатуры ботов — маленькие, но без них после редеплоя у карточек
    // Дайвинчика/Бибинто пропадают кнопки (пока бот снова не пришлёт клавиатуру).
    const replyKeyboards = {};
    if (s.replyKeyboards && typeof s.replyKeyboards === 'object') {
      for (const [id, entry] of Object.entries(s.replyKeyboards)) {
        if (!needed.has(String(id))) continue;
        if (entry && Array.isArray(entry.rows) && entry.rows.length) replyKeyboards[id] = { rows: entry.rows, updatedAt: entry.updatedAt || Date.now() };
      }
    }
    return {
      version: s.version,
      mappings: s.mappings,
      chats,
      settings: s.settings,
      replyKeyboards,
      exportedAt: Date.now(),
    };
  }

  async importBackup(backup) {
    if (!backup || typeof backup !== 'object') return false;
    return this.mutate((s) => {
      s.mappings = backup.mappings && typeof backup.mappings === 'object' ? backup.mappings : s.mappings;
      s.chats = backup.chats && typeof backup.chats === 'object' ? backup.chats : s.chats;
      s.settings = { ...s.settings, ...(backup.settings || {}) };
      if (backup.replyKeyboards && typeof backup.replyKeyboards === 'object') {
        s.replyKeyboards = {};
        s.replyButtons = {};
        for (const [id, entry] of Object.entries(backup.replyKeyboards)) {
          if (!entry || !Array.isArray(entry.rows) || !entry.rows.length) continue;
          s.replyKeyboards[id] = { rows: entry.rows, updatedAt: entry.updatedAt || Date.now() };
          // Токены кнопок детерминированы (chatId + текст) — восстанавливаем их из клавиатуры,
          // чтобы кнопки на уже отправленных сообщениях продолжали работать после редеплоя.
          for (const row of entry.rows) {
            for (const text of row || []) {
              const token = makeReplyButtonToken(id, text);
              s.replyButtons[token] = { chatId: String(id), text: String(text), createdAt: Date.now() };
            }
          }
        }
      }
      return true;
    });
  }

  attachBackup(saver, delayMs = 4000) {
    this._backupSaver = saver;
    this._backupDelayMs = delayMs;
  }

  _scheduleBackup() {
    if (!this._backupSaver) return;
    if (this._backupTimer) return;
    this._backupTimer = setTimeout(() => {
      this._backupTimer = null;
      this._runBackup().catch((err) => this.logger?.warn(`Резервное копирование состояния не удалось: ${err.message}`));
    }, this._backupDelayMs);
    if (typeof this._backupTimer.unref === 'function') this._backupTimer.unref();
  }

  async _runBackup() {
    if (!this._backupSaver) return;
    await this._backupSaver(this.exportBackup());
  }

  _touch() {
    // Persist fire-and-forget for non-critical cache updates (без бэкапа в Telegram).
    const p = this._queue.then(() => this._write());
    this._queue = p.catch((err) => this.logger?.warn(`Не удалось сохранить состояние: ${err.message}`));
  }

  async flush() {
    await this._queue;
    if (this._backupTimer) {
      clearTimeout(this._backupTimer);
      this._backupTimer = null;
      // При остановке не теряем отложенный бэкап: сохраняем его сразу (пока Telegram ещё подключён).
      await this._runBackup().catch((err) => this.logger?.warn(`Резервное копирование состояния при остановке не удалось: ${err.message}`));
    }
    await this._queue;
  }
}

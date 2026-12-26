import tgPkg from 'telegram';
import sessionsPkg from 'telegram/sessions/index.js';
import eventsPkg from 'telegram/events/index.js';
import editedPkg from 'telegram/events/EditedMessage.js';
import uploadsPkg from 'telegram/client/uploads.js';

const { TelegramClient, Api } = tgPkg;
const { StringSession } = sessionsPkg;
const { NewMessage } = eventsPkg;
const { EditedMessage } = editedPkg;
const { CustomFile } = uploadsPkg;

export const STATE_MARKER = '#BRIDGE_STATE';

function peerToChatId(peerId) {
  if (!peerId) return null;
  if (peerId.userId !== undefined) return String(peerId.userId);
  if (peerId.chatId !== undefined) return `-${peerId.chatId}`;
  if (peerId.channelId !== undefined) return `-100${peerId.channelId}`;
  return null;
}

export function messageChatId(msg) {
  if (msg.chatId !== undefined && msg.chatId !== null) return String(msg.chatId);
  if (msg.peerId) return peerToChatId(msg.peerId);
  return null;
}

export class TelegramService {
  constructor({ config, logger, handlers = {} }) {
    this.config = config.telegram;
    this.logger = logger;
    this.handlers = handlers;
    this.client = null;
    this.me = null;
    this.connected = false;
    this._dialogsCache = null;
    this._dialogsCacheAt = 0;
  }

  async start() {
    const { apiId, apiHash, session, useWSS } = this.config;
    // Повторная попытка подключения (retryForever): не оставляем старое соединение висеть.
    await this.stop();
    this.client = new TelegramClient(new StringSession(session), apiId, apiHash, {
      connectionRetries: 10,
      retryDelay: 1500,
      autoReconnect: true,
      useWSS,
      floodSleepThreshold: 60,
      deviceModel: 'TG-Discord Bridge',
      appVersion: '1.0.0',
    });

    try {
      await this.client.connect();
      const authorized = await this.client.isUserAuthorized();
      if (!authorized) {
        throw new Error('Сессия Telegram не авторизована. Сгенерируйте TELEGRAM_SESSION через `npm run login`.');
      }
      this.me = await this.client.getMe();
      this.connected = true;
      this.logger.info(`Telegram подключён как ${this.me.firstName || ''} ${this.me.lastName || ''} (@${this.me.username || this.me.id})`.trim());

      this.client.addEventHandler((event) => {
        this._safe('newMessage', () => this.handlers.onMessage?.(event.message, event));
      }, new NewMessage({}));

      this.client.addEventHandler((event) => {
        this._safe('editedMessage', () => this.handlers.onEdit?.(event.message, event));
      }, new EditedMessage({}));

      // Periodic connection flag refresh
      this._pingTimer = setInterval(() => {
        this.connected = Boolean(this.client?.connected);
      }, 30000);
      this._pingTimer.unref?.();
      return this.me;
    } catch (err) {
      await this.stop().catch(() => {});
      throw err;
    }
  }

  _safe(name, fn) {
    Promise.resolve()
      .then(fn)
      .catch((err) => this.logger.error(`Ошибка обработчика Telegram (${name}):`, err?.stack || err));
  }

  isConnected() {
    return Boolean(this.client?.connected);
  }

  async stop() {
    clearInterval(this._pingTimer);
    try {
      await this.client?.disconnect();
    } catch {
      /* ignore */
    }
    this.connected = false;
  }

  async _ensureEntity(chatId) {
    try {
      await this.client.getInputEntity(chatId);
    } catch {
      await this.getDialogs({ force: true });
      await this.client.getInputEntity(chatId);
    }
  }

  async sendText(chatId, html, { replyTo } = {}) {
    await this._ensureEntity(chatId);
    return this.client.sendMessage(chatId, {
      message: html,
      parseMode: 'html',
      linkPreview: false,
      replyTo: replyTo || undefined,
    });
  }

  async sendMedia(chatId, { files, caption, replyTo }) {
    // files: [{ buffer, fileName }]
    if (!files?.length) return this.sendText(chatId, caption || '', { replyTo });
    await this._ensureEntity(chatId);
    const toCustom = (f) => new CustomFile(f.fileName || 'file.bin', f.buffer.length, '', f.buffer);
    const common = {
      caption: caption || '',
      parseMode: 'html',
      replyTo: replyTo || undefined,
      workers: 1,
    };
    if (files.length === 1) {
      return this.client.sendFile(chatId, { ...common, file: toCustom(files[0]) });
    }
    try {
      return await this.client.sendFile(chatId, { ...common, file: files.map(toCustom) });
    } catch (err) {
      this.logger.warn(`Не удалось отправить альбом (${err.message}), отправляю файлы по одному`);
      const sent = [];
      for (let i = 0; i < files.length; i++) {
        const msg = await this.client.sendFile(chatId, {
          ...common,
          caption: i === 0 ? caption || '' : '',
          file: toCustom(files[i]),
        });
        sent.push(msg);
      }
      return sent;
    }
  }

  async downloadMedia(msg) {
    const buf = await this.client.downloadMedia(msg, {});
    if (!buf || !buf.length) return null;
    return Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  }

  /** Последние сообщения чата (для восстановления нижней клавиатуры бота после рестарта). */
  async getRecentMessages(chatId, limit = 20) {
    if (!this.client || !this.isConnected()) return [];
    return this.client.getMessages(chatId, { limit });
  }

  async invokeCallback(chatId, msgId, dataBase64) {
    const data = Buffer.from(dataBase64, 'base64');
    await this._ensureEntity(chatId);
    const peer = await this.client.getInputEntity(chatId);
    try {
      const res = await this.client.invoke(
        new Api.messages.GetBotCallbackAnswer({ peer, msgId, data })
      );
      return { message: res?.message || '', url: res?.url || '' };
    } catch (err) {
      // Many bots (e.g. Davinchik-style card bots) only edit their message and never
      // send a callback answer; Telegram reports this as BOT_RESPONSE_TIMEOUT even
      // though the button press was delivered. Treat it as success.
      if (err?.errorMessage === 'BOT_RESPONSE_TIMEOUT') {
        return { message: '', url: '', timeout: true };
      }
      throw err;
    }
  }

  /** Список диалогов для админки/команд. */
  async getDialogs({ force = false, limit = 200 } = {}) {
    if (!this.client || !this.isConnected()) {
      throw new Error('Telegram ещё не подключён (проверьте TELEGRAM_API_ID / TELEGRAM_API_HASH / TELEGRAM_SESSION в логах)');
    }
    const now = Date.now();
    if (!force && this._dialogsCache && now - this._dialogsCacheAt < 60000) {
      return this._dialogsCache;
    }
    const dialogs = await this.client.getDialogs({ limit });
    const result = dialogs.map((d) => {
      const entity = d.entity;
      let type = 'unknown';
      if (d.isUser) type = entity?.bot ? 'bot' : 'user';
      else if (d.isGroup) type = 'group';
      else if (d.isChannel) type = entity?.megagroup ? 'supergroup' : 'channel';
      if (d.isUser && String(d.id) === String(this.me?.id)) type = 'saved';
      const name =
        d.name ||
        d.title ||
        [entity?.firstName, entity?.lastName].filter(Boolean).join(' ') ||
        (entity?.username ? `@${entity.username}` : String(d.id));
      return {
        id: String(d.id),
        title: name,
        type,
        username: entity?.username || null,
        isBot: Boolean(entity?.bot),
      };
    });
    this._dialogsCache = result;
    this._dialogsCacheAt = now;
    return result;
  }

  async resolveChat(ref) {
    const raw = String(ref ?? '').trim();
    if (!raw) return null;
    if (/^-?\d+$/.test(raw)) {
      return { id: raw, title: raw, type: 'unknown', username: null, isBot: false };
    }
    const needle = raw.replace(/^@/, '').toLowerCase();
    const dialogs = await this.getDialogs({ force: true });
    return (
      dialogs.find((d) => (d.username || '').toLowerCase() === needle) ||
      dialogs.find((d) => d.title.toLowerCase() === needle) ||
      dialogs.find((d) => d.title.toLowerCase().includes(needle)) ||
      null
    );
  }

  // ---------- state backup in Saved Messages ----------

  async loadBackupState() {
    if (!this.config.stateBackup) return null;
    try {
      const messages = await this.client.getMessages('me', { limit: 30 });
      for (const m of messages) {
        const text = m.message || '';
        if (!text.startsWith(STATE_MARKER)) continue;
        const json = text.slice(STATE_MARKER.length).trim();
        try {
          const parsed = JSON.parse(json);
          // Remember the newest backup so the next save deletes it instead of piling up.
          this._lastBackupId = m.id;
          return parsed;
        } catch {
          /* try older */
        }
      }
    } catch (err) {
      this.logger.warn(`Не удалось прочитать резервную копию состояния: ${err.message}`);
    }
    return null;
  }

  async saveBackupState(backup) {
    if (!this.config.stateBackup || !this.isConnected()) return;
    const text = `${STATE_MARKER}\n${JSON.stringify(backup)}`;
    if (text.length > 4000) {
      this.logger.warn('Резервная копия состояния слишком большая, пропускаю сохранение в Saved Messages');
      return;
    }
    const sent = await this.client.sendMessage('me', { message: text, linkPreview: false });
    // Keep only the latest backup message.
    try {
      if (this._lastBackupId && this._lastBackupId !== sent.id) {
        await this.client.deleteMessages('me', [this._lastBackupId], { revoke: true });
      }
    } catch {
      /* non-critical */
    }
    this._lastBackupId = sent.id;
  }
}

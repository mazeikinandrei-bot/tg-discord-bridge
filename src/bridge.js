import { MessageFlags } from 'discord.js';
import { messageChatId } from './telegram.js';
import {
  describeTelegramMedia,
  telegramSenderName,
  discordToTelegramHtml,
  captionLimitForMedia,
  tgTextLimit,
  safeFileName,
  formatBytes,
  truncate,
  escapeHtml,
  parseReplyKeyboardMarkup,
  MEDIA_KIND_LABELS,
} from './format.js';
import {
  buildTelegramEmbeds,
  buildDiscordFiles,
  fitFilesToLimit,
  skippedFilesNotes,
  telegramMessageUrl,
} from './embeds.js';
import { buildTelegramComponents } from './keyboards.js';

const ALBUM_WAIT_MS = 1200;

export class Bridge {
  constructor({ config, logger, store, telegram }) {
    this.config = config;
    this.logger = logger;
    this.store = store;
    this.telegram = telegram;
    this.discord = null;
    this._albumBuffer = new Map();
  }

  setDiscordClient(client) {
    this.discord = client;
  }

  // ---------------- Telegram → Discord ----------------

  /**
   * GramJS заполняет msg.chat / msg.sender синхронно только если сущность уже в кэше.
   * Для нового чата/бота (например, первая анкета Дайвинчика после рестарта) без этого
   * получим «ID 12345» вместо имени и не распознаем бота — поэтому догружаем сущности.
   */
  async _resolveEntities(msg) {
    if (!msg) return;
    const tasks = [];
    try {
      if (!msg.chat && typeof msg.getChat === 'function') tasks.push(msg.getChat());
      if (!msg.sender && msg.senderId && typeof msg.getSender === 'function') tasks.push(msg.getSender());
    } catch {
      /* ignore */
    }
    if (!tasks.length) return;
    const results = await Promise.allSettled(tasks);
    for (const r of results) {
      if (r.status === 'rejected') this.logger.debug(`Не удалось получить сущность Telegram: ${r.reason?.message || r.reason}`);
    }
  }

  _chatInfo(chatId, msg) {
    const cached = this.store.getChat(chatId);
    const entity = msg.chat;
    let title =
      entity?.title ||
      [entity?.firstName, entity?.lastName].filter(Boolean).join(' ') ||
      entity?.username ||
      cached?.title ||
      telegramSenderName(msg);
    let type = cached?.type || 'unknown';
    let username = entity?.username || cached?.username || null;
    let isBot = Boolean(entity?.bot) || Boolean(cached?.isBot);
    const cls = entity?.className || '';
    if (cls === 'User') type = entity.bot ? 'bot' : 'user';
    else if (cls === 'Chat') type = 'group';
    else if (cls === 'Channel') type = entity.megagroup ? 'supergroup' : 'channel';
    if (msg.sender && cls !== 'User' && msg.sender.bot) isBot = true;
    return { id: String(chatId), title, type, username, isBot };
  }

  _isInteractiveBot(chatId, chatInfo, msg) {
    const bots = this.store.getInteractiveBots(this.config.telegram.interactiveBots).map((b) => b.toLowerCase());
    const usernames = [chatInfo?.username, msg?.sender?.username, msg?.chat?.username].filter(Boolean).map((u) => String(u).toLowerCase());
    return usernames.some((u) => bots.includes(u));
  }

  /**
   * Обновляет запомненную нижнюю (reply) клавиатуру чата по новым сообщениям и
   * возвращает актуальную: карточки ботов (например, анкеты Дайвинчика) приходят
   * без клавиатуры, но в Telegram внизу остаётся последняя — показываем её и в Discord.
   */
  _updateReplyKeyboard(chatId, msgs) {
    for (const m of msgs) {
      const parsed = parseReplyKeyboardMarkup(m);
      if (parsed === null) continue;
      this.store.setReplyKeyboard(chatId, parsed);
    }
    return this.store.getReplyKeyboard(chatId);
  }

  /**
   * Если клавиатура чата неизвестна (например, сразу после рестарта сервиса),
   * достаём последние сообщения из Telegram и ищем в них ReplyKeyboardMarkup.
   */
  async _recoverReplyKeyboard(chatId) {
    if (typeof this.telegram?.getRecentMessages !== 'function') return null;
    try {
      const recent = await this.telegram.getRecentMessages(chatId, 20);
      const ordered = Array.isArray(recent) ? [...recent].reverse() : [];
      for (const m of ordered) {
        const parsed = parseReplyKeyboardMarkup(m);
        if (parsed === null) continue;
        this.store.setReplyKeyboard(chatId, parsed);
        if (parsed.length) return parsed;
      }
    } catch (err) {
      this.logger.debug(`Не удалось восстановить клавиатуру чата ${chatId}: ${err.message}`);
    }
    return this.store.getReplyKeyboard(chatId);
  }

  handleTelegramMessage(msg) {
    if (!msg || msg.out) return;
    const chatId = messageChatId(msg);
    if (!chatId) return;
    if (msg.groupedId) {
      const key = `${chatId}:${msg.groupedId}`;
      const entry = this._albumBuffer.get(key);
      if (entry) {
        entry.msgs.push(msg);
        return;
      }
      const timer = setTimeout(() => {
        const item = this._albumBuffer.get(key);
        this._albumBuffer.delete(key);
        if (item) {
          this._processBatch(item.msgs).catch((err) => this.logger.error('Ошибка обработки альбома Telegram:', err?.stack || err));
        }
      }, ALBUM_WAIT_MS);
      timer.unref?.();
      this._albumBuffer.set(key, { msgs: [msg], timer });
      return;
    }
    this._processBatch([msg]).catch((err) => this.logger.error('Ошибка обработки сообщения Telegram:', err?.stack || err));
  }

  async _downloadBatchFiles(msgs) {
    const files = [];
    const notes = [];
    const maxBytes = this.config.telegram.maxUploadMb * 1024 * 1024;
    let photoIdx = 0;
    let fileIdx = 0;
    for (const m of msgs) {
      const info = describeTelegramMedia(m);
      if (!info) continue;
      if (!info.downloadable) {
        notes.push(MEDIA_KIND_LABELS[info.kind] || info.kind);
        continue;
      }
      if (info.size && info.size > maxBytes) {
        notes.push(`${info.filename} (${formatBytes(info.size)}) — больше лимита ${this.config.telegram.maxUploadMb} МБ`);
        continue;
      }
      try {
        const buffer = await this.telegram.downloadMedia(m);
        if (!buffer || !buffer.length) continue;
        const isPhoto = ['photo', 'sticker'].includes(info.kind) || (info.mime || '').startsWith('image/');
        let name;
        if (isPhoto) {
          photoIdx += 1;
          const ext = (info.filename.split('.').pop() || 'jpg').toLowerCase().replace(/[^a-z0-9]/g, '') || 'jpg';
          name = `photo_${photoIdx}.${ext}`;
        } else {
          fileIdx += 1;
          name = `${fileIdx}_${safeFileName(info.filename, 'file.bin')}`;
        }
        files.push({ buffer, name, mime: info.mime, isPhoto });
      } catch (err) {
        notes.push(`Не удалось скачать ${info.filename}: ${truncate(err.message, 120)}`);
      }
    }
    return { files, notes };
  }

  async _processBatch(msgs) {
    if (!this.discord?.isReady()) return;
    const primary = msgs[0];
    const chatId = messageChatId(primary);
    if (!chatId) return;
    await this._resolveEntities(primary);
    const chatInfo = this._chatInfo(chatId, primary);
    this.store.rememberChat(chatInfo);
    const mappings = this.store.mappingsForChat(chatId).filter((m) => m.incoming);
    if (!mappings.length) return;

    const text = msgs.map((m) => m.message || '').filter(Boolean).join('\n').trim();
    const hasMarkup = msgs.some((m) => m.replyMarkup);
    const hasMedia = msgs.some((m) => describeTelegramMedia(m));
    if (!text && !hasMedia && !hasMarkup) return;

    const { files, notes } = await this._downloadBatchFiles(msgs);
    const senderName = telegramSenderName(primary);
    const botFlag = Boolean(chatInfo.isBot) || this._isInteractiveBot(chatId, chatInfo, primary);
    const markupMsg = [...msgs].reverse().find((m) => m.replyMarkup) || primary;
    const url = telegramMessageUrl(chatInfo, chatId, primary.id);
    let replyKeyboard = this._updateReplyKeyboard(chatId, msgs);
    if (!replyKeyboard && (botFlag || mappings.some((m) => m.interactive))) {
      replyKeyboard = await this._recoverReplyKeyboard(chatId);
    }

    for (const mapping of mappings) {
      try {
        const channel = await this.discord.channels.fetch(mapping.discordChannelId);
        if (!channel || typeof channel.send !== 'function') {
          this.logger.warn(`Discord-канал ${mapping.discordChannelId} не найден или недоступен для отправки`);
          continue;
        }
        const isBot = botFlag || Boolean(mapping.interactive);
        const { kept, skipped } = fitFilesToLimit(files, this.config.discord.maxUploadMb * 1024 * 1024);
        const embeds = buildTelegramEmbeds({
          text,
          senderName,
          chatTitle: chatInfo.title,
          isBot,
          filesMeta: kept,
          notes: [...notes, ...skippedFilesNotes(skipped)],
          url,
        });
        // Нижнюю клавиатуру показываем только у ботов/интерактивных чатов.
        const components = buildTelegramComponents(markupMsg, chatId, this.store, {
          replyKeyboard: isBot ? replyKeyboard : [],
        });
        const sent = await channel.send({ embeds, components, files: buildDiscordFiles(kept) });
        for (const m of msgs) this.store.linkTgMessage(chatId, m.id, channel.id, sent.id);
        this.logger.info(`TG → Discord: ${chatInfo.title} → #${channel.name || channel.id} (${msgs.length} сообщ., файлов: ${kept.length})`);
      } catch (err) {
        this.logger.error(`Не удалось отправить в Discord канал ${mapping.discordChannelId}:`, err.message);
        // Канал удалён в Discord — убираем мёртвую связку, чтобы не сыпать ошибками.
        if (err.code === 10003 || /Unknown Channel/i.test(String(err.message || ''))) {
          await this.store.removeMapping(mapping.discordChannelId).catch(() => {});
          this.logger.info(`Связка с удалённым каналом ${mapping.discordChannelId} удалена`);
        }
      }
    }
  }

  async handleTelegramEdit(msg) {
    if (!msg || msg.out || !this.discord?.isReady()) return;
    const chatId = messageChatId(msg);
    if (!chatId) return;
    // Одно TG-сообщение может быть разослано в несколько Discord-каналов — обновляем все копии.
    const links = this.store.getTgLinks(chatId, msg.id);
    if (!links.length) return;
    await this._resolveEntities(msg);
    const chatInfo = this._chatInfo(chatId, msg);
    let replyKeyboard = this._updateReplyKeyboard(chatId, [msg]);
    if (!replyKeyboard && (chatInfo.isBot || this._isInteractiveBot(chatId, chatInfo, msg) || links.some((l) => this.store.getMapping(l.channelId)?.interactive))) {
      replyKeyboard = await this._recoverReplyKeyboard(chatId);
    }
    for (const link of links) {
      const mapping = this.store.getMapping(link.channelId);
      if (mapping && !mapping.incoming) continue;
      try {
        const channel = await this.discord.channels.fetch(link.channelId);
        if (!channel?.messages) continue;
        const dmsg = await channel.messages.fetch(link.discordMsgId);
        const hasAttachments = (dmsg.attachments?.size || 0) > 0;
        let files = [];
        let notes = [];
        if (describeTelegramMedia(msg) && !hasAttachments) {
          const downloaded = await this._downloadBatchFiles([msg]);
          files = downloaded.files;
          notes = downloaded.notes;
        }
        const botFlag = Boolean(chatInfo.isBot) || Boolean(mapping?.interactive) || this._isInteractiveBot(chatId, chatInfo, msg);
        const { kept, skipped } = fitFilesToLimit(files, this.config.discord.maxUploadMb * 1024 * 1024);
        const embeds = buildTelegramEmbeds({
          text: msg.message || '',
          senderName: telegramSenderName(msg),
          chatTitle: chatInfo.title,
          isBot: botFlag,
          filesMeta: kept,
          notes: [...notes, ...skippedFilesNotes(skipped)],
          url: telegramMessageUrl(chatInfo, chatId, msg.id),
          edited: true,
        });
        const components = buildTelegramComponents(msg, chatId, this.store, {
          replyKeyboard: botFlag ? replyKeyboard : [],
        });
        const payload = { embeds, components };
        if (kept.length) payload.files = buildDiscordFiles(kept);
        await dmsg.edit(payload);
      } catch (err) {
        this.logger.debug(`Не удалось отредактировать сообщение в Discord (канал ${link.channelId}): ${err.message}`);
      }
    }
  }

  // ---------------- Discord → Telegram ----------------

  async _downloadDiscordAttachments(attachments) {
    const files = [];
    const notes = [];
    const maxTotal = this.config.telegram.maxUploadMb * 1024 * 1024;
    let total = 0;
    for (const att of attachments.slice(0, 10)) {
      const size = Number(att.size || 0);
      if (size > maxTotal || total + size > maxTotal) {
        notes.push(`${att.name || 'файл'} (${formatBytes(size)}) — больше лимита Telegram ${this.config.telegram.maxUploadMb} МБ`);
        continue;
      }
      try {
        const res = await fetch(att.url, { signal: AbortSignal.timeout(30000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const buffer = Buffer.from(await res.arrayBuffer());
        if (total + buffer.length > maxTotal) {
          notes.push(`${att.name || 'файл'} (${formatBytes(buffer.length)}) — превышен лимит Telegram ${this.config.telegram.maxUploadMb} МБ`);
          continue;
        }
        total += buffer.length;
        files.push({ buffer, fileName: safeFileName(att.name || `${att.id}.bin`, `${att.id}.bin`) });
      } catch (err) {
        notes.push(`Не удалось скачать ${att.name || 'файл'}: ${truncate(err.message, 120)}`);
      }
    }
    return { files, notes };
  }

  async handleDiscordMessage(message) {
    try {
      if (!this.discord?.isReady()) return;
      if (!message?.author || message.author.bot || message.webhookId) return;
      if (message.system) return;
      let lookupChannelId = message.channelId;
      if (message.channel?.isThread?.()) lookupChannelId = message.channel.parentId || lookupChannelId;
      const mapping = this.store.getMapping(lookupChannelId) || this.store.getMapping(message.channelId);
      if (!mapping || !mapping.outgoing) return;

      const content = message.content || '';
      const attachments = [...message.attachments.values()];
      if (!content.trim() && attachments.length === 0) return;

      const { files, notes } = await this._downloadDiscordAttachments(attachments);
      const authorName = message.member?.displayName || message.author.globalName || message.author.username || 'Discord';

      let replyTo = null;
      if (message.reference?.messageId) {
        const refLink = this.store.getDiscordLink(message.channelId, message.reference.messageId);
        if (refLink) replyTo = refLink.tgMsgId;
      }

      // Commands for Telegram bots (e.g. /start for Davinchik/Bibinto) must go as-is:
      // a "Name (Discord): /start" prefix breaks Telegram command parsing.
      const targetChat = this.store.getChat(mapping.telegramChatId);
      const isBotTarget = Boolean(mapping.interactive) || Boolean(targetChat?.isBot);
      const trimmedContent = content.trim();
      // В чатах ботов команду можно писать как «/start» или «!start» (удобно, если Discord не даёт отправить «/»-текст).
      const bangCommand = trimmedContent.match(/^!([A-Za-z0-9_]+(?:@[A-Za-z0-9_]+)?)(\s[\s\S]*)?$/);
      const botCommandText = bangCommand ? `/${bangCommand[1]}${bangCommand[2] || ''}` : trimmedContent;
      const isBotCommand =
        (bangCommand || /^\/[A-Za-z0-9_]+(@[A-Za-z0-9_]+)?(\s|$)/.test(trimmedContent)) && isBotTarget && attachments.length === 0;

      let sent;
      if (isBotCommand) {
        sent = await this.telegram.sendText(
          mapping.telegramChatId,
          escapeHtml(botCommandText).slice(0, tgTextLimit()),
          { replyTo }
        );
      } else {
        const bodyText = [content, ...notes.map((n) => `⚠️ ${n}`)].filter(Boolean).join('\n');
        const maxLen = files.length ? captionLimitForMedia() : tgTextLimit();
        // Без подписи «Ник (Discord):» — сообщение в Telegram выглядит как обычное исходящее.
        const html = discordToTelegramHtml({ content: bodyText || '📎 Вложение', maxLen });

        sent = files.length
          ? await this.telegram.sendMedia(mapping.telegramChatId, { files, caption: html, replyTo })
          : await this.telegram.sendText(mapping.telegramChatId, html, { replyTo });
      }
      const sentList = (Array.isArray(sent) ? sent : [sent]).filter((m) => m && m.id);
      // Для альбома в Telegram возвращается массив сообщений — привязываем каждое,
      // чтобы ответы (reply) и правки находили исходное сообщение Discord.
      for (const m of sentList) this.store.linkTgMessage(mapping.telegramChatId, m.id, message.channelId, message.id);
      await message.react('✅').catch(() => {});
      this.logger.info(`Discord → TG: ${authorName} → ${mapping.title || mapping.telegramChatId} (файлов: ${files.length})`);
    } catch (err) {
      this.logger.error('Ошибка Discord → Telegram:', err?.message || err);
      try {
        await message.react('❌').catch(() => {});
        const reply = await message.reply({ content: `❌ Не удалось отправить в Telegram: ${truncate(err?.message || String(err), 300)}` });
        setTimeout(() => reply.delete().catch(() => {}), 8000).unref?.();
      } catch {
        /* ignore */
      }
    }
  }

  // ---------------- Telegram inline buttons in Discord ----------------

  async handleButtonInteraction(interaction) {
    const customId = String(interaction.customId || '');
    if (customId.startsWith('tgr:')) {
      await this._handleReplyButtonInteraction(interaction, customId.slice(4));
      return;
    }
    const token = customId.startsWith('tgb:') ? customId.slice(4) : '';
    const btn = token ? this.store.getButton(token) : null;
    if (!btn) {
      await interaction.reply({ content: '⌛ Кнопка устарела (состояние сброшено). Нажмите кнопку в новом сообщении Telegram.', flags: MessageFlags.Ephemeral }).catch(() => {});
      return;
    }
    try {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const answer = await this.telegram.invokeCallback(btn.chatId, btn.msgId, btn.data);
      let content = '✅ Нажато в Telegram';
      if (answer.message) content += `: ${truncate(answer.message, 500)}`;
      if (answer.url && /^https?:\/\//i.test(answer.url)) content += `\n🔗 ${answer.url}`;
      await interaction.editReply({ content });
    } catch (err) {
      this.logger.warn(`Не удалось нажать кнопку Telegram: ${err.message}`);
      const content = `❌ Не удалось нажать кнопку: ${truncate(err.message, 300)}`;
      if (interaction.deferred || interaction.replied) await interaction.editReply({ content }).catch(() => {});
      else await interaction.reply({ content, flags: MessageFlags.Ephemeral }).catch(() => {});
    }
  }

  /** Нажатие кнопки нижней (reply) клавиатуры бота: отправляем её текст в Telegram-чат. */
  async _handleReplyButtonInteraction(interaction, token) {
    const btn = token ? this.store.getReplyButton(token) : null;
    if (!btn) {
      await interaction
        .reply({ content: '⌛ Кнопка устарела. Нажмите кнопку на новом сообщении.', flags: MessageFlags.Ephemeral })
        .catch(() => {});
      return;
    }
    try {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      await this.telegram.sendText(btn.chatId, escapeHtml(btn.text));
      await interaction.editReply({ content: `✅ Отправлено в Telegram: ${truncate(btn.text, 200)}` });
    } catch (err) {
      this.logger.warn(`Не удалось нажать кнопку Telegram: ${err.message}`);
      const content = `❌ Не удалось нажать кнопку: ${truncate(err.message, 300)}`;
      if (interaction.deferred || interaction.replied) await interaction.editReply({ content }).catch(() => {});
      else await interaction.reply({ content, flags: MessageFlags.Ephemeral }).catch(() => {});
    }
  }
}

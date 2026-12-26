import {
  Client,
  GatewayIntentBits,
  Partials,
  Events,
  SlashCommandBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  ActionRowBuilder,
  StringSelectMenuBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
} from 'discord.js';
import { checkAdminPassword, isOwner } from './auth.js';
import { truncate } from './format.js';

const TYPE_ICONS = { user: '👤', bot: '🤖', group: '👥', supergroup: '👥', channel: '📢', saved: '⭐', unknown: '💬' };
const UNLOCK_TTL_MS = 15 * 60 * 1000;

export class DiscordService {
  constructor({ config, logger, store, telegram, bridge }) {
    this.config = config;
    this.logger = logger;
    this.store = store;
    this.telegram = telegram;
    this.bridge = bridge;
    this.client = null;
    this._unlocked = new Map();
    this._attempts = new Map();
  }

  async start() {
    // Повторная попытка после ошибки входа: убираем предыдущий клиент, чтобы не плодить соединения.
    if (this.client) await this.stop();
    this.client = new Client({
      intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
      partials: [Partials.Channel, Partials.Message],
    });
    this.bridge.setDiscordClient(this.client);

    this.client.on(Events.MessageCreate, (message) => {
      this.bridge.handleDiscordMessage(message).catch((err) => this.logger.error('Ошибка обработки Discord-сообщения:', err?.stack || err));
    });
    this.client.on(Events.InteractionCreate, (interaction) => {
      this._handleInteraction(interaction).catch((err) => this.logger.error('Ошибка обработки interaction:', err?.stack || err));
    });
    this.client.on(Events.Error, (err) => this.logger.error('Ошибка Discord-клиента:', err?.message || err));
    this.client.on(Events.Warn, (msg) => this.logger.warn('Discord warning:', msg));

    this.client.once(Events.ClientReady, async () => {
      this.logger.info(`Discord подключён как ${this.client.user.tag}`);
      try {
        await this._registerCommands();
      } catch (err) {
        this.logger.error('Не удалось зарегистрировать slash-команду /bridge:', err.message);
      }
    });

    try {
      await this.client.login(this.config.discord.token);
    } catch (err) {
      await this.stop();
      throw err;
    }
    return this.client;
  }

  async stop() {
    try {
      await this.client?.destroy();
    } catch {
      /* ignore */
    }
    this.client = null;
  }

  isReady() {
    return Boolean(this.client?.isReady());
  }

  async _registerCommands() {
    const command = new SlashCommandBuilder()
      .setName('bridge')
      .setDescription('Настройка моста Telegram ↔ Discord (нужен специальный пароль)')
      .toJSON();
    // Доступ защищён проверкой владельца (DISCORD_OWNER_ID) и специальным паролем.
    const app = this.client.application;
    if (this.config.discord.guildId) {
      const guild = await this.client.guilds.fetch(this.config.discord.guildId);
      await guild.commands.set([command]);
      this.logger.info(`Slash-команда /bridge зарегистрирована в гильдии ${guild.name}`);
    } else {
      await app.commands.set([command]);
      this.logger.info('Slash-команда /bridge зарегистрирована глобально (может занять до часа)');
    }
  }

  _isUnlocked(userId) {
    const until = this._unlocked.get(String(userId));
    if (!until) return false;
    if (until < Date.now()) {
      this._unlocked.delete(String(userId));
      return false;
    }
    return true;
  }

  _checkAttempts(userId) {
    const now = Date.now();
    const list = (this._attempts.get(String(userId)) || []).filter((t) => now - t < 10 * 60 * 1000);
    this._attempts.set(String(userId), list);
    return list.length < 5;
  }

  _recordFailure(userId) {
    const list = this._attempts.get(String(userId)) || [];
    list.push(Date.now());
    this._attempts.set(String(userId), list);
  }

  async _handleInteraction(interaction) {
    if (interaction.isChatInputCommand() && interaction.commandName === 'bridge') {
      if (!isOwner(interaction.user.id, this.config.discord.ownerIds)) {
        await interaction.reply({ content: '⛔ Настройка доступна только владельцу.', flags: MessageFlags.Ephemeral });
        return;
      }
      const channelId = interaction.channelId;
      const modal = new ModalBuilder()
        .setCustomId(`bridge:unlock:${channelId}`)
        .setTitle('Мост Telegram ↔ Discord')
        .addComponents(
          new ActionRowBuilder().addComponents(
            new TextInputBuilder()
              .setCustomId('password')
              .setLabel('Специальный пароль настройки')
              .setStyle(TextInputStyle.Short)
              .setRequired(true)
              .setMaxLength(200)
          )
        );
      await interaction.showModal(modal);
      return;
    }

    if (interaction.isModalSubmit() && interaction.customId.startsWith('bridge:unlock:')) {
      await this._handleUnlock(interaction);
      return;
    }

    if (interaction.isStringSelectMenu() && interaction.customId.startsWith('bridge:pickchat:')) {
      await this._handlePickChat(interaction);
      return;
    }

    if (interaction.isButton() && interaction.customId.startsWith('bridge:')) {
      await this._handlePanelButton(interaction);
      return;
    }

    if (interaction.isButton() && (interaction.customId.startsWith('tgb:') || interaction.customId.startsWith('tgr:'))) {
      await this.bridge.handleButtonInteraction(interaction);
    }
  }

  async _handleUnlock(interaction) {
    if (!isOwner(interaction.user.id, this.config.discord.ownerIds)) {
      await interaction.reply({ content: '⛔ Настройка доступна только владельцу.', flags: MessageFlags.Ephemeral });
      return;
    }
    if (!this._checkAttempts(interaction.user.id)) {
      await interaction.reply({ content: '⏳ Слишком много попыток. Попробуйте через 10 минут.', flags: MessageFlags.Ephemeral });
      return;
    }
    const password = interaction.fields.getTextInputValue('password');
    if (!checkAdminPassword(password, this.config.admin)) {
      this._recordFailure(interaction.user.id);
      await interaction.reply({ content: '❌ Неверный пароль.', flags: MessageFlags.Ephemeral });
      return;
    }
    this._unlocked.set(String(interaction.user.id), Date.now() + UNLOCK_TTL_MS);
    this._attempts.delete(String(interaction.user.id));
    const channelId = interaction.customId.split(':')[2];

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      const dialogs = await this.telegram.getDialogs({ force: true, limit: 100 });
      this.store.rememberChats(dialogs);
      const mapping = this.store.getMapping(channelId);
      // Telegram bot chats (Davinchik @leomatchbot, Bibinto @bibinto_bot, ...) first:
      // the select menu has 25 slots and bots are usually the reason to open this panel.
      const botUsernames = new Set(this.store.getInteractiveBots(this.config.telegram.interactiveBots).map((b) => String(b).toLowerCase()));
      const rank = (d) => {
        const u = String(d.username || '').toLowerCase();
        if (botUsernames.has(u)) return 0;
        if (d.isBot) return 1;
        return 2;
      };
      const ordered = [...dialogs].sort((a, b) => rank(a) - rank(b));
      const options = ordered.slice(0, 25).map((d) => {
        const linked = this.store.mappingsForChat(d.id).length > 0;
        return {
          label: truncate(`${TYPE_ICONS[d.type] || '💬'} ${d.title}`, 100),
          value: d.id,
          description: truncate(`${d.type}${d.username ? ` @${d.username}` : ''}${linked ? ' • уже привязан' : ''}`, 100),
          default: mapping?.telegramChatId === d.id,
        };
      });
      if (!options.length) {
        await interaction.editReply({ content: 'В Telegram не найдено диалогов.' });
        return;
      }
      const embed = new EmbedBuilder()
        .setColor(0x229ed9)
        .setTitle('🔐 Пароль принят. Выберите чат Telegram')
        .setDescription(
          `Канал Discord: <#${channelId}>\n` +
            (mapping ? `Текущая привязка: **${mapping.title || mapping.telegramChatId}** (\`${mapping.telegramChatId}\`)\n` : '') +
            'Выберите чат из списка ниже — сообщения из него будут приходить в этот канал, а ваши сообщения из канала — уходить в него.\n' +
            'Для чатов-ботов (Дайвинчик, Бибинто и т.п.) кнопки «лайк», оценок и анонимных чатов появятся под сообщениями автоматически.'
        );
      const select = new StringSelectMenuBuilder()
        .setCustomId(`bridge:pickchat:${channelId}`)
        .setPlaceholder('Выберите чат Telegram…')
        .addOptions(options);
      await interaction.editReply({ embeds: [embed], components: [new ActionRowBuilder().addComponents(select)] });
    } catch (err) {
      this.logger.error('Ошибка загрузки диалогов Telegram:', err.message);
      await interaction.editReply({ content: `❌ Не удалось загрузить чаты Telegram: ${truncate(err.message, 300)}` });
    }
  }

  _buildPanel(mapping) {
    const embed = new EmbedBuilder()
      .setColor(0x229ed9)
      .setTitle('🔗 Настройка моста')
      .addFields(
        { name: 'Telegram-чат', value: `${mapping.title || '—'}\n\`${mapping.telegramChatId}\``, inline: true },
        { name: 'Discord-канал', value: `<#${mapping.discordChannelId}>`, inline: true },
        { name: 'Сообщения из Telegram → Discord', value: mapping.incoming ? '✅ включено' : '❌ выключено', inline: false },
        { name: 'Сообщения из Discord → Telegram', value: mapping.outgoing ? '✅ включено' : '❌ выключено', inline: false },
        { name: 'Интерактивный режим (анкеты/кнопки ботов)', value: mapping.interactive ? '✅ включён' : '❌ выключен', inline: false }
      )
      .setFooter({ text: 'Настройки сохраняются автоматически' });
    const row1 = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`bridge:toggle:incoming:${mapping.discordChannelId}`)
        .setLabel(`Приём из TG: ${mapping.incoming ? 'вкл' : 'выкл'}`)
        .setStyle(mapping.incoming ? ButtonStyle.Success : ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(`bridge:toggle:outgoing:${mapping.discordChannelId}`)
        .setLabel(`Отправка в TG: ${mapping.outgoing ? 'вкл' : 'выкл'}`)
        .setStyle(mapping.outgoing ? ButtonStyle.Success : ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(`bridge:toggle:interactive:${mapping.discordChannelId}`)
        .setLabel(`Анкеты/кнопки: ${mapping.interactive ? 'вкл' : 'выкл'}`)
        .setStyle(mapping.interactive ? ButtonStyle.Primary : ButtonStyle.Secondary)
    );
    const row2 = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`bridge:unlink:${mapping.discordChannelId}`)
        .setLabel('Удалить связку')
        .setStyle(ButtonStyle.Danger),
      new ButtonBuilder().setCustomId(`bridge:done:${mapping.discordChannelId}`).setLabel('Готово').setStyle(ButtonStyle.Secondary)
    );
    return { embeds: [embed], components: [row1, row2] };
  }

  async _handlePickChat(interaction) {
    if (!isOwner(interaction.user.id, this.config.discord.ownerIds) || !this._isUnlocked(interaction.user.id)) {
      await interaction.reply({ content: 'Сессия настройки истекла. Вызовите /bridge и введите пароль снова.', flags: MessageFlags.Ephemeral });
      return;
    }
    const channelId = interaction.customId.split(':')[2];
    const chatId = interaction.values[0];
    const known = this.store.getChat(chatId) || (await this.telegram.getDialogs().catch(() => [])).find((d) => d.id === chatId);
    if (known) this.store.rememberChat(known);
    const mapping = await this.store.upsertMapping({
      discordChannelId: channelId,
      telegramChatId: chatId,
      title: known?.title || chatId,
      incoming: this.config.defaults.incoming,
      outgoing: this.config.defaults.outgoing,
      interactive: Boolean(known?.isBot),
    });
    await interaction.update(this._buildPanel(mapping));
  }

  async _handlePanelButton(interaction) {
    if (!isOwner(interaction.user.id, this.config.discord.ownerIds) || !this._isUnlocked(interaction.user.id)) {
      await interaction.reply({ content: 'Сессия настройки истекла. Вызовите /bridge и введите пароль снова.', flags: MessageFlags.Ephemeral });
      return;
    }
    const [, action, ...rest] = interaction.customId.split(':');
    const channelId = rest[rest.length - 1];
    if (action === 'done') {
      const mapping = this.store.getMapping(channelId);
      const text = mapping
        ? `✅ Готово. Связка <#${channelId}> ↔ **${mapping.title || mapping.telegramChatId}** активна (приём: ${mapping.incoming ? 'да' : 'нет'}, отправка: ${mapping.outgoing ? 'да' : 'нет'}).`
        : '✅ Готово.';
      await interaction.update({ content: text, embeds: [], components: [] });
      return;
    }
    if (action === 'unlink') {
      await this.store.removeMapping(channelId);
      await interaction.update({ content: `🗑 Связка для <#${channelId}> удалена.`, embeds: [], components: [] });
      return;
    }
    if (action === 'toggle') {
      const field = rest[0];
      const mapping = this.store.getMapping(channelId);
      if (!mapping || !['incoming', 'outgoing', 'interactive'].includes(field)) {
        await interaction.update({ content: '⚠️ Связка не найдена.', embeds: [], components: [] });
        return;
      }
      const updated = await this.store.upsertMapping({ discordChannelId: channelId, telegramChatId: mapping.telegramChatId, [field]: !mapping[field] });
      await interaction.update(this._buildPanel(updated));
    }
  }
}

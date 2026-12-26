import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { StateStore } from '../src/store.js';
import { Bridge } from '../src/bridge.js';

const silentLogger = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };

function makeConfig() {
  return {
    telegram: { interactiveBots: ['leomatchbot'], maxUploadMb: 50 },
    discord: { maxUploadMb: 10 },
  };
}

async function tempStore() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-core-'));
  const store = new StateStore({ file: path.join(dir, 'state.json'), logger: null });
  await store.init();
  return store;
}

function fakeDiscord() {
  const edits = [];
  const client = {
    isReady: () => true,
    channels: {
      fetch: async (channelId) => ({
        id: channelId,
        name: `chan-${channelId}`,
        messages: {
          fetch: async (msgId) => ({
            id: msgId,
            channelId,
            attachments: Object.assign([], { size: 0 }),
            edit: async (payload) => {
              edits.push({ channelId, msgId, payload });
            },
          }),
        },
      }),
    },
  };
  return { client, edits };
}

test('handleTelegramEdit updates every mapped Discord channel and skips disabled incoming', async () => {
  const store = await tempStore();
  await store.upsertMapping({ discordChannelId: '111', telegramChatId: '-100999', title: 'Chat', incoming: true, outgoing: true });
  await store.upsertMapping({ discordChannelId: '222', telegramChatId: '-100999', title: 'Chat', incoming: true, outgoing: true });
  await store.upsertMapping({ discordChannelId: '333', telegramChatId: '-100999', title: 'Chat', incoming: false, outgoing: true });

  store.linkTgMessage('-100999', 42, '111', 'a1');
  store.linkTgMessage('-100999', 42, '222', 'a2');
  store.linkTgMessage('-100999', 42, '333', 'a3');

  const bridge = new Bridge({ config: makeConfig(), logger: silentLogger, store, telegram: null });
  const { client, edits } = fakeDiscord();
  bridge.setDiscordClient(client);

  const msg = {
    id: 42,
    chatId: '-100999',
    out: false,
    message: 'Новый текст анкеты',
    chat: { className: 'Chat', title: 'Chat' },
    sender: { className: 'User', firstName: 'Bot', bot: false },
  };
  await bridge.handleTelegramEdit(msg);

  assert.deepEqual(edits.map((e) => e.channelId).sort(), ['111', '222']);
  for (const e of edits) {
    const json = e.payload.embeds[0].toJSON();
    assert.equal(json.description, 'Новый текст анкеты');
    assert.ok(json.footer.text.includes('изменено'));
  }
});

test('handleTelegramEdit ignores unknown/deleted messages and resolves sender/chat when absent', async () => {
  const store = await tempStore();
  await store.upsertMapping({ discordChannelId: '111', telegramChatId: '-100999', title: 'Чат из кэша', incoming: true, outgoing: true });
  store.linkTgMessage('-100999', 7, '111', 'd7');
  store.rememberChat({ id: '-100999', title: 'Чат из кэша', type: 'bot', username: 'leomatchbot', isBot: true });

  const bridge = new Bridge({ config: makeConfig(), logger: silentLogger, store, telegram: null });
  const { client, edits } = fakeDiscord();
  bridge.setDiscordClient(client);

  const requested = { chat: 0, sender: 0 };
  const msg = {
    id: 7,
    chatId: '-100999',
    senderId: '555',
    out: false,
    message: 'Аня, 22',
    replyMarkup: {
      rows: [{ buttons: [{ className: 'KeyboardButtonCallback', text: '❤️', data: Buffer.from('like:7') }] }],
    },
    async getChat() {
      requested.chat += 1;
      this.chat = { className: 'User', firstName: 'Leomatch', lastName: '', bot: true, username: 'leomatchbot' };
      return this.chat;
    },
    async getSender() {
      requested.sender += 1;
      this.sender = { className: 'User', firstName: 'Leomatch', lastName: '', bot: true, username: 'leomatchbot' };
      return this.sender;
    },
  };
  await bridge.handleTelegramEdit(msg);
  assert.deepEqual(requested, { chat: 1, sender: 1 });
  assert.equal(edits.length, 1);
  const embed = edits[0].payload.embeds[0].toJSON();
  assert.equal(embed.color, 0x9b59b6, 'бот → фиолетовая карточка');
  assert.equal(embed.author.name, 'Leomatch (@leomatchbot)');
  assert.ok(edits[0].payload.components[0].toJSON().components[0].custom_id.startsWith('tgb:'));

  // Сообщение без привязки — ничего не делаем
  await bridge.handleTelegramEdit({ id: 999, chatId: '-100999', out: false, message: 'x' });
  assert.equal(edits.length, 1);
});

test('reply keyboard buttons appear in Discord (also on cards without markup) and send text to Telegram', async () => {
  const store = await tempStore();
  await store.upsertMapping({ discordChannelId: '555', telegramChatId: '123', title: 'Leo', incoming: true, outgoing: true, interactive: true });
  store.rememberChat({ id: '123', title: 'Leo', type: 'bot', username: 'leomatchbot', isBot: true });
  const sentTexts = [];
  const telegram = {
    sendText: async (chatId, html) => {
      sentTexts.push({ chatId, html });
      return { id: 1 };
    },
  };
  const bridge = new Bridge({ config: makeConfig(), logger: silentLogger, store, telegram });
  const sentPayloads = [];
  bridge.setDiscordClient({
    isReady: () => true,
    channels: {
      fetch: async (id) => ({
        id,
        name: 'dav',
        send: async (payload) => {
          sentPayloads.push(payload);
          return { id: `m${sentPayloads.length}` };
        },
      }),
    },
  });

  bridge.handleTelegramMessage({
    id: 2,
    chatId: '123',
    out: false,
    message: '✨🔍',
    replyMarkup: {
      className: 'ReplyKeyboardMarkup',
      rows: [
        { buttons: [{ className: 'KeyboardButton', text: '❤️' }, { className: 'KeyboardButton', text: '👎' }] },
        { buttons: [{ className: 'KeyboardButton', text: '💤' }] },
      ],
    },
  });
  // Карточка анкеты (текст/фото) приходит без собственной клавиатуры — используем последнюю из чата.
  bridge.handleTelegramMessage({ id: 3, chatId: '123', out: false, message: 'Аня, 20' });
  await new Promise((r) => setTimeout(r, 50));

  assert.equal(sentPayloads.length, 2);
  for (const payload of sentPayloads) {
    const rows = payload.components.map((r) => r.toJSON());
    assert.equal(rows.length, 2);
    assert.ok(rows[0].components[0].custom_id.startsWith('tgr:'));
    assert.equal(rows[0].components[0].label, '❤️');
    assert.equal(rows[0].components[1].label, '👎');
    assert.equal(rows[1].components[0].label, '💤');
  }

  // Нажатие кнопки «❤️» на карточке отправляет её текст в Telegram-чат.
  const likeId = sentPayloads[1].components[0].toJSON().components[0].custom_id;
  const replies = [];
  const interaction = {
    customId: likeId,
    deferred: false,
    replied: false,
    async deferReply() {
      this.deferred = true;
    },
    async editReply(p) {
      replies.push(p.content);
    },
    async reply(p) {
      this.replied = true;
      replies.push(p.content);
    },
  };
  await bridge.handleButtonInteraction(interaction);
  assert.equal(sentTexts.length, 1);
  assert.deepEqual(sentTexts[0], { chatId: '123', html: '❤️' });
  assert.match(replies[0], /Отправлено в Telegram/);

  // Устаревший токен — вежливое эфемерное сообщение
  await bridge.handleButtonInteraction({ ...interaction, customId: 'tgr:nope', deferred: false, replied: false });
  assert.match(replies.at(-1), /устарела/);
});

test('after restart reply keyboard is recovered from recent Telegram messages and dead channel mapping is removed', async () => {
  const store = await tempStore();
  await store.upsertMapping({ discordChannelId: '555', telegramChatId: '123', title: 'Leo', incoming: true, outgoing: true, interactive: true });
  await store.upsertMapping({ discordChannelId: '666', telegramChatId: '123', title: 'Leo', incoming: true, outgoing: true, interactive: true });
  store.rememberChat({ id: '123', title: 'Leo', type: 'bot', username: 'leomatchbot', isBot: true });
  const keyboardMsg = {
    id: 40,
    chatId: '123',
    out: false,
    replyMarkup: {
      className: 'ReplyKeyboardMarkup',
      rows: [{ buttons: [{ className: 'KeyboardButton', text: '❤️' }, { className: 'KeyboardButton', text: '👎' }] }],
    },
  };
  const telegram = {
    getRecentMessages: async () => [keyboardMsg, { id: 41, chatId: '123', out: false, message: 'Аня, 20' }],
  };
  const bridge = new Bridge({ config: makeConfig(), logger: silentLogger, store, telegram });
  const sentPayloads = [];
  bridge.setDiscordClient({
    isReady: () => true,
    channels: {
      fetch: async (id) => {
        if (id === '666') {
          const err = new Error('Unknown Channel');
          err.code = 10003;
          throw err;
        }
        return {
          id,
          name: 'dav',
          send: async (payload) => {
            sentPayloads.push(payload);
            return { id: 'm1' };
          },
        };
      },
    },
  });

  // Карточка без собственной клавиатуры и пустой store (как сразу после редеплоя)
  bridge.handleTelegramMessage({ id: 41, chatId: '123', out: false, message: 'Аня, 20' });
  await new Promise((r) => setTimeout(r, 80));

  assert.equal(sentPayloads.length, 1);
  const rows = sentPayloads[0].components.map((r) => r.toJSON());
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].components.map((b) => b.label), ['❤️', '👎']);
  // Связка с удалённым каналом 666 удалена, с живым 555 — осталась
  assert.equal(store.getMapping('666'), null);
  assert.ok(store.getMapping('555'));
});

test('Telegram photos are sent to Discord as native attachments, not embed attachment:// images', async () => {
  const store = await tempStore();
  await store.upsertMapping({ discordChannelId: '777', telegramChatId: '123', title: 'Leo', incoming: true, outgoing: true, interactive: true });
  store.rememberChat({ id: '123', title: 'Leo', type: 'bot', username: 'leomatchbot', isBot: true });
  const telegram = { downloadMedia: async () => Buffer.from([0xff, 0xd8, 0xff, 0xd9]) };
  const bridge = new Bridge({ config: makeConfig(), logger: silentLogger, store, telegram });
  const sentPayloads = [];
  bridge.setDiscordClient({
    isReady: () => true,
    channels: {
      fetch: async (id) => ({
        id,
        name: 'dav',
        send: async (payload) => {
          sentPayloads.push(payload);
          return { id: 'm1' };
        },
      }),
    },
  });

  bridge.handleTelegramMessage({
    id: 10,
    chatId: '123',
    out: false,
    message: 'Аня, 20, 📍2 км',
    media: { className: 'MessageMediaPhoto' },
    file: { size: 4 },
  });
  await new Promise((r) => setTimeout(r, 50));

  assert.equal(sentPayloads.length, 1);
  const payload = sentPayloads[0];
  assert.equal(payload.files.length, 1);
  assert.equal(payload.files[0].name, 'photo_1.jpg');
  for (const embed of payload.embeds) {
    assert.equal(embed.toJSON().image, undefined, 'embed не должен ссылаться на attachment://');
  }
});

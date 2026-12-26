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

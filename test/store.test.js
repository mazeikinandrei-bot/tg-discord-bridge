import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { StateStore, makeButtonToken, makeMessageKey, makeReplyButtonToken } from '../src/store.js';

async function tempStore() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-store-'));
  const store = new StateStore({ file: path.join(dir, 'state.json'), logger: null });
  await store.init();
  return { store, dir };
}

test('mappings: upsert, toggle flags, lookup, remove, persist', async () => {
  const { store, dir } = await tempStore();
  assert.equal(store.listMappings().length, 0);

  const m = await store.upsertMapping({
    discordChannelId: '123456789012345678',
    telegramChatId: '-1001234567890',
    title: 'Test Chat',
    incoming: true,
    outgoing: true,
    interactive: false,
  });
  assert.equal(m.telegramChatId, '-1001234567890');
  assert.equal(store.getMapping('123456789012345678').title, 'Test Chat');
  assert.equal(store.mappingsForChat('-1001234567890').length, 1);

  const toggled = await store.upsertMapping({
    discordChannelId: '123456789012345678',
    telegramChatId: '-1001234567890',
    incoming: false,
    interactive: true,
  });
  assert.equal(toggled.incoming, false);
  assert.equal(toggled.outgoing, true, 'непереданные флаги сохраняются');
  assert.equal(toggled.interactive, true);

  // Reload from disk
  const store2 = new StateStore({ file: path.join(dir, 'state.json'), logger: null });
  await store2.init();
  assert.equal(store2.getMapping('123456789012345678').interactive, true);
  assert.equal(store2.getMapping('123456789012345678').incoming, false);

  const removed = await store2.removeMapping('123456789012345678');
  assert.equal(removed, true);
  assert.equal(store2.getMapping('123456789012345678'), null);
  assert.equal(await store2.removeMapping('123456789012345678'), false);
});

test('chats cache dedupes and remembers bots', async () => {
  const { store } = await tempStore();
  store.rememberChats([
    { id: '-1001', title: 'Group', type: 'supergroup', username: null, isBot: false },
    { id: '555', title: 'Leomatch', type: 'bot', username: 'leomatchbot', isBot: true },
  ]);
  assert.equal(store.listChats().length, 2);
  assert.equal(store.getChat('555').isBot, true);
  store.rememberChat({ id: '-1001', title: 'Group Renamed' });
  assert.equal(store.getChat('-1001').title, 'Group Renamed');
  assert.equal(store.getChat('-1001').type, 'supergroup');
});

test('buttons tokens are deterministic and data can be restored', async () => {
  const { store } = await tempStore();
  const data = Buffer.from('like:42').toString('base64');
  const t1 = makeButtonToken('-100123', 77, data);
  const t2 = makeButtonToken('-100123', 77, data);
  assert.equal(t1, t2);
  assert.ok(t1.length <= 20);
  assert.notEqual(t1, makeButtonToken('-100123', 78, data));

  store.rememberButtons('-100123', 77, [{ token: t1, data }]);
  const btn = store.getButton(t1);
  assert.equal(btn.chatId, '-100123');
  assert.equal(btn.msgId, 77);
  assert.equal(Buffer.from(btn.data, 'base64').toString(), 'like:42');
  assert.equal(store.getButton('missing'), null);
});

test('message links in both directions', async () => {
  const { store } = await tempStore();
  store.linkTgMessage('-1001', 10, '999', '888');
  assert.deepEqual(
    { channelId: store.getTgLink('-1001', 10).channelId, discordMsgId: store.getTgLink('-1001', 10).discordMsgId },
    { channelId: '999', discordMsgId: '888' }
  );
  const reverse = store.getDiscordLink('999', '888');
  assert.equal(reverse.chatId, '-1001');
  assert.equal(reverse.tgMsgId, 10);
  assert.equal(store.getTgLink('-1001', 11), null);
  assert.equal(makeMessageKey('-1001', 10), '-1001:10');
});

test('one TG message keeps links to every mapped Discord channel', async () => {
  const { store } = await tempStore();
  store.linkTgMessage('-1001', 10, '999', '111');
  store.linkTgMessage('-1001', 10, '777', '222');
  store.linkTgMessage('-1001', 10, '999', '111'); // дубль не добавляется
  assert.deepEqual(store.getTgLinks('-1001', 10), [
    { channelId: '999', discordMsgId: '111' },
    { channelId: '777', discordMsgId: '222' },
  ]);
  const legacy = store.getTgLink('-1001', 10);
  assert.ok(store.getTgLinks('-1001', 10).some((l) => l.channelId === legacy.channelId && l.discordMsgId === legacy.discordMsgId), 'старые поля channelId/discordMsgId согласованы с links');
  assert.deepEqual(store.getTgLinks('-1001', 99), []);
});

test('settings interactiveBots fallback and save (explicit empty list disables defaults)', async () => {
  const { store } = await tempStore();
  assert.deepEqual(store.getInteractiveBots(['fallback']), ['fallback']);
  await store.setInteractiveBots(['@LeomatchBot', ' bibinto_bot ']);
  assert.deepEqual(store.getInteractiveBots(['fallback']), ['leomatchbot', 'bibinto_bot']);
  await store.setInteractiveBots([]);
  assert.deepEqual(store.getInteractiveBots(['fallback']), []);
});

test('backup export/import restores mappings without message links', async () => {
  const { store } = await tempStore();
  await store.upsertMapping({ discordChannelId: '11111', telegramChatId: '-100999', title: 'X', incoming: true, outgoing: false });
  store.linkTgMessage('-100999', 5, '11111', '22222');
  const backup = store.exportBackup();
  assert.ok(backup.mappings['11111']);
  assert.equal(backup.messages, undefined);

  const { store: fresh } = await tempStore();
  await fresh.importBackup(backup);
  assert.equal(fresh.getMapping('11111').title, 'X');
  assert.equal(fresh.getMapping('11111').outgoing, false);
  assert.equal(fresh.getTgLink('-100999', 5), null);
});

test('backup export/import keeps reply keyboard and rebuilds reply button tokens', async () => {
  const { store } = await tempStore();
  await store.upsertMapping({ discordChannelId: '11111', telegramChatId: '123', title: 'Leo' });
  store.setReplyKeyboard('123', [['❤️', '👎'], ['💤']]);
  store.setReplyKeyboard('999', [['x']]);
  store.rememberReplyButtons('123', [{ token: makeReplyButtonToken('123', '❤️'), text: '❤️' }]);
  const backup = store.exportBackup();
  assert.deepEqual(backup.replyKeyboards['123'].rows, [['❤️', '👎'], ['💤']]);
  assert.equal(backup.replyKeyboards['999'], undefined, 'клавиатура несвязанного чата не попадает в бэкап');

  const { store: fresh } = await tempStore();
  await fresh.importBackup(backup);
  assert.deepEqual(fresh.getReplyKeyboard('123'), [['❤️', '👎'], ['💤']]);
  assert.equal(fresh.getReplyKeyboard('999'), null);
  assert.equal(fresh.getReplyButton(makeReplyButtonToken('123', '👎'))?.text, '👎');
  assert.equal(fresh.getReplyButton(makeReplyButtonToken('123', '❤️'))?.text, '❤️');
});

test('reply keyboard change triggers debounced backup', async () => {
  const { store } = await tempStore();
  const saved = [];
  store.attachBackup((b) => saved.push(b), 10);
  await store.upsertMapping({ discordChannelId: '11111', telegramChatId: '123', title: 'Leo' });
  await new Promise((r) => setTimeout(r, 50));
  saved.length = 0;
  store.setReplyKeyboard('123', [['❤️']]);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(saved.length, 1);
  assert.deepEqual(saved[0].replyKeyboards['123'].rows, [['❤️']]);
  await store.flush();
});

test('backup saver is debounced and receives exported state', async () => {
  const { store } = await tempStore();
  const saved = [];
  store.attachBackup((b) => saved.push(b), 10);
  await store.upsertMapping({ discordChannelId: '11111', telegramChatId: '-100999', title: 'X' });
  assert.equal(saved.length, 0);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(saved.length, 1);
  assert.ok(saved[0].mappings['11111']);
  await store.flush();
});

test('message links and chat cache updates do NOT trigger Telegram backup', async () => {
  const { store } = await tempStore();
  const saved = [];
  store.attachBackup((b) => saved.push(b), 10);
  store.linkTgMessage('-100999', 1, '11111', '22222');
  store.rememberChat({ id: '-100999', title: 'Chat', type: 'group', isBot: false });
  store.rememberButtons('-100999', 1, [{ token: 'tok', data: Buffer.from('x').toString('base64') }]);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(saved.length, 0);
  await store.flush();
  assert.equal(saved.length, 0);
});

test('flush saves a pending debounced backup instead of dropping it', async () => {
  const { store } = await tempStore();
  const saved = [];
  store.attachBackup((b) => saved.push(b), 60_000);
  await store.upsertMapping({ discordChannelId: '11111', telegramChatId: '-100999', title: 'X' });
  assert.equal(saved.length, 0, 'ждёт debounce');
  await store.flush();
  assert.equal(saved.length, 1, 'flush сохраняет отложенный бэкап сразу');
  await store.flush();
  assert.equal(saved.length, 1, 'повторный flush ничего не дублирует');
});

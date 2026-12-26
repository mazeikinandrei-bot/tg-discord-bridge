import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTelegramEmbeds, fitFilesToLimit, buildDiscordFiles, telegramMessageUrl } from '../src/embeds.js';

test('buildTelegramEmbeds builds a basic embed with author, footer and description', () => {
  const [embed] = buildTelegramEmbeds({ text: 'Привет', senderName: 'Ivan', chatTitle: 'Chat' });
  const json = embed.toJSON();
  assert.equal(json.author.name, 'Ivan');
  assert.equal(json.description, 'Привет');
  assert.equal(json.footer.text, 'Telegram • Chat');
  assert.equal(json.color, 0x229ed9);
});

test('buildTelegramEmbeds keeps photos as native attachments (no attachment:// image) and shows notes', () => {
  const embeds = buildTelegramEmbeds({
    text: 'Анкета: Аня, 22\nО себе: люблю котиков',
    senderName: 'Leomatch',
    chatTitle: 'Дайвинчик',
    isBot: true,
    filesMeta: [
      { name: 'photo_1.jpg', isPhoto: true },
      { name: 'photo_2.jpg', isPhoto: true },
      { name: '1_doc.pdf', isPhoto: false },
    ],
    notes: ['файл больше лимита'],
  });
  // Фото НЕ встраиваются в embed через attachment:// (Discord «съедает» такой файл,
  // и в сообщении не остаётся вложений) — они уходят обычными attachments.
  assert.equal(embeds.length, 1);
  const first = embeds[0].toJSON();
  assert.equal(first.color, 0x9b59b6);
  assert.equal(first.image, undefined);
  assert.equal(first.fields[0].name, '⚠️ Вложения');
  assert.ok(first.fields[0].value.includes('файл больше лимита'));

  const [onlyPhoto] = buildTelegramEmbeds({
    text: '',
    senderName: 'Leomatch',
    chatTitle: 'Дайвинчик',
    isBot: true,
    filesMeta: [{ name: 'photo_1.jpg', isPhoto: true }],
  });
  assert.equal(onlyPhoto.toJSON().description, '📷 Фото');
  assert.equal(onlyPhoto.toJSON().image, undefined);
});

test('buildTelegramEmbeds splits long text across ≤10 embeds', () => {
  const embeds = buildTelegramEmbeds({ text: 'слово '.repeat(6000), senderName: 'A', chatTitle: 'B' });
  assert.ok(embeds.length > 1);
  assert.ok(embeds.length <= 10);
  for (const e of embeds) assert.ok(e.toJSON().description.length <= 3800);
});

test('buildTelegramEmbeds with no text and no media uses placeholder', () => {
  const [embed] = buildTelegramEmbeds({ text: '', senderName: 'A', chatTitle: 'B' });
  assert.ok(embed.toJSON().description.length > 0);
});

test('fitFilesToLimit keeps files within total limit and reports skipped', () => {
  const files = [
    { name: 'a.bin', buffer: Buffer.alloc(6) },
    { name: 'b.bin', buffer: Buffer.alloc(6) },
    { name: 'c.bin', buffer: Buffer.alloc(2) },
  ];
  const { kept, skipped } = fitFilesToLimit(files, 10);
  assert.deepEqual(kept.map((f) => f.name), ['a.bin', 'c.bin']);
  assert.deepEqual(skipped.map((f) => f.name), ['b.bin']);
});

test('buildDiscordFiles wraps buffers into attachments', () => {
  const files = buildDiscordFiles([{ buffer: Buffer.from('hi'), name: 'a.txt', mime: 'text/plain' }]);
  assert.equal(files.length, 1);
  assert.equal(files[0].name, 'a.txt');
});

test('telegramMessageUrl builds public and private links', () => {
  assert.equal(telegramMessageUrl({ username: 'mychan' }, '-1001', 5), 'https://t.me/mychan/5');
  assert.equal(telegramMessageUrl({}, '-1001234567890', 42), 'https://t.me/c/1234567890/42');
  assert.equal(telegramMessageUrl({}, '123', 42), null);
  assert.equal(telegramMessageUrl({ username: 'x' }, '-1001', null), null);
});
